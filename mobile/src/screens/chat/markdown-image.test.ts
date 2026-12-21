import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { clearAllImageCaches, markdownImageCache, photoFromCachedImage, type CachedImage } from '../../team/image-cache.ts'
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
    retainImageEntry: () => () => {},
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
