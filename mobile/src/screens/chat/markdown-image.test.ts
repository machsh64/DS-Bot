import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import {
  clearAllImageCaches,
  fetchMarkdownImage as realFetchMarkdownImage,
  getImageCacheGeneration,
  isImageCacheInvalidatedError,
  markdownImageCache,
  photoFromCachedImage,
  retainImageEntry as realRetainImageEntry,
  subscribeImageCacheGeneration,
  type CachedImage,
} from '../../team/image-cache.ts'
import { MAX_PHOTO_BYTES, photoFromDataUri, photoUri } from '../../team/photo-bytes.ts'

const source = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8')
const compile = (code: string) => ts.transpileModule(code, { compilerOptions: { jsx: ts.JsxEmit.React } }).outputText
const isElement = (node: unknown): node is { type: unknown; props: Record<string, any>; children: unknown[] } =>
  typeof node === 'object' && node !== null && 'type' in (node as object)
const textsOf = (node: unknown): string[] => (isElement(node) ? node.children.flatMap(child => textsOf(child)) : typeof node === 'string' ? [node] : [])
const elementsOf = (node: unknown): { type: unknown; props: Record<string, any>; children: unknown[] }[] =>
  isElement(node) ? [node, ...node.children.flatMap(elementsOf)] : []
const button = (tree: unknown, label: string) =>
  elementsOf(tree).filter(node => node.type === 'Pressable' && textsOf(node).includes(label)).at(-1)
const imagesOf = (node: unknown): { props: Record<string, any> }[] =>
  isElement(node) ? (node.type === 'Image' ? [node] : node.children.flatMap(imagesOf)) : []
const plain = (value: unknown) => JSON.parse(JSON.stringify(value))

interface ComponentStore {
  states: unknown[]
  memos: { deps?: unknown[]; value: unknown }[]
  effects: { deps?: unknown[]; cleanup?: () => void }[]
}

// The real MarkdownImage with the real action bar and the real byte check, opened and tapped.
function mountMarkdownImage(options?: {
  fetchMarkdownImage?: (call: unknown, callBinary: unknown, params: { preview: boolean; path: string }, key: string) => Promise<CachedImage | null>
  platform?: string
}) {
  const markdown = source('./markdown.tsx')
  const image = markdown.slice(markdown.indexOf('const MD_IMAGE_TTL_MS = '), markdown.indexOf('\nfunction HScroll('))
  const actions = source('./photo-actions.tsx')
  const bar = actions.slice(actions.indexOf('function PhotoActions('), actions.indexOf('\nconst styles ='))
  const saved: unknown[] = []
  const shared: unknown[] = []
  const openedLinks: string[] = []
  const stores = new Map<string, ComponentStore>()
  let activeStoreKeys = new Set<string>()
  let current: { store: ComponentStore; cursor: number; memoCursor: number; effectCursor: number; pending: (() => void)[] } | undefined
  const hooks = {
    useState(init: unknown) {
      const store = current!.store
      const index = current!.cursor
      current!.cursor += 1
      if (!(index in store.states)) store.states[index] = typeof init === 'function' ? (init as () => unknown)() : init
      return [store.states[index], (next: unknown) => { store.states[index] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(store.states[index]) : next }]
    },
    useMemo(fn: () => unknown, deps?: unknown[]) {
      const store = current!.store
      const index = current!.memoCursor
      current!.memoCursor += 1
      const before = store.memos[index]
      const changed = before === undefined || deps === undefined || before.deps === undefined
        || deps.length !== before.deps.length || deps.some((value, at) => !Object.is(value, before.deps![at]))
      if (changed) store.memos[index] = { deps, value: fn() }
      return store.memos[index].value
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const store = current!.store
      const index = current!.effectCursor
      current!.effectCursor += 1
      const before = store.effects[index]
      const changed = before === undefined || deps === undefined || before.deps === undefined
        || deps.length !== before.deps.length || deps.some((value, at) => !Object.is(value, before.deps![at]))
      if (!changed) return
      store.effects[index] = { deps, cleanup: before?.cleanup }
      current!.pending.push(() => {
        before?.cleanup?.()
        const cleanup = fn()
        store.effects[index] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
      })
    },
    useCallback: (fn: unknown) => fn,
    useRef: (init: unknown) => {
      const store = current!.store
      const index = current!.cursor
      current!.cursor += 1
      if (!(index in store.states)) store.states[index] = { current: init }
      return store.states[index]
    },
  }
  const createElement = (type: unknown, props: Record<string, any> | null, ...children: unknown[]) =>
    ({ type, props: props ?? {}, children: children.flat().filter(child => child !== null && child !== false) })
  const renderNode = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(renderNode)
    if (!isElement(node)) return node
    if (typeof node.type !== 'function') return { type: node.type, props: node.props, children: node.children.map(renderNode) }
    const name = (node.type as { name: string }).name
    const instanceKey = node.props.key !== undefined ? `${name}#${String(node.props.key)}` : name
    activeStoreKeys.add(instanceKey)
    const store = stores.get(instanceKey) ?? { states: [], memos: [], effects: [] }
    stores.set(instanceKey, store)
    const before = current
    current = { store, cursor: 0, memoCursor: 0, effectCursor: 0, pending: [] }
    const out = (node.type as (props: unknown) => unknown)(node.props)
    const pending = current.pending
    current = before
    const rendered = renderNode(out)
    for (const run of pending.splice(0)) run()
    return rendered
  }
  const team = { call: async () => { throw new Error('no computer call in this test') }, callBinary: undefined }
  const screen = runInNewContext(`${compile(bar)}\n${compile(image).replace(/^export /gm, '')}\n({ MarkdownImage })`, {
    React: { createElement },
    ...hooks,
    Image: 'Image',
    Linking: { openURL: async (url: string) => { openedLinks.push(url) } },
    Modal: 'Modal',
    Platform: { OS: options?.platform ?? 'ios' },
    Pressable: 'Pressable',
    Text: 'Text',
    View: 'View',
    SvgXml: 'SvgXml',
    useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
    useTeam: () => team,
    Haptics: { notificationAsync: async () => {}, NotificationFeedbackType: { Success: 'success', Error: 'error' } },
    StyleSheet: { create: (styles: unknown) => styles },
    radius: { pill: 999 },
    typeScale: { small: {}, settingsRow: {}, caption: {} },
    styles: { imgFallback: {}, imgFrame: {}, imgViewer: {}, imgBackdrop: {}, imgClose: {}, actions: {}, row: {}, action: {}, label: {}, status: {} },
    t: (key: string) => key,
    markdownImageCache,
    getImageCacheGeneration,
    subscribeImageCacheGeneration,
    isImageCacheInvalidatedError,
    retainImageEntry: realRetainImageEntry,
    fetchMarkdownImage: options?.fetchMarkdownImage ?? (async () => { throw new Error('no computer call in this test') }),
    photoFromCachedImage,
    canSaveToGallery: () => true,
    photoUnavailable: (photo: { mime: string }) => (['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/heic', 'image/heif', 'image/bmp', 'image/avif'].includes(photo.mime.toLowerCase()) ? undefined : 'This image format cannot be saved or shared'),
    saveImageToGallery: async (photo: unknown) => { saved.push(photo) },
    shareImage: async (photo: unknown) => { shared.push(photo) },
    saveFailure: () => 'Could not save this photo to the gallery',
    photoFromDataUri,
    photoUri,
  }) as { MarkdownImage: (props: unknown) => unknown }
  const props = (href: string, extra: Record<string, unknown> = {}) => ({ href, alt: 'chart', p: {}, ink: { text: '', muted: '', line: '', fill: '', bg: '' }, ...extra })
  return {
    saved,
    shared,
    openedLinks,
    render: (href: string, extra?: Record<string, unknown>) => {
      activeStoreKeys = new Set<string>()
      const tree = renderNode(createElement(screen.MarkdownImage, props(href, extra)))
      for (const [key, store] of [...stores]) {
        if (!activeStoreKeys.has(key)) {
          for (const effect of store.effects) effect?.cleanup?.()
          stores.delete(key)
        }
      }
      return tree
    },
    // The tap on the image in the text, which opens the viewer.
    open: (tree: unknown) => elementsOf(tree).find(node => node.props.accessibilityRole === 'imagebutton')!.props.onPress(),
    unmount: () => {
      for (const store of stores.values()) {
        for (const effect of store.effects) effect?.cleanup?.()
      }
      stores.clear()
    },
  }
}

// Open the viewer of an image and hand back what it shows.
function openViewer(href: string) {
  const chat = mountMarkdownImage()
  const tree = chat.render(href)
  chat.open(tree)
  return { chat, tree: chat.render(href) }
}

test('Android uses the image fallback for HTTP URLs without loading them and still renders HTTPS images', () => {
  const fetchedPaths: string[] = []
  const chat = mountMarkdownImage({
    platform: 'android',
    fetchMarkdownImage: async (_call, _callBinary, { path }) => {
      fetchedPaths.push(path)
      return null
    },
  })
  const blocked = chat.render('HTTP://example.test/chart.png', { sessionId: 'session-1' })
  assert.deepEqual(imagesOf(blocked), [])
  assert.deepEqual(textsOf(blocked), ['chart'])
  assert.deepEqual(fetchedPaths, [])
  assert.equal(button(blocked, 'chart'), undefined)
  const secure = 'https://example.test/chart.png'
  assert.ok(imagesOf(chat.render(secure)).some(node => node.props.source.uri === secure))
})

test('an Android HTTP image placeholder still opens its enclosing web link when tapped', () => {
  const chat = mountMarkdownImage({ platform: 'android' })
  const href = 'http://example.test/thumb.png'
  const linkHref = 'https://example.test/report'
  const tree = chat.render(href, { linkHref })
  assert.deepEqual(imagesOf(tree), [])
  assert.deepEqual(chat.openedLinks, [])
  const link = button(tree, 'chart')
  assert.equal(link?.props.accessibilityRole, 'link')
  link!.props.onPress()
  assert.deepEqual(chat.openedLinks, [linkHref])
  assert.equal(button(chat.render(href, { linkHref: 'file:///report' }), 'chart'), undefined)
})

test('a data image in the text is shown, saved and shared as one set of bytes without polluting markdownImageCache', async () => {
  clearAllImageCaches()
  const { chat, tree } = openViewer('data:image/png;base64,QUJD')
  assert.equal(markdownImageCache.size(), 0, 'inline data: image must not occupy global markdownImageCache slots')
  await button(tree, 'Save to gallery')!.props.onPress()
  await button(tree, 'Share')!.props.onPress()
  // No name of its own: the gallery makes one from the type.
  assert.deepEqual(plain(chat.saved), [{ mime: 'image/png', data: 'QUJD' }])
  assert.deepEqual(plain(chat.shared), [{ mime: 'image/png', data: 'QUJD' }])
  const shown = photoUri({ mime: 'image/png', data: 'QUJD' })
  assert.deepEqual(imagesOf(tree).map(node => node.props.source.uri), [shown, shown])
})

test('MarkdownImage unmounts PhotoActions when closed and keeps Done and PhotoActions outside the backdrop Pressable', async () => {
  clearAllImageCaches()
  const href = 'data:image/png;base64,QUJD'
  const chat = mountMarkdownImage()
  const closedTree = chat.render(href)
  assert.equal(button(closedTree, 'Save to gallery'), undefined, 'PhotoActions must not mount while viewer is closed')

  chat.open(closedTree)
  const opened = chat.render(href)
  const modal = elementsOf(opened).find(node => node.type === 'Modal')!
  const outer = modal.children[0] as { type: unknown; children: unknown[] }
  assert.equal(outer.type, 'View', 'modal root must be a View so overlay buttons do not bubble to close')
  const backdrop = outer.children[0] as { type: unknown; children: unknown[] }
  assert.equal(backdrop.type, 'Pressable', 'first child inside View is the backdrop Pressable')
  assert.equal(button(backdrop, 'Done'), undefined, 'Done must be a sibling outside the backdrop Pressable')
  assert.equal(button(backdrop, 'Save to gallery'), undefined, 'PhotoActions must be a sibling outside the backdrop Pressable')
  assert.equal(button(backdrop, 'Share'), undefined, 'PhotoActions must be a sibling outside the backdrop Pressable')

  await button(opened, 'Save to gallery')!.props.onPress()
  const afterSave = chat.render(href)
  assert.ok(textsOf(afterSave).includes('Saved to the gallery'))

  // Closing and reopening mounts a fresh PhotoActions with no leftover status text.
  button(afterSave, 'Done')!.props.onPress()
  chat.render(href)
  chat.open(chat.render(href))
  const reopened = chat.render(href)
  assert.equal(textsOf(reopened).includes('Saved to the gallery'), false)
})

test('workspace markdown image upgrades from preview to full resolution before offering save/share', async () => {
  clearAllImageCaches()
  let resolveFull!: (entry: CachedImage) => void
  const previewEntry: CachedImage = { uri: 'data:image/png;base64,UFJFVklFVw==', mime: 'image/png', isPreview: true, rev: '1:p', bytes: 12, objectUrl: false, at: Date.now() }
  const fullEntry: CachedImage = { uri: 'data:image/png;base64,RlVMTA==', mime: 'image/png', isPreview: false, rev: '1', bytes: 8, objectUrl: false, at: Date.now() }
  const chat = mountMarkdownImage({
    fetchMarkdownImage: async (_call, _callBinary, params) => {
      if (params.preview) return previewEntry
      return new Promise(resolve => { resolveFull = resolve })
    },
  })
  const href = 'charts/report.png?v=1'
  chat.render(href, { sessionId: 's1' })
  await new Promise(resolve => setImmediate(resolve))
  const withPreview = chat.render(href, { sessionId: 's1' })
  chat.open(withPreview)
  const openedWhilePreview = chat.render(href, { sessionId: 's1' })
  assert.equal(button(openedWhilePreview, 'Save to gallery')!.props.disabled, true, 'must wait for full-resolution image before saving')

  resolveFull(fullEntry)
  await new Promise(resolve => setImmediate(resolve))
  const openedWithFull = chat.render(href, { sessionId: 's1' })
  assert.equal(button(openedWithFull, 'Save to gallery')!.props.disabled, false)
  await button(openedWithFull, 'Save to gallery')!.props.onPress()
  assert.deepEqual(plain(chat.saved), [{ mime: 'image/png', data: 'RlVMTA==', name: 'report.png' }])
  clearAllImageCaches()
})

test('a data image whose base64 is empty, malformed or undecodable says so and offers nothing', async () => {
  // `QQ=` carries padding already, so it is taken as it is: three characters are not base64.
  for (const bytes of ['', '   ', '\n\t', '=', 'A', 'Q=JD', '====', 'QUJD=', 'QQ=', '*not base64*']) {
    const { chat, tree } = openViewer(`data:image/png;base64,${bytes}`)
    assert.ok(textsOf(tree).includes('This image cannot be saved or shared'), JSON.stringify(bytes))
    assert.equal(button(tree, 'Save to gallery'), undefined, JSON.stringify(bytes))
    assert.equal(button(tree, 'Share'), undefined, JSON.stringify(bytes))
    assert.deepEqual(chat.saved, [])
    assert.deepEqual(chat.shared, [])
  }
})

test('a data image with no padding, and one padded as it should be, are both kept', async () => {
  for (const bytes of ['QQ', 'QQ==']) {
    const { chat, tree } = openViewer(`data:image/png;base64,${bytes}`)
    await button(tree, 'Save to gallery')!.props.onPress()
    assert.deepEqual(plain(chat.saved), [{ mime: 'image/png', data: 'QQ==' }], JSON.stringify(bytes))
  }
})

test('a data image too large to keep, and one that is not a format the phone hands on, say so and offer nothing', async () => {
  const over = 'data:image/png;base64,' + 'A'.repeat(Math.ceil((MAX_PHOTO_BYTES + 1) / 3) * 4)
  let { chat, tree } = openViewer(over)
  assert.ok(textsOf(tree).includes('This image is too large to keep'))
  assert.equal(button(tree, 'Save to gallery'), undefined)
  assert.equal(button(tree, 'Share'), undefined)

  // A base64 SVG is a real photo to the reader, and one the phone cannot hand on.
  ;({ chat, tree } = openViewer('data:image/svg+xml;base64,PHN2Zy8+'))
  assert.ok(textsOf(tree).includes('This image format cannot be saved or shared'))
  assert.equal(button(tree, 'Save to gallery'), undefined)
  assert.equal(button(tree, 'Share'), undefined)
  assert.deepEqual(chat.saved, [])
  assert.deepEqual(chat.shared, [])
})

test('an image behind a link is shown as the link, and says the phone cannot keep it', () => {
  const href = 'https://example.com/charts/shot.jpg?size=2'
  const { chat, tree } = openViewer(href)
  assert.ok(textsOf(tree).includes('An image from a link cannot be saved or shared'))
  assert.equal(button(tree, 'Save to gallery'), undefined)
  assert.equal(button(tree, 'Share'), undefined)
  assert.deepEqual(imagesOf(tree).map(node => node.props.source.uri), [href, href])
  assert.deepEqual(chat.saved, [])
  assert.deepEqual(chat.shared, [])
})

test('MarkdownImage recovers cleanly when clearAllImageCaches() races in-flight preview and lightbox fetches', async () => {
  clearAllImageCaches()
  let previewCalls = 0
  let fullCalls = 0
  let releaseStalePreview!: () => void
  let releaseStaleFull!: () => void
  const previewBytes = Buffer.from('PREVIEW_IMG').toString('base64')
  const fullBytes = Buffer.from('FULL_IMG').toString('base64')

  const chat = mountMarkdownImage({
    fetchMarkdownImage: (_call, _callBinary, params, cacheKey) =>
      realFetchMarkdownImage(
        async (_ep, payload) => {
          const req = payload as { preview?: boolean }
          if (req.preview === true) {
            previewCalls += 1
            if (previewCalls === 1) await new Promise<void>(resolve => { releaseStalePreview = resolve })
            return { mime: 'image/png', preview: true, rev: `rev-p-${previewCalls}`, bytes: previewBytes }
          }
          fullCalls += 1
          if (fullCalls === 1) await new Promise<void>(resolve => { releaseStaleFull = resolve })
          return { mime: 'image/png', preview: false, rev: `rev-f-${fullCalls}`, bytes: fullBytes }
        },
        undefined,
        { sessionId: 's-race', path: params.path, preview: params.preview },
        cacheKey,
      ),
  })

  const href = 'charts/recover.png'
  // 1. Start preview fetch; clearAllImageCaches() fires while request #1 is in flight.
  chat.render(href, { sessionId: 's-race' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(previewCalls, 1)

  clearAllImageCaches()
  releaseStalePreview()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  // Re-render picks up updated cacheGen -> retries cleanly instead of sticking on fallback.
  chat.render(href, { sessionId: 's-race' })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  const recovered = chat.render(href, { sessionId: 's-race' })
  assert.equal(previewCalls, 2, 'MarkdownImage must retry preview fetch after cacheGen advances')
  assert.ok(imagesOf(recovered).length >= 1, 'MarkdownImage must render recovered image instead of permanent fallback')
  assert.ok(imagesOf(recovered).every(img => img.props.source.uri === `data:image/png;base64,${previewBytes}`))

  // 2. Open lightbox -> full-res fetch #1 starts -> clearAllImageCaches() fires mid-flight -> retries cleanly!
  chat.open(recovered)
  chat.render(href, { sessionId: 's-race' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fullCalls, 1)

  clearAllImageCaches()
  releaseStaleFull()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  // Re-render processes bumped cacheGen for both preview and open lightbox full-res effect.
  chat.render(href, { sessionId: 's-race' })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  const lightboxRecovered = chat.render(href, { sessionId: 's-race' })
  assert.ok(fullCalls >= 2, 'lightbox must re-fetch full-resolution image after cacheGen advances')
  assert.equal(button(lightboxRecovered, 'Save to gallery')!.props.disabled, false, 'recovered full-res image must re-enable Save to gallery')
  chat.unmount()
  clearAllImageCaches()
})

test('MarkdownImage synchronously retains Web Blob URLs in .then() before handoff drains and releases on unmount', async () => {
  clearAllImageCaches()
  const prevDoc = (globalThis as Record<string, unknown>).document
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  let seq = 0
  const revoked: string[] = []
  ;(globalThis as Record<string, unknown>).document = {}
  URL.createObjectURL = () => `blob:md-sync-${++seq}`
  URL.revokeObjectURL = (url: string) => { revoked.push(url) }

  const origSet = markdownImageCache.set.bind(markdownImageCache)
  let flooding = false
  let evictedPreview = false
  let evictedFull = false
  ;(markdownImageCache as { set: typeof markdownImageCache.set }).set = (k, v) => {
    origSet(k, v)
    if (!flooding && (k === 's-web::charts/live.png' || k === 's-web::charts/live.png:full')) {
      flooding = true
      for (let i = 1; i <= 64; i += 1) {
        origSet(`s-web::flood-${k}-${i}.png`, {
          uri: `blob:md-flood-${k}-${i}`,
          mime: 'image/png',
          bytes: 16,
          objectUrl: true,
          isPreview: false,
          at: Date.now(),
        })
      }
      if (k.endsWith(':full')) evictedFull = v.evicted === true
      else evictedPreview = v.evicted === true
      flooding = false
    }
  }

  try {
    const chat = mountMarkdownImage({
      platform: 'web',
      fetchMarkdownImage: (_call, _callBinary, params, cacheKey) =>
        realFetchMarkdownImage(
          async (_ep, payload) => {
            const req = payload as { preview?: boolean }
            return {
              mime: 'image/png',
              preview: req.preview === true,
              rev: req.preview === true ? 'rev-web:p' : 'rev-web',
              bytes: Buffer.from(req.preview === true ? 'WEB_PREVIEW' : 'WEB_FULL').toString('base64'),
            }
          },
          undefined,
          { sessionId: 's-web', path: params.path, preview: params.preview },
          cacheKey,
        ),
    })

    const href = 'charts/live.png'
    // 1. Mount & let fetchMarkdownImage resolve + LRU evict + handoff microtasks completely drain
    //    BEFORE React re-renders or commits any subsequent effects!
    chat.render(href, { sessionId: 's-web' })
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(evictedPreview, true, 'preview entry must be LRU-evicted immediately after cache.set')
    assert.equal(revoked.includes('blob:md-sync-1'), false, 'synchronous .then() retain must keep evicted preview Blob URL alive after handoff drains')

    const renderedPreview = chat.render(href, { sessionId: 's-web' })
    assert.ok(imagesOf(renderedPreview).some(img => img.props.source.uri === 'blob:md-sync-1'), 'rendered preview must bind live Blob URL')

    // 2. Open lightbox -> full-res fetch resolves + LRU evicts + handoff drains BEFORE re-render.
    chat.open(renderedPreview)
    chat.render(href, { sessionId: 's-web' })
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(evictedFull, true, 'full-res entry must be LRU-evicted immediately after cache.set')
    assert.equal(revoked.includes('blob:md-sync-2'), false, 'synchronous .then() retain must keep evicted full-res Blob URL alive after handoff drains')

    const renderedFull = chat.render(href, { sessionId: 's-web' })
    assert.ok(imagesOf(renderedFull).some(img => img.props.source.uri === 'blob:md-sync-2'), 'lightbox must bind live full-res Blob URL')

    // 3. Unmounting releases BOTH synchronous holds and revokes the already-evicted Blob URLs cleanly (refCount -> 0).
    chat.unmount()
    assert.equal(revoked.includes('blob:md-sync-1'), true, 'unmount must release preview hold and revoke evicted Blob URL')
    assert.equal(revoked.includes('blob:md-sync-2'), true, 'unmount must release full-res hold and revoke evicted Blob URL')
  } finally {
    ;(markdownImageCache as { set: typeof markdownImageCache.set }).set = origSet
    URL.createObjectURL = origCreate
    URL.revokeObjectURL = origRevoke
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document
    else (globalThis as Record<string, unknown>).document = prevDoc
    clearAllImageCaches()
  }
})

test('MarkdownImage clears failed state after replacement fetch succeeds and never binds unretained Web Blob URL on initial state', async () => {
  clearAllImageCaches()
  const prevDoc = (globalThis as Record<string, unknown>).document
  const origRevoke = URL.revokeObjectURL
  const revoked: string[] = []
  ;(globalThis as Record<string, unknown>).document = {}
  URL.revokeObjectURL = (url: string) => { revoked.push(url) }

  try {
    // 1. Pre-populate markdownImageCache with a Web Blob URL entry (refCount === 0).
    //    First synchronous render before effects retain must NOT bind an unretained Blob URL;
    //    after effect retains it, cacheGen clear must release the old hold when key is absent.
    const key = 's-init::charts/cached.png'
    const blobEntry: CachedImage = {
      uri: 'blob:initial-unretained',
      mime: 'image/png',
      rev: 'r1',
      isPreview: false,
      bytes: 16,
      objectUrl: true,
      at: Date.now(),
    }
    markdownImageCache.set(key, blobEntry)
    let callCount = 0
    const okEntry: CachedImage = {
      uri: 'data:image/png;base64,T0s=',
      mime: 'image/png',
      rev: 'r2',
      isPreview: false,
      bytes: 2,
      objectUrl: false,
      at: Date.now(),
    }
    const chat = mountMarkdownImage({
      platform: 'web',
      fetchMarkdownImage: async () => {
        callCount += 1
        if (callCount === 1) throw Object.assign(new Error('not found'), { code: 'bot/not-found' })
        return okEntry
      },
    })
    // Initial render runs useState (null for Web objectUrl) then runs useEffect which retains blobEntry & sets loaded.
    const firstRender = chat.render('charts/cached.png', { sessionId: 's-init' })
    assert.equal(imagesOf(firstRender).length, 0, 'initial frame before useEffect must not bind unretained Web Blob URL')
    assert.equal(blobEntry.refCount, 1, 'effect must retain cached Web Blob URL')

    // Clearing caches bumps cacheGen: effect re-runs, releases old evicted blobEntry (revoking it!), and fetches -> fails first time.
    clearAllImageCaches()
    chat.render('charts/cached.png', { sessionId: 's-init' })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(revoked.includes('blob:initial-unretained'), true, 'cacheGen advance must release stale held Web Blob URL when absent from fresh cache')
    const failedTree = chat.render('charts/cached.png', { sessionId: 's-init' })
    assert.equal(imagesOf(failedTree).length, 0, 'first fetch failure renders fallback')

    // Next cacheGen triggers replacement fetch which succeeds -> must clear `failed` and render recovered image!
    clearAllImageCaches()
    chat.render('charts/cached.png', { sessionId: 's-init' })
    await new Promise(resolve => setImmediate(resolve))
    const recoveredTree = chat.render('charts/cached.png', { sessionId: 's-init' })
    assert.ok(imagesOf(recoveredTree).some(img => img.props.source.uri === okEntry.uri), 'successful replacement fetch must clear failed state')
    chat.unmount()
  } finally {
    URL.revokeObjectURL = origRevoke
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document
    else (globalThis as Record<string, unknown>).document = prevDoc
    clearAllImageCaches()
  }
})

test('MarkdownImage lightbox passes cached knownRev when reopened for conditional revalidation', async () => {
  clearAllImageCaches()
  const fullCalls: Array<{ preview: boolean; knownRev?: string }> = []
  const previewEntry: CachedImage = {
    uri: 'data:image/png;base64,UFJF',
    mime: 'image/png',
    rev: 'rev-1',
    isPreview: true,
    bytes: 3,
    objectUrl: false,
    at: Date.now(),
  }
  const fullEntry: CachedImage = {
    uri: 'data:image/png;base64,RlVMTA==',
    mime: 'image/png',
    rev: 'rev-1',
    isPreview: false,
    bytes: 4,
    objectUrl: false,
    at: Date.now(),
  }
  const chat = mountMarkdownImage({
    fetchMarkdownImage: async (_call, _callBinary, params: { preview: boolean; path: string; knownRev?: string }, key) => {
      if (!params.preview) {
        fullCalls.push({ preview: params.preview, knownRev: params.knownRev })
        markdownImageCache.set(key, fullEntry)
        return fullEntry
      }
      markdownImageCache.set(key, previewEntry)
      return previewEntry
    },
  })
  const first = chat.render('charts/reopen.png', { sessionId: 's-reopen' })
  await new Promise(resolve => setImmediate(resolve))
  const loadedTree = chat.render('charts/reopen.png', { sessionId: 's-reopen' })
  chat.open(loadedTree)
  const opened1 = chat.render('charts/reopen.png', { sessionId: 's-reopen' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(fullCalls, [{ preview: false, knownRev: undefined }])

  // Close and reopen the lightbox: second full fetch must send cached knownRev!
  const doneBtn = button(opened1, 'Done')
  assert.ok(doneBtn, 'lightbox must expose Done button')
  doneBtn!.props.onPress()
  const closedTree = chat.render('charts/reopen.png', { sessionId: 's-reopen' })
  chat.open(closedTree)
  chat.render('charts/reopen.png', { sessionId: 's-reopen' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(fullCalls, [
    { preview: false, knownRev: undefined },
    { preview: false, knownRev: 'rev-1' },
  ], 'reopening lightbox must send cached full image knownRev for conditional revalidation')
  chat.unmount()
  clearAllImageCaches()
})
