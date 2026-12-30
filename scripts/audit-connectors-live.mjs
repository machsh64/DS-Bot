#!/usr/bin/env node
// Live availability audit for built-in connectors in ds-bot/src/host/connectors/catalog.js.
// NOTE: This script makes live outbound network requests, including real Dynamic
// Client Registration (POST registration_endpoint) against live OAuth authorization
// servers for DCR-based connectors. Run manually only when auditing catalog health.
// Verifies every entry against its real remote endpoint:
//   - auth.kind === 'none' (remote): MCP Streamable HTTP initialize + tools/list
//   - auth.kind === 'oauth' (deviceFlow): GitHub device code initiation
//   - auth.kind === 'oauth' (browser): PRM + AS metadata discovery -> CIMD or DCR -> PKCE authorize redirect check
//   - auth.kind === 'key': remote endpoint reachability (POST entry.remote.url)
//   - auth.kind === 'cli' (x): Grok CLI release manifest reachability
//   - mail: local IMAP/SMTP built-in (skipped for network probe)
//
// Usage:
//   node scripts/audit-connectors-live.mjs
//   node scripts/audit-connectors-live.mjs --only feishu,gitlab,firecrawl
//   node scripts/audit-connectors-live.mjs --json
import { randomBytes } from 'node:crypto'
import { CATALOG } from '../ds-bot/src/host/connectors/catalog.js'
import * as oauth from '../ds-bot/src/host/connectors/oauth.js'
import { GROK_CLI_BASES } from '../ds-bot/src/host/connectors/x/installer.js'

const REDIRECT_URI = `http://127.0.0.1:${oauth.FIXED_CALLBACK_PORT}/callback`
const TIMEOUT_MS = 15_000
const USER_AGENT = 'DS-Bot-Connector-Audit/1.0'

const args = process.argv.slice(2)
const asJson = args.includes('--json')
const onlyIdx = args.indexOf('--only')
const onlySet = onlyIdx >= 0 && args[onlyIdx + 1]
  ? new Set(args[onlyIdx + 1].split(',').map(s => s.trim()).filter(Boolean))
  : null

async function safeFetch(url, init = {}) {
  return fetch(url, {
    ...init,
    headers: { 'User-Agent': USER_AGENT, ...(init.headers ?? {}) },
    signal: init.signal ?? AbortSignal.timeout(TIMEOUT_MS),
  })
}

function parseSseOrJson(text) {
  const trimmed = text.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return JSON.parse(trimmed) } catch { /* fall through to SSE */ }
  }
  const lines = trimmed.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith('data:')) {
      const data = lines[i].slice(5).trim()
      if (data && data !== '[DONE]') {
        try { return JSON.parse(data) } catch { /* continue */ }
      }
    }
  }
  return null
}

async function probeNone(entry) {
  if (!entry.remote?.url) return { id: entry.id, kind: 'builtin', ok: true, detail: 'local built-in' }
  const url = entry.remote.url
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(entry.headers ?? {}),
  }
  try {
    const res = await safeFetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'ds-bot-connector-audit', version: '1.0.0' },
        },
      }),
    })
    const text = await res.text()
    const parsed = parseSseOrJson(text)
    if (!res.ok || !parsed?.result?.serverInfo) {
      return { id: entry.id, kind: 'none', ok: false, status: res.status, detail: text.slice(0, 160) }
    }
    const sid = res.headers.get('mcp-session-id')
    const sessionHeaders = { ...headers, ...(sid ? { 'mcp-session-id': sid } : {}) }
    await safeFetch(url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }).catch(() => {})
    const toolsRes = await safeFetch(url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })
    const toolsParsed = parseSseOrJson(await toolsRes.text())
    const tools = toolsParsed?.result?.tools ?? []
    const ok = toolsRes.ok && tools.length > 0
    return {
      id: entry.id,
      kind: 'none',
      ok,
      status: toolsRes.status,
      detail: ok ? `${tools.length} tools (${tools.slice(0, 3).map(t => t.name).join(', ')})` : 'no tools returned',
    }
  } catch (err) {
    return { id: entry.id, kind: 'none', ok: false, detail: String(err?.message ?? err) }
  }
}

async function probeOAuth(entry) {
  if (entry.auth.client?.deviceFlow) {
    try {
      const dev = await oauth.deviceBegin(entry.auth.client.id, entry.auth.scopes?.join(' '))
      return {
        id: entry.id,
        kind: 'device',
        ok: Boolean(dev.userCode),
        detail: `device flow -> ${dev.verificationUri}`,
      }
    } catch (err) {
      return { id: entry.id, kind: 'device', ok: false, detail: String(err?.message ?? err) }
    }
  }

  try {
    const discovery = await oauth.discover(entry.remote.url)
    if (!discovery.metadata) {
      return { id: entry.id, kind: 'oauth', ok: false, detail: 'missing AS metadata' }
    }

    let via
    let clientInformation
    if (discovery.metadata.client_id_metadata_document_supported === true) {
      via = 'cimd'
      clientInformation = { client_id: oauth.CIMD_CLIENT_ID }
    } else if (typeof discovery.metadata.registration_endpoint === 'string') {
      via = 'dcr'
      const dcrRes = await safeFetch(discovery.metadata.registration_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          client_name: 'DS Bot',
          redirect_uris: [REDIRECT_URI],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      })
      const dcrText = await dcrRes.text()
      let dcrJson = null
      try { dcrJson = JSON.parse(dcrText) } catch { /* non-JSON */ }
      if (!dcrRes.ok || typeof dcrJson?.client_id !== 'string') {
        return {
          id: entry.id,
          kind: 'oauth',
          ok: false,
          status: dcrRes.status,
          detail: `DCR rejected (${dcrRes.status}): ${(dcrJson?.error_description || dcrJson?.error || dcrText).slice(0, 120)}`,
        }
      }
      clientInformation = {
        client_id: dcrJson.client_id,
        ...(dcrJson.client_secret ? { client_secret: dcrJson.client_secret } : {}),
      }
    } else {
      return { id: entry.id, kind: 'oauth', ok: false, detail: 'neither CIMD nor DCR supported (requires manual client)' }
    }

    const { url: authUrl } = await oauth.beginBrowser(discovery, clientInformation, REDIRECT_URI, {
      state: randomBytes(16).toString('base64url'),
    })
    const authRes = await safeFetch(authUrl, { method: 'GET', redirect: 'manual' })
    const loc = authRes.headers.get('location')
    let redirectError = null
    if (loc) {
      try {
        const u = new URL(loc, authUrl)
        if (u.searchParams.get('error')) {
          redirectError = `${u.searchParams.get('error')}: ${u.searchParams.get('error_description') ?? ''}`
        }
      } catch { /* ignore */ }
    }
    const ok = authRes.status < 400 && !redirectError
    return {
      id: entry.id,
      kind: `oauth:${via}`,
      ok,
      status: authRes.status,
      detail: redirectError ?? (loc ? `auth ${authRes.status} -> ${loc.slice(0, 80)}` : `auth ${authRes.status}`),
    }
  } catch (err) {
    return { id: entry.id, kind: 'oauth', ok: false, detail: String(err?.message ?? err) }
  }
}

async function probeKey(entry) {
  try {
    const mcpRes = await safeFetch(entry.remote.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: '{}',
    })
    const ok = mcpRes.status !== 404 && mcpRes.status < 500
    return { id: entry.id, kind: 'key', ok, status: mcpRes.status, detail: `endpoint HTTP ${mcpRes.status}` }
  } catch (err) {
    return { id: entry.id, kind: 'key', ok: false, detail: String(err?.message ?? err) }
  }
}

async function probeCli(entry) {
  if (entry.id !== 'x') return { id: entry.id, kind: 'cli', ok: true, detail: 'local CLI' }
  for (const base of GROK_CLI_BASES) {
    try {
      const res = await safeFetch(`${base}/stable`)
      if (res.ok) {
        const version = (await res.text()).trim().split('\n')[0]
        return { id: entry.id, kind: 'cli', ok: true, status: res.status, detail: `grok-cli stable ${version}` }
      }
    } catch { /* try next base */ }
  }
  return { id: entry.id, kind: 'cli', ok: false, detail: 'all Grok CLI release bases unreachable' }
}

async function main() {
  const targets = onlySet ? CATALOG.filter(e => onlySet.has(e.id)) : CATALOG
  const results = await Promise.all(targets.map(async (entry) => {
    if (entry.auth.kind === 'none') return probeNone(entry)
    if (entry.auth.kind === 'oauth') return probeOAuth(entry)
    if (entry.auth.kind === 'key') return probeKey(entry)
    if (entry.auth.kind === 'cli') return probeCli(entry)
    return { id: entry.id, kind: entry.auth.kind, ok: false, detail: 'unknown auth kind' }
  }))

  const failed = results.filter(r => !r.ok)
  if (asJson) {
    console.log(JSON.stringify({ total: results.length, passed: results.length - failed.length, failed: failed.length, results }, null, 2))
  } else {
    for (const r of results) {
      const badge = r.ok ? 'PASS' : 'FAIL'
      console.log(`${badge}  ${r.id.padEnd(16)} ${(r.kind ?? '').padEnd(12)} ${r.detail}`)
    }
    console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed, ${failed.length} failed`)
  }
  process.exitCode = failed.length > 0 ? 1 : 0
}

main()
