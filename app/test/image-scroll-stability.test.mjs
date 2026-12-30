import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { installMiniDom } from './mini-dom.mjs'

installMiniDom()
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const appDir = fileURLToPath(new URL('..', import.meta.url))
const reactEntry = fileURLToPath(import.meta.resolve('react'))
const reactDomEntry = fileURLToPath(import.meta.resolve('react-dom'))
const reactDomClientEntry = fileURLToPath(import.meta.resolve('react-dom/client'))
const assistantStream = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream'))
const utilValues = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-util-values'))

const dir = mkdtempSync(join(tmpdir(), 'dsb-img-scroll-'))
after(() => { rmSync(dir, { recursive: true, force: true }) })

const scrollStubs = {
  'cells.js': `
    import { createElement as h } from 'react'
    export const Bubbles = ({ texts }) => h('div', { className: 'bt-bubbles' }, texts?.join(' ') ?? '')
    export const ThinkingRow = () => null
    export const AgentActivityRow = () => null
    export const EarlierParts = () => null
    export const PartLine = () => null
    export const ReadAloudButton = () => null
    export const NewDivider = () => null
    export const unseenSince = () => false
    export const ChatRows = () => null
    export const Shimmer = ({ children }) => h('span', null, children)
    export const Elapsed = () => null
    export const workPhrase = () => ''
    export const isBotTool = () => false
    export const ToolCell = () => null
  `,
  'widget-cell.js': `
    export const WidgetCell = () => null
    export const ViewTail = () => null
    export const AnsweredReply = () => null
    export const ViewCard = () => null
  `,
  'model-menu.js': `
    export const ModelChoiceTail = () => null
    export const ModelKeyCard = () => null
    export const ModelMenu = () => null
    export const Caret = () => null
    export const useAnchoredMenu = () => ({ open: false, setOpen() {}, triggerRef: { current: null }, menuRef: { current: null }, style: {} })
    export const modelOf = () => null
    export const manageModels = () => undefined
  `,
  'api.js': 'export const call = (...args) => globalThis.__imgScrollCall(...args)\n',
  'primitives.js': `
    import { createElement as h } from 'react'
    export const FishLogo = () => null
    export const MarkdownText = ({ text }) => h('div', { className: 'md_markdown' }, text)
    export const JsonBlock = () => null
    export const writeClipboard = async () => true
    export const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ''))?.[1] ?? ''
    export const fileSizeText = bytes => (Number.isFinite(bytes) ? bytes + ' B' : '')
  `,
}

const entryCode = `
  export { createElement, act, useLayoutEffect } from 'react'
  export { flushSync } from 'react-dom'
  export { createRoot } from 'react-dom/client'
  export { createImageCache, createImageSizeCache, imageSizeCache, isInlineImageUrl, previewImageCache, reservedImageStyle } from './ui/src/image-cache.js'
  export { DeliveredImage, UserImageThumb } from './ui/src/delivered-image.js'
  export { ToolImageThumb } from './ui/src/image-lightbox.js'
  export { MarkdownImage, MarkdownImageSession } from './ui/src/markdown-image.js'
  export { SessionTranscript, computeVirtualOriginTop, loadAttachmentImage } from './ui/src/session-chat.js'
  export { Transcript } from './ui/src/chat-transcript.js'
  export { applyFrame, emptyLog } from '../ds-bot/src/client/session-log.js'
`

const { outputFiles } = await build({
  stdin: { contents: entryCode, resolveDir: appDir, loader: 'js' },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  loader: { '.css': 'empty' },
  nodePaths: [join(appDir, 'node_modules')],
  plugins: [{
    name: 'image-scroll-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^react$/ }, () => ({ path: reactEntry }))
      bundler.onResolve({ filter: /^react-dom$/ }, () => ({ path: reactDomEntry }))
      bundler.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: reactDomClientEntry }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: assistantStream }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-util-values$/ }, () => ({ path: utilValues }))
      bundler.onResolve({ filter: /(src\/client\/(cells|widget-cell|model-menu|api|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'img-stub' }
      })
      bundler.onResolve({ filter: /^\.\/(cells|widget-cell|model-menu|api)\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: args.path.slice(2), namespace: 'img-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'img-stub' }, args => ({ contents: scrollStubs[args.path], loader: 'js' }))
    },
  }],
})

const bundlePath = join(dir, 'bundle.mjs')
writeFileSync(bundlePath, outputFiles[0].text)
const {
  createElement: h,
  act,
  useLayoutEffect,
  flushSync,
  createRoot,
  createImageCache,
  createImageSizeCache,
  imageSizeCache,
  isInlineImageUrl,
  previewImageCache,
  reservedImageStyle,
  DeliveredImage,
  UserImageThumb,
  ToolImageThumb,
  MarkdownImage,
  MarkdownImageSession,
  SessionTranscript,
  computeVirtualOriginTop,
  loadAttachmentImage,
  Transcript,
  applyFrame,
  emptyLog,
} = await import(pathToFileURL(bundlePath).href)

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII='

const flush = async (ticks = 16) => {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => { await Promise.resolve() })
  }
}

function mount(element) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => root.render(element))
  return {
    host,
    rerender(next) { act(() => root.render(next)) },
    unmount() { act(() => root.unmount()); host.remove() },
  }
}

test('createImageSizeCache, createImageCache LRU rev eviction, isInlineImageUrl, and percentage-free reservedImageStyle', () => {
  const sizes = createImageSizeCache({ maxEntries: 2 })
  assert.equal(sizes.set('bad', 0, 100), null)
  assert.equal(sizes.set('a', 800.4, 600.6)?.width, 800)
  assert.equal(sizes.peek('a')?.height, 601)
  sizes.set('b', 400, 300)
  assert.deepEqual(sizes.get('a'), { width: 800, height: 601 })
  sizes.set('c', 500, 500)
  assert.equal(sizes.peek('b'), null, 'LRU evicts least recently used entry')
  assert.deepEqual(sizes.peek('a'), { width: 800, height: 601 })
  assert.deepEqual(sizes.peek('c'), { width: 500, height: 500 })
  sizes.delete('a')
  assert.equal(sizes.peek('a'), null, 'delete removes stale cached dimensions')

  const cache = createImageCache({ maxBytes: 100 })
  cache.set('k1', { url: 'data:image/png;base64,A', bytes: 60, isBlob: false, rev: 'r1' })
  cache.set('k2', { url: 'data:image/png;base64,B', bytes: 60, isBlob: false, rev: 'r2' })
  assert.equal(cache.peek('k1'), null, 'byte-budget LRU evicts oldest cache entry')
  assert.equal(cache.peekRev('k1'), null, 'co-located rev is dropped automatically when cache entry evicts')
  assert.equal(cache.peekRev('k2'), 'r2')
  // tryAcquire strictly matches (key, url) in live entries or deferred, never cross-key or revoked.
  assert.equal(cache.tryAcquire('k1', 'data:image/png;base64,A'), null, 'tryAcquire returns null for already-evicted entry')
  assert.equal(cache.tryAcquire('other-key', 'data:image/png;base64,B'), null, 'tryAcquire rejects cross-key URL match')
  const relK2 = cache.tryAcquire('k2', 'data:image/png;base64,B')
  assert.equal(typeof relK2, 'function', 'tryAcquire pins live matching entry')
  cache.delete('k2')
  const relDeferred = cache.tryAcquire('k2', 'data:image/png;base64,B')
  assert.equal(typeof relDeferred, 'function', 'tryAcquire pins deferred entry still alive under same key')
  assert.equal(cache.tryAcquire('other-key', 'data:image/png;base64,B'), null, 'tryAcquire rejects cross-key deferred entry')
  relDeferred()
  relK2()
  assert.equal(cache.tryAcquire('k2', 'data:image/png;base64,B'), null, 'tryAcquire returns null after deferred entry is retired')

  // Distinct keys sharing an identical data: URL must keep independent deferred ownership.
  const sharedUrl = 'data:image/png;base64,SHARED'
  const sharedCache = createImageCache({ maxBytes: 1000 })
  sharedCache.set('dup-1', { url: sharedUrl, bytes: 10, isBlob: false })
  sharedCache.set('dup-2', { url: sharedUrl, bytes: 10, isBlob: false })
  const relDup1 = sharedCache.tryAcquire('dup-1', sharedUrl)
  const relDup2 = sharedCache.tryAcquire('dup-2', sharedUrl)
  sharedCache.delete('dup-1')
  sharedCache.delete('dup-2')
  relDup1()
  assert.equal(typeof sharedCache.tryAcquire('dup-2', sharedUrl), 'function', 'releasing dup-1 must not erase dup-2 from deferred')
  sharedCache.set('dup-3', { url: sharedUrl, bytes: 10, isBlob: false })
  assert.equal(typeof sharedCache.tryAcquire('dup-2', sharedUrl), 'function', 'set(dup-3) with same URL must not steal dup-2 deferred entry')
  relDup2()

  assert.equal(isInlineImageUrl('data:image/png;base64,AA=='), true)
  assert.equal(isInlineImageUrl('blob:http://127.0.0.1/abc'), true)
  assert.equal(isInlineImageUrl('https://example.com/a.png'), false)
  assert.equal(isInlineImageUrl(null), false)

  assert.equal(reservedImageStyle(null, '220px'), undefined)
  const style = reservedImageStyle({ width: 800, height: 600 }, 'min(460px, 60vh)')
  assert.equal(style?.aspectRatio, '800 / 600')
  assert.match(style?.width ?? '', /^min\(800px, calc\(\(min\(460px, 60vh\)\) \* 1\.333/)
  assert.doesNotMatch(style?.width ?? '', /%/, 'reservedImageStyle width must not embed % so shrink-to-fit button/flex parents do not collapse pre-decode')
  const cappedStyle = reservedImageStyle({ width: 1000, height: 500 }, '220px', '240px')
  assert.equal(cappedStyle?.aspectRatio, '1000 / 500')
  assert.equal(cappedStyle?.width, 'min(1000px, 240px, calc((220px) * 2))')
  assert.deepEqual(reservedImageStyle({ width: 320, height: 240 }), { width: '320px', aspectRatio: '320 / 240' })
})

test('DeliveredImage uses [data-bt-scroll] IntersectionObserver root, caches blobs/dims, and guards uncached-dims decode', async () => {
  previewImageCache.clear()
  imageSizeCache.clear()
  const prevCreate = URL.createObjectURL
  const prevRevoke = URL.revokeObjectURL
  const prevIO = globalThis.IntersectionObserver
  let createdCount = 0
  const revoked = []
  const observerRecords = []
  URL.createObjectURL = () => `blob:test-delivered-${++createdCount}`
  URL.revokeObjectURL = (u) => revoked.push(u)
  globalThis.IntersectionObserver = class FakeIO {
    constructor(cb, opts) {
      this.cb = cb
      this.opts = opts
      observerRecords.push(this)
    }
    observe(target) {
      this.target = target
      this.cb([{ isIntersecting: true, target }])
    }
    disconnect() { this.disconnected = true }
  }
  let downloadCalls = 0
  globalThis.__imgScrollCall = async (endpoint) => {
    assert.equal(endpoint, 'file-download')
    downloadCalls += 1
    return { mime: 'image/png', size: 68, offset: 0, done: true, bytes: PNG_B64 }
  }
  try {
    const card = h('div', { className: 'dsb-deliverable' }, 'chart.png')
    const actionUrl = 'present://file?sessionId=s-deliv&seq=10&index=0'
    const wrapInScroller = (child) => h('div', { 'data-bt-scroll': '' }, child)
    const first = mount(wrapInScroller(h(DeliveredImage, { card, actionUrl, name: 'chart.png', description: '' })))
    const scrollerEl = first.host.querySelector('[data-bt-scroll]')
    assert.equal(observerRecords.length, 1)
    assert.equal(observerRecords[0].opts.root, scrollerEl, 'IntersectionObserver binds to nearest [data-bt-scroll] container')
    assert.equal(observerRecords[0].opts.rootMargin, '900px 0px')
    assert.ok(first.host.querySelector('[data-bt-img-pending]'), 'pending attribute is present while image loads')
    await flush()
    const img1 = first.host.querySelector('img')
    assert.ok(img1, 'delivered image renders after fetch')
    assert.equal(downloadCalls, 1)
    Object.defineProperty(img1, 'naturalWidth', { value: 800, configurable: true })
    Object.defineProperty(img1, 'naturalHeight', { value: 600, configurable: true })
    act(() => { img1.dispatchEvent({ type: 'load', bubbles: false }) })
    assert.equal(first.host.querySelector('[data-bt-img-pending]'), null, 'pending attribute clears once decoded')
    first.unmount()
    assert.equal(revoked.length, 0, 'unmounting a virtualized DeliveredImage must not revoke its cached blob URL')

    // Remounting with both previewImageCache and imageSizeCache hot: use a sibling Probe
    // component to intercept exact React lifecycle phases (after DeliveredImage's useLayoutEffect
    // and BEFORE its passive useEffect, plus during render BEFORE its useLayoutEffect):
    // (a) Evicting in Probe's useLayoutEffect proves DeliveredImage's useLayoutEffect pinned
    //     the blob before passive useEffect ran, and passive useEffect reuses pinnedRef with 0 RPCs;
    // (b) Switching actionUrl on the same mounted instance fetches the new key without cross-key pinning;
    // (c) Evicting & revoking during render (after peek, before useLayoutEffect) causes tryAcquire
    //     to return null so passive useEffect re-downloads cleanly instead of sticking on a dead blob.
    let layoutEvicted = false
    function LayoutEvictProbe({ onLayout }) {
      useLayoutEffect(() => { onLayout() }, [onLayout])
      return null
    }
    const second = mount(wrapInScroller(h('div', null,
      h(DeliveredImage, { card, actionUrl, name: 'chart.png', description: '' }),
      h(LayoutEvictProbe, {
        onLayout: () => {
          if (layoutEvicted) return
          layoutEvicted = true
          // Runs strictly after DeliveredImage's useLayoutEffect and BEFORE its passive useEffect.
          previewImageCache.delete('delivered:s-deliv:10:0')
          assert.equal(revoked.length, 0, 'useLayoutEffect ref pins cached blob URL against revocation prior to useEffect')
        },
      }),
    )))
    const img2 = second.host.querySelector('img')
    assert.ok(img2, 'remounted DeliveredImage renders synchronously from previewImageCache')
    assert.equal(img2.getAttribute('src'), 'blob:test-delivered-1')
    assert.equal(img2.getAttribute('width'), '800')
    assert.equal(img2.getAttribute('height'), '600')
    assert.equal(img2.style.aspectRatio, '800 / 600', 'remounted DeliveredImage applies reservedImageStyle aspectRatio')
    assert.match(img2.style.width ?? '', /^min\(800px, calc\(\(min\(460px, 60vh\)\) \* 1\.333/, 'remounted DeliveredImage applies percentage-free reservedImageStyle width')
    assert.equal(second.host.querySelector('[data-bt-img-pending]'), null)
    assert.equal(second.host.querySelector('.dsb-deliverable'), null, 'remounted cached image does not flash file card')
    await flush()
    assert.equal(downloadCalls, 1, 'passive useEffect reuses pinned deferred blob via pinnedRef with zero duplicate RPCs')
    assert.equal(revoked.length, 0)

    // Switching actionUrl on the same mounted instance must fetch the new key, not lock the old blob.
    const actionUrl2 = 'present://file?sessionId=s-deliv&seq=12&index=0'
    second.rerender(wrapInScroller(h(DeliveredImage, { card, actionUrl: actionUrl2, name: 'chart2.png', description: '' })))
    assert.deepEqual(revoked, ['blob:test-delivered-1'], 'leaving old deferred cacheKey revokes old blob cleanly')
    await flush()
    assert.equal(downloadCalls, 2, 'switching actionUrl fetches the new image instead of short-circuiting on old pinnedRef')
    assert.equal(second.host.querySelector('img')?.getAttribute('src'), 'blob:test-delivered-2')
    second.unmount()

    // Evicting & revoking AFTER render peek and BEFORE useLayoutEffect commit:
    // tryAcquire returns null, leaving pinnedRef empty so passive useEffect re-downloads cleanly.
    let renderEvicted = false
    function RenderEvictProbe() {
      if (!renderEvicted) {
        renderEvicted = true
        previewImageCache.delete('delivered:s-deliv:12:0')
      }
      return null
    }
    const revokedBeforeCommit = mount(wrapInScroller(h('div', null,
      h(DeliveredImage, { card, actionUrl: actionUrl2, name: 'chart2.png', description: '' }),
      h(RenderEvictProbe),
    )))
    assert.deepEqual(revoked, ['blob:test-delivered-1', 'blob:test-delivered-2'], 'eviction between peek and commit revokes unpinned blob')
    await flush()
    assert.equal(downloadCalls, 3, 'failed tryAcquire does not set pinnedRef, allowing passive useEffect to re-download')
    assert.equal(revokedBeforeCommit.host.querySelector('img')?.getAttribute('src'), 'blob:test-delivered-3')
    revokedBeforeCommit.unmount()

    // Re-populate cache so the evicted-dims test below verifies cache-hit without savedDims.
    previewImageCache.set('delivered:s-deliv:10:0', { url: 'blob:test-delivered-1', bytes: 68, isBlob: true })

    // Remounting when previewImageCache hits but imageSizeCache evicted keeps data-bt-img-pending until decode.
    imageSizeCache.clear()
    const third = mount(wrapInScroller(h(DeliveredImage, { card, actionUrl, name: 'chart.png', description: '' })))
    const img3 = third.host.querySelector('img')
    assert.ok(img3)
    assert.ok(third.host.querySelector('[data-bt-img-pending]'), 'cache hit without savedDims keeps pending marker until img decodes')
    Object.defineProperty(img3, 'naturalWidth', { value: 800, configurable: true })
    Object.defineProperty(img3, 'naturalHeight', { value: 600, configurable: true })
    act(() => { img3.dispatchEvent({ type: 'load', bubbles: false }) })
    assert.equal(third.host.querySelector('[data-bt-img-pending]'), null, 'pending clears after async decode completes')
    third.unmount()

    // Failed download clears data-bt-img-pending so the row height is not frozen forever.
    globalThis.__imgScrollCall = async () => { throw new Error('missing file') }
    const failed = mount(wrapInScroller(h(DeliveredImage, {
      card,
      actionUrl: 'present://file?sessionId=s-deliv&seq=11&index=0',
      name: 'missing.png',
      description: '',
    })))
    await flush()
    assert.equal(failed.host.querySelector('[data-bt-img-pending]'), null, 'failed DeliveredImage clears pending marker')
    failed.unmount()
  } finally {
    URL.createObjectURL = prevCreate
    URL.revokeObjectURL = prevRevoke
    globalThis.IntersectionObserver = prevIO
    previewImageCache.clear()
    imageSizeCache.clear()
  }
})

test('WorkspaceImage and ZoomableImage cache images, revalidate rev, and avoid effect-reset pending races', async () => {
  previewImageCache.clear()
  imageSizeCache.clear()
  let calls = 0
  globalThis.__imgScrollCall = async (endpoint) => {
    assert.equal(endpoint, 'markdown-image')
    calls += 1
    return { mime: 'image/png', bytes: PNG_B64 }
  }
  try {
    // Inline data: Markdown image (no sizeKey) clears pending on load and stays cleared across effects.
    const inlineDataUrl = `data:image/png;base64,${PNG_B64}`
    const inlineView = mount(h(MarkdownImage, { src: inlineDataUrl, alt: 'Inline' }))
    const inlineImg = inlineView.host.querySelector('img')
    assert.ok(inlineView.host.querySelector('[data-bt-img-pending]'), 'undecoded inline data image starts pending')
    act(() => { inlineImg.dispatchEvent({ type: 'load', bubbles: false }) })
    await flush()
    assert.equal(inlineView.host.querySelector('[data-bt-img-pending]'), null, 'initial effect does not clobber loaded state back to pending')
    inlineView.unmount()

    const el = () => h(MarkdownImageSession.Provider, { value: { sessionId: 's-md', botId: 'b1' } },
      h(MarkdownImage, { src: 'plot.png', alt: 'Plot' }))
    const first = mount(el())
    assert.ok(first.host.querySelector('[data-bt-img-pending]'), 'loading fallback marks data-bt-img-pending')
    await flush()
    const img1 = first.host.querySelector('img')
    assert.equal(img1?.getAttribute('src'), `data:image/png;base64,${PNG_B64}`)
    assert.equal(calls, 1)
    Object.defineProperty(img1, 'naturalWidth', { value: 640, configurable: true })
    Object.defineProperty(img1, 'naturalHeight', { value: 480, configurable: true })
    act(() => { img1.dispatchEvent({ type: 'load', bubbles: false }) })
    first.unmount()

    const second = mount(el())
    const img2 = second.host.querySelector('img')
    assert.equal(img2?.getAttribute('src'), `data:image/png;base64,${PNG_B64}`, 'remount renders synchronously from cache')
    assert.equal(img2?.getAttribute('width'), '640')
    assert.equal(img2?.getAttribute('height'), '480')
    assert.equal(second.host.querySelector('.dsb-md-img-fallback'), null, 'remount does not flash loading fallback')
    await flush()
    assert.equal(calls, 1, 'remounting cached WorkspaceImage issues zero duplicate markdown-image RPCs')
    second.unmount()

    // When the host returns a revision (`rev`), remount paints cached bytes immediately
    // and revalidates in the background via `knownRev` so replaced files update in place.
    const PNG_B64_V2 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
    const payloads = []
    let mode = 'v1'
    globalThis.__imgScrollCall = async (_endpoint, payload) => {
      payloads.push(payload)
      if (mode === 'v1') return { mime: 'image/png', bytes: PNG_B64, rev: 'rev-1' }
      if (mode === 'unchanged') return { mime: 'image/png', unchanged: true, rev: 'rev-1' }
      return { mime: 'image/gif', bytes: PNG_B64_V2, rev: 'rev-2' }
    }
    const revEl = () => h(MarkdownImageSession.Provider, { value: { sessionId: 's-md-rev', botId: 'b1' } },
      h(MarkdownImage, { src: 'chart.png', alt: 'Chart' }))
    const r1 = mount(revEl())
    await flush()
    const r1Img = r1.host.querySelector('img')
    assert.equal(r1Img?.getAttribute('src'), `data:image/png;base64,${PNG_B64}`)
    Object.defineProperty(r1Img, 'naturalWidth', { value: 900, configurable: true })
    Object.defineProperty(r1Img, 'naturalHeight', { value: 300, configurable: true })
    act(() => { r1Img.dispatchEvent({ type: 'load', bubbles: false }) })
    r1.unmount()

    mode = 'unchanged'
    const r2 = mount(revEl())
    assert.equal(r2.host.querySelector('img')?.getAttribute('src'), `data:image/png;base64,${PNG_B64}`, 'frame 1 uses cached bytes')
    await flush()
    assert.equal(payloads.at(-1)?.knownRev, 'rev-1')
    assert.equal(r2.host.querySelector('img')?.getAttribute('src'), `data:image/png;base64,${PNG_B64}`)
    r2.unmount()

    mode = 'v2'
    const r3 = mount(revEl())
    assert.equal(r3.host.querySelector('img')?.getAttribute('src'), `data:image/png;base64,${PNG_B64}`, 'frame 1 still paints cached bytes without fallback flash')
    assert.equal(r3.host.querySelector('.dsb-md-img-fallback'), null)
    await flush()
    assert.equal(payloads.at(-1)?.knownRev, 'rev-1')
    const r3Img = r3.host.querySelector('img')
    assert.equal(r3Img?.getAttribute('src'), `data:image/gif;base64,${PNG_B64_V2}`, 'replaced workspace image updates in place')
    assert.equal(imageSizeCache.peek('md-img:s-md-rev:b1:chart.png'), null, 'knownRev replacement clears stale cached dimensions until v2 decodes')
    assert.ok(r3.host.querySelector('[data-bt-img-pending]'), 'replaced v2 image marks pending while decoding new dimensions')
    r3.unmount()

    // Transient network error on revalidation keeps cached bytes; explicit host refusal
    // (bot/forbidden) evicts the cache and switches to the unavailable fallback.
    globalThis.__imgScrollCall = async () => {
      throw Object.assign(new Error('offline'), { code: 'NETWORK', transport: true })
    }
    const r4 = mount(revEl())
    await flush()
    assert.equal(r4.host.querySelector('img')?.getAttribute('src'), `data:image/gif;base64,${PNG_B64_V2}`, 'transient network error preserves cached image')
    r4.unmount()

    globalThis.__imgScrollCall = async () => {
      throw Object.assign(new Error('Image outside workspace'), { code: 'bot/forbidden', transport: false })
    }
    const r5 = mount(revEl())
    await flush()
    assert.equal(r5.host.querySelector('img'), null, 'bot/forbidden revokes cached image display')
    assert.ok(r5.host.querySelector('.dsb-md-img-fallback'), 'bot/forbidden degrades to unavailable fallback')
    assert.equal(previewImageCache.peek('md-img:s-md-rev:b1:chart.png'), null, 'bot/forbidden evicts previewImageCache entry')
    r5.unmount()

    // Access revocation (bot/forbidden) MUST still degrade & clear size cache even when
    // the previewImageCache entry was LRU-evicted while the knownRev RPC was in flight.
    const revKey = 'md-img:s-md-rev:b1:chart.png'
    previewImageCache.set(revKey, { url: `data:image/gif;base64,${PNG_B64_V2}`, bytes: 68, isBlob: false, rev: 'rev-3' })
    imageSizeCache.set(revKey, 420, 315)
    let rejectInFlight
    globalThis.__imgScrollCall = () => new Promise((_, reject) => { rejectInFlight = reject })
    const r6 = mount(revEl())
    assert.equal(r6.host.querySelector('img')?.getAttribute('src'), `data:image/gif;base64,${PNG_B64_V2}`)
    previewImageCache.delete(revKey)
    assert.equal(previewImageCache.has(revKey), false, 'simulated LRU eviction removes key while knownRev RPC is in flight')
    await act(async () => {
      rejectInFlight(Object.assign(new Error('Image outside workspace'), { code: 'bot/forbidden', transport: false }))
      await Promise.resolve()
    })
    await flush()
    assert.equal(r6.host.querySelector('img'), null, 'LRU-evicted knownRev bot/forbidden still revokes mounted image display')
    assert.ok(r6.host.querySelector('.dsb-md-img-fallback'), 'LRU-evicted knownRev bot/forbidden degrades to unavailable fallback')
    assert.equal(imageSizeCache.peek(revKey), null, 'LRU-evicted knownRev bot/forbidden clears cached dimensions')
    r6.unmount()
  } finally {
    previewImageCache.clear()
    imageSizeCache.clear()
  }
})

test('UserImageThumb and ToolImageThumb track pending decode, retry exhaustion, compact mode, and reservedImageStyle', async () => {
  previewImageCache.clear()
  imageSizeCache.clear()
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  globalThis.setTimeout = (fn) => { fn(); return 0 }
  globalThis.clearTimeout = () => {}
  try {
    const view = mount(h(UserImageThumb, {
      sessionId: 's-uimg',
      attachment: { attachmentId: 'att-miss', name: 'missing.png' },
      loadImage: async () => null,
    }))
    await flush(24)
    assert.equal(view.host.querySelector('[data-bt-img-pending]'), null, 'exhausted UserImageThumb clears pending marker')
    view.unmount()

    // Attachment-backed UserImageThumb stays pending until <img> decodes, then caches dims + preview for synchronous remount.
    const dataUrl = `data:image/png;base64,${PNG_B64}`
    const uCacheKey = 's-uimg::::att-ok:p'
    const u1 = mount(h(UserImageThumb, {
      sessionId: 's-uimg',
      attachment: { attachmentId: 'att-ok', name: 'photo.png' },
      loadImage: async () => previewImageCache.set(uCacheKey, { url: dataUrl, bytes: 68, isBlob: false }),
    }))
    await flush()
    const uImg1 = u1.host.querySelector('img')
    assert.ok(uImg1)
    assert.equal(uImg1.getAttribute('loading'), null, 'inline data: UserImageThumb omits loading="lazy"')
    assert.ok(u1.host.querySelector('[data-bt-img-pending]'), 'undecoded UserImageThumb keeps pending marker until onLoad')
    Object.defineProperty(uImg1, 'naturalWidth', { value: 480, configurable: true })
    Object.defineProperty(uImg1, 'naturalHeight', { value: 360, configurable: true })
    act(() => { uImg1.dispatchEvent({ type: 'load', bubbles: false }) })
    assert.equal(u1.host.querySelector('[data-bt-img-pending]'), null, 'decoded UserImageThumb clears pending marker')
    u1.unmount()

    let u2Loads = 0
    const u2 = mount(h(UserImageThumb, {
      sessionId: 's-uimg',
      attachment: { attachmentId: 'att-ok', name: 'photo.png' },
      loadImage: async () => { u2Loads += 1; return dataUrl },
    }))
    // Assert synchronous frame-1 paint BEFORE flush() when previewImageCache + imageSizeCache are hot.
    const uImg2 = u2.host.querySelector('img')
    assert.ok(uImg2, 'remounted UserImageThumb renders synchronously on frame 1 from previewImageCache')
    assert.equal(uImg2.getAttribute('width'), '480')
    assert.equal(uImg2.getAttribute('height'), '360')
    assert.equal(uImg2.style.aspectRatio, '480 / 360', 'remounted UserImageThumb applies reservedImageStyle aspectRatio')
    assert.match(uImg2.style.width ?? '', /^min\(480px, 240px, calc\(\(220px\) \* 1\.333/, 'remounted UserImageThumb caps reservedImageStyle width at 240px without %')
    assert.equal(u2.host.querySelector('[data-bt-img-pending]'), null, 'remount with savedDims omits pending marker')
    await flush()
    assert.equal(u2Loads, 0, 'cached UserImageThumb issues zero duplicate loadImage calls')
    // Decode error on cached UserImageThumb evicts both previewImageCache and imageSizeCache.
    act(() => { uImg2.dispatchEvent({ type: 'error', bubbles: false }) })
    assert.equal(previewImageCache.peek(uCacheKey), null, 'UserImageThumb decode error evicts broken previewImageCache entry')
    assert.equal(imageSizeCache.peek(uCacheKey), null, 'UserImageThumb decode error evicts stale imageSizeCache entry')
    u2.unmount()

    // ToolImageThumb: non-compact tracks pending until onLoad/onError and applies savedDims on remount; compact skips both.
    let resolveTool
    const t1 = mount(h(ToolImageThumb, {
      attachment: { attachmentId: 'tool-att-1', name: 'shot.png' },
      loadImage: () => new Promise(r => { resolveTool = r }),
    }))
    assert.ok(t1.host.querySelector('[data-bt-img-pending]'), 'loading ToolImageThumb placeholder sets pending marker')
    await act(async () => { resolveTool(dataUrl); await Promise.resolve() })
    await flush()
    const tImg1 = t1.host.querySelector('img')
    assert.ok(tImg1)
    assert.equal(tImg1.getAttribute('loading'), null, 'inline data: ToolImageThumb omits loading="lazy"')
    assert.ok(t1.host.querySelector('[data-bt-img-pending]'), 'non-compact undecoded ToolImageThumb keeps pending marker until decode')
    Object.defineProperty(tImg1, 'naturalWidth', { value: 600, configurable: true })
    Object.defineProperty(tImg1, 'naturalHeight', { value: 400, configurable: true })
    act(() => { tImg1.dispatchEvent({ type: 'load', bubbles: false }) })
    assert.equal(t1.host.querySelector('[data-bt-img-pending]'), null, 'decoded ToolImageThumb clears pending marker')
    t1.unmount()

    const t2 = mount(h(ToolImageThumb, {
      attachment: { attachmentId: 'tool-att-1', name: 'shot.png' },
      loadImage: async () => dataUrl,
    }))
    await flush()
    const tImg2 = t2.host.querySelector('img')
    assert.equal(tImg2?.getAttribute('width'), '600')
    assert.equal(tImg2?.getAttribute('height'), '400')
    assert.equal(tImg2?.style.aspectRatio, '600 / 400', 'remounted non-compact ToolImageThumb applies reservedImageStyle aspectRatio')
    assert.equal(tImg2?.style.width, 'min(600px, 360px, calc((220px) * 1.5))', 'remounted non-compact ToolImageThumb caps reservedImageStyle width at 360px without %')
    assert.equal(t2.host.querySelector('[data-bt-img-pending]'), null)
    t2.unmount()

    const tCompact = mount(h(ToolImageThumb, {
      compact: true,
      attachment: { attachmentId: 'tool-att-1', name: 'page1.png', previewUrl: dataUrl },
    }))
    const tCompactImg = tCompact.host.querySelector('img')
    assert.equal(tCompactImg?.getAttribute('width'), null, 'compact ToolImageThumb omits dynamic reserved width')
    assert.equal(tCompactImg?.style.width, undefined, 'compact ToolImageThumb omits inline reservedImageStyle width')
    assert.equal(tCompact.host.querySelector('[data-bt-img-pending]'), null, 'compact ToolImageThumb omits pending marker')
    tCompact.unmount()
  } finally {
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
    previewImageCache.clear()
    imageSizeCache.clear()
  }
})

test('Transcript onScroll breaks tail-following on upward scrollbar drag without breaking on bottom content shrink', async () => {
  const scrollMetrics = { scrollTop: 1200, scrollHeight: 2000, clientHeight: 800 }
  const scrollerRef = { current: null }
  const room = { id: 'r1', name: 'Room', members: ['b1'] }
  const rosterState = { bots: [{ id: 'b1', name: 'Bot' }], byId: { b1: { id: 'b1', name: 'Bot' } }, rooms: [room], roomsById: { r1: room }, prefs: {} }
  const hooks = {
    useRoster: (sel) => sel(rosterState),
    useUi: (sel) => sel({}),
    useSessionStatus: (sel) => sel(new Map()),
    useSessions: (sel) => sel({ byId: {} }),
    useWork: (sel) => sel({}),
    useHeldCards: (sel) => sel({}),
    useComputer: (sel) => sel({}),
    useBrowserHolds: (sel) => sel({}),
    useBrowserTabs: (sel) => sel({}),
    useBrowserPages: (sel) => sel({}),
    useConnection: (sel) => sel({ status: 'connected' }),
  }
  globalThis.__imgScrollCall = async () => ({ items: [], hasMore: false, cursor: 0 })
  const view = mount(h(Transcript, {
    sessionId: 'r1',
    activeSessionId: 'r1',
    viewedSessionId: 'r1',
    isRoom: true,
    room: rosterState.rooms[0],
    name: 'Room',
    scrollerRef,
    actions: { openSession() {}, noteTurnTime() {}, loadImage: async () => null },
    hooks,
    feed: { on: () => () => {}, subscribe: () => () => {} },
  }))
  await flush()
  const scroller = scrollerRef.current ?? view.host.querySelector('[data-bt-scroll]')
  assert.ok(scroller, 'Transcript renders [data-bt-scroll] container')
  Object.defineProperty(scroller, 'scrollTop', {
    get: () => scrollMetrics.scrollTop,
    set: (v) => { scrollMetrics.scrollTop = Math.max(0, Math.min(v, Math.max(0, scrollMetrics.scrollHeight - scrollMetrics.clientHeight))) },
    configurable: true,
  })
  Object.defineProperty(scroller, 'scrollHeight', { get: () => scrollMetrics.scrollHeight, configurable: true })
  Object.defineProperty(scroller, 'clientHeight', { get: () => scrollMetrics.clientHeight, configurable: true })
  assert.equal(scroller.getAttribute('data-bt-following-tail'), 'true')

  // First scroll at bottom syncs lastScrollTopRef / lastScrollEndRef = 1200.
  act(() => { scroller.dispatchEvent({ type: 'scroll', bubbles: false }) })
  assert.equal(scroller.getAttribute('data-bt-following-tail'), 'true')

  // Bottom content shrinkage reduces scrollEnd (1200 -> 1000) and clamps scrollTop (1200 -> 1000): must keep following.
  scrollMetrics.scrollHeight = 1800
  scrollMetrics.scrollTop = 1000
  act(() => { scroller.dispatchEvent({ type: 'scroll', bubbles: false }) })
  assert.equal(scroller.getAttribute('data-bt-following-tail'), 'true', 'content shrinkage must not break tail following')

  // Genuine upward scrollbar drag reduces scrollTop (1000 -> 960, still inside 80px FOLLOW_PX) while scrollEnd stays 1000: must break following.
  scrollMetrics.scrollTop = 960
  act(() => { scroller.dispatchEvent({ type: 'scroll', bubbles: false }) })
  assert.equal(scroller.getAttribute('data-bt-following-tail'), 'false', 'upward scrollbar drag must break tail following even within FOLLOW_PX')
  view.unmount()
})

test('SessionTranscript runtime virtualization reconciles drift on topChanged=false, scrollbar drag, wheel-up pre-rebind, EarlierParts, and pending shrink guard', async () => {
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  const prevRO = globalThis.ResizeObserver
  const rafQueue = new Map()
  let nextRafId = 1
  const roCallbacks = []
  globalThis.IS_REACT_ACT_ENVIRONMENT = false
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRafId++
    rafQueue.set(id, cb)
    return id
  }
  globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id) }
  globalThis.ResizeObserver = class FakeRO {
    constructor(cb) { this.cb = cb; roCallbacks.push(cb) }
    observe() {}
    disconnect() {}
  }
  const flushPassive = () => new Promise(resolve => setTimeout(resolve, 0))
  const runRafs = () => {
    const pending = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of pending) flushSync(() => { cb(0) })
  }

  const makeLog = (count) => {
    const records = []
    for (let i = 1; i <= count; i += 1) {
      records.push({
        type: 'event',
        event: {
          seq: i,
          time: i * 1000,
          type: 'user/message',
          data: {
            source: { kind: 'user' },
            content: [{ type: 'text', text: `Row ${i}` }],
          },
        },
      })
    }
    return applyFrame(emptyLog(), {
      type: 'snapshot',
      header: { id: 'b1', cwd: '/repo' },
      cursor: count,
      hasMore: false,
      records,
    }).log
  }

  const roster = { bots: [{ id: 'b1', name: 'Bot' }], byId: { b1: { id: 'b1', name: 'Bot' } }, rooms: [], roomsById: {}, prefs: {} }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const scroller = document.createElement('div')
  scroller.setAttribute('data-bt-scroll', '')
  const flow = document.createElement('div')
  flow.setAttribute('data-bt-flow', '')
  flow.offsetTop = 0
  scroller.appendChild(flow)
  host.appendChild(scroller)

  // Dynamic live layout model for mounted virtual rows inside `flow` (mirrors browser layout).
  const rowHeights = new Map()
  let extraAboveOffset = 0
  let scrollTop = 0
  const clientHeight = 800
  const scrollerRef = { current: scroller }
  const programmaticDeltas = []

  const elProto = Object.getPrototypeOf(flow)
  const hadFirstElementChild = Boolean(Object.getOwnPropertyDescriptor(elProto, 'firstElementChild'))
  const hadNextElementSibling = Boolean(Object.getOwnPropertyDescriptor(elProto, 'nextElementSibling'))
  const hadIsConnected = Boolean(Object.getOwnPropertyDescriptor(elProto, 'isConnected'))
  const origGetBCR = elProto.getBoundingClientRect
  if (!hadFirstElementChild) {
    Object.defineProperty(elProto, 'firstElementChild', {
      get() { return this.childNodes?.find(n => n.nodeType === 1) ?? null },
      configurable: true,
    })
  }
  if (!hadNextElementSibling) {
    Object.defineProperty(elProto, 'nextElementSibling', {
      get() {
        const siblings = this.parentNode?.childNodes
        if (!siblings) return null
        const idx = siblings.indexOf(this)
        if (idx < 0) return null
        for (let i = idx + 1; i < siblings.length; i += 1) {
          if (siblings[i].nodeType === 1) return siblings[i]
        }
        return null
      },
      configurable: true,
    })
  }
  if (!hadIsConnected) {
    Object.defineProperty(elProto, 'isConnected', {
      get() {
        let n = this
        while (n.parentNode) n = n.parentNode
        return n === document || n === document.documentElement || n === document.body
      },
      configurable: true,
    })
  }
  const measureFlowHeight = () => {
    let docY = extraAboveOffset
    for (let child = flow.firstElementChild; child; child = child.nextElementSibling) {
      const key = child.getAttribute('data-bt-vrow')
      const rawH = child.style?.height || child.style?.getPropertyValue?.('height') || ''
      const hPx = key ? (rowHeights.get(key) ?? 80) : (Number.parseFloat(rawH) || 0)
      docY += hPx + (key ? 6 : 0)
    }
    return Math.max(clientHeight, docY)
  }
  const clampTop = (v) => Math.max(0, Math.min(v, Math.max(0, measureFlowHeight() - clientHeight)))
  elProto.getBoundingClientRect = function () {
    if (this === scroller) {
      return { top: 0, bottom: clientHeight, left: 0, right: 600, width: 600, height: clientHeight }
    }
    if (this.parentNode === flow) {
      const curTop = clampTop(scrollTop)
      let docY = extraAboveOffset
      for (let child = flow.firstElementChild; child; child = child.nextElementSibling) {
        const key = child.getAttribute('data-bt-vrow')
        const rawH = child.style?.height || child.style?.getPropertyValue?.('height') || ''
        const hPx = key ? (rowHeights.get(key) ?? 80) : (Number.parseFloat(rawH) || 0)
        if (child === this) {
          return { top: docY - curTop, bottom: docY + hPx - curTop, left: 0, right: 600, width: 600, height: hPx }
        }
        docY += hPx + (key ? 6 : 0)
      }
    }
    return origGetBCR.call(this)
  }

  Object.defineProperty(scroller, 'scrollTop', {
    get: () => clampTop(scrollTop),
    set: (v) => { scrollTop = clampTop(v) },
    configurable: true,
  })
  Object.defineProperty(scroller, 'scrollHeight', { get: () => measureFlowHeight(), configurable: true })
  Object.defineProperty(scroller, 'clientHeight', { get: () => clientHeight, configurable: true })

  const root = createRoot(flow)
  const followRef = { current: true }
  const beforeBreakFollowRef = { current: null }
  let pendingKeep = null
  const onTailHydrated = () => {
    if (pendingKeep !== null) {
      scrollTop = Math.max(0, scroller.scrollHeight - pendingKeep)
      pendingKeep = null
      return true
    }
    return false
  }
  const renderTranscript = ({ log, following }) => {
    followRef.current = following
    flushSync(() => {
      root.render(h(SessionTranscript, {
        log,
        sessionId: 's-virt',
        bot: roster.bots[0],
        roster,
        actions: { openSession() {}, noteTurnTime() {} },
        scrollerRef,
        following,
        followRef,
        beforeBreakFollowRef,
        onTailHydrated,
        onProgrammaticScroll: (delta) => programmaticDeltas.push(delta),
      }))
    })
  }

  try {
    let log = makeLog(80)
    // Initial render while following at bottom; flush passive effects so virtualization mounts and measures real row heights.
    renderTranscript({ log, following: true })
    await flushPassive()
    runRafs()
    await flushPassive()
    for (const cb of roCallbacks) cb()
    runRafs()
    await flushPassive()
    assert.ok(scroller.hasAttribute('data-bt-virtual'), 'SessionTranscript activated virtualization')
    assert.equal(typeof beforeBreakFollowRef.current, 'function', 'SessionTranscript registers break-follow anchor hook')
    // Sync at bottom (scrollTop = scrollHeight - clientHeight).
    scrollTop = Math.max(0, scroller.scrollHeight - clientHeight)
    scroller.setAttribute('data-bt-following-tail', 'true')
    scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    runRafs()
    await flushPassive()

    // Case 1 (Pre-commit break-follow via followRef + ResizeObserver before React commits following=false):
    // Transcript flips `followRef.current = false` and invokes `beforeBreakFollowRef.current()`
    // while React's `following` prop and `data-bt-following-tail` are still `true`; ResizeObserver
    // must immediately compensate +180px upward image expansion on the same frame with zero flash.
    const bottomTop = scrollTop
    scrollTop = bottomTop - 220
    beforeBreakFollowRef.current?.()
    followRef.current = false
    scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    const firstVisibleBeforePreCommit = [...flow.querySelectorAll('[data-bt-vrow]')]
      .find(el => { const r = el.getBoundingClientRect(); return r.height > 0 && r.bottom > 0 && r.top < clientHeight })
    assert.ok(firstVisibleBeforePreCommit, 'visible row exists before pre-commit break')
    const visualTopBeforePreCommit = firstVisibleBeforePreCommit.getBoundingClientRect().top
    extraAboveOffset += 180
    for (const cb of roCallbacks) cb()
    assert.equal(Math.round(firstVisibleBeforePreCommit.getBoundingClientRect().top), Math.round(visualTopBeforePreCommit),
      'pre-commit ResizeObserver compensates +180px drift immediately via followRef before following=false commits')
    // Then committing `following: false` with an additional +140px window shift also stays visually steady.
    extraAboveOffset += 140
    scroller.setAttribute('data-bt-following-tail', 'false')
    renderTranscript({ log, following: false })
    await flushPassive()
    assert.equal(Math.round(firstVisibleBeforePreCommit.getBoundingClientRect().top), Math.round(visualTopBeforePreCommit),
      'scrollbar-drag break commits following=false and holds visible row visually steady')

    // Case 2 (useLayoutEffect with topChanged=false): while !following, an image above the viewport
    // expands +300px before ResizeObserver/rAF runs, and a new tail message commits (totalCommitted 80 -> 81).
    extraAboveOffset += 300
    const beforeTailCommit = scrollTop
    log = makeLog(81)
    renderTranscript({ log, following: false })
    await flushPassive()
    assert.equal(scrollTop - beforeTailCommit, 300, 'useLayoutEffect reconciles +300px upward drift even when topChanged=false')

    // Case 2b (dmChat.loadEarlier keep restore runs BEFORE computeAnchorDrift and captureViewportAnchor):
    // When onTailHydrated restores `keep`, SessionTranscript must NOT double-compensate scrollTop.
    const keepVal = scroller.scrollHeight - scrollTop
    pendingKeep = keepVal
    extraAboveOffset += 400
    log = makeLog(82)
    renderTranscript({ log, following: false })
    await flushPassive()
    assert.equal(scrollTop, scroller.scrollHeight - keepVal, 'onTailHydrated keep restore runs before anchor drift without double-writing scrollTop')

    // Case 2c (Pure user scroll UP/DOWN re-anchors immediately in onScrollerScroll):
    // Scrolling UP into a row re-anchors to that newly revealed row so expanding it does NOT
    // yank it offscreen; scrolling DOWN past it re-anchors to the row below so expanding the
    // scrolled-past row above DOES compensate +300px.
    const allRowsBeforeUp = [...flow.querySelectorAll('[data-bt-vrow]')]
    const visibleBeforeUp = allRowsBeforeUp
      .filter(el => { const r = el.getBoundingClientRect(); return r.height > 0 && r.bottom > 0 && r.top < clientHeight })
    assert.ok(visibleBeforeUp.length >= 2, 'at least two visible rows exist')
    const prevRowEl = allRowsBeforeUp[allRowsBeforeUp.indexOf(visibleBeforeUp[0]) - 1]
    const prevRowKey = prevRowEl?.getAttribute?.('data-bt-vrow')
    assert.ok(prevRowKey, 'mounted row exists immediately above viewport top')
    // Scroll UP 120px to reveal prevRowEl at viewport top.
    scrollTop = Math.max(0, scroller.scrollTop - 120)
    scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    const topAfterReveal = scroller.scrollTop
    // Expand the newly revealed row (prevRowKey) by +300px before rAF/sync: must NOT yank it offscreen.
    rowHeights.set(prevRowKey, 380)
    for (const cb of roCallbacks) cb()
    assert.equal(scroller.scrollTop, topAfterReveal, 'scrolling UP re-anchors to newly revealed row so expanding it does not yank it offscreen')
    // Now scroll DOWN 420px past prevRowEl (now 380px tall) so the next row is at viewport top.
    scrollTop = scroller.scrollTop + 420
    scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    const topAfterScrollDown = scroller.scrollTop
    // Expand prevRowKey (now ABOVE viewport) by another +300px before rAF/sync: MUST compensate +300px.
    rowHeights.set(prevRowKey, 680)
    for (const cb of roCallbacks) cb()
    assert.equal(scroller.scrollTop - topAfterScrollDown, 300, 'scrolling DOWN re-anchors past scrolled-out row so expansion above compensates +300px')
    // Restore prevRowKey height before subsequent cases.
    rowHeights.delete(prevRowKey)
    runRafs()
    await flushPassive()

    // Case 3 (EarlierParts prepend + immediate pre-rAF momentum scroll up):
    // scrollHeight and scrollTop both grow +500px keeping anchor steady, then user scrolls up -60px
    // BEFORE rAF runs; neither ResizeObserver nor rAF may double-compensate or snap back the -60px.
    extraAboveOffset += 500
    scrollTop += 500
    scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    scrollTop -= 60
    const afterMomentumUp = scrollTop
    scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    for (const cb of roCallbacks) cb()
    runRafs()
    await flushPassive()
    assert.equal(scrollTop, afterMomentumUp, 'EarlierParts prepend followed by pre-rAF momentum scroll up produces zero double-compensation or snapback')

    // Case 4 (Queued pinTail scroll + batched break-follow refresh + negative height delta):
    // Rejoin tail, capture once at an earlier offset, then capture again at the new bottom before
    // `following: false` commits (verifying unconditional anchor refresh), receive a queued pinTail
    // scroll at the same scrollTop, then scroll up and compensate negative top-row height delta.
    scrollTop = Math.max(0, scroller.scrollHeight - clientHeight)
    scroller.setAttribute('data-bt-following-tail', 'true')
    renderTranscript({ log, following: true })
    await flushPassive()
    runRafs()
    await flushPassive()
    // Simulate a stale earlier anchor at a higher offset that gets superseded by a fresh break-follow capture.
    scrollTop = Math.max(0, scroller.scrollHeight - clientHeight - 400)
    beforeBreakFollowRef.current?.()
    scrollTop = Math.max(0, scroller.scrollHeight - clientHeight)
    beforeBreakFollowRef.current?.()
    // Queued pinTail scroll event arrives at bottom (same scrollTop as fresh anchor): must preserve anchor.
    scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    scrollTop -= 200
    scroller.setAttribute('data-bt-following-tail', 'false')
    scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    const firstVisibleBeforeNeg = [...flow.querySelectorAll('[data-bt-vrow]')]
      .find(el => { const r = el.getBoundingClientRect(); return r.height > 0 && r.bottom > 0 && r.top < clientHeight })
    const visualTopBeforeNeg = firstVisibleBeforeNeg.getBoundingClientRect().top
    extraAboveOffset -= 240
    renderTranscript({ log, following: false })
    await flushPassive()
    assert.equal(Math.round(firstVisibleBeforeNeg.getBoundingClientRect().top), Math.round(visualTopBeforeNeg),
      'unconditional break-follow refresh + queued pinTail scroll compensates negative height delta cleanly')

    // Case 5 (Pending image shrink guard in measureMountedSlice):
    // A row previously measured at 320px temporarily shrinks to 60px while holding [data-bt-img-pending].
    // Scroll down past it and verify the top virtual spacer retains the 320px height until the pending marker clears.
    extraAboveOffset = 0
    scrollTop = 0
    scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    runRafs()
    await flushPassive()
    const firstRow = flow.querySelector('[data-bt-vrow]')
    assert.ok(firstRow, 'mounted virtual row exists')
    const firstKey = firstRow.getAttribute('data-bt-vrow')
    rowHeights.set(firstKey, 320)
    for (const cb of roCallbacks) cb()
    runRafs()
    await flushPassive()
    const marker = document.createElement('span')
    marker.setAttribute('data-bt-img-pending', '')
    firstRow.appendChild(marker)
    rowHeights.set(firstKey, 60)
    for (const cb of roCallbacks) cb()
    runRafs()
    await flushPassive()
    // Scroll far enough down that row 0 unmounts into the top spacer (and end === totalCommitted);
    // total virtual height must retain row 0's 320px measurement.
    scrollTop = 6000
    scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    runRafs()
    await flushPassive()
    assert.equal(flow.querySelector(`[data-bt-vrow="${firstKey}"]`), null, 'row 0 virtualized into top spacer')
    const totalHeightWithPending = scroller.scrollHeight

    // Scroll back to top, measure row 0 at 60px WITHOUT [data-bt-img-pending], and scroll back down:
    // total virtual height must now shrink by 260px (320 -> 60).
    scrollTop = 0
    scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    runRafs()
    await flushPassive()
    assert.equal(flow.querySelector('[data-bt-img-pending]'), null, 'remounted row 0 has no pending marker')
    rowHeights.set(firstKey, 60)
    for (const cb of roCallbacks) cb()
    runRafs()
    await flushPassive()
    scrollTop = 6000
    scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    runRafs()
    await flushPassive()
    const totalHeightAfterClear = scroller.scrollHeight
    assert.equal(totalHeightWithPending - totalHeightAfterClear, 260, 'measureMountedSlice refuses to overwrite 320px with 60px while [data-bt-img-pending] is present, and updates once cleared')

    // Test A: Verify capture-phase IMG load event re-measures committed rows even while live-following
    // and that loadEarlier prepend shifts the window so previously visible rows stay mounted.
    const prevFirstRowKey = flow.querySelector('[data-bt-vrow]')?.getAttribute('data-bt-vrow')
    assert.ok(prevFirstRowKey, 'first committed row key present before prepend')
    const makePrependedLog = (prependCount, existingCount) => {
      const existing = makeLog(existingCount)
      const baseSeq = existing.events[0].seq - prependCount
      const records = []
      for (let i = 0; i < prependCount; i += 1) {
        const s = baseSeq + i
        records.push({
          type: 'event',
          event: {
            seq: s,
            time: s * 1000,
            type: 'user/message',
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: `Older row ${i}` }] },
          },
        })
      }
      for (const ev of existing.events) records.push({ type: 'event', event: ev })
      return applyFrame(emptyLog(), {
        type: 'snapshot',
        header: { id: 'b1', cwd: '/repo' },
        cursor: existing.cursor,
        hasMore: false,
        records,
      }).log
    }
    scrollTop = 0
    scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    runRafs()
    await flushPassive()
    const visibleElBefore = flow.querySelector('[data-bt-vrow]')
    const visibleBeforePrepend = visibleElBefore?.getAttribute('data-bt-vrow')
    assert.ok(visibleBeforePrepend, 'top row mounted before prepend')
    const visibleTopBeforePrepend = visibleElBefore.getBoundingClientRect().top
    const keepBeforePrepend = scroller.scrollHeight - scrollTop
    pendingKeep = keepBeforePrepend
    renderTranscript({ log: makePrependedLog(30, 82), following: false })
    const visibleElAfterPrepend = flow.querySelector(`[data-bt-vrow="${visibleBeforePrepend}"]`)
    assert.ok(
      visibleElAfterPrepend,
      'livePrependDelta keeps the previously visible row mounted on the exact prepend commit render',
    )
    assert.ok(
      Math.abs(visibleElAfterPrepend.getBoundingClientRect().top - visibleTopBeforePrepend) <= 0.5,
      `keep.current + livePrependDelta cancels unmeasured prepend estimate error on commit (${visibleTopBeforePrepend} -> ${visibleElAfterPrepend.getBoundingClientRect().top})`,
    )
    runRafs()
    await flushPassive()
    const visibleElAfterSync = flow.querySelector(`[data-bt-vrow="${visibleBeforePrepend}"]`)
    assert.ok(
      visibleElAfterSync,
      'previously visible row remains mounted after post-prepend rAF sync',
    )
    assert.ok(
      Math.abs(visibleElAfterSync.getBoundingClientRect().top - visibleTopBeforePrepend) <= 0.5,
      `previously visible row stays anchored after post-prepend rAF sync (${visibleTopBeforePrepend} -> ${visibleElAfterSync.getBoundingClientRect().top})`,
    )

    // Verify capture-phase IMG load event re-measures committed rows even while live-following.
    const liveLogBase = makeLog(82)
    const liveLogStarted = applyFrame(liveLogBase, {
      type: 'assistant-stream',
      frame: { type: 'start', revision: 1, attemptId: 'att-live-1', turn: 999, step: 1 },
    }).log
    const liveLogBlock = applyFrame(liveLogStarted, {
      type: 'assistant-stream',
      frame: { type: 'chunk', revision: 2, attemptId: 'att-live-1', index: 0, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
    }).log
    const liveLogWithWriting = applyFrame(liveLogBlock, {
      type: 'assistant-stream',
      frame: { type: 'chunk', revision: 3, attemptId: 'att-live-1', index: 1, chunk: { type: 'text-delta', index: 0, delta: 'Streaming...' } },
    }).log
    renderTranscript({ log: liveLogWithWriting, following: true })
    runRafs()
    await flushPassive()
    const liveRows = [...flow.querySelectorAll('[data-bt-vrow]')]
    const lastCommitted = liveRows[liveRows.length - 1]
    const lastCommittedKey = lastCommitted?.getAttribute('data-bt-vrow')
    assert.ok(lastCommittedKey, 'committed row present while live-following')
    const imgEl = document.createElement('img')
    lastCommitted.appendChild(imgEl)
    const heightBeforeImgLoad = scroller.scrollHeight
    rowHeights.set(lastCommittedKey, 480)
    // Simulate a non-bubbling capture `load` event on an <img> inside `flow`.
    imgEl.dispatchEvent({ type: 'load', bubbles: false })
    runRafs()
    await flushPassive()
    assert.ok(
      scroller.scrollHeight > heightBeforeImgLoad,
      `capture IMG load event re-measures committed row while live-following (${heightBeforeImgLoad} -> ${scroller.scrollHeight})`,
    )
    imgEl.remove()
    rowHeights.delete(lastCommittedKey)

    // Verify sync() re-measures a deferred pending-shrink row on the next rAF even while
    // live-following once `[data-bt-img-pending]` is removed without firing an IMG load event.
    const pendMarker = document.createElement('span')
    pendMarker.setAttribute('data-bt-img-pending', '')
    const imgShrink = document.createElement('img')
    rowHeights.set(lastCommittedKey, 520)
    lastCommitted.appendChild(imgShrink)
    imgShrink.dispatchEvent({ type: 'load', bubbles: false })
    runRafs()
    await flushPassive()
    const tallBeforeShrink = scroller.scrollHeight
    rowHeights.set(lastCommittedKey, 120)
    // Defer shrink while marker is present (simulate live-follow image settle before React removes marker).
    lastCommitted.appendChild(pendMarker)
    imgShrink.dispatchEvent({ type: 'load', bubbles: false })
    // Now simulate React removing `[data-bt-img-pending]` before the queued rAF `sync()` runs.
    pendMarker.remove()
    runRafs()
    await flushPassive()
    assert.ok(
      scroller.scrollHeight < tallBeforeShrink,
      `sync() re-measures pendingShrinkKeysRef row after [data-bt-img-pending] clears while live-following (${tallBeforeShrink} -> ${scroller.scrollHeight})`,
    )
    imgShrink.remove()
    rowHeights.delete(lastCommittedKey)

    // Verify unmounting a deferred pending-shrink row prunes it from `pendingShrinkKeysRef`
    // so subsequent live-follow `sync()` frames keep skipping full `getBoundingClientRect()` scans.
    const leakMarker = document.createElement('span')
    leakMarker.setAttribute('data-bt-img-pending', '')
    const leakImg = document.createElement('img')
    rowHeights.set(lastCommittedKey, 520)
    lastCommitted.appendChild(leakImg)
    leakImg.dispatchEvent({ type: 'load', bubbles: false })
    runRafs()
    await flushPassive()
    rowHeights.set(lastCommittedKey, 120)
    lastCommitted.appendChild(leakMarker)
    leakImg.dispatchEvent({ type: 'load', bubbles: false })
    // Scroll to top (breaking tail-follow) to unmount `lastCommitted` and re-run measureMountedSlice on the top slice.
    scrollTop = 0
    renderTranscript({ log: liveLogWithWriting, following: false })
    scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    runRafs()
    await flushPassive()
    assert.equal(
      Boolean(flow.querySelector(`[data-bt-vrow="${lastCommittedKey}"]`)),
      false,
      'deferred row unmounts after scrolling to top',
    )
    leakMarker.remove()
    leakImg.remove()
    rowHeights.delete(lastCommittedKey)
    // Return to live-following tail and confirm `onFlowResize` -> `sync()` skips row BCR scans.
    scrollTop = Math.max(0, scroller.scrollHeight - 600)
    renderTranscript({ log: liveLogWithWriting, following: true })
    runRafs()
    await flushPassive()
    let vrowBcrCalls = 0
    const prevBcr = elProto.getBoundingClientRect
    elProto.getBoundingClientRect = function () {
      if (this?.getAttribute?.('data-bt-vrow')) vrowBcrCalls += 1
      return prevBcr.call(this)
    }
    try {
      for (const cb of roCallbacks) cb()
      runRafs()
      assert.equal(
        vrowBcrCalls,
        0,
        `unmounted deferred key must not trigger row getBoundingClientRect() scans on live-follow sync() (saw ${vrowBcrCalls})`,
      )
    } finally {
      elProto.getBoundingClientRect = prevBcr
    }

    const appCss = readFileSync(join(appDir, 'ui', 'src', 'app.css'), 'utf8')
    assert.match(appCss, /\.md_markdown img\{max-width:100%;height:auto;border-radius:6px\}/)
    assert.match(appCss, /\.dsb-uimg-btn\{[^}]*max-width:min\(240px,100%\)/)
    assert.match(appCss, /\.dsb-uimg\{[^}]*max-width:100%/)
  } finally {
    elProto.getBoundingClientRect = origGetBCR
    if (!hadFirstElementChild) delete elProto.firstElementChild
    if (!hadNextElementSibling) delete elProto.nextElementSibling
    if (!hadIsConnected) delete elProto.isConnected
    flushSync(() => { root.unmount() })
    host.remove()
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCancelRaf
    globalThis.ResizeObserver = prevRO
  }
})

test('Transcript + SessionTranscript combined ResizeObserver order reconciles above-viewport shrink near bottom without spuriously resuming tail follow', async () => {
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  const prevRO = globalThis.ResizeObserver
  const prevFetch = globalThis.fetch
  const rafQueue = new Map()
  let nextRafId = 1
  const roInstances = []
  globalThis.IS_REACT_ACT_ENVIRONMENT = false
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRafId++
    rafQueue.set(id, cb)
    return id
  }
  globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id) }
  globalThis.ResizeObserver = class OrderedRO {
    constructor(cb) {
      this.cb = cb
      this.targets = new Set()
      this.active = true
      roInstances.push(this)
    }
    observe(el) { this.targets.add(el) }
    disconnect() { this.active = false; this.targets.clear() }
  }
  const flushPassive = () => new Promise(resolve => setTimeout(resolve, 0))
  const runRafs = () => {
    const pending = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of pending) flushSync(() => { cb(0) })
  }
  const fireROs = () => {
    // Fire strictly in DOM observer registration order (Transcript layout RO before SessionTranscript passive RO).
    for (const inst of roInstances.slice()) {
      if (!inst.active) continue
      const entries = [...inst.targets].map(target => ({ target }))
      flushSync(() => { inst.cb(entries) })
    }
  }

  const records = []
  for (let i = 1; i <= 75; i++) {
    records.push({
      type: 'event',
      event: {
        seq: i,
        time: i * 1000,
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: `Row ${i}` }] },
      },
    })
  }
  const snapshotFrame = { type: 'snapshot', header: { id: 's-ro-race', cwd: '/repo' }, cursor: records.length, records, hasMore: false }
  globalThis.fetch = async () => ({
    ok: true,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`event: frame\ndata: ${JSON.stringify(snapshotFrame)}\n\n`))
      },
    }),
  })
  globalThis.__imgScrollCall = async () => ({ items: [], hasMore: false, cursor: 0 })

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const scrollerRef = { current: null }
  const clientHeight = 800
  let scrollTop = 0
  const rowHeights = new Map()
  let extraAboveOffset = 500
  let tailExtraHeight = 0

  const elProto = Object.getPrototypeOf(host)
  const origGetBCR = elProto.getBoundingClientRect
  const origQuerySelector = elProto.querySelector
  const hadFirstElementChild = Boolean(Object.getOwnPropertyDescriptor(elProto, 'firstElementChild'))
  const hadNextElementSibling = Boolean(Object.getOwnPropertyDescriptor(elProto, 'nextElementSibling'))
  const hadIsConnected = Boolean(Object.getOwnPropertyDescriptor(elProto, 'isConnected'))
  elProto.querySelector = function (selector) {
    if (selector === ':scope > .dsb-column') {
      return this.childNodes?.find(n => n.nodeType === 1 && String(n.className ?? '').split(/\s+/).includes('dsb-column')) ?? null
    }
    return origQuerySelector.call(this, selector)
  }
  if (!hadFirstElementChild) {
    Object.defineProperty(elProto, 'firstElementChild', {
      get() { return this.childNodes?.find(n => n.nodeType === 1) ?? null },
      configurable: true,
    })
  }
  if (!hadNextElementSibling) {
    Object.defineProperty(elProto, 'nextElementSibling', {
      get() {
        const siblings = this.parentNode?.childNodes
        if (!siblings) return null
        const idx = siblings.indexOf(this)
        if (idx < 0) return null
        for (let i = idx + 1; i < siblings.length; i += 1) {
          if (siblings[i].nodeType === 1) return siblings[i]
        }
        return null
      },
      configurable: true,
    })
  }
  if (!hadIsConnected) {
    Object.defineProperty(elProto, 'isConnected', {
      get() {
        let cur = this
        while (cur) {
          if (cur === document.body) return true
          cur = cur.parentNode
        }
        return false
      },
      configurable: true,
    })
  }

  const computeLayout = (flowEl) => {
    let y = extraAboveOffset
    const rects = new Map()
    for (let child = flowEl.firstElementChild; child; child = child.nextElementSibling) {
      const key = child.getAttribute?.('data-bt-vrow')
      const rawH = child.style?.height || child.style?.getPropertyValue?.('height') || ''
      const hPx = key
        ? (rowHeights.get(key) ?? 100)
        : (child.hasAttribute?.('data-bt-running') ? tailExtraHeight : (Number.parseFloat(rawH) || 0))
      rects.set(child, { top: y, height: hPx })
      y += hPx
    }
    return { totalHeight: Math.max(clientHeight, y), rects }
  }

  let flow = null
  let scroller = null
  elProto.getBoundingClientRect = function () {
    if (this === scroller) return { top: 0, bottom: clientHeight, left: 0, right: 800, width: 800, height: clientHeight }
    if (flow) {
      const { rects } = computeLayout(flow)
      if (rects.has(this)) {
        const r = rects.get(this)
        return { top: r.top - scrollTop, bottom: r.top + r.height - scrollTop, left: 0, right: 800, width: 800, height: r.height }
      }
      let cur = this.parentNode
      while (cur && cur !== flow) {
        if (rects.has(cur)) {
          const r = rects.get(cur)
          return { top: r.top - scrollTop, bottom: r.top + r.height - scrollTop, left: 0, right: 800, width: 800, height: r.height }
        }
        cur = cur.parentNode
      }
    }
    return origGetBCR.call(this)
  }

  try {
    const bot = { id: 'b1', name: 'Bot' }
    const rosterState = { bots: [bot], byId: { b1: bot }, rooms: [], roomsById: {}, prefs: {} }
    const hooks = {
      useRoster: (sel) => sel(rosterState),
      useUi: (sel) => sel({}),
      useSessionStatus: (sel) => sel(new Map()),
      useSessions: (sel) => sel({ byId: {} }),
      useWork: (sel) => sel({}),
      useHeldCards: (sel) => sel({}),
      useComputer: (sel) => sel({}),
      useBrowserHolds: (sel) => sel({}),
      useBrowserTabs: (sel) => sel({}),
      useBrowserPages: (sel) => sel({}),
      useConnection: (sel) => sel({ status: 'connected' }),
    }
    flushSync(() => {
      root.render(h(Transcript, {
        sessionId: 's-ro-race',
        activeSessionId: 's-ro-race',
        viewedSessionId: 's-ro-race',
        isRoom: false,
        bot,
        name: 'Bot',
        scrollerRef,
        actions: { openSession() {}, noteTurnTime() {}, loadImage: async () => null },
        hooks,
        feed: { on: () => () => {}, subscribe: () => () => {} },
      }))
    })
    await flushPassive()
    await flushPassive()
    scroller = scrollerRef.current ?? host.querySelector('[data-bt-scroll]')
    flow = scroller.querySelector('[data-bt-flow]')
    assert.ok(scroller && flow, 'Transcript renders scroller + flow for DM SessionTranscript')
    Object.defineProperty(scroller, 'clientHeight', { get: () => clientHeight, configurable: true })
    Object.defineProperty(scroller, 'clientWidth', { value: 800, configurable: true })
    Object.defineProperty(scroller, 'scrollHeight', { get: () => computeLayout(flow).totalHeight, configurable: true })
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollTop,
      set: (v) => {
        const max = Math.max(0, computeLayout(flow).totalHeight - clientHeight)
        scrollTop = Math.max(0, Math.min(Number(v) || 0, max))
      },
      configurable: true,
    })

    // Activate virtualization, measure tail rows, and settle at bottom while following tail.
    for (let i = 0; i < 3; i++) {
      fireROs()
      runRafs()
      await flushPassive()
      scrollTop = Math.max(0, scroller.scrollHeight - clientHeight)
      flushSync(() => { scroller.dispatchEvent({ type: 'scroll', bubbles: false }) })
    }
    assert.ok(scroller.hasAttribute('data-bt-virtual'), 'SessionTranscript is virtualized inside Transcript')
    assert.equal(scroller.getAttribute('data-bt-following-tail'), 'true')

    // User scrolls up 150px from bottom (dist = 150, non-following).
    const endBefore = scroller.scrollHeight - clientHeight
    scrollTop = endBefore - 150
    flushSync(() => { scroller.dispatchEvent({ type: 'scroll', bubbles: false }) })
    fireROs()
    runRafs()
    await flushPassive()
    // Re-position cleanly at dist = 150 after window measurement settles.
    const settledEnd = scroller.scrollHeight - clientHeight
    scrollTop = settledEnd - 150
    flushSync(() => { scroller.dispatchEvent({ type: 'scroll', bubbles: false }) })
    runRafs()
    await flushPassive()
    assert.equal(scroller.getAttribute('data-bt-following-tail'), 'false', 'user broke tail follow at dist=150')
    assert.equal(scroller.scrollHeight - clientHeight - scrollTop, 150, 'settled at dist = 150 before shrink')

    const visibleAnchor = [...flow.querySelectorAll('[data-bt-vrow]')]
      .find(el => { const r = el.getBoundingClientRect(); return r.height > 0 && r.bottom > 0 && r.top < clientHeight })
    assert.ok(visibleAnchor, 'found visible anchor row near bottom')
    const anchorTopBefore = visibleAnchor.getBoundingClientRect().top

    // Above-viewport memoized row shrinks -260px (NO React commit, ResizeObserver only):
    // browser clamps scrollTop to the new end (dist = 0, end < prevEnd).
    extraAboveOffset -= 260
    const endAfterShrink = Math.max(0, scroller.scrollHeight - clientHeight)
    scrollTop = Math.min(scrollTop, endAfterShrink)
    assert.equal(endAfterShrink - scrollTop, 0, 'browser clamped scrollTop to end (dist === 0)')

    // Fire ROs in DOM registration order: Transcript layout RO runs FIRST.
    const activeROs = roInstances.filter(r => r.active)
    assert.ok(activeROs.length >= 2, 'both Transcript layout RO and SessionTranscript passive RO are active')
    assert.ok([...activeROs[0].targets].some(t => String(t.className ?? '').includes('dsb-column')),
      'Transcript layout ResizeObserver is registered ahead of SessionTranscript ResizeObserver')
    // Transcript must invoke reconcileAnchorRef BEFORE checking (dist <= 1 && end < prevEnd).
    fireROs()
    assert.equal(scroller.getAttribute('data-bt-following-tail'), 'false', 'above-viewport shrink near bottom must not spuriously resume tail follow')
    assert.equal(Math.round(visibleAnchor.getBoundingClientRect().top), Math.round(anchorTopBefore),
      'visible anchor stays visually pinned with 0px jump when above-viewport row shrinks near bottom')

    // Contrast: shrinking content BELOW the viewport (docDrift === 0) clamping scrollTop to end
    // SHOULD still legitimately resume tail following.
    tailExtraHeight = 200
    runRafs()
    await flushPassive()
    const endWithTail = scroller.scrollHeight - clientHeight
    scrollTop = endWithTail - 100
    flushSync(() => { scroller.dispatchEvent({ type: 'scroll', bubbles: false }) })
    runRafs()
    await flushPassive()
    assert.equal(scroller.getAttribute('data-bt-following-tail'), 'false')
    tailExtraHeight = 0
    const endWithoutTail = scroller.scrollHeight - clientHeight
    scrollTop = Math.min(scrollTop, endWithoutTail)
    fireROs()
    assert.equal(scroller.getAttribute('data-bt-following-tail'), 'true', 'below-viewport shrink clamping scrollTop to end still resumes tail follow')
  } finally {
    elProto.getBoundingClientRect = origGetBCR
    elProto.querySelector = origQuerySelector
    if (!hadFirstElementChild) delete elProto.firstElementChild
    if (!hadNextElementSibling) delete elProto.nextElementSibling
    if (!hadIsConnected) delete elProto.isConnected
    flushSync(() => { root.unmount() })
    host.remove()
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCancelRaf
    globalThis.ResizeObserver = prevRO
    globalThis.fetch = prevFetch
  }
})

test('createImageCache keeps independent deferred ownership for multiple keys sharing a URL', () => {
  const revoked = []
  const cache = createImageCache({ maxBytes: 1024, revokeObjectURL: url => revoked.push(url) })
  const sharedUrl = 'blob:shared-owner-test'
  cache.set('dup-1', { url: sharedUrl, bytes: 10, isBlob: true, rev: 'r1' })
  cache.set('dup-2', { url: sharedUrl, bytes: 10, isBlob: true, rev: 'r2' })
  const rel1 = cache.tryAcquire('dup-1', sharedUrl)
  const rel2 = cache.tryAcquire('dup-2', sharedUrl)
  assert.ok(rel1 && rel2, 'both keys acquire independently')

  cache.delete('dup-1')
  cache.delete('dup-2')
  assert.deepEqual(revoked, [], 'shared blob stays unrevoked while both keys hold refs')

  const rel1b = cache.tryAcquire('dup-1', sharedUrl)
  const rel2b = cache.tryAcquire('dup-2', sharedUrl)
  assert.ok(rel1b, 'dup-1 deferred entry is not clobbered by dup-2 retirement')
  assert.ok(rel2b, 'dup-2 deferred entry remains independently addressable')

  rel1()
  rel1b()
  assert.deepEqual(revoked, [], 'releasing dup-1 does not revoke shared URL while dup-2 holds refs')
  rel2()
  assert.deepEqual(revoked, [], 'still held by rel2b')
  rel2b()
  assert.deepEqual(revoked, [sharedUrl], 'shared blob revokes once all keys sharing the URL release')
})

test('DeliveredImage revalidates cached presented files via knownVersion (unchanged, overwritten, deleted)', async () => {
  previewImageCache.clear()
  imageSizeCache.clear()
  const prevCreate = URL.createObjectURL
  const prevRevoke = URL.revokeObjectURL
  const prevIO = globalThis.IntersectionObserver
  const prevCall = globalThis.__imgScrollCall
  let nextBlobId = 1
  const revoked = []
  URL.createObjectURL = () => `blob:delivered-rev-${nextBlobId++}`
  URL.revokeObjectURL = (url) => { revoked.push(url) }
  globalThis.IntersectionObserver = undefined

  let serverVersion = '1:2:100:1000'
  let serverDeleted = false
  let serverEmpty = false
  const calls = []
  globalThis.__imgScrollCall = async (endpoint, body) => {
    calls.push({ endpoint, body })
    if (serverDeleted) throw Object.assign(new Error('This file is no longer available'), { code: 'bot/not-found' })
    if (body.offset === 0 && body.knownVersion && body.knownVersion === serverVersion) {
      return { unchanged: true, name: 'chart.png', mime: 'image/png', size: 100, version: serverVersion }
    }
    if (serverEmpty) {
      return { name: 'chart.png', mime: 'image/png', bytes: '', size: 0, offset: 0, nextOffset: 0, version: serverVersion, done: true }
    }
    return {
      name: 'chart.png',
      mime: 'image/png',
      bytes: PNG_B64,
      size: 68,
      offset: 0,
      version: serverVersion,
      done: true,
    }
  }

  try {
    const actionUrl = 'present://file?sessionId=s-rev&seq=12&index=0'
    const card = h('div', { className: 'dsb-file-card' }, 'chart.png')
    // 1. Initial mount downloads v1 and caches with rev.
    const m1 = mount(h(DeliveredImage, { card, actionUrl, name: 'chart.png', description: '' }))
    await flush()
    const img1 = m1.host.querySelector('img')
    assert.ok(img1, 'initial delivered image renders')
    const urlV1 = img1.getAttribute('src')
    assert.equal(previewImageCache.peekRev('delivered:s-rev:12:0'), '1:2:100:1000')
    imageSizeCache.set('delivered:s-rev:12:0', 800, 600)
    m1.unmount()

    // 2. Remount while unchanged renders cached v1 immediately and revalidates with knownVersion -> unchanged.
    calls.length = 0
    const m2 = mount(h(DeliveredImage, { card, actionUrl, name: 'chart.png', description: '' }))
    assert.equal(m2.host.querySelector('img')?.getAttribute('src'), urlV1, 'cached v1 renders synchronously on remount')
    await flush()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].body.knownVersion, '1:2:100:1000')
    assert.equal(m2.host.querySelector('img')?.getAttribute('src'), urlV1, 'unchanged response keeps v1 blob')
    assert.deepEqual(imageSizeCache.peek('delivered:s-rev:12:0'), { width: 800, height: 600 }, 'unchanged keeps cached dims')
    m2.unmount()

    // 3. File overwritten on disk (v2): remount renders cached v1 with zero collapse, then swaps to v2 and clears stale dims.
    serverVersion = '1:2:120:2000'
    calls.length = 0
    const m3 = mount(h(DeliveredImage, { card, actionUrl, name: 'chart.png', description: '' }))
    assert.equal(m3.host.querySelector('img')?.getAttribute('src'), urlV1)
    await flush()
    const urlV2 = m3.host.querySelector('img')?.getAttribute('src')
    assert.notEqual(urlV2, urlV1, 'overwritten file swaps to fresh v2 blob URL')
    assert.equal(previewImageCache.peekRev('delivered:s-rev:12:0'), '1:2:120:2000')
    assert.equal(imageSizeCache.peek('delivered:s-rev:12:0'), null, 'stale imageSizeCache cleared on overwrite')
    assert.ok(revoked.includes(urlV1), 'superseded v1 blob revoked after release')
    m3.unmount()

    // 4. File truncated to 0 bytes on disk: remount revalidates, receives 0-byte replacement, evicts cache and falls back to card.
    serverVersion = '1:2:0:3000'
    serverEmpty = true
    const mTrunc = mount(h(DeliveredImage, { card, actionUrl, name: 'chart.png', description: '' }))
    await flush()
    assert.equal(mTrunc.host.querySelector('img'), null, '0-byte truncated file clears stale image preview')
    assert.ok(mTrunc.host.querySelector('.dsb-file-card'), '0-byte truncated file falls back to file card')
    assert.equal(previewImageCache.has('delivered:s-rev:12:0'), false, '0-byte truncated file evicted from previewImageCache')
    mTrunc.unmount()

    // 5. Re-populate v3, then file deleted on disk: remount revalidates, receives bot/not-found, evicts cache and falls back to card.
    serverEmpty = false
    serverVersion = '1:2:140:4000'
    const mRepop = mount(h(DeliveredImage, { card, actionUrl, name: 'chart.png', description: '' }))
    await flush()
    assert.ok(mRepop.host.querySelector('img'), 'repopulated v3 image renders')
    mRepop.unmount()
    serverDeleted = true
    const m4 = mount(h(DeliveredImage, { card, actionUrl, name: 'chart.png', description: '' }))
    await flush()
    assert.equal(m4.host.querySelector('img'), null, 'deleted file clears stale image preview')
    assert.ok(m4.host.querySelector('.dsb-file-card'), 'deleted file falls back to file card')
    assert.equal(previewImageCache.has('delivered:s-rev:12:0'), false, 'deleted file evicted from previewImageCache')
    m4.unmount()
  } finally {
    URL.createObjectURL = prevCreate
    URL.revokeObjectURL = prevRevoke
    globalThis.IntersectionObserver = prevIO
    globalThis.__imgScrollCall = prevCall
    previewImageCache.clear()
    imageSizeCache.clear()
  }
})

test('computeVirtualOriginTop measures top spacer, visible vrow, or prefix fallback past EarlierParts and app.css hides silent tool vrows', () => {
  const scroller = {
    scrollTop: 500,
    getBoundingClientRect: () => ({ top: 100, bottom: 900, height: 800, width: 800 }),
  }
  const makeEl = ({ attrs = {}, cls = [], rect = { top: 0, bottom: 0, height: 0, width: 0 }, hidden = false, next = null }) => ({
    getAttribute: k => (k in attrs ? attrs[k] : null),
    hasAttribute: k => k in attrs,
    classList: { contains: c => cls.includes(c) },
    getClientRects: () => (hidden ? [] : [rect]),
    getBoundingClientRect: () => rect,
    nextElementSibling: next,
  })
  // 1. With EarlierParts (3000px) + topSpacer starting at docY 3076 (viewport top = 3076 - 500 + 100 = 2676)
  const topSpacer = makeEl({ attrs: { 'data-bt-vspacer': 'top' }, cls: ['dsb-vspacer'], rect: { top: 2676, bottom: 5676, height: 3000, width: 780 } })
  const earlier = makeEl({ cls: ['bt-earlier'], rect: { top: -424, bottom: 2670, height: 3094, width: 780 }, next: topSpacer })
  assert.equal(computeVirtualOriginTop(scroller, { firstElementChild: earlier, offsetTop: 76 }), 3076)

  // 2. No topSpacer, first vrow hidden (display:none), second vrow visible at docY 3076
  const visRow = makeEl({ attrs: { 'data-bt-vrow': 'r2' }, cls: ['dsb-vrow'], rect: { top: 2676, bottom: 2776, height: 100, width: 780 } })
  const hiddenRow = makeEl({ attrs: { 'data-bt-vrow': 'r1' }, cls: ['dsb-vrow'], hidden: true, next: visRow })
  earlier.nextElementSibling = hiddenRow
  assert.equal(computeVirtualOriginTop(scroller, { firstElementChild: earlier, offsetTop: 76 }), 3076)

  // 3. All mounted vrows hidden -> falls back to prefixBottom + VIRTUAL_ROW_GAP_PX (3070 + 6 = 3076)
  const onlyHidden = makeEl({ attrs: { 'data-bt-vrow': 'r1' }, cls: ['dsb-vrow'], hidden: true })
  earlier.nextElementSibling = onlyHidden
  assert.equal(computeVirtualOriginTop(scroller, { firstElementChild: earlier, offsetTop: 76 }), 3076)

  const appCss = readFileSync(join(appDir, 'ui', 'src', 'app.css'), 'utf8')
  assert.match(appCss, /\.dsb-vrow:has\(> \.dsb-tool-wrap:only-child > \[data-bt-empty\]\)/)
  assert.match(appCss, /\.dsb-scroll\[data-bt-virtual\] \.bt-earlier :is\([^)]*\.bt-bubble[^)]*\)\{content-visibility:visible/)
})

test('createImageCache.peekRev strictly matches live entries or exact deferred URLs across generations', () => {
  const revoked = []
  const cache = createImageCache({ maxBytes: 100, revokeObjectURL: url => revoked.push(url) })
  cache.set('k1', { url: 'blob:k1-v1', bytes: 60, isBlob: true, rev: 'rev-1' })
  const release1 = cache.tryAcquire('k1', 'blob:k1-v1')
  assert.ok(release1)
  // Replace k1 with a newer generation while rev-1 stays deferred under active ref.
  cache.set('k1', { url: 'blob:k1-v2', bytes: 60, isBlob: true, rev: 'rev-2' })
  assert.equal(cache.peekRev('k1'), 'rev-2', 'no-url peekRev returns live entry rev')
  assert.equal(cache.peekRev('k1', 'blob:k1-v2'), 'rev-2', 'exact-url peekRev returns live entry rev')
  assert.equal(cache.peekRev('k1', 'blob:k1-v1'), 'rev-1', 'exact-url peekRev returns matching deferred rev even when newer live entry exists')
  // Pin rev-2 then evict it via k2 so both generations sit in deferred simultaneously.
  const release2 = cache.tryAcquire('k1', 'blob:k1-v2')
  assert.ok(release2)
  cache.set('k2', { url: 'blob:k2', bytes: 60, isBlob: true, rev: 'rev-k2' })
  assert.equal(cache.has('k1'), false, 'k1 evicted from live LRU entries')
  assert.equal(cache.peekRev('k1'), null, 'no-url peekRev never guesses across deferred generations')
  assert.equal(cache.peekRev('k1', 'blob:k1-v1'), 'rev-1', 'rev-1 resolves by exact URL')
  assert.equal(cache.peekRev('k1', 'blob:k1-v2'), 'rev-2', 'rev-2 resolves by exact URL')
  release1()
  assert.equal(cache.peekRev('k1', 'blob:k1-v1'), null, 'rev-1 clears once released')
  assert.equal(cache.peekRev('k1', 'blob:k1-v2'), 'rev-2', 'rev-2 remains intact')
  release2()
  assert.equal(cache.peekRev('k1', 'blob:k1-v2'), null, 'rev-2 clears once released')
  assert.deepEqual(revoked, ['blob:k1-v1', 'blob:k1-v2'])
})

test('WorkspaceImage preserves dimensions on same-rev revalidation and releases ref before deleting on error', async () => {
  const prevCall = globalThis.__imgScrollCall
  const prevRevoke = URL.revokeObjectURL
  const cacheKey = 'md-img:s-ws-p2::img/chart.png'
  const dataPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  try {
    previewImageCache.clear()
    imageSizeCache.clear()
    const cachedUrl = `data:image/png;base64,${dataPng}`
    previewImageCache.set(cacheKey, { url: cachedUrl, bytes: cachedUrl.length, isBlob: false, rev: 'v1' })
    imageSizeCache.set(cacheKey, 640, 360)
    // Host ignores knownRev and returns full bytes with the same revision 'v1'.
    globalThis.__imgScrollCall = async () => ({ mime: 'image/png', bytes: dataPng, rev: 'v1' })
    const m1 = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-p2' } },
      h(MarkdownImage, { src: 'img/chart.png', alt: 'chart' })))
    await flush()
    assert.deepEqual(imageSizeCache.get(cacheKey), { width: 640, height: 360 }, 'same-rev revalidation keeps cached image dimensions')
    m1.unmount()

    // ToolImageThumb isolates imageSizeCache dimKey by sessionId.
    const sharedId = 'shared-att-42'
    imageSizeCache.set(`tool-img:sess-A:${sharedId}`, 800, 200)
    imageSizeCache.set(`tool-img:sess-B:${sharedId}`, 200, 800)
    const mA = mount(h(ToolImageThumb, {
      attachment: { attachmentId: sharedId, previewUrl: cachedUrl },
      sessionId: 'sess-A',
      alt: 'A',
    }))
    const mB = mount(h(ToolImageThumb, {
      attachment: { attachmentId: sharedId, previewUrl: cachedUrl },
      sessionId: 'sess-B',
      alt: 'B',
    }))
    await flush()
    const styleA = mA.host.querySelector('img')?.style?.aspectRatio ?? ''
    const styleB = mB.host.querySelector('img')?.style?.aspectRatio ?? ''
    assert.notEqual(styleA, styleB, 'same attachmentId across different sessions uses distinct dimKeys')
    assert.match(styleA, /800\s*\/\s*200/)
    assert.match(styleB, /200\s*\/\s*800/)
    mA.unmount()
    mB.unmount()
  } finally {
    URL.revokeObjectURL = prevRevoke
    globalThis.__imgScrollCall = prevCall
    previewImageCache.clear()
    imageSizeCache.clear()
  }
})

test('WorkspaceImage onError drops its own cache ref immediately so deferred does not retain the blob URL', async () => {
  const prevCall = globalThis.__imgScrollCall
  const prevRevoke = URL.revokeObjectURL
  const cacheKey = 'md-img:s-ws-err::img/bad.png'
  const dataPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  try {
    previewImageCache.clear()
    imageSizeCache.clear()
    const badUrl = `data:image/png;base64,${dataPng}`
    previewImageCache.set(cacheKey, { url: badUrl, bytes: badUrl.length, isBlob: false, rev: 'r-bad' })
    globalThis.__imgScrollCall = async () => ({ unchanged: true })
    const m = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-err' } },
      h(MarkdownImage, { src: 'img/bad.png', alt: 'bad' })))
    await flush()
    assert.equal(previewImageCache.peekRev(cacheKey, badUrl), 'r-bad')
    const img = m.host.querySelector('img')
    assert.ok(img)
    img.dispatchEvent({ type: 'error', bubbles: false })
    assert.equal(previewImageCache.has(cacheKey), false, 'deleted from live cache on error')
    assert.equal(previewImageCache.peekRev(cacheKey, badUrl), null, 'effect ref released before delete so deferred bucket is empty')
    m.unmount()

    // Same-rev revalidation keeps imageSizeCache even if cacheKey was evicted into deferred while in flight.
    const evictKey = 'md-img:s-ws-evict::img/chart2.png'
    previewImageCache.set(evictKey, { url: badUrl, bytes: badUrl.length, isBlob: false, rev: 'v-evict' })
    imageSizeCache.set(evictKey, 640, 360, 'v-evict')
    let resolveReval
    globalThis.__imgScrollCall = () => new Promise((resolve) => { resolveReval = resolve })
    const mEv = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-evict' } },
      h(MarkdownImage, { src: 'img/chart2.png', alt: 'chart2' })))
    await flush()
    previewImageCache.delete(evictKey)
    assert.equal(previewImageCache.has(evictKey), false, 'evicted from live entries while revalidation is in flight')
    assert.equal(previewImageCache.peekRev(evictKey, badUrl), 'v-evict', 'still pinned in deferred')
    resolveReval({ mime: 'image/png', bytes: dataPng, rev: 'v-evict' })
    await flush()
    assert.deepEqual(imageSizeCache.get(evictKey), { width: 640, height: 360 }, 'same-rev revalidation preserves dimensions after eviction to deferred')
    mEv.unmount()

    // Stale generation A response must NOT preserve dimensions written by newer generation B after B evicts,
    // and must NOT roll back a newer live generation B in previewImageCache.
    const dataPngB = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const urlB = `data:image/png;base64,${dataPngB}`
    const raceKey = 'md-img:s-ws-race::img/race.png'
    previewImageCache.set(raceKey, { url: badUrl, bytes: badUrl.length, isBlob: false, rev: 'rev-A' })
    let resolveRace
    globalThis.__imgScrollCall = () => new Promise((resolve) => { resolveRace = resolve })
    const mRace = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-race' } },
      h(MarkdownImage, { src: 'img/race.png', alt: 'race' })))
    await flush()
    previewImageCache.set(raceKey, { url: urlB, bytes: urlB.length, isBlob: false, rev: 'rev-B' })
    imageSizeCache.set(raceKey, 900, 300, 'rev-B')
    previewImageCache.delete(raceKey)
    const raceImg = mRace.host.querySelector('img')
    assert.ok(raceImg, 'stale rev-A image is still mounted before response resolves')
    Object.defineProperty(raceImg, 'naturalWidth', { value: 111, configurable: true })
    Object.defineProperty(raceImg, 'naturalHeight', { value: 222, configurable: true })
    act(() => { raceImg.dispatchEvent({ type: 'load', bubbles: false }) })
    assert.deepEqual(imageSizeCache.get(raceKey), { width: 900, height: 300 }, 'delayed rev-A img onLoad must not overwrite newer rev-B dimensions after eviction')
    resolveRace({ mime: 'image/png', bytes: dataPng, rev: 'rev-A' })
    await flush()
    assert.equal(previewImageCache.has(raceKey), false, 'stale rev-A must not revive into live cache after rev-B eviction')
    assert.deepEqual(imageSizeCache.get(raceKey), { width: 900, height: 300 }, 'stale rev-A must not erase or overwrite newer rev-B dimensions after eviction')
    mRace.unmount()

    // Same-rev distinct data URLs must still bump generation while identical data URLs keep it.
    const fpKey = 'md-img:s-ws-fp::img/fp.png'
    previewImageCache.set(fpKey, { url: `data:image/png;base64,${dataPng}`, bytes: dataPng.length, isBlob: false, rev: 'v1' })
    const g1 = previewImageCache.getGen(fpKey)
    previewImageCache.set(fpKey, { url: `data:image/png;base64,${dataPng}`, bytes: dataPng.length, isBlob: false, rev: 'v1' })
    assert.equal(previewImageCache.getGen(fpKey), g1, 'identical data URL + rev keeps generation')
    previewImageCache.set(fpKey, { url: urlB, bytes: urlB.length, isBlob: false, rev: 'v1' })
    assert.notEqual(previewImageCache.getGen(fpKey), g1, 'distinct data URL with same rev bumps generation')

    // Concurrent cold WorkspaceImage mounts sharing a cacheKey both transition to ready (never stuck loading).
    const coldResolvers = []
    globalThis.__imgScrollCall = () => new Promise((resolve) => { coldResolvers.push(resolve) })
    const mCold1 = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-cold' } },
      h(MarkdownImage, { src: 'img/shared.png', alt: 'shared-1' })))
    const mCold2 = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-cold' } },
      h(MarkdownImage, { src: 'img/shared.png', alt: 'shared-2' })))
    await flush()
    assert.equal(coldResolvers.length, 2, 'two concurrent cold mounts issue two requests')
    coldResolvers[0]({ mime: 'image/png', bytes: dataPng, rev: 'c1' })
    await flush()
    coldResolvers[1]({ mime: 'image/png', bytes: dataPng, rev: 'c1' })
    await flush()
    assert.equal(mCold1.host.querySelector('img')?.getAttribute('src'), `data:image/png;base64,${dataPng}`, 'first cold mount renders ready')
    assert.equal(mCold2.host.querySelector('img')?.getAttribute('src'), `data:image/png;base64,${dataPng}`, 'second cold mount reconciles to live cache instead of freezing in loading')
    assert.equal(mCold2.host.querySelector('.is-loading'), null, 'second cold mount clears loading fallback')
    mCold1.unmount()
    mCold2.unmount()

    // Concurrent cold load beaten by a newer rev that already evicted exits loading to retryable error.
    const coldEvictKey = 'md-img:s-ws-cold-evict::img/evicted.png'
    let resolveColdEvict
    globalThis.__imgScrollCall = () => new Promise((resolve) => { resolveColdEvict = resolve })
    const mColdEv = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-cold-evict' } },
      h(MarkdownImage, { src: 'img/evicted.png', alt: 'evicted' })))
    await flush()
    previewImageCache.set(coldEvictKey, { url: urlB, bytes: urlB.length, isBlob: false, rev: 'rev-B' })
    imageSizeCache.set(coldEvictKey, 900, 300, 'rev-B')
    previewImageCache.delete(coldEvictKey)
    resolveColdEvict({ mime: 'image/png', bytes: dataPng, rev: 'rev-A' })
    await flush()
    assert.equal(previewImageCache.has(coldEvictKey), false, 'stale cold rev-A must not revive after rev-B eviction')
    assert.deepEqual(imageSizeCache.get(coldEvictKey), { width: 900, height: 300 }, 'stale cold rev-A keeps rev-B dims')
    assert.equal(mColdEv.host.querySelector('[data-bt-img-pending]'), null, 'stale cold mount clears pending marker')
    assert.ok(mColdEv.host.querySelector('.dsb-md-img-retry'), 'stale cold mount surfaces Retry instead of hanging in loading')
    mColdEv.unmount()

    // Concurrent warm revalidation: secondary instance receiving unchanged:true or stale rev-A upgrades to rev-B.
    const warmKey = 'md-img:s-ws-warm-race::img/warm.png'
    previewImageCache.set(warmKey, { url: badUrl, bytes: badUrl.length, isBlob: false, rev: 'rev-A' })
    const warmResolvers = []
    globalThis.__imgScrollCall = () => new Promise((resolve) => { warmResolvers.push(resolve) })
    const mWarm1 = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-warm-race' } },
      h(MarkdownImage, { src: 'img/warm.png', alt: 'warm-1' })))
    const mWarm2 = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-warm-race' } },
      h(MarkdownImage, { src: 'img/warm.png', alt: 'warm-2' })))
    const mWarm3 = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-warm-race' } },
      h(MarkdownImage, { src: 'img/warm.png', alt: 'warm-3' })))
    await flush()
    assert.equal(warmResolvers.length, 3)
    warmResolvers[0]({ mime: 'image/png', bytes: dataPngB, rev: 'rev-B' })
    await flush()
    warmResolvers[1]({ unchanged: true })
    warmResolvers[2]({ mime: 'image/png', bytes: dataPng, rev: 'rev-A' })
    await flush()
    assert.equal(mWarm1.host.querySelector('img')?.getAttribute('src'), urlB, 'winner renders rev-B')
    assert.equal(mWarm2.host.querySelector('img')?.getAttribute('src'), urlB, 'unchanged revalidation upgrades to live rev-B')
    assert.equal(mWarm3.host.querySelector('img')?.getAttribute('src'), urlB, 'stale revalidation upgrades to live rev-B')
    mWarm1.unmount()
    mWarm2.unmount()
    mWarm3.unmount()

    // keyGenerations retains live, deferred, and invalidated tombstone entries under REAL pruning
    // (>2048 evicted unpinned entries), so a late reqGen=0 cold load cannot resurrect a revoked key.
    const liveKeepKey = 'md-img:s-ws-keep::live.png'
    const deferredKeepKey = 'md-img:s-ws-keep::deferred.png'
    const tombKeepKey = 'md-img:s-ws-keep::revoked.png'
    previewImageCache.set(liveKeepKey, { url: 'blob:http://localhost/live-keep', bytes: 1, isBlob: false, rev: 'lk1' })
    previewImageCache.set(deferredKeepKey, { url: 'blob:http://localhost/def-keep', bytes: 1, isBlob: false, rev: 'dk1' })
    const releaseDefKeep = previewImageCache.acquire(deferredKeepKey, 'blob:http://localhost/def-keep')
    const liveKeepGen = previewImageCache.getGen(liveKeepKey)
    const defKeepGen = previewImageCache.getGen(deferredKeepKey)
    previewImageCache.delete(deferredKeepKey)
    const tombKeepGen = previewImageCache.invalidate(tombKeepKey)
    const baselineFloorGen = previewImageCache.getGen('md-img:s-ws-unseen-baseline')
    let flood0Gen = 0
    for (let i = 0; i < 2060; i += 1) {
      const k = `md-img:s-ws-flood::${i}.png`
      previewImageCache.set(k, { url: `blob:http://localhost/flood-${i}`, bytes: 1, isBlob: false, rev: `f${i}` })
      if (i === 0) flood0Gen = previewImageCache.getGen(k)
      previewImageCache.delete(k)
    }
    assert.ok(flood0Gen > baselineFloorGen, 'flood-0 initially got a distinct generation above the monotonic floor')
    assert.equal(previewImageCache.getGen('md-img:s-ws-flood::0.png'), baselineFloorGen, 'oldest unpinned non-tombstone entry was actually pruned')
    assert.equal(previewImageCache.getGen(liveKeepKey), liveKeepGen, 'live key generation survives real pruning')
    assert.equal(previewImageCache.getGen(deferredKeepKey), defKeepGen, 'deferred key generation survives real pruning')
    assert.equal(previewImageCache.getGen(tombKeepKey), tombKeepGen, 'invalidation tombstone survives real pruning')
    assert.equal(previewImageCache.isInvalidated(tombKeepKey), true, 'tombstone stays invalidated past >2048 evicted entries')
    releaseDefKeep()

    // Explicit invalidation (403/404) tombstones key generation so a concurrent same-rev positive
    // response or unchanged:true cannot revive or keep rendering the revoked WorkspaceImage.
    const revKey = 'md-img:s-ws-revoke-race::img/secret.png'
    previewImageCache.set(revKey, { url: badUrl, bytes: badUrl.length, isBlob: false, rev: 'rev-R' })
    const revHandlers = []
    globalThis.__imgScrollCall = () => new Promise((resolve, reject) => { revHandlers.push({ resolve, reject }) })
    const mRevA = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-revoke-race' } },
      h(MarkdownImage, { src: 'img/secret.png', alt: 'secret-a' })))
    const mRevB = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-revoke-race' } },
      h(MarkdownImage, { src: 'img/secret.png', alt: 'secret-b' })))
    const mRevC = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-revoke-race' } },
      h(MarkdownImage, { src: 'img/secret.png', alt: 'secret-c' })))
    await flush()
    assert.equal(revHandlers.length, 3)
    const forbid = Object.assign(new Error('forbidden'), { code: 'bot/forbidden' })
    revHandlers[1].reject(forbid)
    await flush()
    assert.equal(previewImageCache.has(revKey), false, 'bot/forbidden evicts cache entry')
    assert.equal(previewImageCache.isInvalidated(revKey), true, 'bot/forbidden sets invalidation tombstone')
    revHandlers[0].resolve({ mime: 'image/png', bytes: dataPng, rev: 'rev-R' })
    revHandlers[2].resolve({ unchanged: true })
    await flush()
    assert.equal(previewImageCache.has(revKey), false, 'in-flight same-rev response must not revive invalidated image')
    assert.equal(mRevA.host.querySelector('img'), null, 'positive same-rev instance hides invalidated image')
    assert.equal(mRevB.host.querySelector('img'), null, 'revoked instance hides invalidated image')
    assert.equal(mRevC.host.querySelector('img'), null, 'unchanged instance hides invalidated image')
    mRevA.unmount()
    mRevB.unmount()
    mRevC.unmount()

    // Warm rev-A receiving bot/forbidden after rev-B landed and LRU-evicted hides rev-A locally
    // without touching rev-B dimensions.
    const lateRevKey = 'md-img:s-ws-late-revoke::img/late.png'
    previewImageCache.set(lateRevKey, { url: badUrl, bytes: badUrl.length, isBlob: false, rev: 'rev-A' })
    let rejectLateRev
    globalThis.__imgScrollCall = () => new Promise((_, reject) => { rejectLateRev = reject })
    const mLateRev = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-late-revoke' } },
      h(MarkdownImage, { src: 'img/late.png', alt: 'late' })))
    await flush()
    previewImageCache.set(lateRevKey, { url: urlB, bytes: urlB.length, isBlob: false, rev: 'rev-B' })
    imageSizeCache.set(lateRevKey, 900, 300, 'rev-B')
    previewImageCache.delete(lateRevKey)
    rejectLateRev(forbid)
    await flush()
    assert.equal(mLateRev.host.querySelector('img'), null, 'explicit revocation hides warm rev-A even after rev-B evicted')
    assert.ok(mLateRev.host.querySelector('.dsb-md-img-retry'), 'explicit revocation surfaces Retry')
    assert.deepEqual(imageSizeCache.get(lateRevKey), { width: 900, height: 300 }, 'rev-B dims stay intact')
    mLateRev.unmount()

    // DeliveredImage: concurrent positive v2 chunk stream completing after a newer bot/not-found
    // must not write v2 back into previewImageCache or keep displaying the revoked image.
    const prevCreateUrl = URL.createObjectURL
    let createdDelBlobs = 0
    URL.createObjectURL = () => {
      createdDelBlobs += 1
      return `blob:http://localhost/del-new-${createdDelBlobs}`
    }
    try {
      const delKey = 'delivered:s-del-race:10:0'
      const delOldUrl = 'blob:http://localhost/del-old-v1'
      previewImageCache.set(delKey, { url: delOldUrl, bytes: 32, isBlob: true, rev: 'v1' })
      let delCallCount = 0
      let resolveDelA
      let rejectDelB
      let resolveDelC
      globalThis.__imgScrollCall = (_endpoint, _payload) => {
        delCallCount += 1
        if (delCallCount === 1) return new Promise((resolve) => { resolveDelA = resolve })
        if (delCallCount === 2) return new Promise((_, reject) => { rejectDelB = reject })
        return new Promise((resolve) => { resolveDelC = resolve })
      }
      const delProps = { card: h('div', null, 'del.png'), actionUrl: 'present://file?sessionId=s-del-race&seq=10&index=0', name: 'del.png', description: '' }
      const mDelA = mount(h(DeliveredImage, delProps))
      const mDelB = mount(h(DeliveredImage, delProps))
      const mDelC = mount(h(DeliveredImage, delProps))
      await flush()
      assert.equal(delCallCount, 3, 'three concurrent DeliveredImage revalidations issued')
      const notFound = Object.assign(new Error('not found'), { code: 'bot/not-found' })
      rejectDelB(notFound)
      await flush()
      assert.equal(previewImageCache.has(delKey), false, 'DeliveredImage bot/not-found evicts cache entry')
      assert.equal(previewImageCache.isInvalidated(delKey), true, 'DeliveredImage bot/not-found sets tombstone')
      const delSize = Buffer.from(dataPng, 'base64').byteLength
      resolveDelA({ name: 'del.png', mime: 'image/png', bytes: dataPng, size: delSize, offset: 0, nextOffset: delSize, done: true, version: 'v2' })
      resolveDelC({ unchanged: true, name: 'del.png', mime: 'image/png', size: delSize, version: 'v1' })
      await flush()
      assert.equal(createdDelBlobs, 0, 'stale DeliveredImage v2 chunk stream must not even allocate a blob URL')
      assert.equal(previewImageCache.has(delKey), false, 'stale DeliveredImage v2 chunk stream must not resurrect invalidated cache entry')
      assert.equal(mDelA.host.querySelector('img'), null, 'DeliveredImage positive stream clears invalidated image')
      assert.equal(mDelB.host.querySelector('img'), null, 'DeliveredImage revoked instance clears image')
      assert.equal(mDelC.host.querySelector('img'), null, 'DeliveredImage unchanged instance clears invalidated image')
      mDelA.unmount()
      mDelB.unmount()
      mDelC.unmount()

      // DeliveredImage pinnedRef handoff must drop invalidated blob instead of reusing it or
      // mis-capturing the tombstone generation in passive useEffect.
      const pinInvKey = 'delivered:s-del-pin-inv:11:0'
      const pinInvUrl = 'blob:http://localhost/del-pin-inv'
      previewImageCache.set(pinInvKey, { url: pinInvUrl, bytes: 32, isBlob: true, rev: 'v1' })
      let pinInvCalls = 0
      globalThis.__imgScrollCall = () => {
        pinInvCalls += 1
        return new Promise(() => {})
      }
      function LayoutInvalidateProbe({ onLayout }) {
        useLayoutEffect(() => { onLayout() }, [onLayout])
        return null
      }
      const mPinInv = mount(h('div', null,
        h(DeliveredImage, { card: h('div', null, 'pin.png'), actionUrl: 'present://file?sessionId=s-del-pin-inv&seq=11&index=0', name: 'pin.png', description: '' }),
        h(LayoutInvalidateProbe, { onLayout: () => previewImageCache.invalidate(pinInvKey) }),
      ))
      await flush()
      assert.equal(mPinInv.host.querySelector('img'), null, 'pinnedRef handoff does not keep rendering invalidated blob')
      assert.equal(pinInvCalls, 0, 'pinnedRef handoff does not revalidate invalidated blob under tombstone gen')
      mPinInv.unmount()

      // Cold-load 403/404 in WorkspaceImage and DeliveredImage tombstones keyGenerations so an earlier
      // concurrent cold response cannot resurrect the revoked image.
      const coldRevWsKey = 'md-img:s-ws-cold-403::img/gone.png'
      const coldRevWsHandlers = []
      globalThis.__imgScrollCall = () => new Promise((resolve, reject) => { coldRevWsHandlers.push({ resolve, reject }) })
      const mColdRev1 = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-cold-403' } },
        h(MarkdownImage, { src: 'img/gone.png', alt: 'gone-1' })))
      const mColdRev2 = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-cold-403' } },
        h(MarkdownImage, { src: 'img/gone.png', alt: 'gone-2' })))
      await flush()
      coldRevWsHandlers[1].reject(Object.assign(new Error('forbidden'), { code: 'bot/forbidden' }))
      await flush()
      assert.equal(previewImageCache.isInvalidated(coldRevWsKey), true, 'WorkspaceImage cold-load 403 tombstones key')
      coldRevWsHandlers[0].resolve({ mime: 'image/png', bytes: dataPng, rev: 'rev-R' })
      await flush()
      assert.equal(previewImageCache.has(coldRevWsKey), false, 'concurrent earlier cold WorkspaceImage response cannot resurrect 403 image')
      assert.equal(mColdRev1.host.querySelector('img'), null)
      mColdRev1.unmount()
      mColdRev2.unmount()

      const coldRevDelKey = 'delivered:s-del-cold-404:12:0'
      const coldRevDelHandlers = []
      globalThis.__imgScrollCall = () => new Promise((resolve, reject) => { coldRevDelHandlers.push({ resolve, reject }) })
      const coldDelProps = { card: h('div', null, 'gone.png'), actionUrl: 'present://file?sessionId=s-del-cold-404&seq=12&index=0', name: 'gone.png', description: '' }
      const mColdDel1 = mount(h(DeliveredImage, coldDelProps))
      const mColdDel2 = mount(h(DeliveredImage, coldDelProps))
      await flush()
      coldRevDelHandlers[1].reject(Object.assign(new Error('not found'), { code: 'bot/not-found' }))
      await flush()
      assert.equal(previewImageCache.isInvalidated(coldRevDelKey), true, 'DeliveredImage cold-load 404 tombstones key')
      const coldDelSize = Buffer.from(dataPng, 'base64').byteLength
      coldRevDelHandlers[0].resolve({ name: 'gone.png', mime: 'image/png', bytes: dataPng, size: coldDelSize, offset: 0, nextOffset: coldDelSize, done: true, version: 'v1' })
      await flush()
      assert.equal(previewImageCache.has(coldRevDelKey), false, 'concurrent earlier cold DeliveredImage response cannot resurrect 404 image')
      assert.equal(createdDelBlobs, 0, 'concurrent earlier cold DeliveredImage response allocates no blob after 404 tombstone')
      mColdDel1.unmount()
      mColdDel2.unmount()

      // Stale WorkspaceImage onError after newer rev-B LRU-evicted must not delete rev-B dimensions.
      const errDimKey = 'md-img:s-ws-err-dim::img/dim.png'
      previewImageCache.set(errDimKey, { url: badUrl, bytes: badUrl.length, isBlob: false, rev: 'rev-A' })
      globalThis.__imgScrollCall = () => new Promise(() => {})
      const mErrDim = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-err-dim' } },
        h(MarkdownImage, { src: 'img/dim.png', alt: 'dim' })))
      await flush()
      previewImageCache.set(errDimKey, { url: urlB, bytes: urlB.length, isBlob: false, rev: 'rev-B' })
      imageSizeCache.set(errDimKey, 900, 300, 'rev-B')
      previewImageCache.delete(errDimKey)
      const errDimImg = mErrDim.host.querySelector('img')
      assert.ok(errDimImg)
      act(() => { errDimImg.dispatchEvent({ type: 'error', bubbles: false }) })
      assert.deepEqual(imageSizeCache.get(errDimKey), { width: 900, height: 300 }, 'stale rev-A onError preserves evicted rev-B dimensions')
      mErrDim.unmount()

      // Idle mounted WorkspaceImage, DeliveredImage, and UserImageThumb consumers hide immediately on invalidate().
      const idleWsKey = 'md-img:s-ws-idle-inv::img/idle.png'
      previewImageCache.set(idleWsKey, { url: `data:image/png;base64,${dataPng}`, bytes: dataPng.length, isBlob: false, rev: 'i1' })
      globalThis.__imgScrollCall = async () => ({ unchanged: true, rev: 'i1' })
      const mIdleWs = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-idle-inv' } },
        h(MarkdownImage, { src: 'img/idle.png', alt: 'idle' })))
      await flush()
      assert.ok(mIdleWs.host.querySelector('img'), 'idle WorkspaceImage renders initially')
      act(() => { previewImageCache.invalidate(idleWsKey) })
      assert.equal(mIdleWs.host.querySelector('img'), null, 'idle WorkspaceImage hides immediately on invalidate')
      mIdleWs.unmount()

      const idleDelKey = 'delivered:s-del-idle-inv:20:0'
      previewImageCache.set(idleDelKey, { url: 'blob:http://localhost/idle-del', bytes: 10, isBlob: true, rev: 'd1' })
      globalThis.__imgScrollCall = async () => ({ unchanged: true, name: 'idle.png', mime: 'image/png', size: 10, version: 'd1' })
      const mIdleDel = mount(h(DeliveredImage, { card: h('div', null, 'idle.png'), actionUrl: 'present://file?sessionId=s-del-idle-inv&seq=20&index=0', name: 'idle.png', description: '' }))
      await flush()
      assert.ok(mIdleDel.host.querySelector('img'), 'idle DeliveredImage renders initially')
      act(() => { previewImageCache.invalidate(idleDelKey) })
      assert.equal(mIdleDel.host.querySelector('img'), null, 'idle DeliveredImage hides immediately on invalidate')
      mIdleDel.unmount()

      const idleUserKey = 's-u-idle-inv::::a2:p'
      previewImageCache.set(idleUserKey, { url: 'blob:http://localhost/idle-user', bytes: 10, isBlob: true, rev: 'u1' })
      const mIdleUser = mount(h(UserImageThumb, {
        sessionId: 's-u-idle-inv',
        attachment: { attachmentId: 'a2', name: 'idle.png' },
        loadImage: async () => null,
      }))
      await flush()
      assert.ok(mIdleUser.host.querySelector('img'), 'idle UserImageThumb renders initially')
      act(() => { previewImageCache.invalidate(idleUserKey) })
      assert.equal(mIdleUser.host.querySelector('img'), null, 'idle UserImageThumb hides immediately on invalidate')
      mIdleUser.unmount()

      // Cold-load positive-first / 403-or-404-second fails closed and hides the sibling instance;
      // a stale pre-tombstone 403 does not wipe a newer Retry generation.
      const pfWsKey = 'md-img:s-ws-pos-first::img/pf.png'
      const pfWsHandlers = []
      globalThis.__imgScrollCall = () => new Promise((resolve, reject) => { pfWsHandlers.push({ resolve, reject }) })
      const mPfWs1 = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-pos-first' } },
        h(MarkdownImage, { src: 'img/pf.png', alt: 'pf-1' })))
      const mPfWs2 = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-pos-first' } },
        h(MarkdownImage, { src: 'img/pf.png', alt: 'pf-2' })))
      const mPfWsStale = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-pos-first' } },
        h(MarkdownImage, { src: 'img/pf.png', alt: 'pf-stale' })))
      await flush()
      pfWsHandlers[0].resolve({ mime: 'image/png', bytes: dataPng, rev: 'r1' })
      await flush()
      assert.ok(mPfWs1.host.querySelector('img'), 'positive cold response renders first')
      pfWsHandlers[1].reject(Object.assign(new Error('forbidden'), { code: 'bot/forbidden' }))
      await flush()
      assert.equal(previewImageCache.has(pfWsKey), false, 'later cold 403 invalidates positive-first WorkspaceImage')
      assert.equal(mPfWs1.host.querySelector('img'), null, 'positive-first WorkspaceImage hides immediately on later cold 403')
      // Simulate user clicking Retry after tombstone and restoring access.
      const retryBtn = mPfWs2.host.querySelector('.dsb-md-img-retry')
      assert.ok(retryBtn, 'revoked cold WorkspaceImage offers Retry')
      act(() => { retryBtn.dispatchEvent({ type: 'click', bubbles: true }) })
      await flush()
      pfWsHandlers[3].resolve({ mime: 'image/png', bytes: dataPng, rev: 'r2' })
      await flush()
      assert.equal(previewImageCache.peekRev(pfWsKey), 'r2', 'Retry after tombstone loads fresh r2')
      pfWsHandlers[2].reject(Object.assign(new Error('forbidden'), { code: 'bot/forbidden' }))
      await flush()
      assert.equal(previewImageCache.peekRev(pfWsKey), 'r2', 'pre-tombstone stale 403 does not wipe newer Retry r2')
      assert.equal(mPfWsStale.host.querySelector('img')?.getAttribute('src'), `data:image/png;base64,${dataPng}`, 'stale 403 sibling syncs to live r2 instead of showing error')
      mPfWs1.unmount()
      mPfWs2.unmount()
      mPfWsStale.unmount()

      // Concurrent cold success + transient transport failure: failing sibling syncs to live cache.
      const netWsHandlers = []
      globalThis.__imgScrollCall = () => new Promise((resolve, reject) => { netWsHandlers.push({ resolve, reject }) })
      const mNetWs1 = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-net-race' } },
        h(MarkdownImage, { src: 'img/net.png', alt: 'net-1' })))
      const mNetWs2 = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-net-race' } },
        h(MarkdownImage, { src: 'img/net.png', alt: 'net-2' })))
      await flush()
      netWsHandlers[0].resolve({ mime: 'image/png', bytes: dataPng, rev: 'n1' })
      await flush()
      netWsHandlers[1].reject(Object.assign(new Error('offline'), { transport: true }))
      await flush()
      assert.equal(mNetWs1.host.querySelector('img')?.getAttribute('src'), `data:image/png;base64,${dataPng}`)
      assert.equal(mNetWs2.host.querySelector('img')?.getAttribute('src'), `data:image/png;base64,${dataPng}`, 'transport-failed sibling syncs to live cache')
      mNetWs1.unmount()
      mNetWs2.unmount()

      // UserImageThumb invalidation during in-flight cold load cancels binding on late resolution.
      const inflightUserKey = 's-u-inv-inflight::::a3:p'
      let resolveInflightUser
      const mInfUser = mount(h(UserImageThumb, {
        sessionId: 's-u-inv-inflight',
        attachment: { attachmentId: 'a3', name: 'inf.png' },
        loadImage: () => new Promise((resolve) => { resolveInflightUser = resolve }),
      }))
      await flush()
      act(() => { previewImageCache.invalidate(inflightUserKey) })
      resolveInflightUser('blob:http://localhost/inf-user')
      await flush()
      assert.equal(mInfUser.host.querySelector('img'), null, 'in-flight UserImageThumb does not bind after invalidation')
      mInfUser.unmount()

      // Warm revalidation 403/404 is path-scoped: fails closed and tombstones even after a newer
      // live sibling revision/version landed (unless already superseded by a tombstone).
      const wRevKey = 'md-img:s-ws-warm-403::img/ws.png'
      previewImageCache.set(wRevKey, { url: badUrl, bytes: badUrl.length, isBlob: false, rev: 'rev-A' })
      let rejectWRevA
      globalThis.__imgScrollCall = () => new Promise((_, reject) => { rejectWRevA = reject })
      const mWRevA = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-warm-403' } },
        h(MarkdownImage, { src: 'img/ws.png', alt: 'ws-a' })))
      await flush()
      previewImageCache.set(wRevKey, { url: urlB, bytes: urlB.length, isBlob: false, rev: 'rev-B' })
      imageSizeCache.set(wRevKey, 900, 300, 'rev-B')
      globalThis.__imgScrollCall = async () => ({ unchanged: true, rev: 'rev-B' })
      const mWRevB = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-warm-403' } },
        h(MarkdownImage, { src: 'img/ws.png', alt: 'ws-b' })))
      await flush()
      assert.ok(mWRevB.host.querySelector('img'), 'live rev-B renders before warm 403 arrives')
      rejectWRevA(forbid)
      await flush()
      assert.equal(previewImageCache.isInvalidated(wRevKey), true, 'warm 403 tombstones even after live rev-B')
      assert.equal(previewImageCache.has(wRevKey), false, 'warm 403 evicts live rev-B')
      assert.equal(mWRevA.host.querySelector('img'), null, 'rev-A hides on warm 403')
      assert.equal(mWRevB.host.querySelector('img'), null, 'live rev-B hides immediately via invalidation broadcast')
      assert.deepEqual(imageSizeCache.get(wRevKey), { width: 900, height: 300 }, 'harmless rev-B dims stay intact')
      mWRevA.unmount()
      mWRevB.unmount()

      const dRevKey = 'delivered:s-del-warm-404:24:0'
      previewImageCache.set(dRevKey, { url: 'blob:http://localhost/dw-v1', bytes: 10, isBlob: true, rev: 'v1' })
      let rejectDRev1
      globalThis.__imgScrollCall = () => new Promise((_, reject) => { rejectDRev1 = reject })
      const dRevProps = { card: h('div', null, 'dw.png'), actionUrl: 'present://file?sessionId=s-del-warm-404&seq=24&index=0', name: 'dw.png', description: '' }
      const mDRev1 = mount(h(DeliveredImage, dRevProps))
      await flush()
      previewImageCache.set(dRevKey, { url: 'blob:http://localhost/dw-v2', bytes: 10, isBlob: true, rev: 'v2' })
      globalThis.__imgScrollCall = async () => ({ unchanged: true, name: 'dw.png', mime: 'image/png', size: 10, version: 'v2' })
      const mDRev2 = mount(h(DeliveredImage, dRevProps))
      await flush()
      assert.ok(mDRev2.host.querySelector('img'), 'live v2 renders before warm 404 arrives')
      rejectDRev1(notFound)
      await flush()
      assert.equal(previewImageCache.isInvalidated(dRevKey), true, 'DeliveredImage warm 404 tombstones even after live v2')
      assert.equal(previewImageCache.has(dRevKey), false, 'DeliveredImage warm 404 evicts live v2')
      assert.equal(mDRev1.host.querySelector('img'), null, 'v1 hides on warm 404')
      assert.equal(mDRev2.host.querySelector('img'), null, 'live v2 hides immediately via invalidation broadcast')
      mDRev1.unmount()
      mDRev2.unmount()

      // loadAttachmentImage must not repopulate previewImageCache if invalidated while in flight,
      // and a new non-fresh caller after invalidation starts a fresh request instead of awaiting the doomed promise.
      const attKey = 's-att-inv::::att9:p'
      const attResolvers = []
      globalThis.__imgScrollCall = () => new Promise((resolve) => { attResolvers.push(resolve) })
      const attPromise1 = loadAttachmentImage('s-att-inv', 'att9', { preview: true })
      previewImageCache.invalidate(attKey)
      const attPromise2 = loadAttachmentImage('s-att-inv', 'att9', { preview: true })
      assert.equal(attResolvers.length, 2, 'non-fresh caller after invalidation bypasses doomed in-flight promise')
      attResolvers[0]({ mime: 'image/png', data: dataPng })
      const attUrl1 = await attPromise1
      assert.equal(attUrl1, null, 'doomed in-flight loadAttachmentImage returns null after invalidation')
      assert.equal(previewImageCache.has(attKey), false, 'doomed in-flight loadAttachmentImage does not repopulate cache')
      assert.equal(previewImageCache.isInvalidated(attKey), true, 'doomed in-flight loadAttachmentImage preserves tombstone')
      attResolvers[1]({ mime: 'image/png', data: dataPng })
      const attUrl2 = await attPromise2
      assert.equal(attUrl2, `data:image/png;base64,${dataPng}`, 'post-invalidation caller succeeds cleanly')
      assert.equal(previewImageCache.has(attKey), true, 'post-invalidation caller populates cache')

      // Post-tombstone reload -> evict -> >2048 real pruning keeps invalidation watermark so a late
      // reqGen=0 cold response still cannot resurrect the revoked key.
      const wmKey = 'md-img:s-ws-wm::img/wm.png'
      let resolveWmCold
      globalThis.__imgScrollCall = () => new Promise((resolve) => { resolveWmCold = resolve })
      const mWmCold = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-wm' } },
        h(MarkdownImage, { src: 'img/wm.png', alt: 'wm' })))
      await flush()
      const wmGen = previewImageCache.invalidate(wmKey)
      previewImageCache.set(wmKey, { url: urlB, bytes: urlB.length, isBlob: false, rev: 'wm-r2' })
      previewImageCache.delete(wmKey)
      for (let i = 0; i < 2060; i += 1) {
        const k = `md-img:s-ws-wm-flood::${i}.png`
        previewImageCache.set(k, { url: `blob:http://localhost/wm-flood-${i}`, bytes: 1, isBlob: false, rev: `w${i}` })
        previewImageCache.delete(k)
      }
      assert.equal(previewImageCache.getInvalidatedGen(wmKey), wmGen, 'watermark survives real pruning after post-tombstone reload + eviction')
      assert.ok(previewImageCache.getGen(wmKey) >= wmGen, 'getGen never regresses to 0 after watermarked key is pruned')
      resolveWmCold({ mime: 'image/png', bytes: dataPng, rev: 'wm-old' })
      await flush()
      assert.equal(previewImageCache.has(wmKey), false, 'late reqGen=0 cold response cannot resurrect watermarked key after pruning')
      assert.equal(mWmCold.host.querySelector('img'), null, 'late reqGen=0 cold response does not render')
      mWmCold.unmount()

      const pfDelKey = 'delivered:s-del-pos-first:21:0'
      const pfDelHandlers = []
      globalThis.__imgScrollCall = () => new Promise((resolve, reject) => { pfDelHandlers.push({ resolve, reject }) })
      const pfDelProps = { card: h('div', null, 'pf.png'), actionUrl: 'present://file?sessionId=s-del-pos-first&seq=21&index=0', name: 'pf.png', description: '' }
      const mPfDel1 = mount(h(DeliveredImage, pfDelProps))
      const mPfDel2 = mount(h(DeliveredImage, pfDelProps))
      await flush()
      const pfSize = Buffer.from(dataPng, 'base64').byteLength
      pfDelHandlers[0].resolve({ name: 'pf.png', mime: 'image/png', bytes: dataPng, size: pfSize, offset: 0, nextOffset: pfSize, done: true, version: 'v1' })
      await flush()
      assert.ok(mPfDel1.host.querySelector('img'), 'positive DeliveredImage cold load renders first')
      pfDelHandlers[1].reject(Object.assign(new Error('not found'), { code: 'bot/not-found' }))
      await flush()
      assert.equal(previewImageCache.has(pfDelKey), false, 'later cold 404 invalidates positive-first DeliveredImage')
      assert.equal(mPfDel1.host.querySelector('img'), null, 'positive-first DeliveredImage hides immediately on later cold 404')
      mPfDel1.unmount()
      mPfDel2.unmount()

      // peekGen preserves each deferred entry's own generation when a newer replacement lands,
      // and DeliveredImage clears stale v1 dims on cold v2 reload while rejecting stale v1 onLoad.
      const pgKey = 'delivered:s-del-pg:22:0'
      const pgUrl1 = 'blob:http://localhost/pg-v1'
      const pgUrl2 = 'blob:http://localhost/pg-v2'
      previewImageCache.set(pgKey, { url: pgUrl1, bytes: 10, isBlob: true, rev: 'v1' })
      const pgGen1 = previewImageCache.peekGen(pgKey, pgUrl1)
      const relPg1 = previewImageCache.acquire(pgKey, pgUrl1)
      previewImageCache.set(pgKey, { url: pgUrl2, bytes: 10, isBlob: true, rev: 'v2' })
      assert.equal(previewImageCache.peekGen(pgKey, pgUrl1), pgGen1, 'deferred v1 retains its original creation gen')
      assert.notEqual(previewImageCache.peekGen(pgKey, pgUrl2), pgGen1, 'live v2 has a newer gen')
      relPg1()

      const coldDimKey = 'delivered:s-del-cold-dim:23:0'
      previewImageCache.set(coldDimKey, { url: 'blob:http://localhost/cd-v1', bytes: 10, isBlob: true, rev: 'v1' })
      globalThis.__imgScrollCall = () => new Promise(() => {})
      const mCd1 = mount(h(DeliveredImage, { card: h('div', null, 'cd.png'), actionUrl: 'present://file?sessionId=s-del-cold-dim&seq=23&index=0', name: 'cd.png', description: '' }))
      await flush()
      previewImageCache.set(coldDimKey, { url: 'blob:http://localhost/cd-v2', bytes: 10, isBlob: true, rev: 'v2' })
      imageSizeCache.set(coldDimKey, 900, 300, 'v2')
      previewImageCache.delete(coldDimKey)
      const cdImg = mCd1.host.querySelector('img')
      assert.ok(cdImg)
      Object.defineProperty(cdImg, 'naturalWidth', { value: 111, configurable: true })
      Object.defineProperty(cdImg, 'naturalHeight', { value: 222, configurable: true })
      act(() => { cdImg.dispatchEvent({ type: 'load', bubbles: false }) })
      assert.deepEqual(imageSizeCache.get(coldDimKey), { width: 900, height: 300 }, 'stale DeliveredImage v1 onLoad does not overwrite evicted v2 dims')
      mCd1.unmount()

      const coldReloadSize = Buffer.from(dataPng, 'base64').byteLength
      globalThis.__imgScrollCall = async () => ({ name: 'cd.png', mime: 'image/png', bytes: dataPng, size: coldReloadSize, offset: 0, nextOffset: coldReloadSize, done: true, version: 'v3' })
      const mCd2 = mount(h(DeliveredImage, { card: h('div', null, 'cd.png'), actionUrl: 'present://file?sessionId=s-del-cold-dim&seq=23&index=0', name: 'cd.png', description: '' }))
      await flush()
      assert.equal(imageSizeCache.peek(coldDimKey), null, 'cold v3 reload clears stale evicted v2 dims')
      assert.equal(mCd2.host.querySelector('img')?.getAttribute('width'), null, 'cold v3 image does not render stale v2 width')
      mCd2.unmount()
    } finally {
      URL.createObjectURL = prevCreateUrl
    }

    // Live generation B stays intact when stale rev-A revalidation completes out of order.
    const liveRaceKey = 'md-img:s-ws-race-live::img/race2.png'
    previewImageCache.set(liveRaceKey, { url: badUrl, bytes: badUrl.length, isBlob: false, rev: 'rev-A' })
    let resolveLiveRace
    globalThis.__imgScrollCall = () => new Promise((resolve) => { resolveLiveRace = resolve })
    const mLiveRace = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-ws-race-live' } },
      h(MarkdownImage, { src: 'img/race2.png', alt: 'race2' })))
    await flush()
    previewImageCache.set(liveRaceKey, { url: urlB, bytes: urlB.length, isBlob: false, rev: 'rev-B' })
    imageSizeCache.set(liveRaceKey, 900, 300, 'rev-B')
    resolveLiveRace({ mime: 'image/png', bytes: dataPng, rev: 'rev-A' })
    await flush()
    assert.equal(previewImageCache.peek(liveRaceKey), urlB, 'stale rev-A must not overwrite live rev-B url')
    assert.equal(previewImageCache.peekRev(liveRaceKey), 'rev-B', 'stale rev-A must not overwrite live rev-B rev')
    assert.deepEqual(imageSizeCache.get(liveRaceKey), { width: 900, height: 300 }, 'live rev-B dimensions stay intact')
    mLiveRace.unmount()

    // UserImageThumb onError releases its cache ref before deleting so blob previews revoke immediately.
    const revoked = []
    URL.revokeObjectURL = url => revoked.push(url)
    const uKey = 's-u-err::::a1:p'
    const blobUrl = 'blob:http://localhost/u-err-1'
    previewImageCache.set(uKey, { url: blobUrl, bytes: 100, isBlob: true, rev: 'u1' })
    const mU = mount(h(UserImageThumb, {
      sessionId: 's-u-err',
      attachment: { attachmentId: 'a1', name: 'u.png' },
      loadImage: async () => null,
    }))
    await flush()
    const uImg = mU.host.querySelector('img')
    assert.ok(uImg, 'UserImageThumb renders cached blob preview')
    uImg.dispatchEvent({ type: 'error', bubbles: false })
    assert.equal(previewImageCache.has(uKey), false, 'UserImageThumb deletes broken entry on error')
    assert.ok(revoked.includes(blobUrl), 'UserImageThumb releases cache ref immediately so blob URL revokes before unmount')
    mU.unmount()
  } finally {
    URL.revokeObjectURL = prevRevoke
    globalThis.__imgScrollCall = prevCall
    previewImageCache.clear()
    imageSizeCache.clear()
  }
})

test('createImageCache bounds invalidationWatermarks and tombstones while preserving monotonic floor correctness', () => {
  const cache = createImageCache({ maxBytes: 4096 })

  // 1) Pre-existing live key must keep its exact gen and lastInvalidatedGen=0 even after thousands of other invalidations.
  cache.set('live-key', { url: 'blob:live-1', bytes: 16, isBlob: false, rev: 'r1' })
  const liveGen = cache.getGen('live-key')
  assert.equal(cache.getInvalidatedGen('live-key'), 0)

  // 2) Mounted key subscribed via subscribeInvalidation retains its exact tombstone until unmount.
  const unsubMounted = cache.subscribeInvalidation('mounted-tombstone', () => {})
  const mountedGen = cache.invalidate('mounted-tombstone')

  // 3) Early tombstoned key that will be evicted once >2048 newer invalidations arrive.
  const earlyGen = cache.invalidate('evicted-0')

  // 4) Reloaded-then-deleted watermarked key whose watermark will also be evicted.
  const reloadedInvGen = cache.invalidate('reloaded-wm')
  cache.set('reloaded-wm', { url: 'blob:reloaded', bytes: 16, isBlob: false, rev: 'r2' })
  cache.delete('reloaded-wm')

  // Flood 2600 distinct invalidations to trigger bounded eviction.
  const totalFlood = 2600
  for (let i = 0; i < totalFlood; i += 1) {
    cache.invalidate(`flood-${i}`)
  }

  // Tombstone map entries must stay bounded (<= 2048 unmounted + 1 mounted subscriber).
  let activeTombstones = 0
  for (let i = 0; i < totalFlood; i += 1) {
    if (cache.isInvalidated(`flood-${i}`)) activeTombstones += 1
  }
  assert.ok(activeTombstones <= 2048, `expected <= 2048 retained flood tombstones, got ${activeTombstones}`)
  assert.equal(cache.isInvalidated('evicted-0'), false, 'oldest unmounted tombstone was evicted from keyGenerations')
  assert.equal(cache.isInvalidated(`flood-${totalFlood - 1}`), true, 'newest tombstone stays tracked')

  // Monotonic floor guarantees evicted tombstones and watermarks never regress to 0.
  assert.ok(cache.getGen('evicted-0') >= earlyGen, 'evicted tombstone getGen stays >= its invalidation gen (blocks late reqGen=0)')
  assert.ok(cache.getInvalidatedGen('evicted-0') >= earlyGen, 'evicted tombstone getInvalidatedGen stays >= its invalidation gen')
  assert.ok(cache.getGen('reloaded-wm') >= reloadedInvGen, 'evicted watermarked key getGen stays >= its invalidation gen')
  assert.ok(cache.getInvalidatedGen('reloaded-wm') >= reloadedInvGen, 'evicted watermarked key getInvalidatedGen stays >= its invalidation gen')

  // Live key loaded before the flood is completely unaffected by the raised floor.
  assert.equal(cache.getGen('live-key'), liveGen, 'pre-existing live key keeps exact gen')
  assert.equal(cache.getInvalidatedGen('live-key'), 0, 'pre-existing live key still allows 403/404 invalidation (0 <= liveGen)')

  // Mounted subscribed key retains its exact tombstone until unsubscribed.
  assert.equal(cache.isInvalidated('mounted-tombstone'), true)
  assert.equal(cache.getInvalidatedGen('mounted-tombstone'), mountedGen)
  unsubMounted()
  cache.invalidate('post-unsub-trigger')
  assert.equal(cache.isInvalidated('mounted-tombstone'), false, 'after unmount, old tombstone is evicted cleanly')
  assert.ok(cache.getInvalidatedGen('mounted-tombstone') >= mountedGen)

  // Brand-new unseen key captures reqGen = floor; a subsequent 403/404 sees getInvalidatedGen <= reqGen and fails closed.
  const freshReqGen = cache.getGen('brand-new-key')
  assert.ok(freshReqGen >= earlyGen)
  assert.ok(cache.getInvalidatedGen('brand-new-key') <= freshReqGen, 'brand-new key cold 403/404 check passes and invalidates')
  const freshInvGen = cache.invalidate('brand-new-key')
  assert.ok(freshInvGen > freshReqGen)

  // clear() keeps the monotonic floor strictly advancing (never resetting to 0) and
  // notifies active invalidation listeners so in-flight loads before clear() cannot
  // repopulate the cleared cache.
  const preClearPinnedUnpin = cache.pinKey('inflight-before-clear')
  const preClearReqGen = cache.getGen('inflight-before-clear')
  let listenerNotified = 0
  const unsubPreClear = cache.subscribeInvalidation('inflight-before-clear', () => { listenerNotified += 1 })
  cache.clear()
  assert.equal(listenerNotified, 1, 'clear() notifies subscribed invalidation listeners')
  assert.ok(cache.getGen('evicted-0') > freshInvGen, 'clear() advances monotonic floor beyond previous generations')
  assert.ok(cache.getInvalidatedGen('evicted-0') > freshInvGen, 'clear() advances invalidation floor monotonically')
  assert.ok(
    cache.getInvalidatedGen('inflight-before-clear') > preClearReqGen,
    'in-flight load started before clear() sees getInvalidatedGen > reqGen and drops stale data',
  )
  // Brand-new load started AFTER clear() sees getInvalidatedGen <= newReqGen and works normally.
  const postClearReqGen = cache.getGen('inflight-before-clear')
  assert.ok(postClearReqGen > preClearReqGen)
  assert.ok(cache.getInvalidatedGen('inflight-before-clear') <= postClearReqGen)
  unsubPreClear()
  preClearPinnedUnpin()
})

test('steady-state 2048 invalidation cap keeps pinned cold loads stable and 403/404 revocations fail-closed', async () => {
  // 1) Unit-level createImageCache pinKey invariants at steady-state cap.
  const cache = createImageCache({ maxBytes: 4096 })
  for (let i = 0; i < 2060; i += 1) cache.invalidate(`seed-${i}`)

  const unpinCold = cache.pinKey('cold-unseen')
  const coldReqGen = cache.getGen('cold-unseen')
  assert.equal(cache.isInvalidated('cold-unseen'), false, 'baseline pin is not a tombstone')

  // Unrelated invalidations bump the global floor past coldReqGen.
  for (let i = 0; i < 5; i += 1) cache.invalidate(`unrelated-${i}`)
  assert.equal(cache.getGen('cold-unseen'), coldReqGen, 'pinned cold key keeps stable getGen across unrelated floor bumps')
  assert.ok(cache.getInvalidatedGen('cold-unseen') <= coldReqGen, 'pinned cold key keeps getInvalidatedGen <= reqGen')

  // Sibling populates cold-unseen AFTER unrelated floor bump -> must inherit pinned baseline lastInvalidatedGen <= coldReqGen.
  cache.set('cold-unseen', { url: 'blob:sib-1', bytes: 16, isBlob: false, rev: 'r1' })
  assert.ok(
    cache.getInvalidatedGen('cold-unseen') <= coldReqGen,
    'sibling set inherits pinned baseline so original 403/404 cohort still fails closed',
  )
  unpinCold()

  // Synthetic baseline-only pins are dropped on unpin so aborted loads never consume generation slots.
  const unpinAborted = cache.pinKey('aborted-cold')
  const abortedBaseline = cache.getGen('aborted-cold')
  cache.invalidate('unrelated-after-abort')
  assert.equal(cache.getGen('aborted-cold'), abortedBaseline)
  unpinAborted()
  assert.ok(cache.getGen('aborted-cold') > abortedBaseline, 'after unpin, unpopulated key falls back to raised global floor')

  // 2) Real WorkspaceImage, DeliveredImage, and loadAttachmentImage at 2048 steady-state cap.
  const prevCall = globalThis.__imgScrollCall
  const prevCreateUrl = URL.createObjectURL
  const prevRevoke = URL.revokeObjectURL
  let blobCounter = 0
  previewImageCache.clear()
  imageSizeCache.clear()
  URL.createObjectURL = () => `blob:http://localhost/cap-pin-${++blobCounter}`
  URL.revokeObjectURL = () => {}

  try {
    // Fill global previewImageCache to the 2048 steady-state invalidation cap.
    for (let i = 0; i < 2060; i += 1) previewImageCache.invalidate(`global-cap-${i}`)

    // (a) MarkdownImage (WorkspaceImage) cold load survives unrelated invalidation at cap.
    const mdKey = 'md-img:s-cap-md::img/cap.png'
    let resolveMd
    globalThis.__imgScrollCall = () => new Promise((resolve) => { resolveMd = resolve })
    const mMd = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-cap-md' } },
      h(MarkdownImage, { src: 'img/cap.png', alt: 'cap' })))
    await flush()
    previewImageCache.invalidate('global-unrelated-md')
    resolveMd({ mime: 'image/png', bytes: PNG_B64, rev: 'cap-1' })
    await flush()
    assert.equal(previewImageCache.has(mdKey), true, 'WorkspaceImage cold load succeeds despite unrelated invalidation at cap')
    assert.equal(mMd.host.querySelector('img')?.getAttribute('src'), `data:image/png;base64,${PNG_B64}`)
    mMd.unmount()

    // (b) Sibling WorkspaceImage positive load + 403 revocation at cap MUST fail closed (never fail open).
    const revKey = 'md-img:s-cap-rev::img/rev.png'
    const revHandlers = []
    globalThis.__imgScrollCall = () => new Promise((resolve, reject) => { revHandlers.push({ resolve, reject }) })
    const mRev1 = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-cap-rev' } },
      h(MarkdownImage, { src: 'img/rev.png', alt: 'rev-1' })))
    const mRev2 = mount(h(MarkdownImageSession.Provider, { value: { sessionId: 's-cap-rev' } },
      h(MarkdownImage, { src: 'img/rev.png', alt: 'rev-2' })))
    await flush()
    // Unrelated invalidation bumps global invalidationFloorGen while both siblings are in flight.
    previewImageCache.invalidate('global-unrelated-rev')
    // Sibling 1 resolves positively first, then sibling 2 gets 403 forbidden.
    revHandlers[0].resolve({ mime: 'image/png', bytes: PNG_B64, rev: 'rev-1' })
    await flush()
    assert.ok(mRev1.host.querySelector('img'), 'sibling 1 renders initially before 403 arrives')
    revHandlers[1].reject(Object.assign(new Error('forbidden'), { code: 'bot/forbidden' }))
    await flush()
    assert.equal(previewImageCache.has(revKey), false, '403 revocation must invalidate sibling-cached image at steady-state cap')
    assert.equal(mRev1.host.querySelector('img'), null, 'sibling 1 must hide revoked image immediately (fail closed)')
    assert.equal(mRev2.host.querySelector('img'), null, 'sibling 2 must not sync to revoked image')
    mRev1.unmount()
    mRev2.unmount()

    // (c) DeliveredImage cold load survives unrelated invalidation at cap.
    const delKey = 'delivered:s-cap-del:10:0'
    let resolveDel
    globalThis.__imgScrollCall = () => new Promise((resolve) => { resolveDel = resolve })
    const mDel = mount(h(DeliveredImage, {
      card: h('div', null, 'cap.png'),
      actionUrl: 'present://file?sessionId=s-cap-del&seq=10&index=0',
      name: 'cap.png',
      description: '',
    }))
    await flush()
    previewImageCache.invalidate('global-unrelated-del')
    const pngSize = Buffer.from(PNG_B64, 'base64').byteLength
    resolveDel({ name: 'cap.png', mime: 'image/png', bytes: PNG_B64, size: pngSize, offset: 0, nextOffset: pngSize, done: true, version: 'v1' })
    await flush()
    assert.equal(previewImageCache.has(delKey), true, 'DeliveredImage cold load succeeds despite unrelated invalidation at cap')
    assert.ok(mDel.host.querySelector('img'), 'DeliveredImage renders image instead of settling blank')
    mDel.unmount()

    // (d) loadAttachmentImage cold load survives unrelated invalidation at cap and releases pin afterward.
    const attKey = 's-cap-att::::a-cap:p'
    let resolveAtt
    globalThis.__imgScrollCall = () => new Promise((resolve) => { resolveAtt = resolve })
    const attPromise = loadAttachmentImage('s-cap-att', 'a-cap')
    previewImageCache.invalidate('global-unrelated-att')
    resolveAtt({ mime: 'image/png', data: PNG_B64 })
    const attUrl = await attPromise
    assert.equal(attUrl, `data:image/png;base64,${PNG_B64}`, 'loadAttachmentImage succeeds despite unrelated invalidation at cap')
    assert.equal(previewImageCache.has(attKey), true)

    // (e) After all mounts/in-flight loads finish and unpin, total retained tombstones stay strictly <= 2048.
    let retainedTombstones = 0
    for (let i = 0; i < 2060; i += 1) {
      if (previewImageCache.isInvalidated(`global-cap-${i}`)) retainedTombstones += 1
    }
    for (const extra of ['global-unrelated-md', 'global-unrelated-rev', 'global-unrelated-del', 'global-unrelated-att', revKey]) {
      if (previewImageCache.isInvalidated(extra)) retainedTombstones += 1
    }
    assert.ok(retainedTombstones <= 2048, `expected <= 2048 retained tombstones after unpin, got ${retainedTombstones}`)
  } finally {
    URL.createObjectURL = prevCreateUrl
    URL.revokeObjectURL = prevRevoke
    globalThis.__imgScrollCall = prevCall
    previewImageCache.clear()
    imageSizeCache.clear()
  }
})

test('releasing final deferred image refs prunes invalidation tombstones without requiring a subsequent invalidation', () => {
  const revoked = []
  const cache = createImageCache({
    maxBytes: 64 * 1024 * 1024,
    revokeObjectURL: url => revoked.push(url),
  })
  const total = 2120
  const releases = []
  let firstInvalidatedGen = 0

  for (let i = 0; i < total; i += 1) {
    const key = `deferred-key-${i}`
    const url = `blob:deferred-${i}`
    cache.set(key, { url, bytes: 16, isBlob: true, rev: 'r1' })
    const release = cache.acquire(key, url)
    assert.equal(typeof release, 'function')
    releases.push(release)
    // Invalidate while the entry is acquired -> retires into `deferred` / `deferredKeyCounts`
    // so the tombstone is protected during active mount.
    const gen = cache.invalidate(key)
    if (i === 0) firstInvalidatedGen = gen
  }

  // While all 2120 deferred entries remain mounted, all 2120 tombstones are protected.
  let mountedTombstones = 0
  for (let i = 0; i < total; i += 1) {
    if (cache.isInvalidated(`deferred-key-${i}`)) mountedTombstones += 1
  }
  assert.equal(mountedTombstones, total, 'all acquired deferred keys remain protected while mounted')
  assert.equal(revoked.length, 0, 'deferred blob URLs stay alive until released')

  // Release every deferred ref WITHOUT issuing any further `invalidate()` call.
  for (const release of releases) release()
  assert.equal(revoked.length, total, 'all deferred blob URLs are revoked upon final release')

  // Tombstones must be pruned immediately down to <= 2048 with monotonic floor preserved.
  let retainedAfterRelease = 0
  for (let i = 0; i < total; i += 1) {
    if (cache.isInvalidated(`deferred-key-${i}`)) retainedAfterRelease += 1
  }
  assert.ok(retainedAfterRelease <= 2048, `expected <= 2048 retained tombstones after final deferred release, got ${retainedAfterRelease}`)
  assert.equal(cache.isInvalidated('deferred-key-0'), false, 'oldest released deferred tombstone was pruned immediately')
  assert.equal(cache.isInvalidated(`deferred-key-${total - 1}`), true, 'newest tombstone stays tracked')
  assert.ok(cache.getInvalidatedGen('deferred-key-0') >= firstInvalidatedGen, 'pruned tombstone keeps monotonic invalidation floor')
})
