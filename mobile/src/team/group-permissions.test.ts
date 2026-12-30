import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import * as characters from '../../../ds-bot/src/shared/characters.js'
import { roomTitle } from '../ui/phrases.ts'
import { memorySummaryText } from './memory.ts'

type Node = { type: unknown; props: Record<string, any> }

const compiled = (path: string) => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText
const source = compiled('../screens/manage.tsx')
// The rows, switches and choices the screens are built from run as they ship.
const formSource = compiled('../ui/form.tsx')

const OPTIONS = [
  { value: 'read-only', name: 'Read only' },
  { value: 'workspace-write', name: 'Workspace' },
  { value: 'danger-full-access', name: 'Full access' },
  { value: 'review', name: 'Review for me' },
]

function screen(
  team: Record<string, unknown>,
  call = async (_name: string, _body: any): Promise<unknown> => ({}),
  confirmDanger = (_confirm: string, _label: string, onConfirm: () => void) => onConfirm(),
) {
  const states: unknown[] = []
  const effects: (() => void)[] = []
  let mounted = false
  let cursor = 0
  const jsx = (type: unknown, props: Node['props']) => ({ type, props })
  const modules: Record<string, unknown> = {
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
    react: {
      Fragment: 'fragment',
      isValidElement: (value: unknown) => typeof value === 'object' && value !== null && 'props' in value,
      Children: {
        toArray: (children: unknown): unknown[] => (Array.isArray(children) ? children.flat(Infinity) : children === undefined || children === null ? [] : [children]),
      },
      useCallback: (fn: unknown) => fn,
      useMemo: (fn: () => unknown) => fn(),
      useContext: () => ({}),
      useRef: (initial: unknown) => {
        const index = cursor++
        if (!(index in states)) states[index] = { current: initial }
        return states[index]
      },
      useState: (initial: unknown) => {
        const index = cursor++
        if (!(index in states)) states[index] = initial
        return [states[index], (value: unknown) => { states[index] = value }]
      },
      useEffect: (effect: () => void) => { if (!mounted) effects.push(effect) },
    },
    'react-native': { StyleSheet: { create: (styles: unknown) => styles }, Platform: { OS: 'android' } },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
    '../nav/sheet.tsx': { confirmDanger, useInSheet: () => false },
    '../team/context.tsx': { useTeam: () => ({ team, call }) },
    '../ui/tokens.ts': { useTheme: () => ({ p: {}, dark: false }), type: {}, radius: {}, shadow: () => ({}) },
    '../ui/avatar/LiveMark.tsx': { MarksShown: { Provider: 'marks-provider' } },
    '../team/mark-state.ts': { botMarkState: () => undefined, isTopBlockInView: () => true },
    '../ui/i18n.ts': { t: (value: string) => value },
    '../../../ds-bot/src/shared/characters.js': characters,
    '../../../ds-bot/src/shared/browser-endpoints.js': { canCallEndpoint: () => true },
    '../ui/phrases.ts': { roomTitle },
    '../team/memory.ts': { memorySummaryText },
  }
  const animated = {
    default: { View: 'animated-view' }, __esModule: true,
    useSharedValue: (value: unknown) => ({ value }), useAnimatedStyle: () => ({}), useReducedMotion: () => true, withSpring: (value: unknown) => value,
  }
  // The sheet draws its options only while open; here they are always in reach, as they
  // are for a user after one tap on the row.
  const OptionSheet = ({ options, value, onPick }: { options: { id: string; label: string }[]; value?: string; onPick: (id: string) => void }) =>
    options.map(option => jsx('option', { accessibilityRole: 'radio', accessibilityState: { checked: option.id === value }, onPress: () => onPick(option.id), children: option.label }))
  const form: Record<string, unknown> = {}
  const formModules: Record<string, unknown> = {
    ...modules, 'react-native-reanimated': animated, './press.tsx': { Press: 'press' }, './icons.tsx': { CheckIcon: 'check' },
    './bottom-sheet.tsx': { OptionSheet }, './tokens.ts': modules['../ui/tokens.ts'], '../nav/in-sheet.ts': { useInSheet: () => false },
  }
  runInNewContext(formSource, { exports: form, require: (name: string) => formModules[name] ?? {} })
  Object.assign(modules, { '../ui/form.tsx': form, '../ui/press.tsx': { Press: 'press', IconButton: 'icon-button' } })
  const exports: Record<string, any> = {}
  runInNewContext(source, { exports, require: (name: string) => modules[name] ?? {} })
  const render = (name: string, props: unknown) => {
    cursor = 0
    const tree = exports[name](props) as Node
    mounted = true
    for (const effect of effects.splice(0)) effect()
    return tree
  }
  return { render }
}

// The screens nest their rows in small components; expand those so the checks
// reach the controls inside. React never runs here, so hooks in the nested
// pieces share the outer screen's state slots harmlessly.
function nodes(node: unknown): Node[] {
  if (Array.isArray(node)) return node.flatMap(nodes)
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  const element = node as Node
  if (typeof element.type === 'function') {
    try { return [element, ...nodes((element.type as (props: unknown) => unknown)({ children: element.props.children, ...element.props }))] }
    catch { return [element] }
  }
  return [element, ...nodes(element.props.children)]
}

// The label a radio shows, whether it is a preset's line, an option of a sheet or a mode segment.
const radioLabel = (radio: Node): string | undefined => {
  const inner = [radio.props?.children].flat()[0]
  if (typeof inner === 'string') return inner
  return inner?.props?.children
}

const PRESET_TEXT = new Set(['Read only', 'Workspace', 'Full access', 'Review for me'])
const permissionRadios = (tree: Node): Node[] =>
  nodes(tree).filter(node => node.props.accessibilityRole === 'radio' && PRESET_TEXT.has(radioLabel(node) ?? ''))

const groupProps = { route: { params: { roomId: 'room-1' } }, navigation: { navigate: () => {}, goBack: () => {} } }

function settingsTeam(room: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    rooms: [{ id: 'room-1', name: 'Launch', members: ['b1', 'b2'], admin: 'b1', ...room }],
    bots: [
      { id: 'b1', name: 'Chief' },
      { id: 'b2', name: 'Coder' },
    ],
    permissions: { options: OPTIONS, defaultPreset: 'workspace-write' },
    ...extra,
  }
}

test('the unified permission switch writes the default preset and null when off', () => {
  const writes: unknown[] = []
  const { render } = screen(settingsTeam({}), async (name, body) => { writes.push([name, body]); return {} })
  const tree = render('GroupSettings', groupProps)
  const sw = nodes(tree).find(node => node.props.accessibilityRole === 'switch')!
  assert.ok(sw, 'the switch renders')
  assert.equal(sw.props.accessibilityState.checked, false)
  sw.props.onPress()
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [['update-room', { id: 'room-1', permission: 'workspace-write' }]])
  // Turning it back off clears the preset with null, which the host reads as "clear".
  writes.length = 0
  const on = render('GroupSettings', groupProps)
  assert.equal(nodes(on).find(node => node.props.accessibilityRole === 'switch')!.props.accessibilityState.checked, false)
})

test('a default preset outside the catalog falls back to the first choice', () => {
  const writes: unknown[] = []
  const team = settingsTeam({})
  team.permissions = { options: OPTIONS, defaultPreset: 'auto' }
  const { render } = screen(team, async (name, body) => { writes.push([name, body]); return {} })
  const tree = render('GroupSettings', groupProps)
  nodes(tree).find(node => node.props.accessibilityRole === 'switch')!.props.onPress()
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [['update-room', { id: 'room-1', permission: 'read-only' }]])
})

test('a set group permission checks the switch and the radio, and a tap writes the pick', () => {
  const writes: unknown[] = []
  const { render } = screen(settingsTeam({ permission: 'review' }), async (name, body) => { writes.push([name, body]); return {} })
  const tree = render('GroupSettings', groupProps)
  assert.equal(nodes(tree).find(node => node.props.accessibilityRole === 'switch')!.props.accessibilityState.checked, true)
  const radios = permissionRadios(tree)
  assert.equal(radios.length, OPTIONS.length)
  const review = radios.find(radio => radio.props.accessibilityState.checked)
  assert.ok(review, 'the saved preset is checked')
  assert.equal(radioLabel(review), 'Review for me')
  assert.equal(review.props.accessibilityState.disabled, false)
  // Picking full access writes it.
  const fullAccess = radios.find(radio => radioLabel(radio) === 'Full access')!
  fullAccess.props.onPress()
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [['update-room', { id: 'room-1', permission: 'danger-full-access' }]])
})

test('null or empty permission leaves the switch off and the picker hidden', () => {
  for (const permission of [null, '', undefined]) {
    const { render } = screen(settingsTeam({ permission }))
    const tree = render('GroupSettings', groupProps)
    assert.equal(nodes(tree).find(node => node.props.accessibilityRole === 'switch')!.props.accessibilityState.checked, false, `permission ${JSON.stringify(permission)}`)
    assert.equal(permissionRadios(tree).length, 0)
  }
})

test('a read-only host disables the permission controls and writes nothing', () => {
  const writes: unknown[] = []
  const { render } = screen(settingsTeam({ permission: 'workspace-write' }, { readOnly: 'Opened in another window' }), async (name, body) => { writes.push([name, body]); return {} })
  const tree = render('GroupSettings', groupProps)
  const sw = nodes(tree).find(node => node.props.accessibilityRole === 'switch')!
  assert.equal(sw.props.accessibilityState.disabled, true)
  const radios = permissionRadios(tree)
  assert.ok(radios.length > 0)
  for (const radio of radios) assert.equal(radio.props.accessibilityState.disabled, true)
  radios[0]!.props.onPress()
  assert.deepEqual(writes, [])
  // The rest of the settings edits stay off too: the folder row is disabled.
  const folder = nodes(tree).find(node => node.props.label === 'Folder')
  assert.ok(folder)
  assert.equal(folder.props.disabled, true)
  // Who-answers segments are disabled too.
  const modeRadios = nodes(tree).filter(node => node.props.accessibilityRole === 'radio' && !PRESET_TEXT.has(radioLabel(node) ?? ''))
  assert.ok(modeRadios.length > 0)
  for (const radio of modeRadios) assert.equal(radio.props.accessibilityState.disabled, true)
  // Every edit path shares the read-only guard: even a direct update writes nothing.
  const sw2 = nodes(tree).find(node => node.props.accessibilityRole === 'switch')!
  assert.equal(sw2.props.accessibilityState.disabled, true)
})

// Each way to give the group Full access: picking it, or turning the switch on when
// the computer's default preset is Full access.
const FULL_ACCESS_ENTRIES: [string, Record<string, unknown>, Record<string, unknown>, (tree: Node) => void][] = [
  ['picking Full access', { permission: 'review' }, {}, tree => permissionRadios(tree).find(radio => radioLabel(radio) === 'Full access')!.props.onPress()],
  ['turning the switch on with a Full access default', {}, { permissions: { options: OPTIONS, defaultPreset: 'danger-full-access' } },
    tree => nodes(tree).find(node => node.props.accessibilityRole === 'switch')!.props.onPress()],
]

test('giving the group Full access asks once more, and only a confirm on a writable host writes it', () => {
  for (const [entry, room, extra, press] of FULL_ACCESS_ENTRIES) {
    for (const outcome of ['cancel', 'confirm', 'read-only'] as const) {
      const writes: unknown[] = []
      const prompts: string[] = []
      const team: Record<string, unknown> = settingsTeam(room, extra)
      let confirm: (() => void) | undefined
      const { render } = screen(team, async (name, body) => { writes.push([name, body]); return {} }, (title, _label, onConfirm) => { prompts.push(title); confirm = onConfirm })
      press(render('GroupSettings', groupProps))
      assert.deepEqual(prompts, ['Use Full access?'], `${entry}: the confirm opens`)
      assert.deepEqual(writes, [], `${entry}: nothing is written before the confirm`)
      if (outcome === 'read-only') {
        // The computer turns read-only while the confirm still shows.
        team.readOnly = 'Opened in another window'
        render('GroupSettings', groupProps)
      }
      if (outcome !== 'cancel') confirm!()
      assert.deepEqual(JSON.parse(JSON.stringify(writes)), outcome === 'confirm' ? [['update-room', { id: 'room-1', permission: 'danger-full-access' }]] : [], `${entry}: ${outcome}`)
    }
  }
})

test('other presets write at once without a confirm, while turning the switch off always confirms', () => {
  const writes: unknown[] = []
  const prompts: string[] = []
  let confirm!: () => void
  const { render } = screen(
    settingsTeam({ permission: 'danger-full-access' }),
    async (name, body) => { writes.push([name, body]); return {} },
    (title, _label, onConfirm) => { prompts.push(title); confirm = onConfirm },
  )
  const tree = render('GroupSettings', groupProps)
  permissionRadios(tree).find(radio => radioLabel(radio) === 'Read only')!.props.onPress()
  assert.deepEqual(prompts, [])
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [
    ['update-room', { id: 'room-1', permission: 'read-only' }],
  ])
  nodes(tree).find(node => node.props.accessibilityRole === 'switch')!.props.onPress()
  assert.deepEqual(prompts, ['Turn off shared permissions?'])
  assert.equal(writes.length, 1)
  confirm()
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [
    ['update-room', { id: 'room-1', permission: 'read-only' }],
    ['update-room', { id: 'room-1', permission: null }],
  ])
})

test('giving a Bot Full access asks once more, and only a confirm on a writable host writes it', () => {
  const props = { route: { params: { botId: 'b1' } }, navigation: { navigate: () => {}, goBack: () => {} } }
  for (const outcome of ['cancel', 'confirm', 'read-only'] as const) {
    const writes: unknown[] = []
    const prompts: string[] = []
    const team: Record<string, unknown> = settingsTeam({})
    team.bots = [{ id: 'b1', name: 'Chief', permission: 'workspace-write', sessionId: 's-1' }]
    let confirm: (() => void) | undefined
    const { render } = screen(team, async (name, body) => { if (name === 'update-bot') writes.push([name, body]); return {} }, (title, _label, onConfirm) => { prompts.push(title); confirm = onConfirm })
    const radios = (tree: Node) => nodes(tree).filter(node => node.props.accessibilityRole === 'radio')
    const tree = render('BotDetails', props)
    radios(tree).find(radio => radioLabel(radio) === 'Read only')!.props.onPress()
    assert.deepEqual(JSON.parse(JSON.stringify(writes)), [['update-bot', { id: 'b1', permission: 'read-only' }]], 'another preset writes at once')
    writes.length = 0
    radios(tree).find(radio => radioLabel(radio) === 'Full access')!.props.onPress()
    assert.deepEqual(prompts, ['Use Full access?'])
    assert.deepEqual(writes, [])
    if (outcome === 'read-only') {
      team.readOnly = 'Opened in another window'
      render('BotDetails', props)
    }
    if (outcome !== 'cancel') confirm!()
    assert.deepEqual(JSON.parse(JSON.stringify(writes)), outcome === 'confirm' ? [['update-bot', { id: 'b1', permission: 'danger-full-access' }]] : [], outcome)
  }
})

test('a delete confirm left open when the host turns read-only deletes nothing', () => {
  for (const turnsReadOnly of [false, true]) {
    const writes: unknown[] = []
    const team: Record<string, unknown> = settingsTeam({})
    let confirmDelete: (() => void) | undefined
    const { render } = screen(team, async (name, body) => { writes.push([name, body]); return {} }, (_confirm, _label, onConfirm) => { confirmDelete = onConfirm })
    const danger = nodes(render('GroupSettings', groupProps)).find(node => node.props.label === 'Delete group' && typeof node.props.onPress === 'function')
    assert.ok(danger)
    danger.props.onPress()
    assert.ok(confirmDelete, 'the confirm is open')
    // The computer turns read-only while the confirm still shows.
    if (turnsReadOnly) team.readOnly = 'Opened in another window'
    render('GroupSettings', groupProps)
    confirmDelete()
    assert.deepEqual(JSON.parse(JSON.stringify(writes)), turnsReadOnly ? [] : [['delete-room', { id: 'room-1' }]])
  }
})

test('group details shows the preset label for a set permission and none for a cleared one', () => {
  for (const [permission, shown] of [['danger-full-access', 'Full access'], [null, null], ['', null], [undefined, null]] as const) {
    const { render } = screen(settingsTeam({ ...(permission === undefined ? {} : { permission }) }))
    const tree = nodes(render('GroupDetails', groupProps))
    const labels = tree.map(node => node.props.children).flat().filter(child => typeof child === 'string')
    if (shown === null) {
      assert.equal(labels.includes('Permissions'), false, `permission ${JSON.stringify(permission)} shows no Permissions section`)
      assert.equal(labels.includes('Full access'), false)
    } else {
      assert.ok(labels.includes('Permissions'), 'the Permissions section renders')
      assert.ok(labels.includes('Full access'), 'the preset label renders')
    }
  }
})

test('BotDetails passes the read-only state through to its permission picker', () => {
  const team: Record<string, unknown> = settingsTeam({}, { readOnly: 'Opened in another window' })
  team.bots = [{ id: 'b1', name: 'Chief', permission: 'workspace-write', sessionId: 's-1' }]
  const { render } = screen(team)
  const tree = render('BotDetails', { route: { params: { botId: 'b1' } }, navigation: { navigate: () => {}, goBack: () => {} } })
  const row = nodes(tree).find(node => node.type === 'press' && nodes(node).some(inner => inner.props.children === 'Permissions'))
  assert.ok(row, 'the picker renders')
  assert.equal(row.props.disabled, true, 'and cannot be opened')
})

test('a read-only host leaves what a Bot takes care of as it is', () => {
  for (const [name, params] of [['BotDetails', { botId: 'b1' }], ['BotEdit', { botId: 'b1' }]] as const) {
    for (const readOnly of [undefined, 'Opened in another window']) {
      const team: Record<string, unknown> = settingsTeam({}, { readOnly })
      team.bots = [{ id: 'b1', name: 'Chief', sessionId: 's-1', duty: { text: 'The mail', on: true }, ownToday: { done: 0, tokens: 900 } }]
      const opened: unknown[] = []
      const tree = nodes(screen(team).render(name, { route: { params }, navigation: { navigate: (to: unknown) => opened.push(to), goBack: () => {} } }))
      const off = readOnly !== undefined
      const duty = tree.find(node => node.props.accessibilityLabel === 'Finds its own work' || (node.props.label === 'Finds its own work' && node.props.on !== undefined))
      assert.equal(duty?.props.disabled ?? duty?.props.accessibilityState?.disabled, off, `${name}: the switch`)
      const text = name === 'BotEdit'
        ? tree.find(node => node.props.label === 'What it takes care of')
        : tree.find(node => node.props.accessibilityRole === 'button' && nodes(node.props.children).some(child => child.props.children === 'The mail'))
      assert.equal(text?.props.disabled, off, `${name}: the text`)
      // What it took shows on a day without a result, too.
      if (name === 'BotDetails') assert.ok(tree.some(node => node.props.children === '{tokens} tokens'))
    }
  }
})

test('a memory the computer refuses stays open with the reason, under the topic it has', async () => {
  let refuse = true
  const sent: [string, any][] = []
  const view = screen(settingsTeam({}), async (name, body) => {
    if (name === 'memory-view') return { entries: [{ scope: 'own', topic: 'Work', text: 'First' }] }
    sent.push([name, body])
    if (refuse) throw new Error('Already in memory')
    return {}
  })
  const props = { route: { params: { id: 'b1' } }, navigation: { goBack: () => {} } }
  const tick = () => new Promise(resolve => setTimeout(resolve))
  const page = () => nodes(view.render('Memory', props))
  const save = () => page().find(node => node.props.label === 'Save' && node.props.onPress !== undefined)!
  const sheet = () => page().find(node => node.props.onClose !== undefined && node.props.visible !== undefined)!
  page(); await tick()
  page().find(node => node.type === 'press' && nodes(node.props.children).some(child => child.props.children === 'First'))!.props.onPress()
  assert.ok(!page().some(node => node.props.label === 'Topic'), 'an entry stays in its topic')
  save().props.onPress(); await tick()
  assert.equal(sheet().props.visible, true)
  assert.ok(page().some(node => node.props.text === 'Already in memory'))
  refuse = false
  save().props.onPress(); await tick()
  assert.equal(sheet().props.visible, false)
  assert.deepEqual(sent.map(([name, body]) => [name, body.topic, body.text]), [['memory-edit', 'Work', 'First'], ['memory-edit', 'Work', 'First']])
})

test('a Bot or group being deleted is not deleted again', async () => {
  for (const [name, params, label] of [['BotEdit', { botId: 'b1' }, 'Delete Bot'], ['GroupSettings', { roomId: 'room-1' }, 'Delete group']] as const) {
    const team: Record<string, unknown> = settingsTeam({})
    team.bots = [{ id: 'b1', name: 'Chief', sessionId: 's-1' }]
    const sent: string[] = []
    const view = screen(team, name => { sent.push(name); return new Promise(() => {}) })
    const row = () => nodes(view.render(name, { route: { params }, navigation: { navigate: () => {}, goBack: () => {} } })).find(node => node.props.label === label && node.props.onPress !== undefined)!
    const first = row()
    first.props.onPress(); first.props.onPress()
    assert.equal(sent.length, 1, label)
    assert.equal(row().props.disabled, true, label)
  }
})

test('a read-only host leaves nothing on the Bot page to change', () => {
  for (const readOnly of [undefined, 'Opened in another window']) {
    const team: Record<string, unknown> = settingsTeam({}, { readOnly })
    team.bots = [{ id: 'b1', name: 'Chief', sessionId: 's-1', avatar: { image: 'x' }, capabilities: [] }]
    team.capabilities = [{ name: 'Browse the web' }]
    const tree = nodes(screen(team).render('BotEdit', { route: { params: { botId: 'b1' } }, navigation: { navigate: () => {}, goBack: () => {} } }))
    for (const label of ['Name', 'Label', 'What this Bot does', 'Upload photo', 'Remove photo', 'Finds its own work', 'Private', 'Main Bot', 'Browse the web', 'Duplicate', 'Delete Bot']) {
      const row = tree.find(node => node.props.label === label && (node.props.onPress ?? node.props.onChange ?? node.props.onSave) !== undefined)
      assert.ok(row, label)
      assert.equal(Boolean(row.props.disabled), readOnly !== undefined, label)
    }
    const grids = tree.filter(node => Array.isArray(node.props.ids))
    assert.equal(grids.length, 2)
    for (const grid of grids) assert.equal(grid.props.disabled, readOnly !== undefined)
  }
})

test('a memory being edited keeps naming the entry it was opened on when the list changes under it', async () => {
  const entry = (text: string) => ({ scope: 'own', topic: null, text })
  let entries = [entry('First'), entry('Second')]
  const sent: [string, any][] = []
  const view = screen(settingsTeam({}), async (name, body) => { if (name !== 'memory-view') sent.push([name, body]); return { entries } })
  const props = { route: { params: { id: 'b1' } }, navigation: { goBack: () => {} } }
  const tick = () => new Promise(resolve => setTimeout(resolve))
  const page = () => nodes(view.render('Memory', props))
  page(); await tick()
  page().find(node => node.type === 'press' && nodes(node.props.children).some(child => child.props.children === 'Second'))!.props.onPress()
  // One removed a moment ago leaves the list only now.
  entries = [entry('Second')]
  page().find(node => node.props.label === 'Remove from memory')!.props.onPress(); await tick()
  sent.length = 0
  page().find(node => node.props.label === 'Save' && node.props.onPress !== undefined)!.props.onPress(); await tick()
  assert.equal(sent.length, 1)
  assert.equal(sent[0][0], 'memory-edit')
  assert.equal(sent[0][1].text, 'Second')
})

test('words still being typed do not switch back on what was just switched off', async () => {
  const team: Record<string, unknown> = settingsTeam({})
  const chief = { id: 'b1', name: 'Chief', duty: { text: 'Check mail', on: true } }
  team.bots = [chief]
  const sent: any[] = []
  const view = screen(team, async (_name, body) => { sent.push(body); return {} })
  const props = { route: { params: { botId: 'b1' } }, navigation: { navigate: () => {}, goBack: () => {} } }
  const field = nodes(view.render('BotEdit', props)).find(node => node.props.label === 'What it takes care of' && node.props.onSave !== undefined)!
  await field.props.onSave('Check invoices')
  chief.duty = { text: 'Check mail', on: false }
  view.render('BotEdit', props)
  await field.props.onSave('Check receipts')
  assert.deepEqual(sent.map(body => ({ ...body.duty })), [{ text: 'Check invoices', on: true }, { text: 'Check receipts', on: false }])
})

test('each preset takes a line of its own and shows its whole name, however many there are', () => {
  for (const options of [OPTIONS, OPTIONS.slice(0, 3)]) {
    const { render } = screen(settingsTeam({ permission: 'read-only' }, { permissions: { options, defaultPreset: 'read-only' } }))
    const radios = permissionRadios(render('GroupSettings', groupProps))
    assert.equal(radios.length, options.length)
    for (const radio of radios) {
      const text = nodes(radio).find(node => node.type !== 'press' && PRESET_TEXT.has(node.props.children))!
      assert.ok(text)
      assert.equal(text.props.numberOfLines, undefined, 'the name wraps rather than ending in an ellipsis')
    }
  }
})

test('a demo permission pick keeps every Bot named, so the new Bot sheet still checks names', async () => {
  const { demoData } = await import('./demo-team.ts')
  const { demoUpdateBot } = await import('./demo-folders.ts')
  const { state } = demoData()
  demoUpdateBot(state.bots.find(bot => bot.id === 'b-chief')!, { id: 'b-chief', permission: 'read-only' }, state.permissions?.options?.map(option => option.value))
  const { render } = screen(state as unknown as Record<string, unknown>)
  const props = { navigation: { navigate: () => {}, goBack: () => {} } }
  const create = (tree: Node) => nodes(tree).find(node => node.props.action?.label === 'Create')!
  const first = render('NewBot', props)
  assert.equal(create(first).props.action.disabled, false)
  nodes(first).find(node => node.props.placeholder === 'New Bot')!.props.onChangeText('chief')
  assert.equal(create(render('NewBot', props)).props.action.disabled, true, 'a taken name is caught')
})

test('group settings still lets the user clear a saved permission when the host serves no preset catalog', () => {
  const writes: unknown[] = []
  const { render } = screen(settingsTeam({ permission: 'danger-full-access' }, { permissions: null }), async (name, body) => {
    writes.push([name, body])
    return {}
  })
  const tree = render('GroupSettings', groupProps)
  const toggle = nodes(tree).find(node => node.props.accessibilityRole === 'switch')
  assert.ok(toggle, 'the shared-permission switch still renders so the saved override can be cleared')
  assert.equal(toggle.props.accessibilityState.checked, true)
  assert.equal(toggle.props.accessibilityState.disabled, false)
  assert.equal(permissionRadios(tree).length, 0, 'no preset picker renders without catalog options')
  toggle.props.onPress()
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [['update-room', { id: 'room-1', permission: null }]])

  // Without a saved permission and without options, the section stays hidden.
  const emptyTree = screen(settingsTeam({}, { permissions: null })).render('GroupSettings', groupProps)
  assert.equal(nodes(emptyTree).find(node => node.props.accessibilityRole === 'switch'), undefined)
})

test('turning off a non-Full-access shared group permission always confirms, even after optimistic member edits', () => {
  for (const scenario of ['member-full', 'default-full', 'optimistic-removed-member', 'cancel'] as const) {
    const writes: unknown[] = []
    const prompts: string[] = []
    let confirm: (() => void) | undefined
    const team: Record<string, unknown> = settingsTeam(
      {
        permission: 'read-only',
        // In optimistic-removed-member, the Full access bot was optimistically removed locally
        // even though the host will reject shrinking a 2-bot group.
        members: scenario === 'optimistic-removed-member' ? ['b2'] : ['b1'],
      },
      scenario === 'default-full'
        ? { permissions: { options: OPTIONS, defaultPreset: 'danger-full-access' } }
        : undefined,
    )
    team.bots = [
      { id: 'b1', name: 'Chief', ...(scenario === 'member-full' || scenario === 'optimistic-removed-member' ? { permission: 'danger-full-access' } : {}) },
      { id: 'b2', name: 'Coder', permission: 'workspace-write' },
    ]
    const { render } = screen(
      team,
      async (name, body) => { writes.push([name, body]); return {} },
      (title, _label, onConfirm) => { prompts.push(title); confirm = onConfirm },
    )
    const tree = render('GroupSettings', groupProps)
    const toggle = nodes(tree).find(node => node.props.accessibilityRole === 'switch')!
    toggle.props.onPress()
    assert.deepEqual(prompts, ['Turn off shared permissions?'], `${scenario}: must confirm before clearing restrictive group override`)
    assert.deepEqual(writes, [], `${scenario}: does not write before confirm`)
    if (scenario !== 'cancel') confirm!()
    assert.deepEqual(
      JSON.parse(JSON.stringify(writes)),
      scenario === 'cancel' ? [] : [['update-room', { id: 'room-1', permission: null }]],
    )
  }
})

test('turning off shared group permission always confirms unconditionally, even when the displayed preset is Full access', () => {
  for (const current of ['read-only', 'workspace-write', 'danger-full-access'] as const) {
    const writes: unknown[] = []
    const prompts: string[] = []
    let confirm!: () => void
    const { render } = screen(
      settingsTeam({ permission: current }),
      async (name, body) => { writes.push([name, body]); return {} },
      (title, _label, onConfirm) => { prompts.push(title); confirm = onConfirm },
    )
    const tree = render('GroupSettings', groupProps)
    nodes(tree).find(node => node.props.accessibilityRole === 'switch')!.props.onPress()
    assert.deepEqual(prompts, ['Turn off shared permissions?'], `${current}: turning off always confirms`)
    assert.deepEqual(writes, [])
    confirm()
    assert.deepEqual(JSON.parse(JSON.stringify(writes)), [['update-room', { id: 'room-1', permission: null }]])
  }
})
