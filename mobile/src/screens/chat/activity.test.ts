import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import {
  ACTIVITY_EXIT_GRACE_MS,
  ACTIVITY_FADE_MS,
  ACTIVITY_PHRASE_HOLD_MS,
  RECONNECT_BANNER_DELAY_MS,
  resolveActivityTransition,
  resolveHeaderBannerMode,
  shouldShowReconnectImmediately,
  type ActivitySnapshot,
  type ActivityTarget,
} from './activity.ts'

const idle: ActivitySnapshot = { entry: null, visible: false, shownAt: 0 }
const botA = { id: 'b-river', name: 'River' }
const botB = { id: 'b-coder', name: 'Coder' }

test('entering from idle displays status immediately without artificial delay', () => {
  const target = { bot: botA, doing: 'Thinking about it', state: 'thinking' }
  const next = resolveActivityTransition(idle, target, 1_000)
  assert.deepEqual(next.snapshot, { entry: target, visible: true, shownAt: 1_000 })
  assert.equal(next.swapAfterMs, null)
  assert.equal(next.hideAfterMs, null)
})

test('rapid phrase changes on the same Bot wait out ACTIVITY_PHRASE_HOLD_MS', () => {
  const first = { bot: botA, doing: 'Thinking about it', state: 'thinking' }
  const current: ActivitySnapshot = { entry: first, visible: true, shownAt: 1_000 }
  const second = { bot: botA, doing: 'Checking memory', state: 'searching' }

  const tooSoon = resolveActivityTransition(current, second, 1_250)
  assert.equal(tooSoon.snapshot.entry?.doing, 'Thinking about it')
  assert.equal(tooSoon.swapAfterMs, ACTIVITY_PHRASE_HOLD_MS - 250)
  assert.equal(tooSoon.hideAfterMs, null)

  const afterHold = resolveActivityTransition(current, second, 1_000 + ACTIVITY_PHRASE_HOLD_MS)
  assert.deepEqual(afterHold.snapshot, { entry: second, visible: true, shownAt: 1_000 + ACTIVITY_PHRASE_HOLD_MS })
  assert.equal(afterHold.swapAfterMs, null)
})

test('switching active group speaker updates immediately without waiting for phrase hold', () => {
  const current: ActivitySnapshot = {
    entry: { bot: botA, doing: 'River · Thinking about it', state: 'thinking' },
    visible: true,
    shownAt: 1_000,
  }
  const speakerB = { bot: botB, doing: 'Coder · Writing a file', state: 'working' }
  const next = resolveActivityTransition(current, speakerB, 1_100)
  assert.deepEqual(next.snapshot, { entry: speakerB, visible: true, shownAt: 1_100 })
  assert.equal(next.swapAfterMs, null)
})

test('dropping to null holds the current row for ACTIVITY_EXIT_GRACE_MS and cancels if work resumes', () => {
  const active = { bot: botA, doing: 'Checking memory', state: 'searching' }
  const current: ActivitySnapshot = { entry: active, visible: true, shownAt: 2_000 }

  const leaving = resolveActivityTransition(current, null, 2_200)
  assert.equal(leaving.snapshot, current)
  assert.equal(leaving.hideAfterMs, ACTIVITY_EXIT_GRACE_MS)

  // Resuming with the same display mid-fade restores visibility without resetting entry.
  const fading: ActivitySnapshot = { entry: active, visible: false, shownAt: 2_000 }
  const resumed = resolveActivityTransition(fading, { ...active }, 2_900)
  assert.equal(resumed.snapshot.visible, true)
  assert.equal(resumed.snapshot.entry?.doing, 'Checking memory')
  assert.equal(resumed.hideAfterMs, null)

  // Already hidden/idle does not reschedule another hide timer.
  const stayedHidden = resolveActivityTransition(fading, null, 2_950)
  assert.equal(stayedHidden.hideAfterMs, null)
  assert.equal(resolveActivityTransition(idle, null, 3_000).hideAfterMs, null)
})

test('same display with updated Bot reference refreshes bot object without resetting shownAt', () => {
  const botARefreshed = { id: 'b-river', name: 'River v2' }
  const current: ActivitySnapshot = {
    entry: { bot: botA, doing: 'Thinking about it', state: 'thinking' },
    visible: true,
    shownAt: 5_000,
  }
  const next = resolveActivityTransition(current, { bot: botARefreshed, doing: 'Thinking about it', state: 'thinking' }, 5_400)
  assert.equal(next.snapshot.entry?.bot, botARefreshed)
  assert.equal(next.snapshot.shownAt, 5_000)
})

test('header reconnect banner shows immediately only for account auth errors and keeps authError in flow', () => {
  assert.equal(shouldShowReconnectImmediately({ hasTeam: true, online: false, hasAuthError: true }), true)
  assert.equal(shouldShowReconnectImmediately({ hasTeam: true, online: false, hasAuthError: false }), false)
  assert.equal(shouldShowReconnectImmediately({ hasTeam: true, online: true, hasAuthError: true }), false)
  assert.equal(shouldShowReconnectImmediately({ hasTeam: false, online: false, hasAuthError: true }), false)

  assert.equal(resolveHeaderBannerMode({ hasTeam: true, online: false, hasAuthError: true, delayedOffline: false }), 'auth-inline')
  assert.equal(resolveHeaderBannerMode({ hasTeam: true, online: false, hasAuthError: true, delayedOffline: true }), 'auth-inline')
  assert.equal(resolveHeaderBannerMode({ hasTeam: true, online: false, hasAuthError: false, delayedOffline: false }), 'none')
  assert.equal(resolveHeaderBannerMode({ hasTeam: true, online: false, hasAuthError: false, delayedOffline: true }), 'reconnecting-float')
  assert.equal(resolveHeaderBannerMode({ hasTeam: true, online: true, hasAuthError: true, delayedOffline: true }), 'none')
  assert.equal(resolveHeaderBannerMode({ hasTeam: false, online: false, hasAuthError: true, delayedOffline: true }), 'none')
})

interface VNode {
  type: unknown
  props: Record<string, unknown>
  children: unknown[]
}

function createVNode(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode {
  return { type, props: props ?? {}, children: children.flat(Infinity) }
}

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {}
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map(flattenStyle))
  }
  return typeof style === 'object' ? { ...(style as Record<string, unknown>) } : {}
}

function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  const v = node as VNode
  return (v.children ?? []).map(textOf).join('')
}

function findNodes(
  node: unknown,
  predicate: (v: VNode, ancestors: VNode[]) => boolean,
  ancestors: VNode[] = [],
  out: Array<{ node: VNode; ancestors: VNode[] }> = [],
): Array<{ node: VNode; ancestors: VNode[] }> {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, predicate, ancestors, out)
    return out
  }
  const v = node as VNode
  if (predicate(v, ancestors)) out.push({ node: v, ancestors })
  const nextAncestors = [...ancestors, v]
  for (const child of v.children ?? []) findNodes(child, predicate, nextAncestors, out)
  return out
}

function mountHeaderHarness(teamState: { team: unknown; online: boolean; authError: boolean; error: string | null }) {
  const src = readFileSync(new URL('../../nav/ShellB.tsx', import.meta.url), 'utf8')
  const headerStart = src.indexOf('function Header(')
  const headerEnd = src.indexOf('\nfunction ChatScreenB(', headerStart)
  const stylesStart = src.indexOf('\nconst styles = StyleSheet.create(')
  assert.ok(headerStart !== -1 && headerEnd > headerStart && stylesStart > headerEnd, 'Header and styles located in ShellB.tsx')

  const snippet = `${src.slice(headerStart, headerEnd)}\n${src.slice(stylesStart)}`
  const js = ts.transpileModule(snippet, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
      jsx: ts.JsxEmit.React,
    },
  }).outputText

  let now = 1_000
  let nextId = 1
  const timers = new Map<number, { due: number; fn: () => void }>()
  const states: unknown[] = []
  let stateCursor = 0
  let lastDeps: unknown[] | undefined
  let cleanup: (() => void) | undefined
  let pendingEffect: (() => void) | undefined
  const currentTeam = { ...teamState }

  const palette = {
    main: '#fff', card: '#fafafa', line2: '#ddd', ink: '#111', ink2: '#444', ink3: '#888', accent: '#06f', danger: '#e02135',
  }

  const Header = runInNewContext(`(() => {\n${js}\nreturn Header;\n})()`, {
    React: { createElement: createVNode },
    NOTICE_AVATAR: 40,
    StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
    View: 'View',
    Pressable: 'Pressable',
    Text: 'Text',
    ActivityIndicator: 'ActivityIndicator',
    MenuIcon: 'MenuIcon',
    SideIcon: 'SideIcon',
    IconButton: 'IconButton',
    Press: 'Press',
    ChatTitle: 'ChatTitle',
    ComputerControl: 'ComputerControl',
    shadow: () => ({}),
    radius: {},
    typeScale: { headerTitle: {}, caption: {} },
    t: (s: string) => s,
    pendingCountOf: () => 0,
    useTheme: () => ({ p: palette }),
    useTeam: () => currentTeam,
    useSafeAreaInsets: () => ({ top: 24, bottom: 0, left: 0, right: 0 }),
    RECONNECT_BANNER_DELAY_MS,
    shouldShowReconnectImmediately,
    resolveHeaderBannerMode,
    useState(init: unknown) {
      const idx = stateCursor++
      if (states.length <= idx) states.push(typeof init === 'function' ? (init as () => unknown)() : init)
      return [states[idx], (next: unknown) => {
        states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[idx]) : next
      }]
    },
    useEffect(effect: () => (() => void) | undefined, deps: unknown[]) {
      const changed = lastDeps === undefined || deps.length !== lastDeps.length || deps.some((d, i) => !Object.is(d, lastDeps![i]))
      if (!changed) return
      pendingEffect = () => {
        cleanup?.()
        cleanup = undefined
        lastDeps = deps
        cleanup = effect()
      }
    },
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++
      timers.set(id, { due: now + Math.max(0, ms), fn })
      return id
    },
    clearTimeout(id: number) {
      timers.delete(id)
    },
  }) as (props: Record<string, unknown>) => VNode

  const render = (props: Record<string, unknown>) => {
    stateCursor = 0
    const tree = Header(props)
    if (pendingEffect) {
      const run = pendingEffect
      pendingEffect = undefined
      run()
    }
    return tree
  }
  const advance = (ms: number) => {
    const targetTime = now + ms
    while (true) {
      let earliest: [number, { due: number; fn: () => void }] | undefined
      for (const entry of timers.entries()) {
        if (entry[1].due <= targetTime && (earliest === undefined || entry[1].due < earliest[1].due)) {
          earliest = entry
        }
      }
      if (earliest === undefined) break
      timers.delete(earliest[0])
      now = earliest[1].due
      earliest[1].fn()
    }
    now = targetTime
  }
  const setTeamState = (patch: Partial<typeof currentTeam>) => Object.assign(currentTeam, patch)
  return { render, advance, setTeamState }
}

test('ShellB Header keeps interactive authError Sign in button inside Header layout bounds and floats only read-only Reconnecting', () => {
  let signInClicks = 0
  const h = mountHeaderHarness({
    team: { bots: [] },
    online: false,
    authError: true,
    error: 'Sign-in expired',
  })
  const props = { title: 'Chief', onMenu: () => {}, onSignIn: () => { signInClicks += 1 } }
  const authTree = h.render(props)

  const signInMatches = findNodes(authTree, v => v.type === 'Pressable' && textOf(v) === 'Sign in')
  assert.equal(signInMatches.length, 1, 'authError banner must render a Sign in Pressable')
  const { node: signInBtn, ancestors } = signInMatches[0]

  for (const ancestor of ancestors) {
    const flat = flattenStyle(ancestor.props.style)
    assert.notEqual(
      flat.position,
      'absolute',
      'Sign in Pressable must not be inside an absolutely positioned overflow wrapper outside Header native touch bounds',
    )
    assert.notEqual(
      flat.top,
      '100%',
      'Sign in Pressable must not be shifted to top: 100% outside Header native touch bounds',
    )
    assert.notEqual(ancestor.props.pointerEvents, 'none', 'Sign in Pressable must remain touchable')
  }
  ;(signInBtn.props.onPress as () => void)()
  assert.equal(signInClicks, 1)

  // Non-auth offline state delays banner, then shows a non-interactive floating Reconnecting… overlay.
  h.setTeamState({ authError: false, error: null })
  const beforeDelay = h.render(props)
  assert.equal(findNodes(beforeDelay, v => textOf(v) === 'Reconnecting…' && v.type === 'Text').length, 0)

  h.advance(RECONNECT_BANNER_DELAY_MS)
  const afterDelay = h.render(props)
  const reconnecting = findNodes(afterDelay, v => v.type === 'Text' && textOf(v) === 'Reconnecting…')
  assert.equal(reconnecting.length, 1, 'Reconnecting… banner appears after RECONNECT_BANNER_DELAY_MS')
  const floatAncestor = reconnecting[0].ancestors.find((a) => {
    const flat = flattenStyle(a.props.style)
    return flat.position === 'absolute' && flat.top === '100%'
  })
  assert.ok(floatAncestor, 'read-only Reconnecting… remains in floating overlay to avoid layout jump')
  assert.equal(floatAncestor.props.pointerEvents, 'none', 'floating Reconnecting… must be pointerEvents="none"')
  assert.equal(
    findNodes(floatAncestor, v => v.type === 'Pressable').length,
    0,
    'floating overflow container must never host interactive Pressable buttons',
  )
})

test('SecretBody and ComputerAskBody guard against same-frame double-taps with synchronous busyRef', async () => {
  const src = readFileSync(new URL('./pending-cards.tsx', import.meta.url), 'utf8')
  const secretStart = src.indexOf('export function SecretBody(')
  const secretEnd = src.indexOf('\n// The title of a secret card', secretStart)
  const askStart = src.indexOf('export function ComputerAskBody(')
  const askEnd = src.indexOf('\nexport function ComputerHoldBody(', askStart)
  assert.ok(secretStart !== -1 && secretEnd > secretStart && askStart !== -1 && askEnd > askStart, 'bodies located in pending-cards.tsx')

  const snippet = `${src.slice(secretStart, secretEnd).replace('export function SecretBody', 'function SecretBody')}\n${src.slice(askStart, askEnd).replace('export function ComputerAskBody', 'function ComputerAskBody')}`
  const js = ts.transpileModule(snippet, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
      jsx: ts.JsxEmit.React,
    },
  }).outputText

  const makeEnv = () => {
    const states: unknown[] = []
    const refs: Array<{ current: unknown }> = []
    const effectDeps: Array<unknown[] | undefined> = []
    let sc = 0
    let rc = 0
    let ec = 0
    const palette = { card: '#fff', line: '#ddd', ink: '#111', ink2: '#444', ink3: '#888', hover: '#eee', accent: '#06f', accentInk: '#fff', danger: '#e02135' }
    const cards = runInNewContext(`(() => {\n${js}\nreturn { SecretBody, ComputerAskBody };\n})()`, {
      React: { createElement: createVNode },
      Platform: { OS: 'android' },
      Haptics: { notificationAsync: async () => {}, NotificationFeedbackType: { Success: 's', Warning: 'w' } },
      canCallEndpoint: () => true,
      useSensitiveWipe: () => {},
      DeepViewMetaChip: 'DeepViewMetaChip',
      DeepViewButton: 'DeepViewButton',
      View: 'View',
      Text: 'Text',
      TextInput: 'TextInput',
      Pressable: 'Pressable',
      styles: { secretInput: {}, answerRow: {}, answerRowNoMargin: {} },
      type: { settingsRow: {}, small: {}, caption: {} },
      t: (s: string) => s,
      useState(init: unknown) {
        const idx = sc++
        if (states.length <= idx) states.push(typeof init === 'function' ? (init as () => unknown)() : init)
        return [states[idx], (next: unknown) => {
          states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[idx]) : next
        }]
      },
      useRef(init: unknown) {
        const idx = rc++
        if (refs.length <= idx) refs.push({ current: init })
        return refs[idx]
      },
      useEffect(fn: () => void, deps?: unknown[]) {
        const idx = ec++
        const prev = effectDeps[idx]
        const changed = prev === undefined || deps === undefined || prev.length !== deps.length || deps.some((d, i) => !Object.is(d, prev[i]))
        effectDeps[idx] = deps
        if (changed) fn()
      },
    }) as { SecretBody: (p: Record<string, unknown>) => VNode; ComputerAskBody: (p: Record<string, unknown>) => VNode }
    return { cards, palette, resetCursors: () => { sc = 0; rc = 0; ec = 0 } }
  }

  // SecretBody: rapid double-tap before React re-renders sends only once.
  const secretCalls: unknown[] = []
  let releaseSecret!: () => void
  const secretEnv = makeEnv()
  const secretTree = secretEnv.cards.SecretBody({
    secret: { id: 'sec-1', name: 'API_KEY', kind: 'allow' },
    call: (ep: string, payload: unknown) => {
      secretCalls.push([ep, payload])
      return new Promise<void>(resolve => { releaseSecret = resolve })
    },
    p: secretEnv.palette,
  })
  const allowBtn = findNodes(secretTree, v => v.type === 'DeepViewButton' && v.props.label === 'Allow')[0].node
  ;(allowBtn.props.onPress as () => void)()
  ;(allowBtn.props.onPress as () => void)()
  assert.equal(secretCalls.length, 1, 'same-frame double-tap on SecretBody must fire only one RPC')
  releaseSecret()
  await Promise.resolve()

  // ComputerAskBody: rapid double-tap before React re-renders sends only once.
  const askCalls: unknown[] = []
  let releaseAsk!: () => void
  const askEnv = makeEnv()
  const askTree = askEnv.cards.ComputerAskBody({
    ask: { id: 'ask-1', botId: 'b1', botName: 'Chief', appName: 'Safari' },
    call: (ep: string, payload: unknown) => {
      askCalls.push([ep, payload])
      return new Promise<void>(resolve => { releaseAsk = resolve })
    },
    p: askEnv.palette,
  })
  const alwaysBtn = findNodes(askTree, v => v.type === 'DeepViewButton' && v.props.label === 'Always')[0].node
  ;(alwaysBtn.props.onPress as () => void)()
  ;(alwaysBtn.props.onPress as () => void)()
  assert.equal(askCalls.length, 1, 'same-frame double-tap on ComputerAskBody must fire only one RPC')
  releaseAsk()
  await Promise.resolve()

  // SecretBody: downgrading kind (replace -> fill) clears typed plaintext and stale error.
  const kindEnv = makeEnv()
  const callFail = () => Promise.reject(new Error('This card changed; review it and try again.'))
  let tree = kindEnv.cards.SecretBody({ secret: { id: 'sec-rot', name: 'API_KEY', kind: 'replace' }, call: callFail, p: kindEnv.palette })
  const input1 = findNodes(tree, v => v.type === 'TextInput')[0].node
  ;(input1.props.onChangeText as (s: string) => void)('typed-secret-value')
  kindEnv.resetCursors()
  tree = kindEnv.cards.SecretBody({ secret: { id: 'sec-rot', name: 'API_KEY', kind: 'replace' }, call: callFail, p: kindEnv.palette })
  const updateBtn = findNodes(tree, v => v.type === 'DeepViewButton' && v.props.label === 'Update')[0].node
  ;(updateBtn.props.onPress as () => void)()
  await new Promise(resolve => setImmediate(resolve))
  kindEnv.resetCursors()
  tree = kindEnv.cards.SecretBody({ secret: { id: 'sec-rot', name: 'API_KEY', kind: 'replace' }, call: callFail, p: kindEnv.palette })
  assert.equal(findNodes(tree, v => v.type === 'Text' && v.props.accessibilityRole === 'alert').length, 1, 'error rendered before kind change')
  const input2 = findNodes(tree, v => v.type === 'TextInput')[0].node
  ;(input2.props.onChangeText as (s: string) => void)('unsent-plaintext')
  // Transition replace -> fill must clear both typed plaintext and stale error.
  kindEnv.resetCursors()
  tree = kindEnv.cards.SecretBody({ secret: { id: 'sec-rot', name: 'API_KEY', kind: 'fill' }, call: callFail, p: kindEnv.palette })
  kindEnv.resetCursors()
  tree = kindEnv.cards.SecretBody({ secret: { id: 'sec-rot', name: 'API_KEY', kind: 'fill' }, call: callFail, p: kindEnv.palette })
  const inputAfter = findNodes(tree, v => v.type === 'TextInput')[0].node
  assert.equal(inputAfter.props.value, '', 'plaintext input must reset on kind transition')
  assert.equal(findNodes(tree, v => v.type === 'Text' && v.props.accessibilityRole === 'alert').length, 0, 'stale error must clear on kind transition')
  const saveAfter = findNodes(tree, v => v.type === 'DeepViewButton' && v.props.label === 'Save')[0].node
  assert.equal(saveAfter.props.disabled, true, 'Save button must stay disabled after kind downgrade resets input')

  // Both entry points key SecretBody by id + kind so React remounts on kind transitions.
  const needsYouSrc = readFileSync(new URL('../NeedsYou.tsx', import.meta.url), 'utf8')
  assert.match(src, /<SecretBody\s+key=\{\`\$\{spec\.secret\.id\}:\$\{spec\.secret\.kind \?\? ''\}\`\}/)
  assert.match(needsYouSrc, /<SecretBody\s+key=\{\`\$\{request\.id\}:\$\{request\.kind \?\? ''\}\`\}/)
})

function mountStableActivityHarness() {
  const src = readFileSync(new URL('../Chat.tsx', import.meta.url), 'utf8')
  const start = src.indexOf('function useStableActivity(')
  const end = src.indexOf('\nconst type = {', start)
  assert.ok(start !== -1 && end > start, 'useStableActivity snippet located in Chat.tsx')
  const js = ts.transpileModule(src.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText

  let now = 10_000
  let nextId = 1
  const timers = new Map<number, { due: number; fn: () => void }>()
  let stateInit = false
  let stateValue: unknown = { entry: null, visible: false, shownAt: 0 }
  const refs: Array<{ current: unknown }> = []
  let refCursor = 0
  let lastDeps: unknown[] | undefined
  let cleanup: (() => void) | undefined
  let pendingEffect: (() => void) | undefined

  const unwrapSnapshot = (val: unknown): ActivitySnapshot => {
    if (val && typeof val === 'object' && 'snapshot' in val) {
      return (val as { snapshot: ActivitySnapshot }).snapshot
    }
    return val as ActivitySnapshot
  }

  const hook = runInNewContext(`(() => {\n${js}\nreturn useStableActivity;\n})()`, {
    Date: { now: () => now },
    ACTIVITY_FADE_MS,
    resolveActivityTransition,
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++
      timers.set(id, { due: now + Math.max(0, ms), fn })
      return id
    },
    clearTimeout(id: number) {
      timers.delete(id)
    },
    useState(init: () => unknown) {
      if (!stateInit) {
        stateValue = init()
        stateInit = true
      }
      return [stateValue, (next: unknown) => { stateValue = next }]
    },
    useRef(init: unknown) {
      const idx = refCursor++
      if (refs[idx] === undefined) refs[idx] = { current: init }
      return refs[idx]
    },
    useEffect(effect: () => (() => void) | undefined, deps: unknown[]) {
      const changed = lastDeps === undefined || deps.length !== lastDeps.length || deps.some((d, i) => !Object.is(d, lastDeps![i]))
      if (!changed) return
      pendingEffect = () => {
        cleanup?.()
        cleanup = undefined
        lastDeps = deps
        cleanup = effect()
      }
    },
  }) as (target: ActivityTarget | null, chatKey: string) => ActivitySnapshot

  const render = (target: ActivityTarget | null, chatKey: string) => {
    refCursor = 0
    const returned = hook(target, chatKey)
    if (pendingEffect) {
      const run = pendingEffect
      pendingEffect = undefined
      run()
    }
    return { ...returned }
  }
  const advance = (ms: number) => {
    const targetTime = now + ms
    while (true) {
      let earliest: [number, { due: number; fn: () => void }] | undefined
      for (const entry of timers.entries()) {
        if (entry[1].due <= targetTime && (earliest === undefined || entry[1].due < earliest[1].due)) {
          earliest = entry
        }
      }
      if (earliest === undefined) break
      timers.delete(earliest[0])
      now = earliest[1].due
      earliest[1].fn()
    }
    now = targetTime
  }
  const unmount = () => {
    cleanup?.()
    cleanup = undefined
  }
  return { render, advance, unmount, snapshot: () => ({ ...unwrapSnapshot(stateValue) }), activeTimers: () => timers.size }
}

test('useStableActivity cancels timers across target -> null -> target, chat switches, and unmount', () => {
  const h = mountStableActivityHarness()
  const thinking = { bot: botA, doing: 'Thinking about it', state: 'thinking' }
  const searching = { bot: botA, doing: 'Checking memory', state: 'searching' }

  // Initial active target shows immediately.
  h.render(thinking, 'bot:b-river')
  assert.equal(h.snapshot().visible, true)
  assert.equal(h.snapshot().entry?.doing, 'Thinking about it')
  assert.equal(h.activeTimers(), 0)

  // Brief target -> null -> target during exit grace cancels hideTimer.
  h.render(null, 'bot:b-river')
  assert.equal(h.activeTimers(), 1)
  h.advance(ACTIVITY_EXIT_GRACE_MS - 100)
  assert.equal(h.snapshot().visible, true)
  h.render(thinking, 'bot:b-river')
  assert.equal(h.activeTimers(), 0)
  h.advance(ACTIVITY_EXIT_GRACE_MS + ACTIVITY_FADE_MS + 100)
  assert.equal(h.snapshot().visible, true)
  assert.equal(h.snapshot().entry?.doing, 'Thinking about it')

  // target -> null enters fade after exit grace; resuming mid-fade cancels unmountTimer.
  h.render(null, 'bot:b-river')
  h.advance(ACTIVITY_EXIT_GRACE_MS)
  assert.equal(h.snapshot().visible, false)
  assert.notEqual(h.snapshot().entry, null, 'entry stays mounted during fade-out')
  assert.equal(h.activeTimers(), 1)
  h.advance(Math.floor(ACTIVITY_FADE_MS / 2))
  h.render({ ...thinking }, 'bot:b-river')
  assert.equal(h.snapshot().visible, true)
  assert.equal(h.activeTimers(), 0)

  // Full fade-out clears entry and leaves zero active timers.
  h.render(null, 'bot:b-river')
  h.advance(ACTIVITY_EXIT_GRACE_MS + ACTIVITY_FADE_MS + 25)
  assert.deepEqual(h.snapshot(), { entry: null, visible: false, shownAt: 0 })
  assert.equal(h.activeTimers(), 0)

  // Switching chatKey clears any pending phrase-hold swapTimer and resets synchronously on the switch render frame.
  h.render(thinking, 'bot:b-river')
  h.advance(100)
  h.render(searching, 'bot:b-river')
  assert.equal(h.snapshot().entry?.doing, 'Thinking about it')
  assert.equal(h.activeTimers(), 1)
  const switchedFrame = h.render(null, 'bot:b-coder')
  assert.deepEqual(switchedFrame, { entry: null, visible: false, shownAt: 0 })
  assert.deepEqual(h.snapshot(), { entry: null, visible: false, shownAt: 0 })
  assert.equal(h.activeTimers(), 0)

  // Unmount cancels in-flight hide timer.
  h.render(thinking, 'bot:b-coder')
  h.render(null, 'bot:b-coder')
  assert.equal(h.activeTimers(), 1)
  h.unmount()
  assert.equal(h.activeTimers(), 0)
})
