// Learning from work. After a long turn a Bot's chat is marked for review. When the
// team has been idle for a while, and at most every few hours, one background pass
// reads what was said since the last pass and asks whether it taught a skill worth
// keeping or a lasting project rule. Most work teaches nothing, so most passes
// propose nothing. A proposal waits as a card in the Bot's chat until approved, and
// declined changes are remembered so the same idea does not come back.
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync } from 'node:fs'
import { access, mkdir, unlink } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { replaceFile, writeFileFlushed } from './files.js'
import { within } from './folders.js'
import { SUMMARY_MAX_TOKENS, looksLikeKey, looksSecret, writtenIn } from './memory.js'
import { estimateTokens, splitRef } from './text.js'
import { isLocalAgentRoute } from './local-agents/engines.js'
import { canBotEditCapability, validateCapabilityName } from './capabilities.js'
import { BUILTIN_CAPABILITIES } from './catalog-skills.js'
import { clipAgentsMarkdown, readAgentsFileBounded, readAgentsFileStatus } from './agents-context.js'
import { fenceQuotedText } from '../shared/quoted-text-fence.js'
import { redactSecretsForLog } from '../shared/secret-mask.js'

export const LEARNING = {
  minTurnMs: 3 * 60_000,
  idleMs: 10 * 60_000,
  intervalMs: 12 * 60 * 60_000,
  retryMs: 15 * 60_000,
  tickMs: 60_000,
  readMs: 15_000,
  textMax: 24_000,
  userTextMax: 8_000,
  userLineMax: 2_000,
  botLineMax: 1_200,
  learnedMax: 3,
  teamLearnedMax: 12,
  requireSignal: true,
  descriptionMax: 300,
  contentMax: 8_000,
  declinedMax: 20,
  settledArchiveMax: 50,
  agentsFileMax: 32_000,
  agentsTrimThreshold: 10_000,
  agentsHygieneIntervalMs: 7 * 24 * 60 * 60_000,
  agentsHygieneStaleDays: 30,
  agentsEditMax: 400,
  skillAgentsContextMax: 16_000,
  skillInstructionsContextMax: 2_000,
  skillMemoryContextMax: 3_000,
}

// Deterministic zero-token signal gate: routine execution turns ("fix PR #123",
// "continue", "looks good") skip LLM learning reviews unless the owner stated a
// durable rule/preference, corrected the Bot, or steered across >= 3 substantive turns.
const SIGNAL_RULE_EN = /\b(?:always|never|don't|do\s+not|stop\s+(?:doing|using|adding|creating|leaving)|from\s+now\s+on|next\s+time|remember\s+(?:this|that|to)|make\s+sure|instead\s+of|must\b|should\s+(?:always|never)|convention|standing\s+rule|agents\.md|save\s+(?:this|that|it)?\s*(?:as\s+)?(?:a|this)\s+skill|turn\s+(?:this|that)\s+into\s+a\s+skill|retire\s+(?:the\s+)?skill)\b/i
const SIGNAL_RULE_ZH = /(?:不要再|别再|严禁|禁止|绝不|必须|一律|以后都|以后|下次|记住|默认不|不要用|不要加|不要留|改为|改成|规范|红线|原则上|写进\s*AGENTS|记到\s*AGENTS|更新\s*AGENTS|保存.*技能|沉淀.*技能|停用.*技能|删掉.*技能)/
const SIGNAL_RULE_OTHER = /(?:必ず|常に|毎回|しないで|今後は|今後|ルール|忘れないで|スキルにして|항상|절대|매번|규칙|하지\s*마|앞으로|스킬로)|\b(?:immer|niemals|bitte\s+nicht|ab\s+sofort|regel|toujours|jamais|règle|désormais|siempre|nunca|regla|a\s+partir\s+de\s+ahora)\b/iu
const SIGNAL_CORRECTION_EN = /\b(?:that'?s\s+wrong|you\s+missed|not\s+what\s+i\s+asked|wrong\s+(?:file|branch|approach|way)|why\s+did\s+you|i\s+already\s+told\s+you|please\s+don't|stop\s+it)\b/i
const SIGNAL_CORRECTION_ZH = /(?:不对|错了|搞错了|不是这样|不是让你|怎么又|我说过|重来|别这样|太乱了|不要自作主张|擅自)/
const TRIVIAL_ACK_RE = /^(?:ok(?:ay)?|yes|no|sure|done|lgtm|continue|go\s+ahead|ship\s+it|looks?\s+good|thanks?|thx|好的?|行|继续|可以|收到|嗯|没问题|通过|合吧|直接合)[.!?。！？\s]*$/i
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const TASK_EPHEMERAL_RE = /\b(?:PR|pull\s+request|issue|task|ticket|bug|see|fix(?:es|ed)?|close[sd]?|ref)\s*#\d+\b|(?:^|[\s(（【[])#\d{4,5}\b(?![0-9a-fA-F])|\b20\d{2}-\d{2}-\d{2}\b|\bv\d+\.\d+\.\d+\b|\b(?:version|release)\s+v?\d+\.\d+\b/iu
const AGENTS_BARE_ISSUE_RE = /(?:^|[\s(（【[])#\d{2,5}\b(?![0-9a-fA-F])/
const AGENTS_BARE_VERSION_RE = /(?<!\b(?:Node|Python|Go|Rust|Java|Ruby|Swift|Bun|Deno|Electron|Chrome)\s)\bv\d+\.\d+\b/i
const COLOR_CONTEXT_RE = /\b(?:colou?r|hex|rgb|rgba|accent|background|bg|border|tint|shade|palette|theme|css|fill|stroke|ink)\b|颜色|配色|色值/i
const hasTaskEphemeral = (text, { strict = false } = {}) => {
  const outsideCode = String(text ?? '').replace(/`[^`\n]*`/g, ' ')
  if (TASK_EPHEMERAL_RE.test(outsideCode)) return true
  if (!strict) return false
  if (AGENTS_BARE_VERSION_RE.test(outsideCode)) return true
  return AGENTS_BARE_ISSUE_RE.test(outsideCode) && !COLOR_CONTEXT_RE.test(outsideCode)
}

export function countSubstantiveOwnerTurns(records) {
  if (!Array.isArray(records) || records.length === 0) return 0
  let count = 0
  for (const item of records) {
    const isOwner = typeof item?.owner === 'boolean' ? item.owner : String(item?.text ?? '').startsWith('User: ')
    if (!isOwner) continue
    const body = String(item?.text ?? '').replace(/^User:\s*/i, '').trim()
    if (body === '') continue
    const minLen = CJK_RE.test(body) ? 12 : 25
    if (body.length >= minLen && !TRIVIAL_ACK_RE.test(body)) count += 1
  }
  return count
}

export function hasLearningSignal(records, { priorSubstantive = 0 } = {}) {
  if (!Array.isArray(records) || records.length === 0) return false
  let substantiveOwnerTurns = Math.max(0, Number(priorSubstantive) || 0)
  for (const item of records) {
    const isOwner = typeof item?.owner === 'boolean' ? item.owner : String(item?.text ?? '').startsWith('User: ')
    if (!isOwner) continue
    const body = String(item?.text ?? '').replace(/^User:\s*/i, '').trim()
    if (body === '') continue
    if (SIGNAL_RULE_EN.test(body) || SIGNAL_RULE_ZH.test(body) || SIGNAL_RULE_OTHER.test(body) || SIGNAL_CORRECTION_EN.test(body) || SIGNAL_CORRECTION_ZH.test(body)) {
      return true
    }
    const minLen = CJK_RE.test(body) ? 12 : 25
    if (body.length >= minLen && !TRIVIAL_ACK_RE.test(body)) {
      substantiveOwnerTurns += 1
      if (substantiveOwnerTurns >= 3) return true
    }
  }
  return false
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)} […]` : text)
export const hashOf = text => createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16)

// The answer of the review's model: one JSON object, perhaps in a code fence.
export function parseJson(text) {
  const raw = String(text ?? '').trim()
  // A skill's content may hold code fences of its own, so read the whole answer first
  // and fall back to a fenced block only when that fails.
  const fenced = /^```(?:json)?\s*([\s\S]*?)```\s*$/.exec(raw)?.[1]
  for (const candidate of [raw, fenced]) {
    if (candidate === undefined) continue
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start === -1 || end < start) continue
    try {
      const value = JSON.parse(candidate.slice(start, end + 1))
      if (value && typeof value === 'object' && !Array.isArray(value)) return value
    } catch {}
  }
  return undefined
}

// ---------------------------------------------------------------------------
// The skill review.

export function skillSystem() {
  return [
    'You review a stretch of finished work by an AI Bot and decide whether to create, update, or retire a skill.',
    'A skill is a short document that a future Bot loads when a task of the same class comes up. Strong models already do most tasks well without one, so a weak, narrow, stale, or redundant skill only adds noise. Default to "none": most work — even long, multi-step engineering or writing sessions — teaches nothing worth a skill. Answer "none" unless EVERY test below clearly passes (or an existing learned skill should be retired).',
    '',
    'Four-layer single-source-of-truth boundary (never duplicate across layers):',
    '- Project-wide rules, repo commands, branches, PR/release conventions -> belong in project AGENTS.md (NEVER create a skill for them).',
    '- Bot role scope and persona boundaries -> belong in Bot instructions (NEVER create a skill for them).',
    '- Personal user preferences, contacts, and standing cross-task facts -> belong in saved memory (NEVER create a skill for them).',
    '- Skill -> ONLY a concrete, reusable multi-step workflow, checklist, or strict output format not already covered by AGENTS.md, Bot instructions, or memory.',
    '',
    'Tests for create/update:',
    '1. Reusable workflow: tasks of this class will come up again in later, different work, and the lesson is a concrete multi-step procedure, checklist, or strict output format — NOT a general communication style, personality preference, or single-feature spec.',
    '2. Missing knowledge: it gives constraints or context that a capable model does not have or gets wrong: requirements and corrections the user stated, project or tool conventions found by trial and error, pitfalls that cost time, how this user wants the result checked or delivered. General know-how fails, and so does anything that reading the code or the docs shows at once.',
    '3. Earned: the work clearly shows it through explicit user correction or instruction for future tasks, or a non-obvious workaround proved after one that failed. Never invent rules the work did not show.',
    '4. Not already covered: no listed skill, project AGENTS.md (including pending AGENTS.md edits), Bot instructions, or saved memory entry already says it. If AGENTS.md, instructions, or memory already holds the rule, or it is a general preference/fact better kept in memory or AGENTS.md, answer "none".',
    '5. High bar for updates: when a learned skill of this Bot covers the class, ONLY propose "update" if this work clearly proved that skill is factually wrong, outdated, or missing a mandatory step that caused a real user correction for future tasks of that class. Never propose an update for cosmetic rewording, minor polish, or a one-off tweak asked only for this task ("this time also check X").',
    '',
    'When to propose "retire" (preferred over keeping dead skills):',
    '- If any listed learned skill attached to this Bot is now superseded by project AGENTS.md or saved memory, directly contradicts current AGENTS.md / Bot instructions / user corrections, is obsolete, or no longer fits this Bot\'s role, propose "retire" to cleanly detach/remove it.',
    '',
    'Never put in a skill: one-off facts, task progress, feature/UI specs for one screen, file lists, dates, version, pull request or issue numbers, pasted errors or logs, facts or general style preferences about the user (memory keeps those), project-wide rules already in AGENTS.md, or keys, passwords, and tokens.',
    'Write rules that stand alone, not the story of this work: a reason says why the rule matters, never when or how it was broken ("the user corrected this before", "version 1.2 missed it"). Examples must be general: do not name the files, functions, values, or fixes that this work happened to touch, not even as an example, and write a placeholder such as `<file>:<line>` instead; name something only when the rule is about it, such as a check the user wants run.',
    '',
    'Form:',
    '- name: the class of task, lowercase letters, digits, and single hyphens, 32 characters at most, e.g. "release-checks", never "fix-login-bug".',
    '- description: one sentence, 200 characters at most, that says when to use the skill. Be concrete about the trigger.',
    '- content: Markdown, 600 words at most. The rules as short imperative lines, each with a brief reason when it is not obvious; numbered steps only where order matters; how to check the work is done. Keep what is still true when you update, and remove what the work showed to be wrong.',
    '',
    'Answer with one JSON object only, one of:',
    '{"action":"none","reason":"<one sentence>"}',
    '{"action":"create","name":"…","description":"…","content":"…","why":"<one sentence: what in this work shows the skill is needed>"}',
    '{"action":"update","name":"<an editable learned skill listed>","description":"…","content":"<the whole new content>","why":"<one sentence>"}',
    '{"action":"retire","name":"<any attached learned skill listed>","why":"<one sentence: why this skill is obsolete, superseded, or contradicts current rules>"}',
  ].join('\n')
}

// `learned`: this Bot's editable learned skills, in full. `retireable`: shared learned skills
// attached to this Bot that it may retire/detach from itself even though it cannot edit them.
// `learnedCount`: total learned skills counting toward `limit`.
// `library`: every other skill on the team, by name and description. `declined`: proposals turned down.
// `agentsMd`, `pendingAgentsEdits`, `queuedAgentsLines`, `instructions`, and `memoryLines`: already-loaded rules that a skill must not duplicate.
export function skillRequest({ bot, lines, learned = [], retireable = [], learnedCount = learned.length + retireable.length, teamLearnedCount, teamLimit = LEARNING.teamLearnedMax, library = [], declined = [], agentsMd, pendingAgentsEdits = [], queuedAgentsLines = [], instructions, memoryLines = [], language, limit = LEARNING.learnedMax }) {
  const parts = [`The Bot: ${bot.name}${bot.role ? `, ${bot.role}` : ''}.`]
  const atBotLimit = learnedCount >= limit
  const atTeamLimit = typeof teamLearnedCount === 'number' && typeof teamLimit === 'number' && teamLearnedCount >= teamLimit
  const capHint = atBotLimit
    ? '; at this Bot\'s limit, only update or retire one'
    : atTeamLimit
      ? `; team learned skill limit (${teamLearnedCount}/${teamLimit}) reached, only update or retire one`
      : ''
  parts.push(learned.length === 0
    ? (learnedCount === 0
      ? `This Bot has no learned skills yet.${atTeamLimit ? ` (Team learned skill limit ${teamLearnedCount}/${teamLimit} reached; do not create new skills unless one is retired.)` : ''}`
      : `This Bot has ${learnedCount} of ${limit} learned skills${atBotLimit ? ' (at the limit)' : ''}, none of which this Bot can edit directly (though it may retire/detach any shared learned skill listed below).`)
    : `This Bot's learned skills (${learnedCount} of ${limit}${capHint}):\n${learned.map(skill => `<skill name="${skill.name}">\ndescription: ${skill.description}\n${skill.content}\n</skill>`).join('\n')}`)
  if (library.length > 0) parts.push(`Other skills on the team:\n${library.map(skill => `- ${skill.name}: ${skill.description}`).join('\n')}`)
  if (retireable.length > 0) {
    parts.push(`Shared learned skills attached to this Bot (cannot be edited here, may be retired/detached from this Bot if obsolete or superseded): ${retireable.map(skill => skill.name).join(', ')}.`)
  }
  if (typeof instructions === 'string' && instructions.trim() !== '') {
    parts.push(`Bot's current instructions (already loaded on every turn; do not duplicate into a skill):\n${fenceQuotedText(clip(instructions.trim(), LEARNING.skillInstructionsContextMax), 'bot-instructions')}`)
  }
  if (typeof agentsMd === 'string' && agentsMd.trim() !== '') {
    parts.push(`Project AGENTS.md (already read on every task; do not duplicate its rules in a skill):\n${fenceQuotedText(clipAgentsMarkdown(agentsMd, LEARNING.skillAgentsContextMax), 'agents-md')}`)
  }
  if (Array.isArray(pendingAgentsEdits) && pendingAgentsEdits.length > 0) {
    const summary = pendingAgentsEdits.map(edit => `- ${edit.op}: ${clip(edit.text || edit.old || '', 200)}`).join('\n')
    parts.push(`Pending AGENTS.md edits already proposed for this project (do not duplicate into a skill):\n${fenceQuotedText(summary, 'pending-agents-edits')}`)
  }
  if (Array.isArray(queuedAgentsLines) && queuedAgentsLines.length > 0) {
    const queued = queuedAgentsLines.map(line => `- ${clip(line, 240)}`).join('\n')
    parts.push(`Project work already queued for AGENTS.md review (waiting on an open AGENTS.md card or retry — do not turn project rules from these lines into a per-Bot skill):\n${fenceQuotedText(clip(queued, 2_000), 'queued-agents-work')}`)
  }
  if (Array.isArray(memoryLines) && memoryLines.length > 0) {
    const joined = memoryLines.map(entry => `- ${entry}`).join('\n')
    parts.push(`Already saved in this Bot's memory (do not duplicate into a skill):\n${fenceQuotedText(clip(joined, LEARNING.skillMemoryContextMax), 'saved-memory')}`)
  }
  if (declined.length > 0) parts.push(`Proposals the user declined. Do not propose them again unless this work shows something new:\n${declined.map(entry => `- ${entry.action === 'retire' ? 'retire ' : ''}${entry.name}: ${entry.description}`).join('\n')}`)
  if (language) parts.push(`Write the description and the content in ${language}.`)
  parts.push(`The work, oldest first (column-0 "User:" lines are the user's own words):\n${fenceQuotedText(lines.join('\n'), 'work')}`)
  return parts.join('\n\n')
}

export function agentsSystem({ trimOnly = false, hygiene = false } = {}) {
  return [
    hygiene
      ? 'You run a periodic subtraction-only hygiene audit on one project folder\'s AGENTS.md to remove stale, broken, or duplicated lines.'
      : 'You review a stretch of finished work that AI Bots did in one project folder, and decide whether the project\'s AGENTS.md should change.',
    'Every agent that works in this folder reads AGENTS.md at the start of every task. So each line costs attention on every task: a file that is short and current helps; a long or stale one hurts. Default to "none": most work should change nothing. Answer "none" unless a change clearly passes every test below.',
    '',
    'What belongs in AGENTS.md:',
    '- How the user wants agents to work here: requirements, rules, and corrections the user stated, especially ones the user had to repeat.',
    '- How the user wants to be talked to: language, length, format, what to report.',
    '- Things to always do and never do in this project, with a short reason when it is not obvious.',
    '- Project facts an agent needs on almost every task and cannot see at once from the code: the command that checks the work, a folder that must not be touched, a step that must come before a commit or a push.',
    '',
    'Tests for each change:',
    '1. Almost every task: the rule matters to most future work in this folder, not to one kind of task or one feature/screen. A procedure for one kind of task belongs in a skill, and a feature/UI design choice belongs in code or docs, not here.',
    '2. Earned: the work shows it. The user said it, or repeated it, or corrected an agent, or the same problem came back. Never invent rules the work did not show.',
    '3. Not obvious: a capable agent would not do it anyway, and reading the code or the docs does not show it at once.',
    '4. Lasting: still true next month. Never add task progress, feature specs, plans, sprint/release instructions, debugging incidents, dates, versions, pull request or issue numbers, file lists, pasted errors or logs, or keys, passwords, and tokens.',
    '5. Not already said: if the file already says it in substance, change nothing — never rewrite lines for minor phrasing tweaks; if the file says it unclearly or partly, replace that line instead of adding one.',
    '',
    'Also remove or fix lines the work shows to be wrong or outdated, such as a rule the user reversed, and merge lines that say the same thing. Do not remove a line only because this work did not use it. Keep the user\'s own words and the file\'s language and style; do not rewrite lines that are fine.',
    ...(trimOnly || hygiene ? [
      '',
      'COMPACTION / SUBTRACTION MODE ACTIVE:',
      '- This AGENTS.md is above its target size or under periodic hygiene audit. Propose ONLY "remove" or strictly net-shrinking "replace" edits (merging duplicate bullets, dropping expired dated clauses, or removing references to missing files/scripts verified below).',
      '- NEVER use "add" and NEVER increase the file\'s total character length. If no lines are clearly stale, broken, or redundant, answer {"action":"none","reason":"…"}.',
    ] : []),
    '',
    'Answer with one JSON object only, one of:',
    '{"action":"none","reason":"<one sentence>"}',
    '{"action":"edit","edits":[<1 to 3 edits>]}',
    'Each edit is one of:',
    ...(trimOnly || hygiene ? [] : ['{"op":"add","after":"<an exact whole line of the file to add below, or empty for the end>","text":"<the new line or lines>","why":"<one sentence: what in this work shows it>"}']),
    '{"op":"replace","old":"<exact text of the file, one or more whole lines>","text":"<the new text>","why":"…"}',
    '{"op":"remove","old":"<exact text of the file, one or more whole lines>","why":"…"}',
    'Write new lines in the form the file already uses, such as "- " bullets under the right heading.',
  ].join('\n')
}

// The folder, its AGENTS.md, declined edits, optional hygiene diagnostics, and work.
export function agentsRequest({ folder, current, lines = [], declined = [], language, trimOnly = false, trimThreshold = LEARNING.agentsTrimThreshold, staleDays = LEARNING.agentsHygieneStaleDays, hygiene, instructions = [] }) {
  const parts = [`Project folder: ${folder}`]
  parts.push(current === undefined ? 'There is no AGENTS.md yet.' : `Current AGENTS.md (${current.length} chars):\n\`\`\`md\n${current}\n\`\`\``)
  if (trimOnly && current !== undefined) {
    parts.push(`Note: AGENTS.md is currently ${current.length} characters (target <= ${trimThreshold}). Only propose edits that reduce total length (remove or compact existing lines).`)
  }
  if (hygiene !== undefined) {
    const notes = [`Periodic hygiene diagnostics (checked against workspace root; verify whether paths are illustrative or workspace-relative before removing; file length: ${hygiene.charCount} chars):`]
    if (hygiene.missingPaths.length > 0) {
      notes.push(`- Referenced local paths not found under workspace root: ${hygiene.missingPaths.map(p => `\`${p}\``).join(', ')}`)
    }
    if (hygiene.oldDates.length > 0) {
      notes.push(`- Lines with dates older than ${staleDays} days (check whether still relevant or expired):\n${hygiene.oldDates.map(item => `  - ${item}`).join('\n')}`)
    }
    parts.push(notes.join('\n'))
  }
  if (Array.isArray(instructions) && instructions.length > 0) {
    parts.push(`Active Bot instructions in this folder (role-specific; do not copy role boundaries into AGENTS.md, and check for contradictions):\n${fenceQuotedText(clip(instructions.join('\n---\n'), LEARNING.skillInstructionsContextMax), 'bot-instructions')}`)
  }
  const turnedDown = declined.filter(entry => entry.kind === 'agents' && entry.folder === folder)
    .flatMap(entry => entry.edits ?? [])
    .map(edit => `- ${edit.op}: ${clip(edit.text || edit.old || '', 200)}`)
  if (turnedDown.length > 0) parts.push(`Changes the user turned down before; do not propose them again:\n${turnedDown.join('\n')}`)
  if (language) parts.push(`The user writes in ${language}.`)
  if (lines.length > 0) {
    parts.push(`The work, oldest first (column-0 "User:" lines are the user's own words):\n${fenceQuotedText(lines.join('\n'), 'work')}`)
  }
  return parts.join('\n\n')
}

// What keeps a proposal from the user, or undefined when it may be shown.
// `skills`: the team's skills by name; `learned`: names this Bot learned.
// Skills often talk about code such as `password == input`; read keys everywhere, but
// password wording only outside code.
const holdsSecret = text => looksLikeKey(text) || looksSecret(text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' '))

const textOf = value => typeof value === 'string' ? value : ''
const lineBlock = value => value.split(/\r?\n/)
const occurrences = (lines, block) => {
  const found = []
  for (let at = 0; at <= lines.length - block.length; at += 1) {
    if (block.every((line, index) => lines[at + index] === line)) found.push(at)
  }
  return found
}

export function withoutReviewedAgentsRecords(records, reviewedOrders) {
  const reviewed = new Set(reviewedOrders)
  return records.filter(record => !reviewed.has(record.order))
}

export function applyEdits(current, edits) {
  let text = current ?? ''
  let newline = text.includes('\r\n') ? '\r\n' : '\n'
  let trailing = text.endsWith('\n')
  let lines = text === '' ? [] : text.split(/\r?\n/)
  if (trailing) lines.pop()
  for (const edit of edits) {
    if (!['add', 'replace', 'remove'].includes(edit.op)) throw new Error('unknown edit operation')
    if (edit.op === 'add') {
      const added = lineBlock(textOf(edit.text))
      const after = textOf(edit.after)
      if (current === undefined && after !== '') throw new Error('a new AGENTS.md can only add at the end')
      if (!text) {
        lines = added
        trailing = true
      } else if (!after) {
        lines.push(...added)
        trailing = true
      } else {
        const positions = occurrences(lines, [after])
        if (positions.length !== 1) throw new Error('the add anchor must occur once as a whole line')
        const at = positions[0]
        lines.splice(at + 1, 0, ...added)
      }
    } else {
      const old = lineBlock(textOf(edit.old))
      if (current === undefined) throw new Error('a new AGENTS.md can only add lines')
      const positions = occurrences(lines, old)
      if (positions.length !== 1) throw new Error('the old text must occur once as whole lines')
      const at = positions[0]
      const replacement = edit.op === 'replace' ? lineBlock(textOf(edit.text)) : []
      lines.splice(at, old.length, ...replacement)
    }
    text = lines.join(newline) + (trailing && lines.length > 0 ? newline : '')
    newline = text.includes('\r\n') ? '\r\n' : '\n'
    trailing = text.endsWith('\n')
    lines = text === '' ? [] : text.split(/\r?\n/)
    if (trailing) lines.pop()
  }
  return text
}

// The review's answer as a proposal. A single edit written as the answer itself, with
// its operation as the action, is that edit; a replacement with no text removes; lines
// one edit names that stand apart in the file, each once, are one edit each.
export function agentsAnswer(reply, current) {
  let answer = parseJson(reply)
  if (['add', 'replace', 'remove'].includes(answer?.action)) {
    const { action, ...edit } = answer
    answer = { action: 'edit', edits: [{ op: action, ...edit }] }
  }
  if (!Array.isArray(answer?.edits)) return answer
  const lines = lineBlock(current ?? '')
  const apart = edit => {
    if (edit?.op !== 'replace' && edit?.op !== 'remove') return [edit]
    const old = lineBlock(textOf(edit.old))
    const text = lineBlock(textOf(edit.text))
    if (old.length < 2 || occurrences(lines, old).length > 0 || old.some(line => occurrences(lines, [line]).length !== 1)) return [edit]
    if (edit.op === 'replace' && text.length !== old.length) return [edit]
    return old.map((line, index) => ({ ...edit, old: line, ...(edit.op === 'replace' ? { text: text[index] } : {}) }))
  }
  const removes = edit => {
    const { text, ...rest } = edit
    return { ...rest, op: 'remove' }
  }
  const edits = answer.edits.map(edit => edit?.op === 'replace' && textOf(edit.text).trim() === '' ? removes(edit) : edit)
  return { ...answer, edits: edits.flatMap(apart) }
}

export function agentsProblem(proposal, current, { trimOnly = false, trimThreshold = LEARNING.agentsTrimThreshold } = {}) {
  if (proposal === undefined) return 'the answer is not a JSON object'
  if (proposal.action === 'none') return undefined
  if (proposal.action !== 'edit') return `unknown action ${String(proposal.action)}`
  if (!Array.isArray(proposal.edits) || proposal.edits.length < 1 || proposal.edits.length > 3) return 'an edit needs 1 to 3 changes'
  const initial = current ?? ''
  const enforceTrim = trimOnly || (current !== undefined && current.length >= trimThreshold)
  let result = initial
  for (const edit of proposal.edits) {
    if (!edit || !['add', 'replace', 'remove'].includes(edit.op)) return 'unknown edit operation'
    if (enforceTrim && edit.op === 'add') return 'AGENTS.md is above its target size: only remove or compact existing lines'
    const text = textOf(edit.text)
    const old = textOf(edit.old)
    if (enforceTrim && edit.op === 'replace' && text.length >= old.length) return 'AGENTS.md is above its target size: each replacement must shorten the replaced block'
    const after = textOf(edit.after)
    const why = textOf(edit.why)
    if (why.trim() === '') return 'each edit needs a reason'
    if (edit.op !== 'remove' && text === '') return 'an add or replacement needs text'
    if (text.length > LEARNING.agentsEditMax) return `edit text must have at most ${LEARNING.agentsEditMax} characters`
    if (holdsSecret(text) || holdsSecret(why)) return 'it looks like it holds a secret'
    if (hasTaskEphemeral(text, { strict: true })) return 'the edit contains a task number, date, or version'
    const lines = lineBlock(result)
    if (edit.op === 'add') {
      if (typeof edit.after !== 'string') return 'an add needs an anchor'
      if (current === undefined && after !== '') return 'a new AGENTS.md can only add at the end'
      if (after !== '' && (after.includes('\n') || occurrences(lines, [after]).length !== 1)) return 'the add anchor must be one exact whole line'
    } else {
      if (current === undefined) return 'a new AGENTS.md can only add lines'
      if (old === '' || old.startsWith('\n') || old.endsWith('\n') || occurrences(lines, lineBlock(old)).length !== 1) return 'the old text must occur exactly once as whole lines'
    }
    result = applyEdits(result, [edit])
  }
  if (enforceTrim && result.length >= initial.length) return 'AGENTS.md is above its target size: edits must reduce total length'
  if (result.length > Math.max(initial.length + 800, 4_000)) return 'the resulting AGENTS.md is too large'
  if (result === initial) return 'the edits change nothing'
  return undefined
}

export function skillProblem(proposal, { skills, learned, editable, packInherited, limit = LEARNING.learnedMax, teamLearnedCount, teamLimit = LEARNING.teamLearnedMax }) {
  if (proposal === undefined) return 'the answer is not a JSON object'
  const { action } = proposal
  if (action === 'none') return undefined
  if (action !== 'create' && action !== 'update' && action !== 'retire') return `unknown action ${String(action)}`
  if (typeof proposal.name !== 'string') return 'the skill name must be a string'
  let name
  const rawName = proposal.name.trim()
  const existingSkill = Object.hasOwn(skills, rawName) ? skills[rawName] : undefined
  try {
    name = validateCapabilityName(rawName, undefined, { allowExisting: (action === 'update' || action === 'retire') && existingSkill?.kind === 'skill' })
  } catch (error) {
    return error.message
  }
  const why = typeof proposal.why === 'string' ? proposal.why.trim() : ''
  const existing = Object.hasOwn(skills, name) ? skills[name] : undefined
  if (action === 'retire') {
    if (why === '') return 'retiring a skill needs a reason'
    if (holdsSecret(why)) return 'it looks like it holds a secret'
    if (existing === undefined || existing.kind !== 'skill' || !learned.includes(name)) return `${name} is not a learned skill of this Bot`
    if (packInherited !== undefined && packInherited(name)) return `${name} is still inherited through an attached pack`
    return undefined
  }
  const description = typeof proposal.description === 'string' ? proposal.description.trim() : ''
  const content = typeof proposal.content === 'string' ? proposal.content.trim() : ''
  if (description === '' || description.length > LEARNING.descriptionMax) return `the description must have 1 to ${LEARNING.descriptionMax} characters`
  if (content === '' || content.length > LEARNING.contentMax) return `the content must have 1 to ${LEARNING.contentMax} characters`
  if (holdsSecret(description) || holdsSecret(content) || holdsSecret(why)) return 'it looks like it holds a secret'
  if (hasTaskEphemeral(description)) return 'the skill description contains a task number, date, or version'
  if (action === 'create') {
    if (existing !== undefined) return `${name} already exists`
    if (Object.hasOwn(BUILTIN_CAPABILITIES, name)) return `${name} is a built-in DS Bot capability`
    if (learned.length >= limit) return `the Bot already keeps ${limit} learned skills`
    if (typeof teamLearnedCount === 'number' && typeof teamLimit === 'number' && teamLearnedCount >= teamLimit) {
      return `the team already keeps ${teamLimit} learned skills`
    }
  } else {
    if (existing === undefined || existing.kind !== 'skill' || !learned.includes(name)) return `${name} is not a learned skill of this Bot`
    // Re-validated against live team state at review time: a skill another Bot came to
    // use cannot be written by this Bot, so its update card could never be approved (#3294).
    if (editable !== undefined && !editable(name)) return `this Bot is not allowed to change ${name}`
    if (existing.content.trim() === content && existing.description.trim() === description) return 'the update changes nothing'
  }
  return undefined
}

const LOCAL_BACKTICK_PATH_RE = /`([^`\n]{3,120})`/g
const SAFE_REL_FILE_RE = /^(?!\/|~|\.\.|https?:|mailto:|www\.)[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:[cm]?js|[cm]?ts|tsx|jsx|md|json|ya?ml|sh|py|toml|css)$/i
const ISO_DATE_RE = /\b(20\d{2}-\d{2}-\d{2})\b/

const stripFencedLines = (text) => {
  const out = []
  let fenceMarker = ''
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const trimmed = rawLine.trimEnd()
    const fence = /^\s*(`{3,}|~{3,})/.exec(trimmed)?.[1]
    if (fence) {
      if (fenceMarker === '') {
        fenceMarker = fence
        continue
      }
      if (/^\s*(`{3,}|~{3,})\s*$/.test(trimmed) && fence[0] === fenceMarker[0] && fence.length >= fenceMarker.length) {
        fenceMarker = ''
        continue
      }
    }
    if (fenceMarker === '') out.push(rawLine)
  }
  return out
}

// Deterministic read-only staleness scan of an AGENTS.md file: checks backticked
// relative file paths on disk, old dated clauses, and oversized length (skipping fenced code).
export async function scanAgentsHygiene(folder, content, { nowMs = Date.now(), trimThreshold = LEARNING.agentsTrimThreshold, staleDays = LEARNING.agentsHygieneStaleDays } = {}) {
  const text = String(content ?? '')
  const proseLines = stripFencedLines(text)
  const proseText = proseLines.join('\n')
  const resolvedRoot = resolve(folder)
  const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`
  const seenPaths = new Set()
  const missingPaths = []
  for (const match of proseText.matchAll(LOCAL_BACKTICK_PATH_RE)) {
    const candidate = match[1].trim()
    if (!SAFE_REL_FILE_RE.test(candidate) || seenPaths.has(candidate)) continue
    seenPaths.add(candidate)
    if (seenPaths.size > 40) break
    const full = resolve(resolvedRoot, candidate)
    if (!full.startsWith(rootPrefix)) continue
    try {
      await access(full)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        missingPaths.push(candidate)
        if (missingPaths.length >= 12) break
      }
    }
  }
  const oldDates = []
  const staleCutoffMs = nowMs - staleDays * 86_400_000
  for (const rawLine of proseLines) {
    const line = rawLine.trim()
    if (line === '' || /^(?:更新|updated|date)\s*[:：]/i.test(line)) continue
    const m = ISO_DATE_RE.exec(line)
    if (m === null) continue
    const parsed = Date.parse(`${m[1]}T00:00:00Z`)
    if (!Number.isFinite(parsed) || parsed >= staleCutoffMs) continue
    oldDates.push(line.length > 140 ? `${line.slice(0, 140)}…` : line)
    if (oldDates.length >= 10) break
  }
  const oversized = text.length >= trimThreshold
  return { needed: missingPaths.length > 0 || oldDates.length > 0 || oversized, missingPaths, oldDates, charCount: text.length }
}

// ---------------------------------------------------------------------------

export function install(rt) {
  const { ctx, config, home, state } = rt
  const settings = { ...LEARNING, ...(config.learningTimes ?? {}) }
  const available = config.learning !== false && config.memory !== false
  const enabled = () => available && state.prefs?.learning !== false
  const view = () => ({})
  if (!available) {
    Object.assign(rt, {
      learningView: view, learningSettledView: view,
      learningEnabled: () => false, learningAvailable: () => false, learningChanged: () => {},
      learningEndpoint: async () => { throw new Error('Learning is turned off on this host') },
      learningRun: async () => 0, learningDue: () => false,
    })
    return
  }

  const root = join(home, 'learning')
  const path = join(root, 'state.json')
  // `pending`: Bot id → chats with a long turn since the last pass. `agentsPending`:
  // folder → queued work waiting for AGENTS.md review. `cursors`: newest line read.
  // `proposals`: waiting for the user, by id. `settled`: answered ones, by id, with
  // the outcome; their cards stay in the chat part they were answered in.
  // `learned`: skill names learned by Bot.
  let saved
  let stuck
  let warnedStuck = false
  const data = () => {
    if (saved !== undefined) return saved
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('learning state is not a JSON object')
      }
      saved = parsed
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        stuck = error?.message ?? String(error)
        rt.warn('ds-bot: unreadable learning state %s: %s', path, stuck)
        if (rt.readOnly() === undefined && existsSync(path)) {
          const backup = `${path}.broken-${Date.now()}`
          try {
            copyFileSync(path, backup)
            rt.warn('ds-bot: backed up unreadable learning state to %s', backup)
          } catch { /* best-effort backup */ }
        }
      }
      saved = {}
    }
    saved.pending ??= {}
    saved.cursors ??= {}
    saved.agentsCursors ??= {}
    saved.hygieneLastRun ??= {}
    saved.signalCarry ??= {}
    saved.proposals ??= {}
    saved.settled ??= {}
    saved.declined ??= []
    saved.learned ??= {}
    saved.learnedCatalog ??= [...new Set(Object.values(saved.learned).flat())]
    saved.agentsPending ??= {}
    return saved
  }
  // Trims bulky full-text content from settled proposals that are no longer shown in a
  // Bot's current chat part (and removes full AGENTS.md copies immediately since the card
  // renders from `edits`), keeping state.json bounded over long lifetimes.
  const trimSettledEntry = (entry, keepSkillContent) => {
    if (entry === null || typeof entry !== 'object') return entry
    if (entry.kind === 'agents') {
      const { content: _content, ...rest } = entry
      return rest
    }
    if (keepSkillContent) return entry
    const { content: _content, previous: _previous, ...rest } = entry
    return rest
  }
  function pruneSettled(store) {
    const archived = []
    for (const [id, entry] of Object.entries(store.settled)) {
      if (entry === null || typeof entry !== 'object' || rt.botOf(entry.botId) === undefined) {
        delete store.settled[id]
        continue
      }
      const inCurrent = entry.sessionId === rt.chatOf(entry.botId)
      store.settled[id] = trimSettledEntry(entry, inCurrent)
      if (!inCurrent) archived.push([id, entry.settledAt ?? entry.at ?? 0])
    }
    if (archived.length > settings.settledArchiveMax) {
      archived.sort((a, b) => a[1] - b[1])
      for (const [id] of archived.slice(0, archived.length - settings.settledArchiveMax)) {
        delete store.settled[id]
      }
    }
  }
  let stopped = false
  let writing = Promise.resolve()
  const persist = () => {
    rt.bumpLive?.('learning', 'learningSettled', 'inbox')
    if (stopped) return writing
    if (stuck !== undefined) {
      if (!warnedStuck) {
        warnedStuck = true
        rt.warn('ds-bot: refusing to overwrite unreadable learning state %s (%s)', path, stuck)
      }
      return writing
    }
    const text = JSON.stringify(data(), null, 1)
    writing = writing.then(async () => {
      await mkdir(dirname(path), { recursive: true })
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFileFlushed(temp, text, 'utf8')
        await replaceFile(temp, path)
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
    }).catch(error => rt.warn('ds-bot: saving the learning state failed: %s', error?.message ?? error))
    return writing
  }

  // A turn in a Bot's own chat that ran long marks the chat for the next pass.
  // Group background tasks belong to their group, not the Bot's own chat.
  const started = new Map()
  const noted = new Map()
  let lastActivity = Date.now()
  ctx.on('agent/status', ({ agent, status }) => {
    if (!enabled() || stopped || stuck !== undefined) return
    const id = agent?.id
    if (id === undefined || !rt.isBotSession(id)) return
    lastActivity = Date.now()
    if (rt.taskOwners?.get(id)?.roomId !== undefined) return
    if (status !== 'idle') {
      if (!started.has(id)) started.set(id, Date.now())
      return
    }
    const since = started.get(id)
    started.delete(id)
    const botId = rt.chatOwners.get(id)
    if (since === undefined || botId === undefined || Date.now() - since < settings.minTurnMs) return
    const pending = data().pending
    pending[botId] = [...new Set([...(pending[botId] ?? []), id])]
    noted.set(id, (noted.get(id) ?? 0) + 1)
    void persist()
  })

  // Neutralize embedded line breaks and leading `User:` inside non-owner lines so no
  // Bot reply, relay, or echoed external text can impersonate a column-0 owner line.
  const indentContinuations = text => String(text ?? '').replace(/\r\n?|\n|\u2028|\u2029/g, '\n  ')
  const formatLine = (line) => {
    const owner = line.who === 'user'
    if (owner) return { owner: true, text: clip(String(line.text ?? ''), settings.userLineMax) }
    const raw = String(line.text ?? '')
    const prefixed = /^\s*user\s*:/i.test(raw) ? `[Bot] ${raw}` : raw
    return { owner: false, text: indentContinuations(clip(prefixed, settings.botLineMax)) }
  }
  const isOwnerRecord = item => (typeof item?.owner === 'boolean' ? item.owner : String(item?.text ?? '').startsWith('User: '))
  const hasOwnerRecord = records => records.some(isOwnerRecord)
  const ownerBodies = records => records.filter(isOwnerRecord).map(item => String(item.text ?? '').replace(/^User:\s*/i, ''))

  // After the text budget, keep scanning to the cursor for user corrections.
  // Untrusted external channel lines (`im:`, `api:`, cross-Bot `imOrigin` relays) are
  // skipped so they cannot launder instructions into skills or AGENTS.md while still
  // advancing the cursor.
  async function linesSince(sessionId, signal) {
    const cursor = data().cursors[sessionId]
    const keptRecords = []
    const userRecords = []
    let used = 0
    let userUsed = 0
    let overBudget = false
    let through
    const timeout = AbortSignal.timeout(settings.readMs)
    const readSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    const pages = cursor === undefined ? 20 : Infinity
    for await (const line of rt.partLines(sessionId, readSignal, { pages, trackExternal: true, sinceSeq: cursor })) {
      if (Number.isInteger(line.seq)) through = through === undefined ? line.seq : Math.max(through, line.seq)
      if (cursor !== undefined && line.seq <= cursor) continue
      if (line.external === true) continue
      const formatted = formatLine(line)
      if (!overBudget && used + formatted.text.length <= settings.textMax) {
        keptRecords.push({ text: formatted.text, owner: formatted.owner, time: line.time, seq: line.seq })
        used += formatted.text.length
        continue
      }
      overBudget = true
      if (formatted.owner && userUsed + formatted.text.length <= settings.userTextMax) {
        userRecords.push({ text: formatted.text, owner: true, time: line.time, seq: line.seq })
        userUsed += formatted.text.length
      }
    }
    const work = [...keptRecords, ...userRecords].reverse()
    return { work, through }
  }

  // Local-agent Bots strip DSH's skill-catalog and never expose DSH's runtime skill
  // loader, so proposing or updating DS Bot runtime skills for them has zero effect.
  function isLocalAgentBot(bot) {
    if (rt.localAgentOf?.(bot) !== undefined) return true
    const ref = bot?.model || bot?.appliedModel
    const provider = splitRef(ref)?.provider
    return provider !== undefined && (rt.isLocalAgentRoute?.(provider) === true || isLocalAgentRoute(provider))
  }

  const skillsOf = () => Object.fromEntries(Object.entries(state.capabilities?.items ?? {}).filter(([, item]) => item.kind === 'skill'))
  const learnedOf = bot => (data().learned[bot.id] ?? []).filter(name => skillsOf()[name] !== undefined && (bot.capabilities ?? []).includes(name))
  const teamLearnedCountOf = (skills) => {
    const store = data()
    const names = new Set([...(store.learnedCatalog ?? []), ...Object.values(store.learned ?? {}).flat()])
    const activeBots = Object.values(state.bots)
    const packs = Object.values(state.capabilities?.items ?? {}).filter(item => item?.kind === 'pack')
    let count = 0
    for (const name of names) {
      if (skills[name] === undefined) continue
      const used = activeBots.some(bot => (bot.capabilities ?? []).includes(name) || (bot.packs ?? []).includes(name))
        || packs.some(pack => (pack.items ?? []).includes(name))
      if (used) count += 1
    }
    return count
  }
  const VAULT_SKIPPED = Symbol('learning vault skipped')
  const CARRY_TEXT_MAX = 4_000
  const isPrivateOrArchivedPrivate = (botId) => {
    if (typeof botId !== 'string' || botId === '') return false
    if (rt.isPrivate?.(botId) === true) return true
    return Array.isArray(state.privateArchives) && state.privateArchives.some(entry => entry?.id === botId)
  }
  const isProvenNonPrivateBotId = (botId) => {
    if (typeof botId !== 'string' || botId === '') return false
    if (isPrivateOrArchivedPrivate(botId)) return false
    const liveBot = rt.botOf(botId)
    if (liveBot === undefined) return false
    return liveBot.private !== true && rt.isPrivate?.(botId) !== true
  }
  const isExplicitPrivateDecline = entry => (
    entry?.private === true || isPrivateOrArchivedPrivate(entry?.botId)
  )
  // Private-origin declines stay isolated to their originating Private Bot while it is
  // Private; non-private Bots (and other Private Bots) never receive explicitly-private
  // declines in their prompts, preventing both cross-provider leakage and proposal taint.
  // Legacy declines without explicit `private: true/false` remain visible and fail closed
  // on cross-provider routing via `isDeclinePrivacyRestricted`.
  const canSeeDecline = (botId, entry) => (
    !isExplicitPrivateDecline(entry)
    || (isPrivateOrArchivedPrivate(botId) && entry?.botId === botId)
  )
  const isDeclinePrivacyRestricted = entry => (
    isExplicitPrivateDecline(entry)
    || (entry?.private !== false && !isProvenNonPrivateBotId(entry?.botId))
  )
  // Fail closed on prompt-level cross-provider routing for legacy/deleted-Bot records
  // or proposals whose `botId` is present and not proven non-private, without falsely
  // stamping `private: true` onto newly created Public Bot proposals.
  const isBotOwnedItemPrivacyRestricted = item => (
    item?.private === true
    || isPrivateOrArchivedPrivate(item?.botId)
    || (item?.botId !== undefined && item?.private !== false && !isProvenNonPrivateBotId(item?.botId))
  )
  const agentsQueueKey = (folder, botId, botIsPrivate) => (botIsPrivate ? `private:${botId}:${folder}` : folder)
  const agentsQueueFolder = (key, group) => {
    if (typeof group?.folder === 'string' && group.folder !== '') return group.folder
    const privMatch = /^private:[^:]+:(.+)$/.exec(key)
    return privMatch ? privMatch[1] : key
  }
  const isPrivateAgentsQueue = (key, group) => (
    group?.private === true
    || key.startsWith('private:')
    || isPrivateOrArchivedPrivate(group?.botId)
  )
  const packCarryRecords = (existing, incoming) => {
    const combined = [...existing, ...incoming].filter(item => item && typeof item.text === 'string' && item.text !== '')
    let size = combined.reduce((sum, item) => sum + item.text.length, 0)
    if (size <= CARRY_TEXT_MAX) return combined
    const removed = new Set()
    for (const item of combined) {
      if (size <= CARRY_TEXT_MAX) break
      if (isOwnerRecord(item)) continue
      removed.add(item)
      size -= item.text.length
    }
    for (const item of combined) {
      if (size <= CARRY_TEXT_MAX) break
      if (!isOwnerRecord(item)) continue
      removed.add(item)
      size -= item.text.length
    }
    return combined.filter(item => !removed.has(item))
  }
  const waitingFor = botId => Object.values(data().proposals).filter(entry => entry.botId === botId)
  const pruneOrphanProposals = (store) => {
    if (Object.keys(state.bots ?? {}).length === 0) return false
    let pruned = false
    for (const [id, proposal] of Object.entries(store.proposals ?? {})) {
      if (proposal?.botId !== undefined && rt.botOf(proposal.botId) === undefined) {
        delete store.proposals[id]
        pruned = true
      }
    }
    for (const botId of Object.keys(store.signalCarry ?? {})) {
      if (rt.botOf(botId) === undefined) {
        delete store.signalCarry[botId]
        pruned = true
      }
    }
    for (const [qKey, queue] of Object.entries(store.agentsPending ?? {})) {
      if (isPrivateAgentsQueue(qKey, queue) && rt.botOf(queue?.botId) === undefined) {
        delete store.agentsPending[qKey]
        pruned = true
      }
    }
    return pruned
  }
  const botStillActive = (botId) => rt.botOf(botId) !== undefined

  const canUpdateSkill = (botId, name) => canBotEditCapability({
    isMain: id => rt.isMain?.(id) === true,
    bots: state.bots,
    savedItems: state.capabilities?.items,
  }, name, botId)

  const fitsAuxiliaryWindow = async (bot, system, text, { privacyRestricted = false, crossProviderText } = {}) => {
    const auxRef = splitRef(state.prefs?.auxiliaryModel)
    if (!auxRef?.model) return true
    if (typeof rt.usableWindowFor !== 'function') return true
    const withAux = await rt.usableWindowFor(bot, { includeAuxiliary: true, privacyRestricted, maxOutputTokens: SUMMARY_MAX_TOKENS }).catch(() => undefined)
    if (withAux === undefined) return true
    const ownOnly = await rt.usableWindowFor(bot, { includeAuxiliary: false, maxOutputTokens: SUMMARY_MAX_TOKENS }).catch(() => undefined)
    // Only bypass the auxiliary model when it actually narrows the usable window below
    // the Bot's own window (or below the default when own window is undeclared).
    if (ownOnly !== undefined && withAux >= ownOnly) return true
    const ownProvider = (splitRef(bot?.model) ?? splitRef(bot?.appliedModel))?.provider
    const measuredText = crossProviderText !== undefined && ownProvider !== undefined && ownProvider !== auxRef.provider
      ? crossProviderText
      : text
    const estimatedTokens = estimateTokens(system) + estimateTokens(measuredText)
    return estimatedTokens <= Math.floor(withAux * 0.85)
  }

  const learningShot = async (bot, system, text, tag, options = {}) => {
    options.signal?.throwIfAborted?.()
    if (typeof rt.auxiliaryShot !== 'function') return rt.botShot(bot, system, text, tag, options)
    const fits = await fitsAuxiliaryWindow(bot, system, text, {
      privacyRestricted: options.privacyRestricted === true,
      crossProviderText: options.crossProviderText,
    })
    options.signal?.throwIfAborted?.()
    if (!fits) {
      const { validate: _validate, privacyRestricted: _privacyRestricted, taskLabel: _taskLabel, ...botOpts } = options
      return rt.botShot(bot, system, text, tag, botOpts)
    }
    return rt.auxiliaryShot(bot, system, text, tag, options)
  }

  async function reviewSkill(bot, records, { agentsMd, pendingAgentsEdits = [], queuedAgentsLines = [], instructions, memoryLines = [], signal, privacyRestricted: extraPrivacyRestricted = false, promptPrivacyRestricted = false } = {}) {
    const skills = skillsOf()
    const learned = learnedOf(bot)
    const teamLearnedCount = teamLearnedCountOf(skills)
    const editable = name => canUpdateSkill(bot.id, name)
    // A learned skill this Bot cannot write (another Bot uses it directly or through a
    // pack, or it is no longer this Bot's own) never leaves the learned list: it still
    // belongs to the Bot and counts toward its limit. But it is not an update candidate,
    // because approving its card would throw at write time and stall every later pass
    // (#3294). A skill still inherited through a pack attached to this Bot cannot be
    // cleanly retired via skill-only approval, so keep it out of retireable.
    const lib = state.capabilities?.items ?? {}
    const packInherited = name => [...new Set([...(bot.capabilities ?? []), ...(bot.packs ?? [])])].some(entry => {
      if (entry === name) return false
      const pack = Object.hasOwn(lib, entry) ? lib[entry] : undefined
      return pack?.kind === 'pack' && (pack.items ?? []).includes(name)
    })
    const updatable = learned.filter(editable)
    const retireable = learned.filter(name => !updatable.includes(name) && !packInherited(name))
    const library = Object.values(skills).filter(item => !updatable.includes(item.name)).map(item => ({ name: item.name, description: item.description }))
    const declinedSkills = data().declined.filter(entry => entry.kind !== 'agents' && canSeeDecline(bot.id, entry))
    const skillRequestArgs = {
      bot,
      lines: records.map(item => item.text),
      learned: updatable.map(name => skills[name]),
      retireable: retireable.map(name => skills[name]),
      learnedCount: learned.length,
      teamLearnedCount,
      teamLimit: settings.teamLearnedMax,
      library,
      declined: declinedSkills,
      agentsMd,
      pendingAgentsEdits,
      queuedAgentsLines,
      instructions,
      memoryLines,
      language: writtenIn(ownerBodies(records), rt.uiLanguage?.()),
      limit: settings.learnedMax,
    }
    const text = skillRequest(skillRequestArgs)
    const crossProviderText = instructions !== undefined || Boolean(bot.role)
      ? skillRequest({ ...skillRequestArgs, bot: { ...bot, role: '' }, instructions: undefined })
      : undefined
    // Separate intrinsic source privacy (stamped onto the resulting proposal so
    // private-origin proposals stay private even across toggles or declines) from
    // prompt-level privacy (which also fails closed when team-wide declined entries
    // include Private/unproven records so this shot never crosses providers via
    // auxiliaryModel without permanently tainting Public Bot proposals).
    const sourcePrivate = Boolean(extraPrivacyRestricted)
      || isPrivateOrArchivedPrivate(bot.id)
      || records.some(item => item?.private === true || isPrivateOrArchivedPrivate(item?.botId))
    const privacyRestricted = sourcePrivate
      || Boolean(promptPrivacyRestricted)
      || records.some(isBotOwnedItemPrivacyRestricted)
      || declinedSkills.some(isDeclinePrivacyRestricted)
    const isValidSkillReply = (raw) => {
      const parsed = parseJson(raw)
      if (parsed === undefined) return false
      if (['description', 'content', 'why'].some(key => {
        const value = parsed?.[key]
        return typeof value === 'string' && (rt.redactSecrets?.(value) ?? value) !== value
      })) {
        return true
      }
      const problem = skillProblem(parsed, { skills, learned, editable, packInherited, limit: settings.learnedMax, teamLearnedCount, teamLimit: settings.teamLearnedMax })
      return problem === undefined || problem === 'it looks like it holds a secret'
    }
    const reply = await learningShot(
      bot,
      skillSystem(),
      text,
      { sessionId: rt.chatOf(bot.id), kind: 'memory', cacheKey: `mem-learn-skill:${bot.id}` },
      {
        signal,
        validate: isValidSkillReply,
        privacyRestricted,
        taskLabel: 'learning review',
        ...(crossProviderText !== undefined ? { crossProviderText } : {}),
      },
    )
    const proposal = parseJson(reply)
    if (['description', 'content', 'why'].some(key => {
      const value = proposal?.[key]
      return typeof value === 'string' && rt.redactSecrets(value) !== value
    })) {
      rt.warn('ds-bot: the skill review of %s proposed content containing a saved secret', bot.name)
      return undefined
    }
    const problem = skillProblem(proposal, { skills, learned, editable, packInherited, limit: settings.learnedMax, teamLearnedCount, teamLimit: settings.teamLearnedMax })
    if (problem !== undefined) {
      rt.warn('ds-bot: the skill review of %s proposed nothing usable: %s', bot.name, problem)
      return undefined
    }
    if (proposal.action === 'none') return undefined
    const name = proposal.name.trim()
    const previous = proposal.action === 'update' || proposal.action === 'retire' ? skills[name] : undefined
    return {
      id: randomUUID(),
      kind: 'skill',
      action: proposal.action,
      botId: bot.id,
      ...(sourcePrivate ? { private: true } : {}),
      at: Date.now(),
      name,
      description: proposal.action === 'retire' ? (previous?.description ?? '') : proposal.description.trim(),
      content: proposal.action === 'retire' ? '' : proposal.content.trim(),
      why: typeof proposal.why === 'string' ? clip(proposal.why.trim(), 300) : '',
      ...(previous ? {
        previous: { description: previous.description, content: previous.content },
        base: hashOf(`${previous.description}\n${previous.content}`),
        baseCreatedAt: previous.createdAt ?? null,
        baseUpdatedAt: previous.updatedAt ?? null,
      } : {}),
    }
  }

  async function reviewAgents(bot, folder, current, records, { signal, trimOnly = false, hygiene, instructions = [], privacyRestricted: queuePrivacyRestricted = false } = {}) {
    await rt.loadSecrets?.()
    if (rt.groupVaultUnavailable?.() === true) return VAULT_SKIPPED
    if (typeof current === 'string' && current !== '' && scrubReference(current) !== current) {
      rt.warn('ds-bot: skipped AGENTS.md review of %s because the file contains a saved or detected secret', folder)
      return undefined
    }
    const language = records.length > 0 ? writtenIn(ownerBodies(records), rt.uiLanguage?.()) : rt.uiLanguage?.()
    const enforceTrim = trimOnly || (current !== undefined && current.length >= settings.agentsTrimThreshold)
    const declinedAgents = data().declined.filter(entry => entry.kind === 'agents' && entry.folder === folder && canSeeDecline(bot.id, entry))
    const agentsRequestArgs = { folder, current, lines: records.map(item => item.text), declined: declinedAgents, language, trimOnly: enforceTrim, trimThreshold: settings.agentsTrimThreshold, staleDays: settings.agentsHygieneStaleDays, hygiene, instructions }
    const request = agentsRequest(agentsRequestArgs)
    const crossProviderText = Array.isArray(instructions) && instructions.length > 0
      ? agentsRequest({ ...agentsRequestArgs, instructions: [] })
      : undefined
    const sourcePrivate = queuePrivacyRestricted === true
      || isPrivateOrArchivedPrivate(bot.id)
      || records.some(item => item?.private === true || isPrivateOrArchivedPrivate(item?.botId))
    const privacyRestricted = sourcePrivate
      || records.some(isBotOwnedItemPrivacyRestricted)
      || declinedAgents.some(isDeclinePrivacyRestricted)
    const isValidAgentsReply = (raw) => {
      const parsed = agentsAnswer(raw, current)
      if (parsed === undefined || parsed === null || typeof parsed !== 'object') return false
      if (parsed.action === 'none') return true
      if (Array.isArray(parsed.edits) && parsed.edits.some(edit => [edit?.text, edit?.why].some(value => typeof value === 'string' && (rt.redactSecrets?.(value) ?? value) !== value))) {
        return true
      }
      const problem = agentsProblem(parsed, current, { trimOnly: enforceTrim, trimThreshold: settings.agentsTrimThreshold })
      return problem === undefined || problem === 'it looks like it holds a secret'
    }
    const reply = await learningShot(
      bot,
      agentsSystem({ trimOnly: enforceTrim, hygiene: hygiene !== undefined }),
      request,
      { sessionId: rt.chatOf(bot.id), kind: 'memory', cacheKey: `mem-learn-agents:${bot.id}` },
      {
        signal,
        validate: isValidAgentsReply,
        privacyRestricted,
        taskLabel: 'learning review',
        ...(crossProviderText !== undefined ? { crossProviderText } : {}),
      },
    )
    const answer = agentsAnswer(reply, current)
    if (answer === undefined || answer === null || typeof answer !== 'object') throw new Error('the answer is not a JSON object')
    if (Array.isArray(answer.edits) && answer.edits.some(edit => [edit?.text, edit?.why].some(value => typeof value === 'string' && rt.redactSecrets(value) !== value))) {
      rt.warn('ds-bot: the AGENTS.md review of %s proposed content containing a saved secret', bot.name)
      return undefined
    }
    const problem = agentsProblem(answer, current, { trimOnly: enforceTrim, trimThreshold: settings.agentsTrimThreshold })
    if (problem !== undefined) {
      if (answer?.action !== 'none') rt.warn('ds-bot: the AGENTS.md review of %s proposed nothing usable: %s', bot.name, problem)
      return undefined
    }
    if (answer.action === 'none') return undefined
    const content = applyEdits(current, answer.edits)
    return {
      id: randomUUID(),
      kind: 'agents',
      botId: bot.id,
      ...(sourcePrivate ? { private: true } : {}),
      at: Date.now(),
      folder,
      path: join(folder, 'AGENTS.md'),
      base: hashOf(current ?? ''),
      exists: current !== undefined,
      edits: answer.edits.map(edit => ({ ...edit, text: textOf(edit.text), old: textOf(edit.old), why: textOf(edit.why) })),
      content,
    }
  }

  const scrubReference = (text) => {
    if (typeof text !== 'string' || text === '') return ''
    return redactSecretsForLog(rt.redactSecrets?.(text) ?? text)
  }
  async function ownRedactedInstructions(bot, maxChars = settings.skillInstructionsContextMax) {
    if (!bot || typeof bot.instructions !== 'string' || bot.instructions.trim() === '') return undefined
    await rt.loadSecrets?.()
    if (rt.groupVaultUnavailable?.() === true) return undefined
    const scrubbed = scrubReference(bot.instructions.trim()).trim()
    return scrubbed === '' ? undefined : clip(scrubbed, maxChars)
  }
  const exists = async path => {
    try { await access(path); return true } catch { return false }
  }
  async function agentsFileStatus(folder, botId) {
    // Allow up to 4 UTF-8 bytes per character when reading so CJK AGENTS.md files
    // within the character limit (e.g. ~11k chars = ~33 KB) are not prematurely
    // rejected as oversized before compaction mode can run.
    const byteBudget = Math.max(settings.agentsFileMax * 4, 65_536)
    const res = await readAgentsFileStatus(folder, { maxReadBytes: byteBudget, maxFileBytes: Math.max(byteBudget, 1_048_576), rt, botId })
    // Reject symlinks for writable AGENTS.md proposals so approving an edit can never
    // replace an in-repo symlink (e.g. AGENTS.md -> CLAUDE.md) with a diverged plain file.
    if (res.status === 'ok' && res.realTarget !== join(res.realFolder, 'AGENTS.md')) {
      return { status: 'blocked' }
    }
    if (res.status === 'ok' && res.text.length > settings.agentsFileMax) {
      return { status: 'oversized', size: res.size }
    }
    return res
  }

  async function agentsChainPreview(startFolder, botId) {
    await rt.loadSecrets?.()
    if (rt.groupVaultUnavailable?.() === true) return undefined
    const realStart = await rt.real(startFolder).catch(() => undefined)
    if (typeof realStart !== 'string' || realStart === '') return undefined
    const chain = [realStart]
    let current = realStart
    let foundGitRoot = await exists(join(realStart, '.git'))
    for (let depth = 0; !foundGitRoot && depth < 32; depth += 1) {
      const parent = dirname(current)
      if (parent === current) break
      if (!await canAccessProjectFolder(parent, botId)) break
      chain.push(parent)
      if (await exists(join(parent, '.git'))) {
        foundGitRoot = true
        break
      }
      current = parent
    }
    const ordered = foundGitRoot ? chain.reverse() : [realStart]
    const loaded = []
    const folders = []
    const seen = new Set()
    for (const dir of ordered) {
      const realDir = await rt.real(dir).catch(() => dir)
      if (seen.has(realDir) || !await canAccessProjectFolder(realDir, botId)) continue
      seen.add(realDir)
      folders.push(realDir)
      const raw = await readAgentsFileBounded(realDir, { scrub: scrubReference, rt, botId })
      if (raw !== undefined && raw.trim() !== '') {
        loaded.push({ folder: realDir, text: raw.trim() })
      }
    }
    if (loaded.length === 0) return folders.length > 0 ? { text: undefined, folders } : undefined
    // Match DSH instruction rendering priority (suffix-first / leaf-first):
    // allocate the character budget from the most-specific leaf upward so a large
    // root AGENTS.md never crowds out closer subdirectory rules.
    const budget = settings.skillAgentsContextMax
    const markerReserve = loaded.length > 1 ? 80 : 0
    const keptReversed = []
    let remaining = Math.max(0, budget - markerReserve)
    let omittedBroader = 0
    for (let idx = loaded.length - 1; idx >= 0; idx -= 1) {
      const entry = loaded[idx]
      const sepCost = keptReversed.length > 0 ? 2 : 0
      if (remaining <= sepCost) {
        omittedBroader += 1
        continue
      }
      const available = remaining - sepCost
      if (entry.text.length <= available) {
        keptReversed.push(entry.text)
        remaining -= entry.text.length + sepCost
      } else if (keptReversed.length === 0 || available >= 600) {
        const clipped = clipAgentsMarkdown(entry.text, available)
        if (clipped !== '') {
          keptReversed.push(clipped)
          remaining = Math.max(0, available - clipped.length)
        } else {
          omittedBroader += 1
        }
      } else {
        omittedBroader += 1
      }
    }
    const kept = keptReversed.reverse()
    if (omittedBroader > 0) {
      kept.unshift(`[${omittedBroader} broader ancestor AGENTS.md file(s) omitted for budget]`)
    }
    return { text: kept.join('\n\n'), folders }
  }

  async function ownAgentsInstructions(bot) {
    const redacted = await ownRedactedInstructions(bot, 400)
    if (redacted === undefined) return []
    return [`${bot.name}${bot.role ? ` (${bot.role})` : ''}: ${redacted}`]
  }

  function queueAgentsWork(folder, bot, records) {
    if (records.length === 0) return
    const botIsPrivate = rt.isPrivate?.(bot.id) === true
    const queueKey = agentsQueueKey(folder, bot.id, botIsPrivate)
    if (!botIsPrivate) {
      // Never inherit a deleted/archived private Bot's legacy unpartitioned queue into a public Bot.
      const legacy = data().agentsPending[queueKey]
      if (legacy !== undefined && isPrivateAgentsQueue(queueKey, legacy)) {
        delete data().agentsPending[queueKey]
      }
    }
    const queue = data().agentsPending[queueKey] ??= { folder, botId: bot.id, ...(botIsPrivate ? { private: true } : {}), records: [] }
    queue.folder = folder
    if (botIsPrivate) queue.private = true
    queue.records ??= []
    if (!botIsPrivate) {
      queue.records = queue.records.filter(item => item.private !== true && !isPrivateOrArchivedPrivate(item.botId))
      if (rt.botOf(queue.botId) === undefined || isPrivateOrArchivedPrivate(queue.botId)) queue.botId = bot.id
    }
    let order = queue.records.reduce((max, item) => Math.max(max, item.order ?? 0), -1) + 1
    for (const item of records) {
      queue.records.push({
        botId: bot.id,
        ...(botIsPrivate || item.private === true ? { private: true } : {}),
        text: item.text,
        owner: item.owner === true,
        time: item.time,
        order: order++,
      })
    }
    const max = settings.textMax + settings.userTextMax
    let size = queue.records.reduce((sum, item) => sum + item.text.length, 0)
    const removed = new Set()
    const oldest = [...queue.records].sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || a.order - b.order)
    for (const item of oldest) {
      if (size <= max) break
      if (isOwnerRecord(item)) continue
      removed.add(item)
      size -= item.text.length
    }
    for (const item of oldest) {
      if (size <= max) break
      if (!isOwnerRecord(item)) continue
      removed.add(item)
      size -= item.text.length
    }
    if (removed.size > 0) queue.records = queue.records.filter(item => !removed.has(item))
    if (queue.records.length === 0) delete data().agentsPending[queueKey]
  }

  async function privateWorkRoot(botId) {
    if (rt.isPrivate?.(botId) !== true) return undefined
    const raw = rt.botOf(botId)?.workDir
    if (typeof raw !== 'string' || raw === '') return null
    try { return await rt.real(raw) } catch { return null }
  }

  async function canAccessProjectFolder(folder, botId) {
    if (typeof folder !== 'string' || folder === '') return false
    try {
      const realFolder = await rt.real(folder)
      await rt.workFolder(realFolder)
      if (typeof rt.inData === 'function' && await rt.inData(realFolder)) return false
      if (botId !== undefined && typeof rt.isPrivatePathBlocked === 'function' && await rt.isPrivatePathBlocked(realFolder, botId)) {
        return false
      }
      return true
    } catch {
      return false
    }
  }

  async function resolveProjectFolder(sessionId, botId) {
    const reported = rt.readSessionFolder !== undefined
      ? await rt.readSessionFolder(sessionId)
      : rt.sessionFolder((await rt.resolveAgent(sessionId)).session)
    if (!reported) return undefined
    const startFolder = await rt.real(reported)
    if (!await canAccessProjectFolder(startFolder, botId)) return undefined
    const privRoot = await privateWorkRoot(botId)
    // Private Bots may only queue AGENTS.md work inside their own private workDir;
    // never walk upward into an enclosing shared Git root owned by other Bots.
    if (privRoot === null) return undefined
    if (privRoot !== undefined && !within(startFolder, privRoot)) return undefined
    if (await exists(join(startFolder, '.git')) || await exists(join(startFolder, 'AGENTS.md'))) {
      return startFolder
    }
    // Match DSH project-root discovery: when a session runs inside a Git subdirectory,
    // walk upward to the enclosing `.git` root (authorizing each ancestor along the way).
    let current = dirname(startFolder)
    const ancestors = []
    let gitRoot
    for (let depth = 0; depth < 32 && current !== startFolder; depth += 1) {
      if (privRoot !== undefined && !within(current, privRoot)) break
      if (!await canAccessProjectFolder(current, botId)) return undefined
      ancestors.push(current)
      if (await exists(join(current, '.git'))) {
        gitRoot = current
        break
      }
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
    if (gitRoot === undefined) return undefined
    for (const dir of ancestors) {
      if (await exists(join(dir, 'AGENTS.md'))) return dir
    }
    return gitRoot
  }

  const hygieneFolderAliases = new Map()
  const hygieneSkippedFolders = new Set()
  const hygieneBlockedBotFolders = new Map()
  const hygieneWorkDirOf = (bot) => {
    if (typeof bot?.workDir === 'string' && bot.workDir !== '') return bot.workDir
    if (bot?.private === true) return undefined
    const team = rt.teamFolder?.()
    return typeof team === 'string' && team !== '' ? team : undefined
  }
  const markHygieneChecked = (store, botWorkDir, resolvedFolder, now) => {
    store.hygieneLastRun[resolvedFolder] = now
    if (typeof botWorkDir === 'string' && botWorkDir !== '' && botWorkDir !== resolvedFolder) {
      store.hygieneLastRun[botWorkDir] = now
      hygieneFolderAliases.set(botWorkDir, resolvedFolder)
    }
  }
  const hasDueHygiene = (store, now) => {
    if (config.agentsMd === false || !(settings.agentsHygieneIntervalMs > 0) || rt.groupVaultUnavailable?.() === true) return false
    const lastByFolder = store.hygieneLastRun ?? {}
    const checked = new Set()
    for (const bot of Object.values(state.bots)) {
      const raw = hygieneWorkDirOf(bot)
      if (raw === undefined) continue
      if (waitingFor(bot.id).length > 0) continue
      if ((hygieneBlockedBotFolders.get(`${bot.id}\0${raw}`) ?? 0) > now) continue
      if (checked.has(raw) || hygieneSkippedFolders.has(raw)) continue
      checked.add(raw)
      const lastRaw = lastByFolder[raw]
      if (lastRaw !== undefined && now - lastRaw < settings.agentsHygieneIntervalMs) continue
      const alias = hygieneFolderAliases.get(raw)
      if (alias !== undefined && now - (lastByFolder[alias] ?? 0) < settings.agentsHygieneIntervalMs) continue
      if (Object.values(store.proposals).some(entry => entry.kind === 'agents' && (entry.folder === raw || entry.folder === alias))) continue
      return true
    }
    return false
  }

  // One pass over every Bot with a long turn since the last one. A Bot with a
  // proposal still waiting is skipped: its chat is read again in the next pass.
  let running
  let failedRunUntil = 0
  let passController = new AbortController()
  let generation = 0
  async function run() {
    if (!enabled() || stopped || stuck !== undefined) return 0
    if (running) return running
    const passGen = generation
    const signal = passController.signal
    const active = () => !stopped && enabled() && passGen === generation && !signal.aborted
    running = (async () => {
      const store = data()
      if (!active() || stuck !== undefined) return 0
      await rt.loadSecrets?.()
      if (stopped) return 0
      if (!active() || rt.groupVaultUnavailable?.() === true) return 0
      const beforeSnapshot = JSON.stringify(store)
      pruneOrphanProposals(store)
      let made = 0
      let succeeded = 0
      let failed = 0
      let blockedByApproval = false
      // Phase 1: Ingest pending Bot turns, apply zero-token signal gate, resolve
      // project folders, and queue project work for AGENTS.md BEFORE skill review.
      const skillCandidates = []
      const finishPendingBot = (botId, read, notedAtStart, { clearCarry = false } = {}) => {
        for (const entry of read) if (entry.through !== undefined) store.cursors[entry.sessionId] = entry.through
        const remaining = (store.pending[botId] ?? []).filter(sessionId =>
          !notedAtStart.has(sessionId) || noted.get(sessionId) !== notedAtStart.get(sessionId))
        if (remaining.length === 0) delete store.pending[botId]
        else store.pending[botId] = remaining
        if (clearCarry) delete store.signalCarry[botId]
      }
      for (const [botId, pendingSessions] of Object.entries(store.pending)) {
        if (!active()) break
        const bot = rt.botOf(botId)
        if (bot === undefined) {
          delete store.pending[botId]
          continue
        }
        if (waitingFor(botId).length > 0) {
          blockedByApproval = true
          continue
        }
        const sessions = [...pendingSessions]
        const notedAtStart = new Map(sessions.map(sessionId => [sessionId, noted.get(sessionId)]))
        try {
          const read = []
          for (const sessionId of sessions) read.push({ sessionId, ...await linesSince(sessionId, signal) })
          if (stopped) return made
          if (!active()) break
          const records = read.flatMap(entry => entry.work)
          const ownerSpoke = hasOwnerRecord(records)
          const carryNow = Date.now()
          const carryEntry = store.signalCarry[botId]
          const carryWindowMs = Math.max(settings.agentsHygieneIntervalMs || 0, 7 * 24 * 60 * 60_000)
          const priorValid = carryEntry && typeof carryEntry.at === 'number' && carryNow - carryEntry.at < carryWindowMs
          const priorSubstantive = priorValid ? (Number(carryEntry.count) || 0) : 0
          const priorCarryRecords = priorValid && Array.isArray(carryEntry.records)
            ? carryEntry.records.filter(item => item && typeof item.text === 'string' && item.text !== '')
            : []
          const signalPassed = settings.requireSignal === false || hasLearningSignal(records, { priorSubstantive })
          if (!ownerSpoke || !signalPassed) {
            if (ownerSpoke && settings.requireSignal !== false) {
              const added = countSubstantiveOwnerTurns(records)
              if (added > 0) {
                const botIsPrivate = rt.isPrivate?.(botId) === true
                const taggedIncoming = read.flatMap(entry => (entry.work ?? []).map(item => ({
                  text: item.text,
                  owner: item.owner === true,
                  ...(botIsPrivate ? { private: true } : {}),
                  time: item.time,
                  seq: item.seq,
                  sessionId: entry.sessionId,
                })))
                store.signalCarry[botId] = {
                  count: Math.min(2, priorSubstantive + added),
                  at: carryNow,
                  records: packCarryRecords(priorCarryRecords, taggedIncoming),
                }
              }
            }
            finishPendingBot(botId, read, notedAtStart)
            continue
          }
          const skipSkill = isLocalAgentBot(bot)
          // Best-effort project folder lookup shared by AGENTS.md queuing and skill
          // deduplication; a folder lookup failure must never block skill review.
          const resolvedFolders = new Map()
          const sessionIdsToResolve = new Set([
            ...read.map(entry => entry.sessionId),
            ...priorCarryRecords.map(item => item.sessionId).filter(id => typeof id === 'string' && id !== ''),
          ])
          if (!skipSkill || config.agentsMd !== false) {
            for (const sessionId of sessionIdsToResolve) {
              try {
                const folder = await resolveProjectFolder(sessionId, bot.id)
                if (folder !== undefined) resolvedFolders.set(sessionId, folder)
              } catch (error) {
                if (config.agentsMd !== false) {
                  rt.warn('ds-bot: the AGENTS.md folder lookup for %s failed: %s', sessionId, error?.message ?? error)
                }
              }
            }
          }
          if (stopped) return made
          if (!active()) break
          if (config.agentsMd !== false) {
            const carryByFolder = new Map()
            for (const item of priorCarryRecords) {
              const folder = resolvedFolders.get(item.sessionId)
              if (folder === undefined) continue
              const aCur = store.agentsCursors[item.sessionId]
              if (aCur !== undefined && item.seq !== undefined && item.seq <= aCur) continue
              const list = carryByFolder.get(folder) ?? []
              list.push(item)
              carryByFolder.set(folder, list)
            }
            const advanceCarryAgentsCursors = (items) => {
              for (const item of items) {
                if (item.sessionId && item.seq !== undefined) {
                  const prev = store.agentsCursors[item.sessionId]
                  if (prev === undefined || item.seq > prev) store.agentsCursors[item.sessionId] = item.seq
                }
              }
            }
            const queuedCarryFolders = new Set()
            for (const entry of read) {
              const folder = resolvedFolders.get(entry.sessionId)
              if (folder === undefined) continue
              const aCur = store.agentsCursors[entry.sessionId]
              const sCur = store.cursors[entry.sessionId]
              const prevCursor = aCur === undefined ? sCur : (sCur === undefined ? aCur : Math.max(aCur, sCur))
              const freshWork = prevCursor === undefined
                ? (entry.work ?? [])
                : (entry.work ?? []).filter(item => item.seq === undefined || item.seq > prevCursor)
              const carryPrefix = queuedCarryFolders.has(folder) ? [] : (carryByFolder.get(folder) ?? [])
              const toQueue = [...carryPrefix, ...freshWork]
              if (hasOwnerRecord(toQueue)) {
                queueAgentsWork(folder, bot, toQueue)
                if (carryPrefix.length > 0) {
                  queuedCarryFolders.add(folder)
                  advanceCarryAgentsCursors(carryPrefix)
                }
              }
              if (entry.through !== undefined) store.agentsCursors[entry.sessionId] = entry.through
            }
            for (const [folder, carryItems] of carryByFolder) {
              if (queuedCarryFolders.has(folder)) continue
              if (hasOwnerRecord(carryItems)) {
                queueAgentsWork(folder, bot, carryItems)
                advanceCarryAgentsCursors(carryItems)
              }
            }
          }
          const combinedRecords = priorCarryRecords.length > 0 ? [...priorCarryRecords, ...records] : records
          if (skipSkill) {
            finishPendingBot(botId, read, notedAtStart, { clearCarry: true })
          } else {
            skillCandidates.push({ bot, botId, read, records: combinedRecords, resolvedFolders, notedAtStart })
          }
        } catch (error) {
          if (!active()) break
          failed += 1
          rt.warn('ds-bot: the learning review of %s failed: %s', bot.name, error?.message ?? error)
          continue
        }
      }

      // Phase 2: Review project AGENTS.md FIRST so project-wide rules land in the
      // single source of truth before per-Bot skill review runs.
      if (config.agentsMd !== false && active()) {
        await rt.loadSecrets?.()
        if (stopped) return made
        if (active() && rt.groupVaultUnavailable?.() !== true) {
          for (const [queueKey, group] of Object.entries(store.agentsPending)) {
            if (!active()) break
            const folder = agentsQueueFolder(queueKey, group)
            const queueIsPrivate = isPrivateAgentsQueue(queueKey, group)
            let bot = rt.botOf(group.botId)
            if (queueIsPrivate) {
              // Never hand a private Bot's queued transcript to another Bot after deletion.
              if (bot === undefined) {
                delete store.agentsPending[queueKey]
                continue
              }
            } else if (bot === undefined || isPrivateOrArchivedPrivate(bot.id)) {
              const contributor = (group.records ?? []).find(item => {
                const b = rt.botOf(item.botId)
                return b !== undefined && item.private !== true && !isPrivateOrArchivedPrivate(b.id)
              })
              if (contributor === undefined) {
                delete store.agentsPending[queueKey]
                continue
              }
              group.botId = contributor.botId
              bot = rt.botOf(group.botId)
            }
            if (Object.values(store.proposals).some(entry => entry.kind === 'agents' && entry.folder === folder)) {
              blockedByApproval = true
              continue
            }
            try {
              const reviewRecords = [...(group.records ?? [])]
              const reviewedOrders = reviewRecords.map(item => item.order)
              // Re-verify a private Bot's current workDir boundary before consuming a
              // previously queued folder (e.g. if the Bot turned private or moved workDir).
              if (rt.isPrivate?.(bot.id) === true) {
                const privRoot = await privateWorkRoot(bot.id)
                const realFolder = await rt.real(folder).catch(() => undefined)
                if (privRoot === null || realFolder === undefined || (privRoot !== undefined && !within(realFolder, privRoot))) {
                  delete store.agentsPending[queueKey]
                  continue
                }
              }
              // Never dispatch a private (or archived-private) Bot's transcript under another Bot's route.
              const scopedRecords = reviewRecords.filter(item =>
                item.botId === bot.id
                || (item.private !== true && !isPrivateOrArchivedPrivate(item.botId)),
              )
              const fileState = await agentsFileStatus(folder, bot.id)
              if (stopped) return made
              if (!active()) break
              if (fileState.status === 'oversized') {
                blockedByApproval = true
                continue
              }
              if (fileState.status === 'blocked') {
                delete store.agentsPending[queueKey]
                continue
              }
              const current = fileState.status === 'ok' ? fileState.text : undefined
              const selected = []
              let used = 0
              let userUsed = 0
              let overBudget = false
              for (const item of scopedRecords.sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || a.order - b.order)) {
                if (!overBudget && used + item.text.length <= settings.textMax) {
                  selected.push(item)
                  used += item.text.length
                  continue
                }
                overBudget = true
                if (isOwnerRecord(item) && userUsed + item.text.length <= settings.userTextMax) {
                  selected.push(item)
                  userUsed += item.text.length
                }
              }
              if (!hasOwnerRecord(selected)) {
                const queue = store.agentsPending[queueKey]
                if (queue) {
                  queue.records = withoutReviewedAgentsRecords(queue.records ?? [], reviewedOrders)
                  if (queue.records.length === 0) delete store.agentsPending[queueKey]
                }
                continue
              }
              const instructions = await ownAgentsInstructions(bot)
              if (stopped) return made
              if (!active()) break
              const proposal = await reviewAgents(bot, folder, current, selected, {
                signal,
                instructions,
                privacyRestricted: queueIsPrivate || selected.some(item => item.private === true || isPrivateOrArchivedPrivate(item.botId)),
              })
              if (stopped) return made
              if (!active()) break
              if (proposal === VAULT_SKIPPED) break
              succeeded += 1
              if (proposal !== undefined && botStillActive(bot.id)) {
                store.proposals[proposal.id] = proposal
                rt.inboxChanged?.()
                made += 1
              }
              const queue = store.agentsPending[queueKey]
              if (queue) {
                queue.records = withoutReviewedAgentsRecords(queue.records ?? [], reviewedOrders)
                if (queue.records.length === 0) delete store.agentsPending[queueKey]
              }
            } catch (error) {
              if (!active()) break
              failed += 1
              rt.warn('ds-bot: the AGENTS.md review of %s failed: %s', folder, error?.message ?? error)
            }
          }
        }
      }

      // Phase 3: Review skills SECOND, seeing full AGENTS.md, any open/just-proposed
      // AGENTS.md edits (and queued work waiting on an open card) across authorized
      // root-to-leaf project folders, Bot instructions, and saved memory.
      for (const candidate of skillCandidates) {
        if (!active()) break
        await rt.loadSecrets?.()
        if (stopped) return made
        if (!active() || rt.groupVaultUnavailable?.() === true) break
        const { botId, read, records, resolvedFolders, notedAtStart } = candidate
        const bot = rt.botOf(botId)
        if (bot === undefined) {
          delete store.pending[botId]
          continue
        }
        // If Phase 2 already emitted an AGENTS.md proposal on this Bot, avoid double-proposing
        // a skill from the same turn; advance the cursor cleanly.
        if (waitingFor(botId).length > 0) {
          finishPendingBot(botId, read, notedAtStart, { clearCarry: true })
          continue
        }
        try {
          const memoryLines = typeof rt.learningMemoryLines === 'function'
            ? await rt.learningMemoryLines(bot.id, settings.skillMemoryContextMax).catch(() => [])
            : []
          if (stopped) return made
          if (!active()) break
          const instructions = await ownRedactedInstructions(bot)
          if (stopped) return made
          if (!active()) break
          // Gather project context LAST (after async memory/instruction reads) — walking the
          // full authorized root-to-leaf AGENTS.md chain like DSH — and re-verify folder privacy
          // right before dispatching to the model so tightening privacy mid-flight cannot leak.
          let agentsMd
          const agentsMdFolders = []
          const candidateFolders = []
          for (const folder of new Set(resolvedFolders.values())) {
            if (!await canAccessProjectFolder(folder, bot.id)) continue
            candidateFolders.push(folder)
            const chain = await agentsChainPreview(folder, bot.id)
            if (chain !== undefined) {
              if (agentsMd === undefined && chain.text !== undefined) agentsMd = chain.text
              for (const chainFolder of chain.folders) agentsMdFolders.push(chainFolder)
            }
          }
          if (stopped) return made
          if (!active()) break
          const authorizedFolders = new Set()
          for (const folder of candidateFolders) {
            if (await canAccessProjectFolder(folder, bot.id)) authorizedFolders.add(folder)
          }
          if (agentsMdFolders.length > 0) {
            let chainOk = true
            for (const folder of new Set(agentsMdFolders)) {
              if (await canAccessProjectFolder(folder, bot.id)) authorizedFolders.add(folder)
              else chainOk = false
            }
            if (!chainOk) agentsMd = undefined
          }
          if (stopped) return made
          if (!active()) break
          await rt.loadSecrets?.()
          if (stopped) return made
          if (!active() || rt.groupVaultUnavailable?.() === true) break
          const pendingAgentsProposals = Object.values(store.proposals)
            .filter(entry => entry.kind === 'agents'
              && authorizedFolders.has(entry.folder)
              && (entry.botId === bot.id || (entry.private !== true && !isPrivateOrArchivedPrivate(entry.botId))))
          const pendingAgentsEdits = pendingAgentsProposals
            .flatMap(entry => (entry.edits ?? []).map(edit => ({
              ...edit,
              text: scrubReference(edit.text ?? ''),
              old: scrubReference(edit.old ?? ''),
            })))
          const queuedAgentsItems = Object.entries(store.agentsPending)
            .filter(([qKey, q]) => {
              const qFolder = agentsQueueFolder(qKey, q)
              if (!authorizedFolders.has(qFolder)) return false
              return !isPrivateAgentsQueue(qKey, q) || q?.botId === bot.id
            })
            .flatMap(([qKey, q]) => {
              const fromPrivateQueue = isPrivateAgentsQueue(qKey, q)
              return (q?.records ?? [])
                .filter(item =>
                  isOwnerRecord(item)
                  && (item.botId === bot.id || (item.private !== true && !isPrivateOrArchivedPrivate(item.botId))),
                )
                .map(item => ({
                  text: scrubReference(item.text).trim(),
                  private: fromPrivateQueue || item.private === true || isPrivateOrArchivedPrivate(item.botId),
                  promptPrivate: fromPrivateQueue || isBotOwnedItemPrivacyRestricted(item),
                }))
            })
            .filter(item => Boolean(item.text))
            .slice(-12)
          const queuedAgentsLines = queuedAgentsItems.map(item => item.text)
          const queuedSourcePrivate = pendingAgentsProposals.some(entry => entry?.private === true || isPrivateOrArchivedPrivate(entry?.botId))
            || queuedAgentsItems.some(item => item.private)
          const queuedPromptPrivate = queuedSourcePrivate
            || pendingAgentsProposals.some(isBotOwnedItemPrivacyRestricted)
            || queuedAgentsItems.some(item => item.promptPrivate)
          const proposal = await reviewSkill(bot, records, {
            agentsMd,
            pendingAgentsEdits,
            queuedAgentsLines,
            instructions,
            memoryLines,
            signal,
            privacyRestricted: queuedSourcePrivate,
            promptPrivacyRestricted: queuedPromptPrivate,
          })
          if (stopped) return made
          if (!active()) break
          if (!botStillActive(bot.id)) continue
          succeeded += 1
          if (proposal !== undefined) {
            store.proposals[proposal.id] = proposal
            rt.inboxChanged?.()
            made += 1
          }
          finishPendingBot(botId, read, notedAtStart, { clearCarry: true })
        } catch (error) {
          if (!active()) break
          failed += 1
          rt.warn('ds-bot: the learning review of %s failed: %s', bot.name, error?.message ?? error)
        }
      }

      // Phase 4: Periodic subtraction-only AGENTS.md hygiene pass (at most 1 overdue folder per pass).
      if (config.agentsMd !== false && active() && settings.agentsHygieneIntervalMs > 0 && rt.groupVaultUnavailable?.() !== true) {
        const now = Date.now()
        const checkedFolders = new Set()
        for (const bot of Object.values(state.bots)) {
          if (!active()) break
          const rawDir = hygieneWorkDirOf(bot)
          if (rawDir === undefined) continue
          if (waitingFor(bot.id).length > 0) continue
          let folder
          try {
            folder = await rt.real(rawDir)
            await rt.workFolder(folder)
            if (typeof rt.inData === 'function' && await rt.inData(folder)) {
              hygieneSkippedFolders.add(rawDir)
              continue
            }
          } catch {
            hygieneSkippedFolders.add(rawDir)
            continue
          }
          if (typeof rt.isPrivatePathBlocked === 'function' && await rt.isPrivatePathBlocked(folder, bot.id)) {
            const cooldown = Math.max(settings.retryMs, settings.intervalMs)
            hygieneBlockedBotFolders.set(`${bot.id}\0${rawDir}`, now + cooldown)
            continue
          }
          if (checkedFolders.has(folder)) {
            if (store.hygieneLastRun[folder] !== undefined) markHygieneChecked(store, rawDir, folder, store.hygieneLastRun[folder])
            else if (rawDir !== folder) hygieneFolderAliases.set(rawDir, folder)
            continue
          }
          checkedFolders.add(folder)
          if (Object.values(store.proposals).some(entry => entry.kind === 'agents' && entry.folder === folder)) {
            if (rawDir !== folder) hygieneFolderAliases.set(rawDir, folder)
            continue
          }
          const lastHygiene = Math.max(store.hygieneLastRun[folder] ?? 0, store.hygieneLastRun[rawDir] ?? 0)
          if (now - lastHygiene < settings.agentsHygieneIntervalMs) {
            markHygieneChecked(store, rawDir, folder, lastHygiene)
            continue
          }
          try {
            const fileState = await agentsFileStatus(folder, bot.id)
            if (stopped) return made
            if (!active()) break
            if (fileState.status !== 'ok' || fileState.text.trim() === '') {
              markHygieneChecked(store, rawDir, folder, now)
              continue
            }
            const current = fileState.text
            await rt.loadSecrets?.()
            if (stopped) return made
            if (!active()) break
            if (rt.groupVaultUnavailable?.() === true) break
            if (scrubReference(current) !== current) {
              rt.warn('ds-bot: skipped AGENTS.md hygiene audit of %s because the file contains a saved or detected secret', folder)
              markHygieneChecked(store, rawDir, folder, now)
              continue
            }
            const hygiene = await scanAgentsHygiene(folder, current, {
              nowMs: now,
              trimThreshold: settings.agentsTrimThreshold,
              staleDays: settings.agentsHygieneStaleDays,
            })
            if (stopped) return made
            if (!active()) break
            if (!hygiene.needed) {
              markHygieneChecked(store, rawDir, folder, now)
              continue
            }
            const instructions = await ownAgentsInstructions(bot)
            if (stopped) return made
            if (!active()) break
            const proposal = await reviewAgents(bot, folder, current, [], { signal, trimOnly: true, hygiene, instructions })
            if (stopped) return made
            if (!active()) break
            if (proposal === VAULT_SKIPPED) break
            succeeded += 1
            markHygieneChecked(store, rawDir, folder, now)
            if (proposal !== undefined && botStillActive(bot.id)) {
              store.proposals[proposal.id] = proposal
              rt.inboxChanged?.()
              made += 1
            }
            break
          } catch (error) {
            if (!active()) break
            failed += 1
            // Apply an interval-length cooldown for this folder so a failing hygiene LLM
            // review does not retry every retryMs (15m) forever via `hygieneDue`.
            const cooldown = Math.max(settings.retryMs, settings.intervalMs)
            markHygieneChecked(store, rawDir, folder, now - settings.agentsHygieneIntervalMs + cooldown)
            rt.warn('ds-bot: the AGENTS.md hygiene audit of %s failed: %s', folder, error?.message ?? error)
            break
          }
        }
      }
      const allFailed = !stopped && active() && succeeded === 0 && failed > 0
      if (!stopped && active() && !allFailed) {
        // Only consume the interval cooldown when an LLM review actually ran or
        // pending work remains blocked on an open approval card; zero-token signal
        // skips must not starve genuine signals that arrive minutes later.
        if (succeeded > 0 || blockedByApproval) store.lastRun = Date.now()
        failedRunUntil = 0
      }
      pruneSettled(store)
      if (JSON.stringify(store) !== beforeSnapshot) await persist()
      if (allFailed && !stopped) failedRunUntil = Date.now() + settings.retryMs
      return made
    })().finally(() => { running = undefined })
    return running
  }

  const due = () => {
    if (!enabled() || stopped || stuck !== undefined || rt.groupVaultUnavailable?.() === true) return false
    const now = Date.now()
    if (now < failedRunUntil) return false
    const store = data()
    if (stuck !== undefined) return false
    pruneOrphanProposals(store)
    const hasPending = Object.values(store.pending).some(sessions => sessions.length > 0)
      || (config.agentsMd !== false && Object.values(store.agentsPending).some(queue => queue.records?.length > 0))
    const hygieneDue = hasDueHygiene(store, now)
    if ((!hasPending && !hygieneDue) || rt.readOnly() !== undefined) return false
    if (Object.keys(rt.workView()).length > 0 || now - lastActivity < settings.idleMs) return false
    if (hygieneDue && !hasPending) return true
    return store.lastRun === undefined || now - store.lastRun >= settings.intervalMs
  }
  const learningChanged = () => {
    if (enabled()) {
      lastActivity = Date.now()
      return
    }
    generation += 1
    passController.abort()
    passController = new AbortController()
    started.clear()
    noted.clear()
  }
  let offBotDelete
  let offCapabilityDelete
  ctx.effect(() => {
    const timer = setInterval(() => {
      if (due()) void run().catch(error => rt.warn('ds-bot: learning pass failed: %s', error?.message ?? error))
    }, settings.tickMs)
    timer.unref?.()
    return () => {
      stopped = true
      generation += 1
      passController.abort()
      clearInterval(timer)
      offBotDelete?.()
      offCapabilityDelete?.()
      started.clear()
      noted.clear()
      // A new host may take over after disposal; finish only writes already queued.
      return writing
    }
  }, 'ds-bot: learning')
  ctx.on?.('agent/disposed', ({ agent }) => {
    const id = agent?.id
    if (id === undefined) return
    started.delete(id)
    if (rt.isIdleUnloading?.(id) !== true) noted.delete(id)
  })
  const forgetSessionCursors = (sessionId) => {
    if (saved === undefined || stuck !== undefined || typeof sessionId !== 'string') return
    delete saved.agentsCursors[sessionId]
  }
  ctx.on?.('workspace/session-archived', ({ sessionId }) => {
    if (typeof sessionId !== 'string') return
    if (rt.isSessionReleaseDeferred?.(sessionId) === true) return
    started.delete(sessionId)
    noted.delete(sessionId)
    forgetSessionCursors(sessionId)
  })
  rt.onSessionReleased?.((id, { reason } = {}) => {
    started.delete(id)
    noted.delete(id)
    if (reason !== 'idle-unload') forgetSessionCursors(id)
  }, { includeActiveOwnerOnArchive: true })

  // The user's answer to a card. Serialized per proposal id so double-clicks or
  // concurrent windows cannot run applySkill / applyAgents twice for the same proposal.
  const answering = new Set()
  async function answer({ id, approve }) {
    const store = data()
    if (stuck !== undefined) throw new Error('Learning state is unreadable; fix or move state.json before changing proposals.')
    if (answering.has(id)) throw Object.assign(new Error('This proposal is already being handled'), { code: 'bot/busy' })
    const proposal = Object.hasOwn(store.proposals, id) ? store.proposals[id] : undefined
    if (proposal === undefined) throw Object.assign(new Error('This proposal is no longer open'), { code: 'bot/stale' })
    answering.add(id)
    try {
      // The answered card stays where it was, read-only, with how it ended. A waiting
      // card shows in the Bot's current chat part, so that is where it stays.
      const settle = (outcome) => {
        delete store.proposals[id]
        const { saved: _saved, ...kept } = proposal
        const settled = { ...kept, sessionId: rt.chatOf(proposal.botId), outcome, settledAt: Date.now() }
        store.settled[id] = trimSettledEntry(settled, true)
        pruneSettled(store)
      }
      if (approve !== true) {
        settle('declined')
        const declinedByPrivate = proposal.private === true || isPrivateOrArchivedPrivate(proposal.botId)
        const decline = proposal.kind === 'agents'
          ? {
            kind: 'agents',
            folder: proposal.folder,
            edits: proposal.edits.map(({ op, text, old }) => ({ op, text, old })),
            botId: proposal.botId,
            private: declinedByPrivate,
            at: Date.now(),
          }
          : {
            action: proposal.action,
            name: proposal.name,
            description: proposal.description,
            botId: proposal.botId,
            private: declinedByPrivate,
            at: Date.now(),
          }
        store.declined = [...store.declined, decline].slice(-settings.declinedMax)
        await persist()
        rt.inboxChanged?.()
        return { applied: false }
      }
      // A failed approval keeps the card, so the user can still decline it.
      if (proposal.kind === 'agents') await applyAgents(proposal)
      else await applySkill(proposal)
      settle('approved')
      await persist()
      rt.inboxChanged?.()
      return { applied: true }
    } finally {
      answering.delete(id)
    }
  }

  const agentsApplying = new Map()
  async function applyAgents(proposal) {
    const path = proposal.path
    const previous = agentsApplying.get(path) ?? Promise.resolve()
    let release
    const lock = new Promise(resolve => { release = resolve })
    const queued = previous.catch(() => {}).then(() => lock)
    agentsApplying.set(path, queued)
    await previous.catch(() => {})
    try {
      const folder = await rt.real(proposal.folder)
      await rt.workFolder(folder)
      if (typeof rt.isPrivatePathBlocked === 'function' && await rt.isPrivatePathBlocked(folder, proposal.botId)) {
        throw new Error('AGENTS.md changed since this was proposed')
      }
      if (join(folder, 'AGENTS.md') !== path) throw new Error('AGENTS.md changed since this was proposed')
      const readCurrent = async () => {
        const limit = Math.max(settings.agentsFileMax, 1_048_576)
        const res = await readAgentsFileStatus(folder, { maxReadBytes: limit, maxFileBytes: limit, rt, botId: proposal.botId })
        if (res.status === 'missing') return undefined
        if (res.status !== 'ok' || res.realTarget !== join(res.realFolder, 'AGENTS.md')) {
          throw new Error('AGENTS.md changed since this was proposed')
        }
        return res.text
      }
      const checkCurrent = current => {
        const existsNow = current !== undefined
        if (existsNow !== proposal.exists || hashOf(current ?? '') !== proposal.base) {
          throw new Error('AGENTS.md changed since this was proposed')
        }
      }
      checkCurrent(await readCurrent())
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFileFlushed(temp, proposal.content, 'utf8')
        checkCurrent(await readCurrent())
        await replaceFile(temp, path)
      } finally {
        await unlink(temp).catch(() => {})
      }
    } finally {
      release()
      if (agentsApplying.get(path) === queued) agentsApplying.delete(path)
    }
  }

  const skillsApplying = new Map()
  let teamCreateQueue = Promise.resolve()
  async function applySkill(proposal) {
    const runPerSkill = async () => {
      const key = proposal.name
      const previous = skillsApplying.get(key) ?? Promise.resolve()
      let release
      const lock = new Promise(resolve => { release = resolve })
      const queued = previous.catch(() => {}).then(() => lock)
      skillsApplying.set(key, queued)
      await previous.catch(() => {})
      try {
        const bot = rt.botOf(proposal.botId)
        if (bot === undefined) throw new Error('The Bot that learned this skill is gone')
        const current = skillsOf()[proposal.name]
        const store = data()
        if (proposal.action === 'create') {
          if (proposal.saved) {
            if (current === undefined || current.description !== proposal.description || current.content !== proposal.content) {
              throw new Error(`${proposal.name} changed since this was proposed`)
            }
            store.learned[bot.id] = [...new Set([...(store.learned[bot.id] ?? []), current.name])]
            store.learnedCatalog = [...new Set([...(store.learnedCatalog ?? []), current.name])]
            await persist()
          } else {
            if (current !== undefined) throw new Error(`A skill named ${proposal.name} exists now`)
            // `teamLearnedMax` caps automatic skill creation; manual re-attachment in Capabilities UI remains user-controlled.
            if (settings.teamLearnedMax > 0 && teamLearnedCountOf(skillsOf()) >= settings.teamLearnedMax) {
              throw new Error(`The team already keeps ${settings.teamLearnedMax} learned skills; retire or remove one before approving another`)
            }
            const item = await rt.capabilitySave({ name: proposal.name, kind: 'skill', description: proposal.description, content: proposal.content }, { botId: bot.id, ui: false })
            proposal.saved = true
            store.learned[bot.id] = [...new Set([...(store.learned[bot.id] ?? []), item.name])]
            store.learnedCatalog = [...new Set([...(store.learnedCatalog ?? []), item.name])]
            await persist()
          }
        } else if (proposal.action === 'update') {
          if (current === undefined || hashOf(`${current.description}\n${current.content}`) !== proposal.base) throw new Error(`${proposal.name} changed since this was proposed`)
          const item = await rt.capabilitySave({ name: proposal.name, kind: 'skill', description: proposal.description, content: proposal.content }, { botId: bot.id, ui: false })
          store.learned[bot.id] = [...new Set([...(store.learned[bot.id] ?? []), item.name])]
          store.learnedCatalog = [...new Set([...(store.learnedCatalog ?? []), item.name])]
          await persist()
        } else if (proposal.action === 'retire') {
          // Verify instance identity + content hash, check pack inheritance, confirm still
          // attached, detach, and delete orphan skills atomically inside capabilities' lock.
          const outcome = await rt.capabilityRetire(proposal.name, {
            botId: bot.id,
            expectedHash: proposal.base,
            expectedCreatedAt: proposal.baseCreatedAt,
            expectedUpdatedAt: proposal.baseUpdatedAt,
          })
          if (outcome.status === 'deleted') {
            await removeLearned(proposal.name, { excludeProposalId: proposal.id, deferPersist: true })
          } else {
            store.learned[bot.id] = (store.learned[bot.id] ?? []).filter(entry => entry !== proposal.name)
          }
          return
        }
        if (!(bot.capabilities ?? []).includes(proposal.name)) await rt.capabilityEndpoint('bot-capability', { botId: bot.id, name: proposal.name, attached: true })
      } finally {
        release()
        if (skillsApplying.get(key) === queued) skillsApplying.delete(key)
      }
    }
    if (proposal.action !== 'create') return runPerSkill()
    const run = teamCreateQueue.catch(() => {}).then(() => runPerSkill())
    teamCreateQueue = run.catch(() => {})
    return run
  }

  async function learningEndpoint(endpoint, body) {
    if (endpoint === 'learning-answer') return answer({ id: String(body.id ?? ''), approve: body.approve === true })
    throw new Error(`Unknown endpoint ${endpoint}`)
  }

  async function removeLearned(name, { excludeProposalId, deferPersist = false } = {}) {
    const store = data()
    const learned = store.learned
    const deleted = String(name ?? '')
    for (const [botId, names] of Object.entries(learned)) {
      learned[botId] = (Array.isArray(names) ? names : []).filter(entry => entry !== deleted)
    }
    store.learnedCatalog = (store.learnedCatalog ?? []).filter(entry => entry !== deleted)
    // A deleted target cannot regain edit access or be retired again; drop its open
    // skill update/retire proposals without recording a user decision, so a later
    // recreated skill of the same name cannot be touched by a stale card.
    let droppedProposal = false
    for (const [id, proposal] of Object.entries(store.proposals ?? {})) {
      if (id === excludeProposalId) continue
      if (proposal?.kind === 'skill' && proposal.name === deleted && (proposal.action === 'retire' || proposal.action === 'update')) {
        delete store.proposals[id]
        droppedProposal = true
      }
    }
    if (!deferPersist) {
      await persist()
      if (droppedProposal) rt.inboxChanged?.()
    }
  }

  async function dropBot(botId) {
    const bot = rt.botOf(botId)
    const sessions = new Set([
      botId,
      rt.chatOf?.(botId),
      ...(bot?.segments ?? []).map(segment => segment?.sessionId),
      ...(bot?.tasks ?? []).flatMap(task => [task?.sessionId, ...(task?.segments ?? []).map(segment => segment?.sessionId)]),
    ].filter(Boolean))
    for (const sessionId of sessions) {
      started.delete(sessionId)
      noted.delete(sessionId)
    }
    if (stuck !== undefined) return
    const store = data()
    if (stuck !== undefined) return
    let changed = false
    if (Object.hasOwn(store.pending, botId)) {
      for (const sessionId of store.pending[botId] ?? []) sessions.add(sessionId)
      delete store.pending[botId]
      changed = true
    }
    if (Object.hasOwn(store.learned, botId)) {
      delete store.learned[botId]
      changed = true
    }
    if (Object.hasOwn(store.signalCarry, botId)) {
      delete store.signalCarry[botId]
      changed = true
    }
    const deletedIsPrivate = isPrivateOrArchivedPrivate(botId)
    for (const [qKey, queue] of Object.entries(store.agentsPending)) {
      if (isPrivateAgentsQueue(qKey, queue) && queue?.botId === botId) {
        delete store.agentsPending[qKey]
        changed = true
        continue
      }
      if (deletedIsPrivate && Array.isArray(queue?.records)) {
        const beforeLen = queue.records.length
        queue.records = queue.records.filter(item => item.botId !== botId && item.private !== true)
        if (queue.records.length !== beforeLen) {
          changed = true
          if (queue.records.length === 0) {
            delete store.agentsPending[qKey]
          } else if (queue.botId === botId) {
            const nextOwner = queue.records.find(item => rt.botOf(item.botId) !== undefined && !isPrivateOrArchivedPrivate(item.botId))
            if (nextOwner !== undefined) queue.botId = nextOwner.botId
            else delete store.agentsPending[qKey]
          }
        }
      }
    }
    for (const sessionId of sessions) {
      if (Object.hasOwn(store.cursors, sessionId)) {
        delete store.cursors[sessionId]
        changed = true
      }
      if (Object.hasOwn(store.agentsCursors, sessionId)) {
        delete store.agentsCursors[sessionId]
        changed = true
      }
    }
    for (const [id, entry] of Object.entries(store.proposals)) {
      if (entry?.botId === botId) {
        delete store.proposals[id]
        changed = true
      }
    }
    for (const [id, entry] of Object.entries(store.settled)) {
      if (entry?.botId === botId) {
        delete store.settled[id]
        changed = true
      }
    }
    if (changed) {
      await persist()
      rt.inboxChanged?.()
    }
  }
  offBotDelete = rt.onBotDelete?.(dropBot)
  offCapabilityDelete = rt.onCapabilityDelete?.(name => removeLearned(name))

  // Per Bot, its proposals waiting for the user.
  const learningView = () => {
    const byBot = {}
    for (const entry of Object.values(data().proposals)) {
      if (rt.botOf(entry.botId) === undefined) continue
      // Sharing and Main status can change in either direction while the card is open.
      // Project the current permission only. capabilitySave still checks stale clients.
      const blocked = entry.kind === 'skill' && entry.action === 'update' && !canUpdateSkill(entry.botId, entry.name)
      const proposals = byBot[entry.botId] ??= []
      proposals.push(blocked ? { ...entry, approvalBlocked: true } : entry)
    }
    return byBot
  }
  // Per Bot, the answered proposals of its current chat part.
  const learningSettledView = () => {
    const byBot = {}
    for (const entry of Object.values(data().settled)) {
      if (rt.botOf(entry.botId) !== undefined && entry.sessionId === rt.chatOf(entry.botId)) (byBot[entry.botId] ??= []).push(entry)
    }
    return byBot
  }

  Object.assign(rt, { learningView, learningSettledView, learningEnabled: enabled, learningAvailable: () => available, learningChanged, learningEndpoint, learningRun: run, learningDue: due })
}
