import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { mentionSpans } from '../../../../ds-bot/src/shared/mentions.js'
import type { Bot, CapabilityItem, Room } from '../../connection.ts'
import {
  activeComposerTrigger,
  applyMentionInsert,
  applyTriggerText,
  buildMentionItems,
  buildSlashItems,
  composerTriggerKey,
  estimateCaretAfterEdit,
  mentionCandidates,
  parseLocalSlashSubmit,
  reconcileSubmittedSlashDraft,
  shouldOpenSideAfterSubmit,
} from './composer-picker.ts'

const BOTS: Bot[] = [
  { id: 'bot-a', name: 'Nova', role: 'Lead engineer', capabilities: ['review', 'deploy'] },
  { id: 'bot-b', name: 'Mina', role: 'Designer', capabilities: ['design-audit'] },
  { id: 'bot-c', name: 'Atlas', role: 'QA', hidden: true },
]

const ROOM: Room = {
  id: 'room-1',
  name: 'Team Room',
  members: ['bot-a', 'bot-b'],
}

const CAPS: CapabilityItem[] = [
  { name: 'review', kind: 'skill', description: 'Review pull requests', approved: true },
  { name: 'deploy', kind: 'skill', description: 'Deploy release', approved: false },
  { name: 'design-audit', kind: 'skill', description: 'Audit UI spacing', approved: true },
  { name: 'github-mcp', kind: 'mcp', description: 'GitHub server', approved: true },
]

const LABELS = {
  sideLabel: 'Side chat',
  sideDesc: 'Ask without interrupting',
  scheduleLabel: 'Scheduled task',
  scheduleDesc: 'Open the scheduled tasks of this chat',
  detailsLabel: 'Details',
  detailsDesc: 'View conversation details',
  memoryLabel: 'Memory',
  memoryDesc: 'View and edit saved memories',
  skillBadge: 'Skill',
}

test('activeComposerTrigger detects leading / and whitespace-bounded @ without false positives', () => {
  assert.deepEqual(activeComposerTrigger('/'), { kind: 'command', start: 0, end: 1, query: '' })
  assert.deepEqual(activeComposerTrigger('/si'), { kind: 'command', start: 0, end: 3, query: 'si' })
  assert.equal(activeComposerTrigger('/side hello'), null)
  assert.equal(activeComposerTrigger('check /side'), null)

  assert.deepEqual(activeComposerTrigger('@'), { kind: 'mention', start: 0, end: 1, query: '' })
  assert.deepEqual(activeComposerTrigger('hi @No'), { kind: 'mention', start: 3, end: 6, query: 'No' })
  assert.deepEqual(activeComposerTrigger('hi @No world', 6), { kind: 'mention', start: 3, end: 6, query: 'No' })
  assert.deepEqual(activeComposerTrigger('hi @Nova world', 6), { kind: 'mention', start: 3, end: 8, query: 'No' })

  assert.equal(activeComposerTrigger('user@example.com'), null)
  assert.equal(activeComposerTrigger('https://medium.com/@Nova'), null)
  assert.equal(activeComposerTrigger('hi @Nova '), null)
  assert.equal(activeComposerTrigger('hi @@Nova'), null)
})

test('applyTriggerText replaces trigger range, collapses duplicate space, and returns next caret', () => {
  const trigger = activeComposerTrigger('hi @No', 6)!
  assert.deepEqual(applyTriggerText('hi @No', trigger, '@Nova '), { text: 'hi @Nova ', caret: 9 })

  const mid = activeComposerTrigger('hi @No there', 6)!
  assert.deepEqual(applyTriggerText('hi @No there', mid, '@Nova '), { text: 'hi @Nova there', caret: 9 })

  const cmd = activeComposerTrigger('/sc', 3)!
  assert.deepEqual(applyTriggerText('/sc', cmd, '/scheduled-task '), { text: '/scheduled-task ', caret: 16 })
})

test('activeComposerTrigger replaces full multi-word @ mention spans (Alice vs Alice Smith) using host mention rules', () => {
  const bots: Bot[] = [
    { id: 'bot-alice', name: 'Alice', role: 'Lead' },
    { id: 'bot-alice-smith', name: 'Alice Smith', role: 'Security' },
    { id: 'bot-bob', name: 'Bob', role: 'Ops' },
  ]
  const room: Room = { id: 'room-multi', name: 'Multi', members: ['bot-alice', 'bot-alice-smith', 'bot-bob'] }
  const mentionBots = mentionCandidates({ chatKind: 'room', room, bots })

  // Editing inside the first word of `@Alice Smith` replaces the entire `@Alice Smith` span,
  // so picking `@Alice` does not leave `Smith` behind (which the host would route back to Alice Smith).
  const text = 'hi @Alice Smith please check'
  for (const caret of [4, 6, 9, 10, 12, 15]) {
    const trigger = activeComposerTrigger(text, caret, { mentionBots })
    assert.deepEqual(trigger, {
      kind: 'mention',
      start: 3,
      end: 15,
      query: text.slice(4, caret),
    })
    const replacedWithAlice = applyTriggerText(text, trigger!, '@Alice ')
    assert.equal(replacedWithAlice.text, 'hi @Alice please check')
    assert.equal(replacedWithAlice.caret, 10)
    const hostResolved = mentionSpans(replacedWithAlice.text, mentionBots) as Array<{ bot?: Bot }>
    assert.deepEqual(hostResolved.map(span => span.bot?.id), ['bot-alice'])
  }

  // Picking `@Bob` while editing inside `@Alice Smith` also strips `Smith`.
  const midFirstWord = activeComposerTrigger(text, 6, { mentionBots })!
  assert.deepEqual(applyTriggerText(text, midFirstWord, '@Bob '), {
    text: 'hi @Bob please check',
    caret: 8,
  })

  // Adjacent CJK text after a matched mention span is preserved, not eaten into the replacement range.
  const adjacentCjkText = '@Alice Smith你好世界'
  const adjacentCjkTrigger = activeComposerTrigger(adjacentCjkText, 6, { mentionBots })!
  assert.deepEqual(adjacentCjkTrigger, { kind: 'mention', start: 0, end: 12, query: 'Alice' })
  assert.deepEqual(applyTriggerText(adjacentCjkText, adjacentCjkTrigger, '@Bob '), {
    text: '@Bob 你好世界',
    caret: 5,
  })

  // Caret inside a recognized host span replaces exactly that span: trailing CJK text that
  // happens to spell the start of a longer Bot name is still prose and is never deleted.
  const unfinishedCjkBots: Bot[] = [
    { id: 'bot-xm', name: '小明', role: 'Lead' },
    { id: 'bot-xmtx', name: '小明同学', role: 'Docs' },
  ]
  const unfinishedCjkText = '@小明同你好'
  const unfinishedCjkTrigger = activeComposerTrigger(unfinishedCjkText, 3, { mentionBots: unfinishedCjkBots })!
  assert.deepEqual(unfinishedCjkTrigger, { kind: 'mention', start: 0, end: 3, query: '小明' })
  assert.deepEqual(applyTriggerText(unfinishedCjkText, unfinishedCjkTrigger, '@小明同学 '), {
    text: '@小明同学 同你好',
    caret: 6,
  })

  // Caret right after the trailing space of a completed `@Alice ` or `@Alice Smith ` closes the picker.
  assert.equal(activeComposerTrigger('hi @Alice ', 10, { mentionBots }), null)
  assert.equal(activeComposerTrigger('hi @Alice Smith ', 16, { mentionBots }), null)
  assert.equal(activeComposerTrigger('hi @Alice hello', 15, { mentionBots }), null)

  // Typing or backspacing into a multi-word candidate prefix keeps the picker open and replaces the whole prefix.
  const backspaced = activeComposerTrigger('hi @Alice Smit', 14, { mentionBots })
  assert.deepEqual(backspaced, { kind: 'mention', start: 3, end: 14, query: 'Alice Smit' })
  assert.deepEqual(applyTriggerText('hi @Alice Smit', backspaced!, '@Alice Smith '), {
    text: 'hi @Alice Smith ',
    caret: 16,
  })

  // Word boundary parity with host mentions.js: `@Alice SmithJr` does NOT match `Alice Smith`,
  // so editing inside `@Alice` only replaces `@Alice` and keeps `SmithJr`.
  const longerWord = activeComposerTrigger('hi @Alice SmithJr', 9, { mentionBots })
  assert.deepEqual(longerWord, { kind: 'mention', start: 3, end: 9, query: 'Alice' })
  assert.deepEqual(applyTriggerText('hi @Alice SmithJr', longerWord!, '@Bob '), {
    text: 'hi @Bob SmithJr',
    caret: 8,
  })

  // Prefix-overlapping multi-word names (`新 Bot` vs `新 Bot 2`) also replace the longest span.
  const cjkBots: Bot[] = [
    { id: 'bot-1', name: '新 Bot' },
    { id: 'bot-2', name: '新 Bot 2' },
  ]
  const cjkText = '请 @新 Bot 2 看一下'
  const cjkTrigger = activeComposerTrigger(cjkText, 5, { mentionBots: cjkBots })!
  assert.deepEqual(cjkTrigger, { kind: 'mention', start: 2, end: 10, query: '新 ' })
  const cjkApplied = applyTriggerText(cjkText, cjkTrigger, '@新 Bot ')
  assert.equal(cjkApplied.text, '请 @新 Bot 看一下')
  const cjkHost = mentionSpans(cjkApplied.text, cjkBots) as Array<{ bot?: Bot }>
  assert.deepEqual(cjkHost.map(span => span.bot?.id), ['bot-1'])

  // Double-`@` still does not open a mention trigger even when host `mentionSpans` sees the second `@`.
  assert.equal(activeComposerTrigger('hi @@Alice Smith', 10, { mentionBots }), null)
})

test('applyMentionInsert keeps every word and separates the pick so the host routes to it', () => {
  const bots: Bot[] = [
    { id: 'bot-alice', name: 'Alice', role: 'Lead' },
    { id: 'bot-alice-smith', name: 'Alice Smith', role: 'Security' },
    { id: 'bot-bob', name: 'Bob', role: 'Ops' },
  ]
  const room: Room = { id: 'room-heal', name: 'Heal', members: bots.map(b => b.id) }
  const mentionBots = mentionCandidates({ chatKind: 'room', room, bots })
  const hostIds = (value: string) =>
    (mentionSpans(value, mentionBots) as Array<{ bot?: Bot }>).map(span => span.bot?.id)

  // The picker never matched `@Ali Smith` in the host parser, so the trigger ends
  // after `@Ali`. Collapsing the space would turn the text into `@Alice Smith` (the
  // other Bot); deleting `Smith` would lose the user's words. The original space is
  // kept instead, and the host reads `@Alice  Smith` as Alice plus the word Smith.
  const text = '@Ali Smith'
  const trigger = activeComposerTrigger(text, 4, { mentionBots })!
  assert.deepEqual(trigger, { kind: 'mention', start: 0, end: 4, query: 'Ali' })
  const healed = applyMentionInsert(text, trigger, '@Alice ', mentionBots)
  assert.equal(healed.text, '@Alice  Smith')
  assert.equal(healed.caret, 7)
  assert.deepEqual(hostIds(healed.text), ['bot-alice'])

  // Same with prose after the unfinished mention: every word survives.
  const withProse = '@Ali Smith please review the diff'
  const proseTrigger = activeComposerTrigger(withProse, 4, { mentionBots })!
  const proseHealed = applyMentionInsert(withProse, proseTrigger, '@Alice ', mentionBots)
  assert.equal(proseHealed.text, '@Alice  Smith please review the diff')
  assert.deepEqual(hostIds(proseHealed.text), ['bot-alice'])

  // Replacing a recognized `@Alice Smith` span whose sentence goes on with the word
  // "Smith" must not swallow that word: only the original span is replaced.
  const subject = '@Alice Smith Smith replied'
  const subjectTrigger = activeComposerTrigger(subject, 6, { mentionBots })!
  assert.deepEqual(subjectTrigger, { kind: 'mention', start: 0, end: 12, query: 'Alice' })
  const subjectApplied = applyMentionInsert(subject, subjectTrigger, '@Alice ', mentionBots)
  assert.equal(subjectApplied.text, '@Alice  Smith replied')
  assert.equal(subjectApplied.caret, 7)
  assert.deepEqual(hostIds(subjectApplied.text), ['bot-alice'])

  // Picking a Bot whose name does not combine with the leftover words never
  // misroutes either: the host resolves the mention exactly to the picked Bot,
  // and the tail is treated as prose rather than silently deleted.
  const bob = applyMentionInsert(text, trigger, '@Bob ', mentionBots)
  assert.equal(bob.text, '@Bob Smith')
  assert.deepEqual(hostIds(bob.text), ['bot-bob'])

  // Plain trailing words that no Bot name claims are prose and stay in place.
  const prose = '@Ali really'
  const proseOnly = applyMentionInsert(prose, activeComposerTrigger(prose, 4, { mentionBots })!, '@Alice ', mentionBots)
  assert.equal(proseOnly.text, '@Alice really')
  assert.deepEqual(hostIds(proseOnly.text), ['bot-alice'])
})

test('activeComposerTrigger stops at the host mention end so CJK prose is never swallowed', () => {
  const bots: Bot[] = [
    { id: 'bot-xw', name: '小王', role: 'Ops' },
    { id: 'bot-xl', name: '小李', role: 'Design' },
  ]
  const room: Room = { id: 'room-cjk', name: 'CJK', members: ['bot-xw', 'bot-xl'] }
  const mentionBots = mentionCandidates({ chatKind: 'room', room, bots })

  // `@小王请检查迁移脚本` is the host-recognized `@小王` mention directly followed by
  // Chinese prose. Replacing the mention must not delete the prose characters.
  const text = '@小王请检查迁移脚本'
  const trigger = activeComposerTrigger(text, 2, { mentionBots })!
  assert.deepEqual(trigger, { kind: 'mention', start: 0, end: 3, query: '小' })
  const items = buildMentionItems({
    chatKind: 'room', room, bots, query: trigger.query,
    everyoneLabel: 'Everyone', membersLabel: n => `${n} members`,
  })
  assert.deepEqual(items.map(item => item.bot?.id), ['bot-xw', 'bot-xl'])
  const applied = applyMentionInsert(text, trigger, '@小李 ', mentionBots)
  assert.equal(applied.text, '@小李 请检查迁移脚本')
  const host = mentionSpans(applied.text, mentionBots) as Array<{ bot?: Bot }>
  assert.deepEqual(host.map(span => span.bot?.id), ['bot-xl'])
  assert.equal(applyTriggerText(text, trigger, '@小李 ').text, '@小李 请检查迁移脚本')

  // A longer member name that starts like the following prose (`小王请示`) must not
  // pull that prose into the replacement: picking 小李 keeps `请` in place.
  const prefixBots: Bot[] = [
    { id: 'bot-xw', name: '小王', role: 'Ops' },
    { id: 'bot-xwqs', name: '小王请示', role: 'Docs' },
    { id: 'bot-xl', name: '小李', role: 'Design' },
  ]
  const prefixRoom: Room = { id: 'room-cjk-prefix', name: 'CJK', members: prefixBots.map(b => b.id) }
  const prefixMentionBots = mentionCandidates({ chatKind: 'room', room: prefixRoom, bots: prefixBots })
  const prefixText = '@小王请检查'
  const prefixTrigger = activeComposerTrigger(prefixText, 2, { mentionBots: prefixMentionBots })!
  assert.deepEqual(prefixTrigger, { kind: 'mention', start: 0, end: 3, query: '小' })
  const prefixApplied = applyMentionInsert(prefixText, prefixTrigger, '@小李 ', prefixMentionBots)
  assert.equal(prefixApplied.text, '@小李 请检查')
  assert.deepEqual(
    (mentionSpans(prefixApplied.text, prefixMentionBots) as Array<{ bot?: Bot }>).map(span => span.bot?.id),
    ['bot-xl'],
  )
})

test('composerTriggerKey names one trigger token so Escape can close just that picker', () => {
  assert.equal(composerTriggerKey(null), null)
  assert.equal(composerTriggerKey({ kind: 'mention', start: 3, end: 6, query: 'No' }), 'mention:3')
  assert.equal(composerTriggerKey({ kind: 'mention', start: 3, end: 8, query: 'Nova' }), 'mention:3')
  assert.equal(composerTriggerKey({ kind: 'command', start: 0, end: 3, query: 'si' }), 'command:0')
})

test('estimateCaretAfterEdit tracks typing and mid-string edits synchronously', () => {
  assert.equal(estimateCaretAfterEdit('', '@', 0), 1)
  assert.equal(estimateCaretAfterEdit('hi ', 'hi @', 3), 4)
  assert.equal(estimateCaretAfterEdit('hi  there', 'hi @ there', 3), 4)
  assert.equal(estimateCaretAfterEdit('hi @N', 'hi @', 5), 4)
})

test('buildMentionItems lists room members + Everyone in group chats and filters live', () => {
  const all = buildMentionItems({
    chatKind: 'room',
    room: ROOM,
    bots: BOTS,
    query: '',
    everyoneLabel: 'Everyone',
    membersLabel: n => `${n} members`,
  })
  assert.deepEqual(all.map(i => i.insertText), ['@Nova ', '@Mina ', '@Everyone '])
  assert.equal(all[2].description, '2 members')

  const filtered = buildMentionItems({
    chatKind: 'room',
    room: ROOM,
    bots: BOTS,
    query: 'mi',
    everyoneLabel: 'Everyone',
    membersLabel: n => `${n} members`,
  })
  assert.deepEqual(filtered.map(i => i.insertText), ['@Mina '])

  const zhAll = buildMentionItems({
    chatKind: 'room',
    room: ROOM,
    bots: BOTS,
    query: '所',
    everyoneLabel: '所有人',
    membersLabel: n => `${n} 位成员`,
  })
  assert.deepEqual(zhAll.map(i => i.insertText), ['@所有人 '])

  const sallyBots: Bot[] = [
    { id: 'bot-s', name: 'Sally', role: 'Ops' },
    { id: 'bot-b', name: 'Bob', role: 'Eng' },
  ]
  const sallyRoom: Room = { id: 'room-s', name: 'Ops', members: ['bot-s', 'bot-b'] }
  const allWithSally = buildMentionItems({
    chatKind: 'room',
    room: sallyRoom,
    bots: sallyBots,
    query: 'all',
    everyoneLabel: 'Everyone',
    membersLabel: n => `${n} members`,
  })
  assert.deepEqual(allWithSally.map(i => i.insertText), ['@Everyone ', '@Sally '])
})

test('buildMentionItems lists other visible bots in a Bot private chat without Everyone', () => {
  const items = buildMentionItems({
    chatKind: 'bot',
    bot: BOTS[0],
    bots: BOTS,
    query: '',
    everyoneLabel: 'Everyone',
    membersLabel: n => `${n} members`,
  })
  assert.deepEqual(items.map(i => i.insertText), ['@Mina '])
})

test('buildSlashItems lists mobile-safe commands and approved skills and filters live', () => {
  const botCommands = buildSlashItems({
    chatKind: 'bot',
    bot: BOTS[0],
    capabilities: CAPS,
    canSide: true,
    canSchedules: true,
    canDetails: true,
    canMemory: true,
    query: '',
    labels: LABELS,
  })
  assert.deepEqual(
    botCommands.map(i => i.command),
    ['/side', '/scheduled-task', '/details', '/memory', '/review'],
  )

  const roomCommands = buildSlashItems({
    chatKind: 'room',
    room: ROOM,
    bots: BOTS,
    capabilities: CAPS,
    canSide: false,
    canSchedules: false,
    canDetails: true,
    canMemory: true,
    query: '',
    labels: LABELS,
  })
  assert.deepEqual(
    roomCommands.map(i => i.command),
    ['/details', '/memory', '/review', '/design-audit'],
  )

  const filtered = buildSlashItems({
    chatKind: 'bot',
    bot: BOTS[0],
    capabilities: CAPS,
    canSide: true,
    canSchedules: true,
    canDetails: true,
    canMemory: true,
    query: 'rev',
    labels: LABELS,
  })
  assert.deepEqual(filtered.map(i => i.command), ['/review'])

  const packCaps: CapabilityItem[] = [
    ...CAPS,
    { name: 'eng-pack', kind: 'pack', items: ['review', 'design-audit'], approved: true },
  ]
  const packBot: Bot = { id: 'bot-p', name: 'PackBot', capabilities: ['eng-pack'] }
  const packCommands = buildSlashItems({
    chatKind: 'bot',
    bot: packBot,
    capabilities: packCaps,
    canSide: false,
    canSchedules: false,
    canDetails: false,
    canMemory: false,
    query: '',
    labels: LABELS,
  })
  assert.deepEqual(packCommands.map(i => i.command), ['/review', '/design-audit'])

  const agentCommands = buildSlashItems({
    chatKind: 'agent',
    capabilities: CAPS,
    canSide: false,
    canSchedules: false,
    canDetails: false,
    canMemory: false,
    query: '',
    labels: LABELS,
  })
  assert.deepEqual(agentCommands, [])
})

test('buildSlashItems treats missing capabilities as empty instead of exposing all team skills', () => {
  const botWithoutCaps = buildSlashItems({
    chatKind: 'bot',
    bot: BOTS[2],
    capabilities: CAPS,
    canSide: false,
    canSchedules: false,
    canDetails: true,
    canMemory: false,
    query: '',
    labels: LABELS,
  })
  assert.deepEqual(botWithoutCaps.map(i => i.command), ['/details'])

  const roomWithoutCaps: Room = { id: 'room-no-caps', name: 'Quiet Room', members: ['bot-c'] }
  const roomCommands = buildSlashItems({
    chatKind: 'room',
    room: roomWithoutCaps,
    bots: BOTS,
    capabilities: CAPS,
    canSide: false,
    canSchedules: false,
    canDetails: true,
    canMemory: true,
    query: '',
    labels: LABELS,
  })
  assert.deepEqual(roomCommands.map(i => i.command), ['/details', '/memory'])

  const mixedRoom: Room = { id: 'room-mixed', name: 'Mixed Room', members: ['bot-c', 'bot-b'] }
  const mixedCommands = buildSlashItems({
    chatKind: 'room',
    room: mixedRoom,
    bots: BOTS,
    capabilities: CAPS,
    canSide: false,
    canSchedules: false,
    canDetails: false,
    canMemory: false,
    query: '',
    labels: LABELS,
  })
  assert.deepEqual(mixedCommands.map(i => i.command), ['/design-audit'])
})

test('buildSlashItems ranks exact, prefix and substring command names ahead of description matches', () => {
  const askBot: Bot = { id: 'bot-ask', name: 'Asker', capabilities: ['ask', 'task-board', 'flask'] }
  const askCaps: CapabilityItem[] = [
    { name: 'flask', kind: 'skill', description: 'Python web apps', approved: true },
    { name: 'task-board', kind: 'skill', description: 'Board view', approved: true },
    { name: 'ask', kind: 'skill', description: 'Quick answer', approved: true },
  ]
  const ranked = (query: string) => buildSlashItems({
    chatKind: 'bot',
    bot: askBot,
    capabilities: askCaps,
    canSide: true,
    canSchedules: true,
    canDetails: true,
    canMemory: true,
    query,
    labels: LABELS,
  }).map(item => item.command)

  // `/side` only matches `ask` through its description ("Ask without interrupting"),
  // so it must not take the Enter slot from the skill literally named `ask`.
  assert.deepEqual(ranked('ask'), ['/ask', '/scheduled-task', '/flask', '/task-board', '/side'])
  assert.deepEqual(ranked('ASK'), ['/ask', '/scheduled-task', '/flask', '/task-board', '/side'])
  assert.deepEqual(ranked('ta')[0], '/task-board')
  assert.deepEqual(ranked('mem'), ['/memory'])
})

test('parseLocalSlashSubmit leaves /side text alone in a Classic Agent chat', () => {
  const errors = {
    sidePrivateOnly: 'private only',
    sideNoAttachments: 'no attachments',
    sideNeedsQuestion: 'needs question',
    commandUnavailable: (command: string) => `${command} unavailable`,
    commandNoAttachments: (command: string) => `${command} no attachments`,
    commandNoArgs: (command: string) => `${command} no args`,
  }
  for (const text of ['/side hi', '/side', '/SIDE check the logs']) {
    assert.equal(
      parseLocalSlashSubmit(text, {
        chatKind: 'agent', hasAttachments: false, canSide: false, canSchedules: false, canDetails: false, canMemory: false, errors,
      }),
      null,
    )
  }
  assert.equal(
    parseLocalSlashSubmit('/side hi', {
      chatKind: 'agent', hasAttachments: true, canSide: false, canSchedules: false, canDetails: false, canMemory: false, errors,
    }),
    null,
  )
})

test('parseLocalSlashSubmit intercepts local slash commands and returns errors instead of falling back', () => {
  const errors = {
    sidePrivateOnly: 'private only',
    sideNoAttachments: 'no attachments',
    sideNeedsQuestion: 'needs question',
    commandUnavailable: (command: string) => `${command} unavailable`,
    commandNoAttachments: (command: string) => `${command} no attachments`,
    commandNoArgs: (command: string) => `${command} no args`,
  }
  assert.deepEqual(
    parseLocalSlashSubmit('/side quick check', {
      chatKind: 'bot', hasAttachments: false, canSide: true, canSchedules: true, canDetails: true, canMemory: true, errors,
    }),
    { kind: 'side', text: 'quick check' },
  )
  assert.deepEqual(
    parseLocalSlashSubmit('/side', {
      chatKind: 'bot', hasAttachments: false, canSide: true, canSchedules: true, canDetails: true, canMemory: true, errors,
    }),
    { kind: 'error', message: 'needs question' },
  )
  assert.deepEqual(
    parseLocalSlashSubmit('/side hi', {
      chatKind: 'room', hasAttachments: false, canSide: false, canSchedules: false, canDetails: true, canMemory: true, errors,
    }),
    { kind: 'error', message: 'private only' },
  )
  assert.deepEqual(
    parseLocalSlashSubmit('/side hi', {
      chatKind: 'bot', hasAttachments: true, canSide: true, canSchedules: true, canDetails: true, canMemory: true, errors,
    }),
    { kind: 'error', message: 'no attachments' },
  )
  assert.deepEqual(
    parseLocalSlashSubmit('/details   ', {
      chatKind: 'room', hasAttachments: false, canSide: false, canSchedules: false, canDetails: true, canMemory: true, errors,
    }),
    { kind: 'details' },
  )
  assert.deepEqual(
    parseLocalSlashSubmit('/scheduled-task', {
      chatKind: 'bot', hasAttachments: false, canSide: true, canSchedules: true, canDetails: true, canMemory: true, errors,
    }),
    { kind: 'schedules' },
  )
  assert.deepEqual(
    parseLocalSlashSubmit('/memory', {
      chatKind: 'bot', hasAttachments: false, canSide: true, canSchedules: true, canDetails: true, canMemory: true, errors,
    }),
    { kind: 'memory' },
  )
  // Refused local commands return inline errors instead of leaking literal slash text to the model.
  assert.deepEqual(
    parseLocalSlashSubmit('/details foo', {
      chatKind: 'bot', hasAttachments: false, canSide: true, canSchedules: true, canDetails: true, canMemory: true, errors,
    }),
    { kind: 'error', message: '/details no args' },
  )
  assert.deepEqual(
    parseLocalSlashSubmit('/memory', {
      chatKind: 'bot', hasAttachments: true, canSide: true, canSchedules: true, canDetails: true, canMemory: true, errors,
    }),
    { kind: 'error', message: '/memory no attachments' },
  )
  assert.deepEqual(
    parseLocalSlashSubmit('/scheduled-task', {
      chatKind: 'room', hasAttachments: false, canSide: false, canSchedules: false, canDetails: true, canMemory: true, errors,
    }),
    { kind: 'error', message: '/scheduled-task unavailable' },
  )
  assert.deepEqual(
    parseLocalSlashSubmit('/memory', {
      chatKind: 'room', hasAttachments: false, canSide: false, canSchedules: false, canDetails: true, canMemory: false, errors,
    }),
    { kind: 'error', message: '/memory unavailable' },
  )
  // Agent chats do not intercept DS Bot local page commands; skills and lookalikes pass through.
  assert.equal(
    parseLocalSlashSubmit('/details', {
      chatKind: 'agent', hasAttachments: false, canSide: false, canSchedules: false, canDetails: false, canMemory: false, errors,
    }),
    null,
  )
  assert.equal(
    parseLocalSlashSubmit('/details-more', {
      chatKind: 'bot', hasAttachments: false, canSide: true, canSchedules: true, canDetails: true, canMemory: true, errors,
    }),
    null,
  )
  assert.equal(
    parseLocalSlashSubmit('/review src/app.ts', {
      chatKind: 'bot', hasAttachments: false, canSide: true, canSchedules: true, canDetails: true, canMemory: true, errors,
    }),
    null,
  )
  // An enabled approved skill sharing a name with an unavailable local command passes through.
  const skillBots: Bot[] = [
    { id: 'bot-k', name: 'Kira', capabilities: ['scheduled-task', 'side'] },
  ]
  const skillRoom: Room = { id: 'room-k', name: 'Ops', members: ['bot-k'] }
  const skillCaps: CapabilityItem[] = [
    { name: 'scheduled-task', kind: 'skill', approved: true },
    { name: 'side', kind: 'skill', approved: true },
  ]
  assert.equal(
    parseLocalSlashSubmit('/scheduled-task run nightly', {
      chatKind: 'room', room: skillRoom, bots: skillBots, capabilities: skillCaps,
      hasAttachments: false, canSide: false, canSchedules: false, canDetails: true, canMemory: true, errors,
    }),
    null,
  )
  assert.equal(
    parseLocalSlashSubmit('/side check logs', {
      chatKind: 'room', room: skillRoom, bots: skillBots, capabilities: skillCaps,
      hasAttachments: false, canSide: false, canSchedules: false, canDetails: true, canMemory: true, errors,
    }),
    null,
  )
})

test('reconcileSubmittedSlashDraft preserves new edits and cleans up unmounted stale drafts', () => {
  let mountedCleared = 0
  let storedCleared = 0

  assert.equal(
    reconcileSubmittedSlashDraft({
      mounted: true,
      submitted: '/side hello',
      currentText: '/side hello',
      storedDraft: '/side hello',
      clearMounted: () => { mountedCleared += 1 },
      clearStored: () => { storedCleared += 1 },
    }),
    'cleared-mounted',
  )
  assert.equal(mountedCleared, 1)
  assert.equal(storedCleared, 0)

  assert.equal(
    reconcileSubmittedSlashDraft({
      mounted: true,
      submitted: '/side hello',
      currentText: 'new draft typed while waiting',
      storedDraft: 'new draft typed while waiting',
      clearMounted: () => { mountedCleared += 1 },
      clearStored: () => { storedCleared += 1 },
    }),
    'kept',
  )
  assert.equal(mountedCleared, 1)
  assert.equal(storedCleared, 0)

  assert.equal(
    reconcileSubmittedSlashDraft({
      mounted: false,
      submitted: '/side hello',
      currentText: '/side hello',
      storedDraft: '/side hello',
      clearMounted: () => { mountedCleared += 1 },
      clearStored: () => { storedCleared += 1 },
    }),
    'cleared-stored',
  )
  assert.equal(mountedCleared, 1)
  assert.equal(storedCleared, 1)

  assert.equal(
    reconcileSubmittedSlashDraft({
      mounted: false,
      submitted: '/side hello',
      currentText: '/side hello',
      storedDraft: 'edited after returning',
      clearMounted: () => { mountedCleared += 1 },
      clearStored: () => { storedCleared += 1 },
    }),
    'kept',
  )
  assert.equal(
    reconcileSubmittedSlashDraft({
      mounted: false,
      submitted: '/side hello',
      submittedVersion: 2,
      currentText: '/side hello',
      currentVersion: 2,
      storedDraft: '/side hello',
      storedVersion: 4,
      clearMounted: () => { mountedCleared += 1 },
      clearStored: () => { storedCleared += 1 },
    }),
    'kept',
  )
  assert.equal(mountedCleared, 1)
  assert.equal(storedCleared, 1)
})

test('shouldOpenSideAfterSubmit blocks navigation after chat switch, unmount, or blur', () => {
  assert.equal(shouldOpenSideAfterSubmit({ mounted: true, focused: true, activeKey: 'h:bot:a', latestKey: 'h:bot:a' }), true)
  assert.equal(shouldOpenSideAfterSubmit({ mounted: false, focused: true, activeKey: 'h:bot:a', latestKey: 'h:bot:a' }), false)
  assert.equal(shouldOpenSideAfterSubmit({ mounted: true, focused: false, activeKey: 'h:bot:a', latestKey: 'h:bot:a' }), false)
  assert.equal(shouldOpenSideAfterSubmit({ mounted: true, focused: true, activeKey: 'h:bot:a', latestKey: 'h:bot:b' }), false)
})

test('Composer and ChatView wire synchronous refs and async /side guards', () => {
  const composer = readFileSync(new URL('./composer.tsx', import.meta.url), 'utf8')
  assert.match(composer, /textRef\.current = value/)
  assert.match(composer, /estimateCaretAfterEdit\(prevText, value, caretRef\.current\)/)
  assert.match(composer, /reconcileSubmittedSlashDraft\(/)
  assert.match(composer, /subscribeDraftText\(chatKey,/)
  assert.match(composer, /clearDraftTextIfUnchanged\(chatKey, submitted, submittedVersion\)/)
  assert.match(composer, /activeComposerTrigger\(value, at, \{ mentionBots \}\)/)
  assert.match(composer, /pickerItemsFor\(text, caret\)/)
  assert.match(composer, /activeComposerTrigger\(currentText, caretRef\.current, \{ mentionBots \}\)/)
  // Mentions go through the host-validated inserter; the /side in-flight guard is the
  // shared per-chatKey lock so a remounted composer cannot re-fire the same submit.
  assert.match(composer, /applyMentionInsert\(currentText, active, item\.insertText, mentionBots\)/)
  assert.match(composer, /acquireSideSubmitLock\(chatKey\)/)
  assert.match(composer, /sideLock\.release\(\)/)
  assert.doesNotMatch(composer, /submittingSlashRef/)

  const chat = readFileSync(new URL('../Chat.tsx', import.meta.url), 'utf8')
  assert.match(chat, /shouldOpenSideAfterSubmit\(/)
})

test('unmatched @ prefixes never eat trailing CJK prose after the caret', () => {
  const cjkBots: Bot[] = [
    { id: 'bot-xw', name: '小王', role: 'Ops' },
    { id: 'bot-xwqs', name: '小王请示', role: 'Docs' },
  ]
  const text1 = '@小王请检查'
  const trigger1 = activeComposerTrigger(text1, 4, { mentionBots: cjkBots })!
  assert.deepEqual(trigger1, { kind: 'mention', start: 0, end: 4, query: '小王请' })
  assert.equal(applyMentionInsert(text1, trigger1, '@小王请示 ', cjkBots).text, '@小王请示 检查')

  const enBots: Bot[] = [
    { id: 'bot-alice', name: 'Alice', role: 'Lead' },
    { id: 'bot-alice-smith', name: 'Alice Smith', role: 'Security' },
  ]
  const text2 = '@Alice Smit你好'
  const trigger2 = activeComposerTrigger(text2, 11, { mentionBots: enBots })!
  assert.deepEqual(trigger2, { kind: 'mention', start: 0, end: 11, query: 'Alice Smit' })
  assert.equal(applyMentionInsert(text2, trigger2, '@Alice Smith ', enBots).text, '@Alice Smith 你好')

  // Editing mid-word inside an unmatched ASCII @ token extends only when matching the picked Bot.
  const midAscii = '@Alic please review'
  const midAsciiTrigger = activeComposerTrigger(midAscii, 3, { mentionBots: enBots })!
  assert.deepEqual(midAsciiTrigger, { kind: 'mention', start: 0, end: 3, query: 'Al' })
  assert.equal(applyMentionInsert(midAscii, midAsciiTrigger, '@Alice ', enBots).text, '@Alice please review')

  const midMultiWord = '@Alice Smit please review'
  const midMultiTrigger = activeComposerTrigger(midMultiWord, 9, { mentionBots: enBots })!
  assert.deepEqual(midMultiTrigger, { kind: 'mention', start: 0, end: 9, query: 'Alice Sm' })
  assert.equal(applyMentionInsert(midMultiWord, midMultiTrigger, '@Alice Smith ', enBots).text, '@Alice Smith please review')

  // Typing `@` or `@Al` directly before an unrelated existing ASCII word never deletes that word.
  const beforeWord = '@please review'
  const beforeWordTrigger = activeComposerTrigger(beforeWord, 1, { mentionBots: enBots })!
  assert.deepEqual(beforeWordTrigger, { kind: 'mention', start: 0, end: 1, query: '' })
  assert.equal(applyMentionInsert(beforeWord, beforeWordTrigger, '@Alice ', enBots).text, '@Alice please review')

  const prefixBeforeWord = '@Alplease review'
  const prefixBeforeWordTrigger = activeComposerTrigger(prefixBeforeWord, 3, { mentionBots: enBots })!
  assert.deepEqual(prefixBeforeWordTrigger, { kind: 'mention', start: 0, end: 3, query: 'Al' })
  assert.equal(applyMentionInsert(prefixBeforeWord, prefixBeforeWordTrigger, '@Alice ', enBots).text, '@Alice please review')

  // Substring mention completion mid-word (`@sea|rch` -> `@Researcher`) replaces the full matching ASCII token,
  // while picking another Bot that doesn't match the trailing word (`@re|view` -> `@Reese`) preserves the word.
  const subBots: Bot[] = [
    { id: 'bot-res', name: 'Researcher', role: 'Research' },
    { id: 'bot-reese', name: 'Reese', role: 'Ops' },
    { id: 'bot-rev', name: 'Code Reviewer', role: 'Review' },
  ]
  const midSub = '@search please review'
  const midSubTrigger = activeComposerTrigger(midSub, 4, { mentionBots: subBots })!
  assert.deepEqual(midSubTrigger, { kind: 'mention', start: 0, end: 4, query: 'sea' })
  assert.equal(applyMentionInsert(midSub, midSubTrigger, '@Researcher ', subBots).text, '@Researcher please review')

  const reView = '@review the logs'
  const reViewTrigger = activeComposerTrigger(reView, 3, { mentionBots: subBots })!
  assert.deepEqual(reViewTrigger, { kind: 'mention', start: 0, end: 3, query: 're' })
  assert.equal(applyMentionInsert(reView, reViewTrigger, '@Reese ', subBots).text, '@Reese view the logs')
  assert.equal(applyMentionInsert(reView, reViewTrigger, '@Code Reviewer ', subBots).text, '@Code Reviewer the logs')
})

test('exact primary slash skill names outrank built-in command aliases', () => {
  const caps: CapabilityItem[] = [
    { name: 'cron', kind: 'skill', description: 'Run cron helper', approved: true },
    { name: 'info', kind: 'skill', description: 'Show info skill', approved: true },
  ]
  const bot: Bot = { id: 'bot-a', name: 'Nova', capabilities: ['cron', 'info'] }
  const cronItems = buildSlashItems({
    chatKind: 'bot', bot, capabilities: caps, query: 'cron',
    canSide: true, canSchedules: true, canMemory: true, labels: LABELS,
  })
  assert.equal(cronItems[0]?.command, '/cron')
  assert.equal(cronItems[1]?.command, '/scheduled-task')

  const infoItems = buildSlashItems({
    chatKind: 'bot', bot, capabilities: caps, query: 'info',
    canSide: true, canSchedules: true, canDetails: true, canMemory: true, labels: LABELS,
  })
  assert.equal(infoItems[0]?.command, '/info')
  assert.equal(infoItems[1]?.command, '/details')
})

test('activeComposerTrigger and applyMentionInsert skip inline code, fenced code, and Markdown links', () => {
  const bots: Bot[] = [{ id: 'bot-alice', name: 'Alice', role: 'Lead' }]
  assert.equal(activeComposerTrigger('`ask @Al`', 8, { mentionBots: bots }), null)
  assert.equal(activeComposerTrigger('``a ` b @Al``', 11, { mentionBots: bots }), null)
  assert.equal(activeComposerTrigger('```\n@Al\n```', 7, { mentionBots: bots }), null)
  assert.equal(activeComposerTrigger('~~~\n@Al\n~~~', 7, { mentionBots: bots }), null)
  assert.equal(activeComposerTrigger('~~~\n@Alice\n~~~', 10, { mentionBots: bots }), null)
  assert.equal(activeComposerTrigger('[ask @Al](https://example.com)', 8, { mentionBots: bots }), null)
  assert.equal(activeComposerTrigger('[see [detail] @Al](https://example.com)', 17, { mentionBots: bots }), null)
  assert.equal(activeComposerTrigger('[outer [middle [inner] @Al]](https://example.com)', 26, { mentionBots: bots }), null)
  assert.equal(activeComposerTrigger('[outer [middle [inner] @Alice]](https://example.com)', 29, { mentionBots: bots }), null)
  assert.equal(activeComposerTrigger('[see @Al][ref]', 8, { mentionBots: bots }), null)
  assert.equal(activeComposerTrigger('[outer [middle [inner] @Al]][ref]', 26, { mentionBots: bots }), null)
  // Outside inline code, mention picker still opens normally.
  assert.deepEqual(activeComposerTrigger('`code` @Al', 10, { mentionBots: bots }), { kind: 'mention', start: 7, end: 10, query: 'Al' })
  // Even if called directly on a literal range, applyMentionInsert leaves the text untouched.
  assert.deepEqual(applyMentionInsert('`ask @Al`', { start: 5, end: 8 }, '@Alice ', bots), { text: '`ask @Al`', caret: 8 })
  assert.deepEqual(applyMentionInsert('~~~\n@Al\n~~~', { start: 4, end: 7 }, '@Alice ', bots), { text: '~~~\n@Al\n~~~', caret: 7 })
  assert.deepEqual(
    applyMentionInsert('[outer [middle [inner] @Al]](https://example.com)', { start: 23, end: 26 }, '@Alice ', bots),
    { text: '[outer [middle [inner] @Al]](https://example.com)', caret: 26 },
  )
})

test('completing a slash command never eats adjacent CJK prose after the caret', () => {
  const text = '/side请检查迁移脚本'
  const trigger = activeComposerTrigger(text, 3)!
  assert.deepEqual(trigger, { kind: 'command', start: 0, end: 5, query: 'si' })
  assert.deepEqual(applyTriggerText(text, trigger, '/side '), { text: '/side 请检查迁移脚本', caret: 6 })
})
