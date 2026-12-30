#!/usr/bin/env node
// Compatibility shim for `npx -p ds-bot ds-bot-mcp`: delegates to the unified
// `ds-bot mcp` stdio bridge while continuing to honor DSBOT_MCP_TOKEN / DSBOT_MCP_URL / --url.
import { main } from './ds-bot-cli.mjs'

const args = process.argv.slice(2)
let urlArg
const passthrough = []
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i]
  if (arg === '--url') {
    const next = args[i + 1]
    if (next === undefined || next.startsWith('--') || next.trim() === '') {
      console.error('ds-bot-mcp: --url needs a value.')
      process.exit(2)
    }
    urlArg = next
    i += 1
    continue
  }
  if (arg.startsWith('--url=')) {
    const value = arg.slice('--url='.length)
    if (value.trim() === '' || value.trim().startsWith('--')) {
      console.error('ds-bot-mcp: --url needs a value.')
      process.exit(2)
    }
    urlArg = value
    continue
  }
  passthrough.push(arg)
}

if (!process.env.DS_BOT_API_TOKEN && process.env.DSBOT_MCP_TOKEN) {
  process.env.DS_BOT_API_TOKEN = process.env.DSBOT_MCP_TOKEN
}

const rawUrl = urlArg ?? process.env.DSBOT_MCP_URL
const forwarded = ['mcp']
if (rawUrl) {
  const base = String(rawUrl).replace(/\/mcp\/?$/i, '')
  forwarded.push('--endpoint', base)
}
forwarded.push(...passthrough)

main([process.argv[0], process.argv[1], ...forwarded]).then(code => process.exit(code))
