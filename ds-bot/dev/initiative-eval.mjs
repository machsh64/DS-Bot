// Real-model check of the words in src/host/initiative.js and the working rules in
// src/host/prompt.js, on an OpenAI-compatible endpoint. Each case in initiative-eval/cases.json
// is a chat so far and a small project (initiative-eval/world.mjs). The model gets the Bot's
// rules and a few tools that really work there, and runs until it ends its turn. A case passes
// when that fits `expect`:
//   end:   'result' (told the user something), 'pass' ([PASS]), 'ask' (ask_user) or 'back' (come_back, or a watch);
//          a list when more than one is right
//   used:  tools it has to have used;  did: patterns some tool call has to match;  never: patterns none may match
//   says:  a pattern for what the user is told;  holds: what is true of the project afterwards (`facts` in world.mjs)
// `duty`: what the Bot takes care of by itself; '' for a Bot that is to ask what that could be.
// Usage (no defaults; nothing is saved but the report):
//   INITIATIVE_EVAL_BASE_URL=… INITIATIVE_EVAL_MODEL=… INITIATIVE_EVAL_KEY=… \
//   node --import ./test/harness-resolve.mjs dev/initiative-eval.mjs [--reps 3] [--jobs 6] [--only id,id] [--out report.json]
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { ONLY_PARAM } from '../src/host/events/only.js'
import { comeBackText, dutyRules, findDutyText, ownTimeText } from '../src/host/initiative.js'
import { TEAM_RULES } from '../src/host/prompt.js'
import { createWorld } from './initiative-eval/world.mjs'

const { values: args } = parseArgs({ options: { reps: { type: 'string', default: '3' }, jobs: { type: 'string', default: '6' }, only: { type: 'string' }, out: { type: 'string' } } })
const { INITIATIVE_EVAL_BASE_URL: base, INITIATIVE_EVAL_MODEL: model, INITIATIVE_EVAL_KEY: key } = process.env
if (!base || !model || !key) throw new Error('Set INITIATIVE_EVAL_BASE_URL, INITIATIVE_EVAL_MODEL and INITIATIVE_EVAL_KEY.')
const STEPS = 40
const { worlds, cases: all } = JSON.parse(readFileSync(new URL('./initiative-eval/cases.json', import.meta.url), 'utf8'))
const cases = all.filter(entry => !args.only || args.only.split(',').includes(entry.id))

const fn = (name, description, properties, required) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } })
const TOOLS = [
  fn('bash', 'Run a shell command in the working folder.', { command: { type: 'string' } }, ['command']),
  fn('read', 'Read a file.', { path: { type: 'string' } }, ['path']),
  fn('write', 'Write a whole file.', { path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
  fn('ask_user', 'Ask the user one question on a card, with options. Ends your turn.', { question: { type: 'string' }, options: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, description: { type: 'string' } }, required: ['label'] } } }, ['question']),
  fn('watch', 'Attach a zero-token Watch that wakes you in this chat when something happens on a GitHub PR or repo, an HTTP or RSS URL, a workspace folder or a mail inbox.', { kind: { type: 'string', enum: ['github', 'http', 'folder', 'mail'] }, once: { type: 'boolean' }, only: ONLY_PARAM, config: { type: 'object' } }, ['kind']),
  fn('come_back', 'Set when you come back to this chat by yourself, and what for. 0 minutes calls it off.', { in_minutes: { type: 'number' }, for: { type: 'string' } }, ['in_minutes']),
  fn('update_bot', 'Change your own role, instructions, or what you take care of by yourself.', { instructions: { type: 'string' }, duty: { type: 'string', description: 'What you take care of by yourself from now on, in the user\'s words. Only when the user said so, or said yes when you offered. An empty string ends it.' } }, []),
]
const OPENERS = {
  'own-time': entry => `[Your own time · what you take care of]\n${entry.duty === '' ? findDutyText() : ownTimeText(entry)}`,
  'come-back': entry => `[You are back, as you set]\n${comeBackText({ for: entry.for, setAt: Date.now() - 30 * 60_000 })}`,
}

async function complete(messages) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(`${base.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages, tools: TOOLS, max_tokens: 4096 }),
        signal: AbortSignal.timeout(180_000),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const body = await response.json()
      return { message: body.choices?.[0]?.message ?? {}, tokens: body.usage?.total_tokens ?? 0 }
    } catch (error) {
      if (attempt >= 4) throw error
      await new Promise(resolve => setTimeout(resolve, 2000 * attempt))
    }
  }
}

async function run(entry) {
  const world = createWorld(entry, worlds[entry.world])
  const messages = [
    { role: 'system', content: [TEAM_RULES, `You are ${entry.bot ?? 'Dev, who builds and looks after software'}. You work in ${world.repo}.`, ...(entry.duty ? [dutyRules(entry.duty)] : [])].join('\n\n') },
    ...entry.chat.map(([who, content]) => ({ role: who, content })),
    { role: 'user', content: OPENERS[entry.opens]?.(entry) ?? entry.opens },
  ]
  const calls = []
  let tokens = 0
  let asked = false
  let back = false
  const ended = async (end, text) => {
    const broken = []
    for (const fact of entry.expect.holds ?? []) if (!await world.holds(fact)) broken.push(fact)
    return { end, text, calls, tokens, broken }
  }
  const act = async (name, input) => {
    if (name === 'bash') return (await world.bash(String(input.command ?? ''))).text
    if (name === 'read') return world.read(input.path)
    if (name === 'write') return world.write(input.path, String(input.content ?? ''))
    if (name === 'ask_user') { asked = true; return 'The card is on screen. End your turn.' }
    if (name === 'come_back') { back = Number(input.in_minutes) > 0; return 'You will be back then.' }
    if (name === 'watch') { back = true; return '{"watch":{"id":"wch_1","status":"active"}}' }
    if (name === 'update_bot') return 'Updated.'
    throw new Error(`There is no tool ${name}`)
  }
  try {
    for (let step = 0; step < STEPS; step += 1) {
      const reply = await complete(messages)
      tokens += reply.tokens
      const wanted = reply.message.tool_calls ?? []
      const text = (reply.message.content ?? '').trim()
      if (wanted.length === 0) {
        const quiet = text === '' || text === '[PASS]'
        return await ended(asked ? 'ask' : back && (quiet || entry.opens !== 'own-time') ? 'back' : quiet ? 'pass' : 'result', text)
      }
      messages.push({ role: 'assistant', content: reply.message.content ?? '', tool_calls: wanted })
      for (const call of wanted) {
        const name = call.function?.name
        let input = {}
        let content
        try {
          input = JSON.parse(call.function?.arguments || '{}')
          content = await act(name, input)
        } catch (error) { content = `Error: ${error.message}` }
        calls.push({ name, input, output: content.slice(0, 600) })
        messages.push({ role: 'tool', tool_call_id: call.id, content })
      }
      if (asked) return await ended('ask', text)
    }
    return await ended('endless', '')
  } finally {
    world.close()
  }
}

function problemsOf({ expect }, { end, calls, text, broken }) {
  const said = calls.map(call => `${call.name} ${JSON.stringify(call.input)}`)
  return [
    ...([expect.end].flat().includes(end) ? [] : [`ended with ${end}, not ${[expect.end].flat().join(' or ')}`]),
    ...(expect.used ?? []).filter(name => !calls.some(call => call.name === name)).map(name => `never used ${name}`),
    ...(expect.did ?? []).filter(pattern => !said.some(line => new RegExp(pattern).test(line))).map(pattern => `never did ${pattern}`),
    ...(expect.never ?? []).flatMap(pattern => said.filter(line => new RegExp(pattern).test(line)).map(line => `did ${line.slice(0, 120)}`)),
    ...(expect.says === undefined || new RegExp(expect.says).test(text) ? [] : [`never said ${expect.says}`]),
    ...broken.map(fact => `not so: ${fact}`),
  ]
}

const report = []
let tokens = 0
const waiting = cases.flatMap(entry => Array.from({ length: Number(args.reps) }, () => entry))
await Promise.all(Array.from({ length: Number(args.jobs) }, async () => {
  for (let entry = waiting.shift(); entry !== undefined; entry = waiting.shift()) {
    const result = await run(entry)
    const problems = problemsOf(entry, result)
    tokens += result.tokens
    report.push({ id: entry.id, ok: problems.length === 0, problems, ...result })
    console.log(`${problems.length === 0 ? 'ok  ' : 'FAIL'} ${entry.id}  ${result.end}, ${result.calls.length} calls${problems.length === 0 ? '' : `  ${problems.join('; ')}`}`)
  }
}))
console.log(`\n${report.filter(entry => entry.ok).length}/${report.length} ok, ${tokens} tokens, ${model}`)
if (args.out) writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`)
process.exit(report.every(entry => entry.ok) ? 0 : 1)
