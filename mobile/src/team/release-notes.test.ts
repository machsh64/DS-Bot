import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import type { ReactElement } from 'react'
import ts from 'typescript'

import type { MobileReleaseFeatureCard, MobileReleaseNotesEntry } from './release-notes.ts'

const requireHere = createRequire(import.meta.url)
const { renderToStaticMarkup } = requireHere('react-dom/server') as {
  renderToStaticMarkup: (element: ReactElement) => string
}

let hooks: ReturnType<typeof registerHooks> | undefined
let mod: typeof import('./release-notes.ts')
let modalMod: typeof import('../ui/ReleaseNotesModal.tsx')

const SAMPLE_RELEASES: MobileReleaseNotesEntry[] = [
  { version: '0.3.10', date: '2026-11-22', notes: { zh: { items: ['十'] }, en: { items: ['ten'] } } },
  { version: '0.3.9', date: '2026-11-21', notes: { zh: { items: ['九'] }, en: { items: ['nine'] } } },
  { version: '0.3.8', date: '2026-11-16', notes: { en: { items: ['eight'] } } },
]

function memoryStorage(initial: Record<string, string> = {}, { failWrite = false } = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    async getItemAsync(key: string) { return map.get(key) ?? null },
    async setItemAsync(key: string, value: string) {
      if (failWrite) throw new Error('storage write failed')
      map.set(key, value)
    },
  }
}

before(async () => {
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === '../storage'
        || specifier === './ReleaseFoil.tsx'
        || specifier === 'react-native'
        || specifier === '../team/app-version.ts'
        || specifier === '../team/app-update-store.ts'
        || specifier === './i18n.ts'
        || specifier === './tokens.ts'
      ) {
        return { url: `mock:rn:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:rn:../storage') {
        return {
          format: 'module',
          shortCircuit: true,
          source: 'export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 1; export async function getItemAsync() { return null }; export async function setItemAsync() {}',
        }
      }
      if (url === 'mock:rn:./ReleaseFoil.tsx') {
        return { format: 'module', shortCircuit: true, source: 'export const ReleaseFoil = () => null' }
      }
      if (url === 'mock:rn:react-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const Linking = { openURL: async (url) => globalThis.__rnReleaseNotesOpenUrl?.(url) }
            export const Modal = ({ children, visible }) => (visible ? children : null)
            export const Pressable = ({ children, ...props }) => ({ type: 'Pressable', props, children })
            export const ScrollView = ({ children, ...props }) => ({ type: 'ScrollView', props, children })
            export const Text = ({ children, ...props }) => ({ type: 'Text', props, children })
            export const View = ({ children, ...props }) => ({ type: 'View', props, children })
            export const StyleSheet = { create: s => s, absoluteFill: {}, hairlineWidth: 1 }
          `,
        }
      }
      if (url === 'mock:rn:../team/app-version.ts') {
        return { format: 'module', shortCircuit: true, source: 'export const currentAppVersion = () => "0.3.10"' }
      }
      if (url === 'mock:rn:../team/app-update-store.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const saveUpdateChannel = async (next) => {
              const fn = globalThis.__rnAppUpdateMock?.saveUpdateChannel
              if (fn) return await fn(next)
              return { ok: true, value: next }
            }
            export const useAppUpdate = () => ({
              supported: true,
              channel: 'stable',
              check: async () => {},
              ...(globalThis.__rnAppUpdateMock?.state ?? {}),
            })
          `,
        }
      }
      if (url === 'mock:rn:./i18n.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const getLang = () => 'en'
            export const t = (key, vars = {}) => key.replace(/\\{(\\w+)\\}/g, (_, k) => String(vars[k] ?? ''))
          `,
        }
      }
      if (url === 'mock:rn:./tokens.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const radius = { tag: 4, card: 12, dialog: 16, pill: 999 }
            export const shadow = () => ({})
            export const type = { headerTitle: {}, caption: {}, small: {} }
            export const useTheme = () => ({ dark: false, p: { main: '#fff', sidebar: '#fafafa', card: '#fff', line: '#eee', line2: '#ddd', ink: '#111', ink2: '#444', ink3: '#888', hover: '#f5f5f5', accent: '#06f', accentInk: '#fff', green: '#00c972', tagBg: '#eee', tagInk: '#333', danger: '#e02135' } })
          `,
        }
      }
      if (url.endsWith('.tsx')) {
        const raw = readFileSync(fileURLToPath(url), 'utf8')
        const out = ts.transpileModule(raw, {
          compilerOptions: {
            jsx: ts.JsxEmit.ReactJSX,
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
          },
          fileName: fileURLToPath(url),
        })
        return { format: 'module', shortCircuit: true, source: out.outputText }
      }
      return nextLoad(url, context)
    },
  })
  mod = await import('./release-notes.ts')
  modalMod = await import('../ui/ReleaseNotesModal.tsx')
})

after(() => { hooks?.deregister() })

test('fresh install records current version silently without showing modal', async () => {
  const storage = memoryStorage()
  const result = await mod.checkMobileReleaseNotes({
    currentVersion: '0.3.10',
    hadExistingIdentity: false,
    storage,
    releases: SAMPLE_RELEASES,
  })
  assert.deepEqual(result, { show: false, current: '0.3.10', versions: [] })
  assert.equal(storage.map.get(mod.RELEASE_NOTES_SEEN_KEY), '0.3.10')
})

test('seedFreshInstallReleaseNotes records version when empty and never overwrites an existing seen version', async () => {
  const empty = memoryStorage()
  await mod.seedFreshInstallReleaseNotes({ currentVersion: '0.3.10', storage: empty })
  assert.equal(empty.map.get(mod.RELEASE_NOTES_SEEN_KEY), '0.3.10')

  const existing = memoryStorage({ [mod.RELEASE_NOTES_SEEN_KEY]: '0.3.8' })
  await mod.seedFreshInstallReleaseNotes({ currentVersion: '0.3.10', storage: existing })
  assert.equal(existing.map.get(mod.RELEASE_NOTES_SEEN_KEY), '0.3.8')
})

test('existing user upgrading from build without seen key sees only current release once', async () => {
  const storage = memoryStorage()
  const first = await mod.checkMobileReleaseNotes({
    currentVersion: '0.3.10',
    hadExistingIdentity: true,
    storage,
    releases: SAMPLE_RELEASES,
  })
  assert.deepEqual(first, { show: true, current: '0.3.10', versions: ['0.3.10'] })
  assert.equal(storage.map.get(mod.RELEASE_NOTES_SEEN_KEY), '0.3.10')

  const second = await mod.checkMobileReleaseNotes({
    currentVersion: '0.3.10',
    hadExistingIdentity: true,
    storage,
    releases: SAMPLE_RELEASES,
  })
  assert.deepEqual(second, { show: false, current: '0.3.10', versions: [] })
})

test('multi-version upgrade shows only current version (never older ones) and downgrade stays silent without rolling back', async () => {
  const storage = memoryStorage({ [mod.RELEASE_NOTES_SEEN_KEY]: '0.3.8' })
  const multi = await mod.checkMobileReleaseNotes({
    currentVersion: '0.3.10',
    hadExistingIdentity: true,
    storage,
    releases: SAMPLE_RELEASES,
  })
  assert.deepEqual(multi, { show: true, current: '0.3.10', versions: ['0.3.10'] })
  assert.equal(storage.map.get(mod.RELEASE_NOTES_SEEN_KEY), '0.3.10')

  const downgrade = await mod.checkMobileReleaseNotes({
    currentVersion: '0.3.8',
    hadExistingIdentity: true,
    storage,
    releases: SAMPLE_RELEASES,
  })
  assert.deepEqual(downgrade, { show: false, current: '0.3.8', versions: [] })
  assert.equal(storage.map.get(mod.RELEASE_NOTES_SEEN_KEY), '0.3.10')
})

test('storage write failure suppresses popup and keeps unseen for retry', async () => {
  const storage = memoryStorage({ [mod.RELEASE_NOTES_SEEN_KEY]: '0.3.9' }, { failWrite: true })
  const failed = await mod.checkMobileReleaseNotes({
    currentVersion: '0.3.10',
    hadExistingIdentity: true,
    storage,
    releases: SAMPLE_RELEASES,
  })
  assert.deepEqual(failed, { show: false, current: '0.3.10', versions: [] })
  assert.equal(storage.map.get(mod.RELEASE_NOTES_SEEN_KEY), '0.3.9')
})

test('useMobileReleaseNotes uses useSyncExternalStore and catches updates opened before commit', async () => {
  const React = await import('react')
  mod.closeMobileReleaseNotes()

  // Simulate openMobileReleaseNotes firing before the modal renders: snapshot is immediately visible.
  mod.openMobileReleaseNotes({ mode: 'auto', current: '0.3.10' })
  let observed: unknown = null
  function Probe() {
    observed = mod.useMobileReleaseNotes()
    return null
  }
  renderToStaticMarkup(React.createElement(Probe))
  assert.deepEqual(observed, { open: true, mode: 'auto', current: '0.3.10' })

  mod.closeMobileReleaseNotes()
  renderToStaticMarkup(React.createElement(Probe))
  assert.deepEqual(observed, { open: false, mode: 'auto', current: '0.3.10' })
})

test('ReleaseNotesModal renders only current version, never earlier versions, and shows empty state when current has no entry', async () => {
  const React = await import('react')

  // Render helper that inspects the element tree produced by React components.
  const collectText = (node: unknown): string[] => {
    if (node === null || node === undefined || typeof node === 'boolean') return []
    if (typeof node === 'string' || typeof node === 'number') return [String(node)]
    if (Array.isArray(node)) return node.flatMap(collectText)
    if (typeof node === 'object') {
      const el = node as { type?: unknown; props?: { children?: unknown }; children?: unknown }
      if (typeof el.type === 'function') {
        const rendered = (el.type as (p: unknown) => unknown)(el.props ?? {})
        return collectText(rendered)
      }
      return [...collectText(el.props?.children), ...collectText(el.children)]
    }
    return []
  }

  // Case 1: exact match for 0.3.10 renders only 0.3.10, never 0.3.9 or 0.3.8 or Earlier versions.
  mod.openMobileReleaseNotes({ mode: 'manual', current: '0.3.10' })
  let captured: unknown = null
  function CaptureMatched() {
    captured = modalMod.ReleaseNotesModal({ releases: SAMPLE_RELEASES })
    return null
  }
  renderToStaticMarkup(React.createElement(CaptureMatched))
  const matchedText = collectText(captured).join(' ')
  assert.match(matchedText, /What's new in v0\.3\.10/)
  assert.match(matchedText, /\bten\b/)
  assert.doesNotMatch(matchedText, /\bnine\b|\beight\b|Earlier versions|Hide earlier/)
  assert.match(matchedText, /Full changelog/)

  // Case 2: current version 0.3.11 has no exact entry -> shows empty state, never falls back to 0.3.10.
  mod.openMobileReleaseNotes({ mode: 'manual', current: '0.3.11' })
  function CaptureMissing() {
    captured = modalMod.ReleaseNotesModal({ releases: SAMPLE_RELEASES })
    return null
  }
  renderToStaticMarkup(React.createElement(CaptureMissing))
  const missingText = collectText(captured).join(' ')
  assert.match(missingText, /What's new in v0\.3\.11/)
  assert.match(missingText, /No release notes for this version yet\./)
  assert.doesNotMatch(missingText, /\bten\b|\bnine\b|2026-11-22/)
  assert.match(missingText, /Full changelog/)

  // Case 3: version with optional sponsor block renders title, badge, body, and safe https link
  // that invokes Linking.openURL with the normalized URL; unsafe URLs omit the clickable link.
  const findLinks = (node: unknown): Array<{ onPress?: () => void }> => {
    if (node === null || node === undefined || typeof node !== 'object') return []
    if (Array.isArray(node)) return node.flatMap(findLinks)
    const el = node as { props?: { accessibilityRole?: string; onPress?: () => void; children?: unknown }; children?: unknown }
    const own = el.props?.accessibilityRole === 'link' ? [{ onPress: el.props.onPress }] : []
    return [...own, ...findLinks(el.props?.children), ...findLinks(el.children)]
  }
  const expectedUrl = 'https://modelgo.ai/?utm_source=dsbot&utm_content=release_notes'
  const sponsoredReleases: MobileReleaseNotesEntry[] = [
    {
      version: '0.4.10',
      date: '2026-12-11',
      notes: {
        en: {
          items: ['Built-in presets'],
          sponsor: {
            provider: 'modelgo',
            title: 'ModelGo built in',
            body: 'One API key for leading models.',
            url: expectedUrl,
          },
        },
      },
    },
    {
      version: '0.4.11',
      date: '2026-12-12',
      notes: {
        en: {
          items: ['Unsafe url stripped'],
          sponsor: {
            provider: 'modelgo',
            title: 'ModelGo built in',
            body: 'One API key for leading models.',
            url: 'https:modelgo.ai',
          },
        },
      },
    },
  ]
  const openedUrls: string[] = []
  const g = globalThis as { __rnReleaseNotesOpenUrl?: (url: string) => Promise<void> }
  const origOpenURL = g.__rnReleaseNotesOpenUrl
  g.__rnReleaseNotesOpenUrl = async (url: string) => { openedUrls.push(url) }
  try {
    mod.openMobileReleaseNotes({ mode: 'manual', current: '0.4.10' })
    function CaptureSponsor() {
      captured = modalMod.ReleaseNotesModal({ releases: sponsoredReleases })
      return null
    }
    renderToStaticMarkup(React.createElement(CaptureSponsor))
    const sponsorText = collectText(captured).join(' ')
    assert.match(sponsorText, /ModelGo built in/)
    assert.match(sponsorText, /Sponsored/)
    assert.match(sponsorText, /One API key for leading models\./)
    assert.match(sponsorText, /Get API key/)
    const links = findLinks(captured)
    assert.equal(links.length, 2, 'renders sponsor link and Full changelog link')
    links[0].onPress?.()
    links[1].onPress?.()
    assert.deepEqual(openedUrls, [expectedUrl, 'https://github.com/Fei-Craft/DS-Bot/releases'])

    // Rejection from Linking.openURL is caught cleanly without unhandled rejection for both links.
    g.__rnReleaseNotesOpenUrl = async () => { throw new Error('cannot open url') }
    links[0].onPress?.()
    links[1].onPress?.()
    await Promise.resolve()

    // Authority-less https:modelgo.ai must be rejected and omit the sponsor link (leaving only Full changelog).
    openedUrls.length = 0
    g.__rnReleaseNotesOpenUrl = async (url: string) => { openedUrls.push(url) }
    mod.openMobileReleaseNotes({ mode: 'manual', current: '0.4.11' })
    function CaptureUnsafe() {
      captured = modalMod.ReleaseNotesModal({ releases: sponsoredReleases })
      return null
    }
    renderToStaticMarkup(React.createElement(CaptureUnsafe))
    const unsafeLinks = findLinks(captured)
    assert.equal(unsafeLinks.length, 1, 'unsafe sponsor url renders no clickable sponsor link')
    unsafeLinks[0].onPress?.()
    assert.deepEqual(openedUrls, ['https://github.com/Fei-Craft/DS-Bot/releases'])
  } finally {
    if (origOpenURL === undefined) delete g.__rnReleaseNotesOpenUrl
    else g.__rnReleaseNotesOpenUrl = origOpenURL
  }

  mod.closeMobileReleaseNotes()
})

test('mobile release notes fall back to base version for Alpha prereleases and avoid re-popping consecutive alphas', async () => {
  const storage = memoryStorage({ [mod.RELEASE_NOTES_SEEN_KEY]: '0.3.9' })
  const firstAlpha = await mod.checkMobileReleaseNotes({
    currentVersion: '0.3.10-alpha.2',
    hadExistingIdentity: true,
    storage,
    releases: SAMPLE_RELEASES,
  })
  assert.equal(firstAlpha.show, true)
  assert.equal(firstAlpha.current, '0.3.10-alpha.2')
  assert.deepEqual(firstAlpha.versions, ['0.3.10-alpha.2'])
  assert.equal(storage.map.get(mod.RELEASE_NOTES_SEEN_KEY), '0.3.10-alpha.2')

  const nextAlpha = await mod.checkMobileReleaseNotes({
    currentVersion: '0.3.10-alpha.3',
    hadExistingIdentity: true,
    storage,
    releases: SAMPLE_RELEASES,
  })
  assert.equal(nextAlpha.show, false)
  assert.deepEqual(nextAlpha.versions, [])
  assert.equal(storage.map.get(mod.RELEASE_NOTES_SEEN_KEY), '0.3.10-alpha.3')

  const stablePromotion = await mod.checkMobileReleaseNotes({
    currentVersion: '0.3.10',
    hadExistingIdentity: true,
    storage,
    releases: SAMPLE_RELEASES,
  })
  assert.equal(stablePromotion.show, true)
  assert.deepEqual(stablePromotion.versions, ['0.3.10'])

  mod.closeMobileReleaseNotes()
})

test('ReleaseNotesModal filters out desktop-only feature cards and renders mobile-eligible cards', async () => {
  const React = await import('react')
  const collectText = (node: unknown): string[] => {
    if (node === null || node === undefined || typeof node === 'boolean') return []
    if (typeof node === 'string' || typeof node === 'number') return [String(node)]
    if (Array.isArray(node)) return node.flatMap(collectText)
    if (typeof node === 'object') {
      const el = node as { type?: unknown; props?: { children?: unknown }; children?: unknown }
      if (typeof el.type === 'function') {
        const rendered = (el.type as (p: unknown) => unknown)(el.props ?? {})
        return collectText(rendered)
      }
      return [...collectText(el.props?.children), ...collectText(el.children)]
    }
    return []
  }
  const cardReleases: MobileReleaseNotesEntry[] = [
    {
      version: '0.5.0',
      date: '2026-12-25',
      notes: {
        en: {
          intro: 'Platform-scoped feature cards.',
          cards: [
            {
              id: 'desktop-only',
              title: 'Desktop Settings Window',
              preview: 'settings-layout',
              platforms: ['desktop', 'plugin'],
            },
            {
              id: 'mobile-highlight',
              title: 'Pocket Sync',
              summary: 'Stay synced on the go.',
              preview: 'code-mode',
              platforms: ['mobile'],
            },
            {
              id: 'mobile-unsupported-action',
              title: 'Unsupported Mobile Action',
              preview: 'settings-layout',
              platforms: ['mobile'],
              action: { type: 'navigate', page: 'plugins', label: 'Open' },
            } as unknown as MobileReleaseFeatureCard,
          ],
          items: ['General improvement'],
        },
      },
    },
  ]
  let captured: unknown = null
  mod.openMobileReleaseNotes({ mode: 'manual', current: '0.5.0' })
  function CaptureCards() {
    captured = modalMod.ReleaseNotesModal({ releases: cardReleases })
    return null
  }
  renderToStaticMarkup(React.createElement(CaptureCards))
  const text = collectText(captured).join(' ')
  assert.doesNotMatch(text, /Desktop Settings Window/)
  assert.doesNotMatch(text, /Unsupported Mobile Action/)
  assert.match(text, /Pocket Sync/)
  assert.match(text, /Stay synced on the go\./)
  mod.closeMobileReleaseNotes()
})

test('ReleaseNotesModal renders bundled v0.5.0 alpha-channel card with interactive switch on Android and releases link when unsupported', async () => {
  const React = await import('react')
  const collectText = (node: unknown): string[] => {
    if (node === null || node === undefined || typeof node === 'boolean') return []
    if (typeof node === 'string' || typeof node === 'number') return [String(node)]
    if (Array.isArray(node)) return node.flatMap(collectText)
    if (typeof node === 'object') {
      const el = node as { type?: unknown; props?: { children?: unknown }; children?: unknown }
      if (typeof el.type === 'function') {
        const rendered = (el.type as (p: unknown) => unknown)(el.props ?? {})
        return collectText(rendered)
      }
      return [...collectText(el.props?.children), ...collectText(el.children)]
    }
    return []
  }
  const collectPressables = (node: unknown): Array<{ text: string; role?: string; onPress?: () => void }> => {
    if (node === null || node === undefined || typeof node !== 'object') return []
    if (Array.isArray(node)) return node.flatMap(collectPressables)
    const el = node as { type?: unknown; props?: { accessibilityRole?: string; onPress?: () => void; children?: unknown }; children?: unknown }
    if (typeof el.type === 'function') {
      return collectPressables((el.type as (p: unknown) => unknown)(el.props ?? {}))
    }
    const own = el.type === 'Pressable'
      ? [{ text: collectText(el.children ?? el.props?.children).join(' ').trim(), role: el.props?.accessibilityRole, onPress: el.props?.onPress }]
      : []
    return [...own, ...collectPressables(el.props?.children), ...collectPressables(el.children)]
  }

  const g = globalThis as Record<string, unknown>
  const prevMock = g.__rnAppUpdateMock
  const prevOpen = g.__rnReleaseNotesOpenUrl
  const savedChannels: string[] = []
  let checked = 0
  const openedUrls: string[] = []
  try {
    g.__rnReleaseNotesOpenUrl = async (url: string) => { openedUrls.push(url) }
    g.__rnAppUpdateMock = {
      state: {
        supported: true,
        channel: 'stable',
        check: async () => { checked += 1 },
      },
      saveUpdateChannel: async (next: string) => {
        savedChannels.push(next)
        return { ok: true, value: next }
      },
    }

    let captured: unknown = null
    mod.openMobileReleaseNotes({ mode: 'manual', current: '0.5.0' })
    function CaptureAndroid() {
      captured = modalMod.ReleaseNotesModal()
      return null
    }
    renderToStaticMarkup(React.createElement(CaptureAndroid))
    const androidText = collectText(captured).join(' ')
    assert.doesNotMatch(androidText, /Redesigned settings/)
    assert.doesNotMatch(androidText, /Unified Extensions/)
    assert.match(androidText, /Alpha preview/)
    assert.match(androidText, /On Stable/)
    const pressables = collectPressables(captured)
    const alphaBtn = pressables.find(p => p.text === 'Switch to Alpha')
    assert.ok(alphaBtn, 'Android renders Switch to Alpha button')
    alphaBtn.onPress?.()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(savedChannels, ['alpha'])
    assert.equal(checked, 1)

    // Non-Android / unsupported updater (e.g. iOS): shows Alpha card with View releases link and no channel switcher.
    g.__rnAppUpdateMock = {
      state: { supported: false, channel: 'stable', check: async () => {} },
    }
    captured = null
    function CaptureIos() {
      captured = modalMod.ReleaseNotesModal()
      return null
    }
    renderToStaticMarkup(React.createElement(CaptureIos))
    const iosText = collectText(captured).join(' ')
    assert.match(iosText, /Alpha preview/)
    assert.doesNotMatch(iosText, /Stay on Stable/)
    assert.doesNotMatch(iosText, /On Stable/)
    const iosPressables = collectPressables(captured)
    const releasesLink = iosPressables.find(p => p.text.includes('View releases'))
    assert.ok(releasesLink, 'iOS renders View releases external link')
    releasesLink.onPress?.()
    assert.deepEqual(openedUrls, ['https://github.com/Fei-Craft/DS-Bot/releases'])
  } finally {
    if (prevMock === undefined) delete g.__rnAppUpdateMock
    else g.__rnAppUpdateMock = prevMock
    if (prevOpen === undefined) delete g.__rnReleaseNotesOpenUrl
    else g.__rnReleaseNotesOpenUrl = prevOpen
    mod.closeMobileReleaseNotes()
  }
})

test('ReleaseNotesModal stateful hooks handle optimistic channel switch, { ok: false } / throw rollback, error clearing, and unmount safety', async () => {
  // Stateful minimal React hook runtime so useState/useEffect/useRef/useMemo actually execute
  // across re-renders without external DOM dependencies.
  const states: unknown[] = []
  const memos: Array<{ deps?: unknown[]; value: unknown }> = []
  const effects: Array<{ deps?: unknown[]; cleanup?: () => void }> = []
  let stateIdx = 0
  let memoIdx = 0
  let effectIdx = 0
  let pendingEffects: Array<() => void> = []
  const reactRuntime = {
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
      type,
      props: { ...(props ?? {}), ...(children.length === 1 ? { children: children[0] } : children.length > 1 ? { children } : {}) },
    }),
    Fragment: ({ children }: { children?: unknown }) => children ?? null,
    useState<T>(init: T | (() => T)) {
      const i = stateIdx++
      if (!(i in states)) states[i] = typeof init === 'function' ? (init as () => T)() : init
      const setState = (next: T | ((prev: T) => T)) => {
        states[i] = typeof next === 'function' ? (next as (prev: T) => T)(states[i] as T) : next
      }
      return [states[i] as T, setState] as const
    },
    useRef<T>(init: T) {
      const i = stateIdx++
      if (!(i in states)) states[i] = { current: init }
      return states[i] as { current: T }
    },
    useMemo<T>(fn: () => T, deps?: unknown[]) {
      const i = memoIdx++
      const prev = memos[i]
      const changed = prev === undefined || deps === undefined || prev.deps === undefined
        || deps.length !== prev.deps.length || deps.some((v, at) => !Object.is(v, prev.deps![at]))
      if (changed) memos[i] = { deps, value: fn() }
      return memos[i].value as T
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const i = effectIdx++
      const prev = effects[i]
      const changed = prev === undefined || deps === undefined || prev.deps === undefined
        || deps.length !== prev.deps.length || deps.some((v, at) => !Object.is(v, prev.deps![at]))
      if (!changed) return
      effects[i] = { deps, cleanup: prev?.cleanup }
      pendingEffects.push(() => {
        prev?.cleanup?.()
        const cleanup = fn()
        effects[i] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
      })
    },
  }

  let appState: { supported: boolean; channel: 'stable' | 'alpha'; check: () => Promise<void> } = {
    supported: true,
    channel: 'stable',
    check: async () => { checkCalls += 1 },
  }
  let checkCalls = 0
  let saveImpl: (next: 'stable' | 'alpha') => Promise<{ ok: boolean; value?: 'stable' | 'alpha' }> = async (next) => {
    appState = { ...appState, channel: next }
    return { ok: true, value: next }
  }

  const modalPath = fileURLToPath(new URL('../ui/ReleaseNotesModal.tsx', import.meta.url))
  const transpiled = ts.transpileModule(readFileSync(modalPath, 'utf8'), {
    compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: modalPath,
  }).outputText
  const sharedReleaseNotes = await import('../../../ds-bot/src/shared/release-notes.js')
  const cjsMod = { exports: {} as Record<string, unknown> }
  const localRequire = (id: string) => {
    if (id === './ReleaseFoil.tsx') return { ReleaseFoil: () => null }
    if (id === 'react') return reactRuntime
    if (id === 'react-native') {
      return {
        Linking: { openURL: async () => {} },
        Modal: ({ children, visible }: { children?: unknown; visible?: boolean }) => (visible ? children : null),
        Pressable: 'Pressable',
        ScrollView: 'ScrollView',
        Text: 'Text',
        View: 'View',
        StyleSheet: { create: (s: unknown) => s, absoluteFill: {}, hairlineWidth: 1 },
      }
    }
    if (id === '../../../ds-bot/src/shared/release-notes.js') return sharedReleaseNotes
    if (id === '../team/app-update-store.ts') {
      return {
        saveUpdateChannel: (next: 'stable' | 'alpha') => saveImpl(next),
        useAppUpdate: () => appState,
      }
    }
    if (id === '../team/app-version.ts') return { currentAppVersion: () => '0.5.0' }
    if (id === '../team/release-notes.ts') {
      return {
        useMobileReleaseNotes: () => ({ open: true, mode: 'manual', current: '0.5.0' }),
        closeMobileReleaseNotes: () => {},
      }
    }
    if (id === './i18n.ts') {
      return {
        getLang: () => 'en',
        t: (k: string, vars: Record<string, unknown> = {}) => k.replace(/\{(\w+)\}/g, (_, key) => String(vars[key] ?? '')),
      }
    }
    if (id === './tokens.ts') {
      return {
        radius: { tag: 4, card: 12, dialog: 16, pill: 999 },
        shadow: () => ({}),
        type: { headerTitle: {}, caption: {}, small: {} },
        useTheme: () => ({ dark: false, p: { main: '#fff', sidebar: '#fafafa', card: '#fff', line: '#eee', line2: '#ddd', ink: '#111', ink2: '#444', ink3: '#888', hover: '#f5f5f5', accent: '#06f', accentInk: '#fff', green: '#00c972', tagBg: '#eee', tagInk: '#333', danger: '#e02135' } }),
      }
    }
    throw new Error(`Unexpected require in stateful test: ${id}`)
  }
  runInNewContext(transpiled, { module: cjsMod, exports: cjsMod.exports, require: localRequire, React: reactRuntime, Intl, Promise, Math })
  const StatefulModal = cjsMod.exports.ReleaseNotesModal as () => unknown

  const draw = () => {
    stateIdx = 0
    memoIdx = 0
    effectIdx = 0
    const tree = StatefulModal()
    const toRun = pendingEffects
    pendingEffects = []
    for (const run of toRun) run()
    return tree
  }
  const collectText = (node: unknown): string[] => {
    if (node === null || node === undefined || typeof node === 'boolean') return []
    if (typeof node === 'string' || typeof node === 'number') return [String(node)]
    if (Array.isArray(node)) return node.flatMap(collectText)
    if (typeof node === 'object') {
      const el = node as { type?: unknown; props?: { children?: unknown } }
      if (typeof el.type === 'function') return collectText((el.type as (p: unknown) => unknown)(el.props ?? {}))
      return collectText(el.props?.children)
    }
    return []
  }
  const collectPressables = (node: unknown): Array<{ text: string; disabled?: boolean; onPress?: () => void }> => {
    if (node === null || node === undefined || typeof node !== 'object') return []
    if (Array.isArray(node)) return node.flatMap(collectPressables)
    const el = node as { type?: unknown; props?: { disabled?: boolean; onPress?: () => void; children?: unknown } }
    if (typeof el.type === 'function') return collectPressables((el.type as (p: unknown) => unknown)(el.props ?? {}))
    const own = el.type === 'Pressable'
      ? [{ text: collectText(el.props?.children).join(' ').trim(), disabled: el.props?.disabled, onPress: el.props?.onPress }]
      : []
    return [...own, ...collectPressables(el.props?.children)]
  }

  // 1. Initial render shows On Stable; tapping Switch to Alpha optimistically updates UI & disables buttons while in-flight.
  let resolveSave!: (res: { ok: boolean; value?: 'stable' | 'alpha' }) => void
  saveImpl = () => new Promise(res => { resolveSave = res })
  let tree = draw()
  assert.match(collectText(tree).join(' '), /On Stable/)
  const alphaBtn = collectPressables(tree).find(p => p.text === 'Switch to Alpha')
  assert.ok(alphaBtn && !alphaBtn.disabled)
  alphaBtn.onPress?.()

  tree = draw()
  assert.match(collectText(tree).join(' '), /On Alpha/, 'optimistic pendingChannel updates badge immediately')
  assert.equal(collectPressables(tree).find(p => p.text === 'Switch to Alpha')?.disabled, true, 'buttons disable while saving')

  // 2. When saveUpdateChannel returns { ok: false }, UI rolls back to Stable, shows inline error, and re-enables buttons.
  resolveSave({ ok: false })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw()
  const failedText = collectText(tree).join(' ')
  assert.match(failedText, /On Stable/, 'rolls back optimistic channel when save returns { ok: false }')
  assert.match(failedText, /Could not save\. Try again\./)
  assert.equal(collectPressables(tree).find(p => p.text === 'Switch to Alpha')?.disabled, false)
  assert.equal(checkCalls, 0)

  // 3. When saveUpdateChannel throws, UI also rolls back and re-enables buttons.
  saveImpl = async () => { throw new Error('storage error') }
  collectPressables(tree).find(p => p.text === 'Switch to Alpha')?.onPress?.()
  await new Promise(resolve => setImmediate(resolve))
  tree = draw()
  assert.match(collectText(tree).join(' '), /On Stable/)
  assert.match(collectText(tree).join(' '), /Could not save\. Try again\./)
  assert.equal(collectPressables(tree).find(p => p.text === 'Switch to Alpha')?.disabled, false)

  // 4. Successful save clears error, triggers update.check(), and settles onto Alpha.
  saveImpl = async (next) => {
    appState = { ...appState, channel: next }
    return { ok: true, value: next }
  }
  collectPressables(tree).find(p => p.text === 'Switch to Alpha')?.onPress?.()
  await new Promise(resolve => setImmediate(resolve))
  tree = draw()
  const okText = collectText(tree).join(' ')
  assert.match(okText, /On Alpha/)
  assert.doesNotMatch(okText, /Could not save\. Try again\./)
  assert.equal(checkCalls, 1)

  // 5. Unmounting while a save is still in-flight safely skips post-unmount state writes.
  let resolveAfterUnmount!: (res: { ok: boolean }) => void
  saveImpl = () => new Promise(res => { resolveAfterUnmount = res })
  collectPressables(tree).find(p => p.text === 'Stay on Stable')?.onPress?.()
  for (const eff of effects) eff?.cleanup?.()
  resolveAfterUnmount({ ok: false })
  await new Promise(resolve => setImmediate(resolve))
})
