import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SHIM_PATH = fileURLToPath(new URL('../bin/ds-bot-mcp.mjs', import.meta.url))

function startMockMcp() {
  const seen = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const rpc = JSON.parse(body)
      seen.push({ url: req.url, auth: req.headers.authorization, method: rpc.method })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { ok: true, url: req.url } }))
    })
  })
  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        mcpUrl: `http://127.0.0.1:${port}/mcp`,
        seen,
        close: () => new Promise(done => server.close(done)),
      })
    })
  })
}

function runShim(args, { env = {}, input = '' } = {}) {
  return new Promise((resolve, reject) => {
    const cleanEnv = { ...process.env }
    delete cleanEnv.DS_BOT_API_TOKEN
    delete cleanEnv.DSBOT_MCP_TOKEN
    delete cleanEnv.DS_BOT_API_ENDPOINT
    delete cleanEnv.DSBOT_MCP_URL
    const child = spawn(process.execPath, [SHIM_PATH, ...args], {
      env: { ...cleanEnv, ...env },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr }))
    if (input) child.stdin.write(input)
    child.stdin.end()
  })
}

const PING_LINE = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`

test('ds-bot-mcp accepts --url=<value>, --url <value>, repeated --url, and DSBOT_MCP_URL', async (t) => {
  const first = await startMockMcp()
  const second = await startMockMcp()
  t.after(async () => {
    await first.close()
    await second.close()
  })
  const env = { DSBOT_MCP_TOKEN: 'test-token' }

  const eqRes = await runShim([`--url=${first.mcpUrl}`], { env, input: PING_LINE })
  assert.equal(eqRes.code, 0, eqRes.stderr)
  assert.equal(JSON.parse(eqRes.stdout).result.ok, true)
  assert.equal(first.seen.length, 1)
  assert.equal(first.seen[0].url, '/mcp')
  assert.equal(first.seen[0].auth, 'Bearer test-token')

  const spRes = await runShim(['--url', first.mcpUrl], { env, input: PING_LINE })
  assert.equal(spRes.code, 0, spRes.stderr)
  assert.equal(first.seen.length, 2)

  const repRes = await runShim(['--url', first.mcpUrl, `--url=${second.mcpUrl}`], { env, input: PING_LINE })
  assert.equal(repRes.code, 0, repRes.stderr)
  assert.equal(first.seen.length, 2, 'later --url overrides earlier one')
  assert.equal(second.seen.length, 1)

  const envRes = await runShim([], { env: { ...env, DSBOT_MCP_URL: second.mcpUrl }, input: PING_LINE })
  assert.equal(envRes.code, 0, envRes.stderr)
  assert.equal(second.seen.length, 2)
})

test('ds-bot-mcp rejects missing or empty --url values with exit code 2', async () => {
  for (const args of [
    ['--url'],
    ['--url='],
    ['--url=   '],
    ['--url', ''],
    ['--url', '--token-file', 'some-file'],
    ['--url=--token-file'],
  ]) {
    const res = await runShim(args)
    assert.equal(res.code, 2, `args=${JSON.stringify(args)} stdout=${res.stdout} stderr=${res.stderr}`)
    assert.match(res.stderr, /--url needs a value/)
  }
})
