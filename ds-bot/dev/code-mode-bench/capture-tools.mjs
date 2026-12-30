#!/usr/bin/env node
// Writes real-tools.json: the tool definitions a real host sends the model for the Main Bot and
// for a second Bot, with Code Mode off. Run it on a freshly reset bench (dev/bench.sh):
//
//   MOCK_LOG_TOOLS=schemas dev/bench.sh tools 3097 8797 reset
//   node dev/code-mode-bench/capture-tools.mjs tools 3097
//   dev/bench.sh tools 3097 8797 stop
//
// It also prints the bytes each mode sends on that host, to check run-bench.mjs against.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { modelsFor } from '../../src/shared/agent-routes.js'

const [name, port] = process.argv.slice(2)
if (!name || !port) {
  console.error('usage: node dev/code-mode-bench/capture-tools.mjs <bench-name> <web-port>')
  process.exit(2)
}
const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = dirname(dirname(HERE))
const HOME = join(dirname(PLUGIN), `.dsh-test-${name}`)
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const requests = () => readFileSync(join(HOME, 'mock.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))

const login = readFileSync(join(HOME, 'web.log'), 'utf8').match(new RegExp(`http://127\\.0\\.0\\.1:${port}/\\?token=[^\\s]+`))?.[0]
if (!login) throw new Error('no login URL in web.log')
const cookie = (await fetch(login, { redirect: 'manual' })).headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
async function api(endpoint, payload = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/api/bot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ endpoint, payload }),
  })
  const result = await response.json()
  if (!result.ok) throw new Error(`${endpoint}: ${result.error?.message ?? JSON.stringify(result)}`)
  return result.value
}

// A mode switch can add a system update after the user's message, so later requests are told
// by the Session of the first one.
const sessions = {}
async function requestIn(key, botId, codeMode) {
  const text = `Tool capture: ${key} ${codeMode}`
  await api('update-bot', { id: botId, codeMode })
  await sleep(1000)
  const mark = requests().length
  await api('send', { sessionId: botId, text })
  for (let i = 0; i < 60; i++) {
    await sleep(300)
    const found = requests().slice(mark).find(entry => entry.toolSchemas?.length > 0
      && (entry.last.includes(text) || (entry.session !== null && entry.session === sessions[key])))
    if (found) {
      sessions[key] = found.session
      return found
    }
  }
  throw new Error('the Bot sent no request with tool schemas; was the bench started with the variables above?')
}

const model = modelsFor((await api('state')).models ?? [])?.at?.(-1)?.ref
const state = () => readJson(join(HOME, 'bot', 'state.json'))
const mainId = state().mainBotIds[0]
if (!Object.values(state().bots).some(bot => bot.name === 'Coder')) await api('create-bot', { name: 'Coder', role: 'Engineer', instructions: 'Write code.', ...model ? { model } : {} })
const coderId = Object.values(state().bots).find(bot => bot.name === 'Coder').id

const tools = new Map()
const bots = {}
await Promise.all([['chief', mainId], ['coder', coderId]].map(async ([key, id]) => {
  const sizes = {}
  for (const mode of ['layered', 'hybrid', 'script', 'off']) {
    const { toolSchemas, systemBytes } = await requestIn(key, id, mode)
    if (toolSchemas.some(tool => tool.name === 'run_code') !== (mode !== 'off')) throw new Error(`${key} did not switch to ${mode}; see web.log`)
    sizes[mode] = { tools: toolSchemas.length, schemaBytes: Buffer.byteLength(JSON.stringify(toolSchemas)), systemBytes }
    if (mode !== 'off') continue
    bots[key] = toolSchemas.map(tool => tool.name).sort()
    for (const { name: toolName, description, input_schema: parameters } of toolSchemas) {
      const definition = { name: toolName, description, parameters }
      if (tools.has(toolName) && !isDeepStrictEqual(tools.get(toolName), definition)) throw new Error(`${toolName} differs between Bots`)
      tools.set(toolName, definition)
    }
  }
  console.log(key, sizes)
}))
const fixture = `${JSON.stringify({
  dsBot: readJson(join(PLUGIN, 'package.json')).version,
  dsh: readJson(join(PLUGIN, 'dev/harness/node_modules/@deepseek-ai/dsh/package.json')).version,
  bots,
  tools: [...tools.values()].sort((a, b) => (a.name < b.name ? -1 : 1)),
}, null, 1)}\n`
// A definition that names this machine's folders would be neither general nor private.
if (fixture.includes(HOME) || fixture.includes(process.env.HOME)) throw new Error('a tool definition holds a local path')
writeFileSync(join(HERE, 'real-tools.json'), fixture)
console.log(`real-tools.json: ${tools.size} tools`)
