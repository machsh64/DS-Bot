import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const BUNDLE = await loadClientBundle([
  "export { FolderMenu } from './src/client/folder-menu.js'",
  "export { ModelsEditor } from './src/client/model-editor.js'",
  "export { History } from './src/client/memory-panel.js'",
].join('\n'))

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise(resolve => setImmediate(resolve))
}

function* walk(node) {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) { for (const item of node) yield* walk(item); return }
  yield node
  if (Array.isArray(node.children)) {
    for (const child of node.children) yield* walk(child)
  }
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (!node || typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join(' ')
}

function findAll(tree, predicate) {
  return [...walk(tree)].filter(predicate)
}

function createHarness() {
  const { React, render: rawRender, unmount } = makeStatefulReact()
  let stateUpdates = 0
  const baseUseState = React.useState
  React.useState = (init) => {
    const [value, set] = baseUseState(init)
    return [value, (next) => { stateUpdates += 1; return set(next) }]
  }

  const fakeButton = {
    getBoundingClientRect: () => ({ left: 100, right: 260, top: 100, bottom: 140, width: 160, height: 40 }),
    contains: () => false,
    focus() {},
  }
  const listeners = new Map()
  const win = {
    innerWidth: 1200,
    innerHeight: 800,
    visualViewport: { height: 800, addEventListener() {}, removeEventListener() {} },
    matchMedia: () => ({ matches: false }),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
  }
  const doc = {
    body: {},
    scrollingElement: {},
    addEventListener() {},
    removeEventListener() {},
  }
  const mod = { exports: {} }
  runInNewContext(BUNDLE, {
    module: mod,
    exports: mod.exports,
    window: win,
    document: doc,
    Element: class Element {},
    requestAnimationFrame: fn => setTimeout(fn, 0),
    cancelAnimationFrame: id => clearTimeout(id),
    setTimeout,
    clearTimeout,
    structuredClone,
    require: name => (name === 'react' ? React : name === 'react-dom' ? { createPortal: node => node } : {}),
  })

  const attachRefs = (tree) => {
    for (const node of walk(tree)) {
      if (node.props?.ref && typeof node.props.ref === 'object') {
        if (typeof node.props.className === 'string' && node.props.className.includes('bt-folder-trigger')) {
          node.props.ref.current = fakeButton
        }
      }
    }
  }

  const render = (el) => {
    let tree
    for (let i = 0; i < 6; i += 1) {
      const before = stateUpdates
      tree = rawRender(el, attachRefs)
      if (stateUpdates === before) break
    }
    return tree
  }

  return {
    ...mod.exports,
    h: React.createElement,
    render,
    unmount,
    getStateUpdates: () => stateUpdates,
    resetStateUpdates: () => { stateUpdates = 0 },
  }
}

const folderListing = (path, entries = []) => ({
  path,
  crumbs: [{ name: path, path }],
  entries,
  truncated: false,
})

test('FolderMenu: slow folderList for folder A does not overwrite faster folderList for folder B', async () => {
  const { FolderMenu, h, render, unmount } = createHarness()
  const listA = deferred()
  const listB = deferred()
  const requested = []
  const actions = {
    folders: async () => ({ team: '/team', picker: 'browse', folders: [{ path: '/proj', title: 'proj' }] }),
    folderList: (path) => {
      requested.push(path)
      if (path === '/team') return Promise.resolve(folderListing('/team', [
        { name: 'alpha', path: '/team/alpha' },
        { name: 'beta', path: '/team/beta' },
      ]))
      if (path === '/team/alpha') return listA.promise
      if (path === '/team/beta') return listB.promise
      throw new Error(`unexpected path: ${path}`)
    },
  }
  const el = () => h(FolderMenu, { value: '', actions, onPick() {} })
  let tree = render(el())
  await flush()
  tree = render(el())

  // Open menu and enter browse view.
  const trigger = findAll(tree, n => n.type === 'button' && n.props.className?.includes('bt-folder-trigger'))[0]
  trigger.props.onClick()
  tree = render(el())
  await flush()
  tree = render(el())

  const browseBtn = findAll(tree, n => n.type === 'button' && textOf(n).includes('Browse folders'))[0]
  browseBtn.props.onClick()
  await flush()
  tree = render(el())

  // Navigate to A (slow) then immediately to B (fast).
  const alphaBtn = findAll(tree, n => n.type === 'button' && textOf(n).includes('alpha'))[0]
  const betaBtn = findAll(tree, n => n.type === 'button' && textOf(n).includes('beta'))[0]
  alphaBtn.props.onClick()
  betaBtn.props.onClick()
  assert.deepEqual(requested, ['/team', '/team/alpha', '/team/beta'])

  // B resolves first.
  listB.resolve(folderListing('/team/beta', [{ name: 'inside-b', path: '/team/beta/inside-b' }]))
  await flush()
  tree = render(el())
  assert.match(textOf(tree), /inside-b/)

  // Slow A resolves later and must be discarded.
  listA.resolve(folderListing('/team/alpha', [{ name: 'inside-a', path: '/team/alpha/inside-a' }]))
  await flush()
  tree = render(el())
  assert.match(textOf(tree), /inside-b/)
  assert.doesNotMatch(textOf(tree), /inside-a/)
  unmount()
})

test('FolderMenu: clicking Back invalidates in-flight folderList and folderMkdir without switching back to browse', async () => {
  const { FolderMenu, h, render, unmount } = createHarness()
  const slowList = deferred()
  const slowMkdir = deferred()
  let listCalls = 0
  const actions = {
    folders: async () => ({ team: '/team', picker: 'browse', folders: [] }),
    folderList: (path) => {
      listCalls += 1
      if (path === '/team') return Promise.resolve(folderListing('/team', [{ name: 'sub', path: '/team/sub' }]))
      return slowList.promise
    },
    folderMkdir: () => slowMkdir.promise,
  }
  const el = () => h(FolderMenu, { value: '', actions, onPick() {} })
  let tree = render(el())
  await flush()
  tree = render(el())

  // Open menu and browse /team.
  findAll(tree, n => n.type === 'button' && n.props.className?.includes('bt-folder-trigger'))[0].props.onClick()
  tree = render(el())
  await flush()
  tree = render(el())
  findAll(tree, n => n.type === 'button' && textOf(n).includes('Browse folders'))[0].props.onClick()
  await flush()
  tree = render(el())

  // Start browsing /team/sub, then click Back before it resolves.
  findAll(tree, n => n.type === 'button' && textOf(n).includes('sub'))[0].props.onClick()
  findAll(tree, n => n.type === 'button' && n.props.className === 'bt-folder-back')[0].props.onClick()
  tree = render(el())
  assert.equal(findAll(tree, n => n.props?.className === 'bt-folder-browse-head').length, 0)

  slowList.resolve(folderListing('/team/sub', [{ name: 'stale-child', path: '/team/sub/stale-child' }]))
  await flush()
  tree = render(el())
  assert.equal(findAll(tree, n => n.props?.className === 'bt-folder-browse-head').length, 0, 'late folderList must not switch view back to browse')

  // Re-enter browse, start folderMkdir, click Back before mkdir settles.
  findAll(tree, n => n.type === 'button' && textOf(n).includes('Browse folders'))[0].props.onClick()
  await flush()
  tree = render(el())
  const callsBeforeMkdir = listCalls
  findAll(tree, n => n.type === 'button' && n.props.title === 'New folder')[0].props.onClick()
  tree = render(el())
  const input = findAll(tree, n => n.type === 'input' && n.props.className?.includes('bt-folder-mkdir-input'))[0]
  input.props.onChange({ target: { value: 'fresh-dir' } })
  tree = render(el())
  findAll(tree, n => n.type === 'button' && n.props.className?.includes('bt-folder-mkdir-ok'))[0].props.onClick()
  tree = render(el())
  findAll(tree, n => n.type === 'button' && n.props.className === 'bt-folder-back')[0].props.onClick()
  tree = render(el())

  slowMkdir.resolve({ path: '/team/fresh-dir' })
  await flush()
  tree = render(el())
  assert.equal(listCalls, callsBeforeMkdir, 'late folderMkdir must skip follow-up browse()')
  assert.equal(findAll(tree, n => n.props?.className === 'bt-folder-browse-head').length, 0)
  unmount()
})

test('FolderMenu: closing and reopening menu ignores stale actions.folders responses', async () => {
  const { FolderMenu, h, render, unmount } = createHarness()
  const prefetch = deferred()
  const firstOpen = deferred()
  const secondOpen = deferred()
  let foldersCall = 0
  const actions = {
    folders: () => {
      foldersCall += 1
      if (foldersCall === 1) return prefetch.promise
      if (foldersCall === 2) return firstOpen.promise
      return secondOpen.promise
    },
  }
  const el = () => h(FolderMenu, { value: '', actions, onPick() {} })
  let tree = render(el())
  prefetch.resolve({ team: '/team', picker: 'browse', folders: [] })
  await flush()
  tree = render(el())

  // Open #1 -> Close -> Open #2.
  findAll(tree, n => n.type === 'button' && n.props.className?.includes('bt-folder-trigger'))[0].props.onClick()
  tree = render(el())
  findAll(tree, n => n.type === 'button' && n.props.className?.includes('bt-folder-trigger'))[0].props.onClick()
  tree = render(el())
  findAll(tree, n => n.type === 'button' && n.props.className?.includes('bt-folder-trigger'))[0].props.onClick()
  tree = render(el())

  secondOpen.resolve({ team: '/team', picker: 'browse', folders: [{ path: '/new-folder', title: 'new-folder' }] })
  await flush()
  tree = render(el())
  assert.match(textOf(tree), /new-folder/)

  // Late response from Open #1 must be ignored.
  firstOpen.resolve({ team: '/team', picker: 'browse', folders: [{ path: '/stale-folder', title: 'stale-folder' }] })
  await flush()
  tree = render(el())
  assert.doesNotMatch(textOf(tree), /stale-folder/)
  unmount()
})

test('FolderMenu: unmounting before pending folders, folderList, and folderMkdir settle causes zero state updates', async () => {
  const { FolderMenu, h, render, unmount, getStateUpdates, resetStateUpdates } = createHarness()
  const openFolders = deferred()
  const pendingList = deferred()
  const pendingMkdir = deferred()
  let foldersCall = 0
  const actions = {
    folders: () => (++foldersCall === 1
      ? Promise.resolve({ team: '/team', picker: 'browse', folders: [] })
      : openFolders.promise),
    folderList: (path) => (path === '/team'
      ? Promise.resolve(folderListing('/team', [{ name: 'sub', path: '/team/sub' }]))
      : pendingList.promise),
    folderMkdir: () => pendingMkdir.promise,
  }
  const el = () => h(FolderMenu, { value: '', actions, onPick() {} })
  let tree = render(el())
  await flush()
  tree = render(el())

  findAll(tree, n => n.type === 'button' && n.props.className?.includes('bt-folder-trigger'))[0].props.onClick()
  tree = render(el())
  findAll(tree, n => n.type === 'button' && textOf(n).includes('Browse folders'))[0].props.onClick()
  await flush()
  tree = render(el())

  // Start both folderMkdir and a subsequent folderList before unmounting.
  findAll(tree, n => n.type === 'button' && n.props.title === 'New folder')[0].props.onClick()
  tree = render(el())
  findAll(tree, n => n.type === 'input' && n.props.className?.includes('bt-folder-mkdir-input'))[0].props.onChange({ target: { value: 'dir-x' } })
  tree = render(el())
  findAll(tree, n => n.type === 'button' && n.props.className?.includes('bt-folder-mkdir-ok'))[0].props.onClick()
  findAll(tree, n => n.type === 'button' && textOf(n).includes('sub'))[0].props.onClick()

  unmount()
  resetStateUpdates()

  openFolders.resolve({ team: '/team', picker: 'browse', folders: [{ path: '/late', title: 'late' }] })
  pendingMkdir.resolve({ path: '/team/dir-x' })
  pendingList.reject(new Error('network down'))
  await flush()

  assert.equal(getStateUpdates(), 0)
})

const modelDetail = {
  id: 'custom-1',
  family: 'openai',
  isCustom: true,
  declared: false,
  models: { listable: true, hasCatalog: true, installed: [] },
}

test('ModelsEditor: editing draft.baseURL, draft.api, or draft.key resets asking and drops stale discover results and errors', async () => {
  const { ModelsEditor, h, render, unmount } = createHarness()
  const req1 = deferred()
  const req2 = deferred()
  const req3 = deferred()
  const queue = [req1, req2, req3]
  let draft = { baseURL: 'https://one.example', api: 'openai-completions', key: 'k1', models: [{ id: 'm0' }] }
  const discover = () => queue.shift().promise
  const el = () => h(ModelsEditor, {
    detail: modelDetail,
    draft,
    update() {},
    disabled: false,
    discover,
    discoverCatalog: discover,
  })

  let tree = render(el())
  const fetchBtn = () => findAll(tree, n => n.type === 'button' && textOf(n).match(/Fetch models|Asking/))[0]

  // Start discovery #1 on baseURL one.example.
  fetchBtn().props.onClick()
  tree = render(el())
  assert.equal(fetchBtn().props.disabled, true)

  // Edit draft.baseURL -> asking immediately resets to false.
  draft = { ...draft, baseURL: 'https://two.example' }
  tree = render(el())
  assert.equal(fetchBtn().props.disabled, false)

  // Start discovery #2 on baseURL two.example.
  fetchBtn().props.onClick()
  tree = render(el())
  assert.equal(fetchBtn().props.disabled, true)

  // Stale discovery #1 resolves with models -> must be dropped and must NOT clear asking for #2.
  req1.resolve([{ id: 'stale-model' }])
  await flush()
  tree = render(el())
  assert.equal(fetchBtn().props.disabled, true, 'stale finally must not clear active asking state')
  assert.doesNotMatch(textOf(tree), /stale-model/)

  // Edit draft.api -> asking resets, then stale #2 rejects -> error must be dropped.
  draft = { ...draft, api: 'anthropic-messages' }
  tree = render(el())
  assert.equal(fetchBtn().props.disabled, false)
  req2.reject(new Error('stale failure'))
  await flush()
  tree = render(el())
  assert.doesNotMatch(textOf(tree), /stale failure/)

  // Start discovery #3, edit draft.key -> asking resets and late #3 resolution is dropped.
  fetchBtn().props.onClick()
  tree = render(el())
  assert.equal(fetchBtn().props.disabled, true)
  draft = { ...draft, key: 'k2' }
  tree = render(el())
  assert.equal(fetchBtn().props.disabled, false)
  req3.resolve([{ id: 'late-after-key-edit' }])
  await flush()
  tree = render(el())
  assert.doesNotMatch(textOf(tree), /late-after-key-edit/)
  unmount()
})

test('ModelsEditor: unmounting before pending discover settles causes zero state updates', async () => {
  const { ModelsEditor, h, render, unmount, getStateUpdates, resetStateUpdates } = createHarness()
  const pending = deferred()
  const draft = { baseURL: 'https://one.example', api: 'openai-completions', key: 'k1', models: [{ id: 'm0' }] }
  const el = () => h(ModelsEditor, {
    detail: modelDetail,
    draft,
    update() {},
    disabled: false,
    discover: () => pending.promise,
  })
  let tree = render(el())
  findAll(tree, n => n.type === 'button' && textOf(n).includes('Fetch models'))[0].props.onClick()
  tree = render(el())

  unmount()
  resetStateUpdates()
  pending.resolve([{ id: 'ghost-model' }])
  await flush()
  assert.equal(getStateUpdates(), 0)
})

const NOW = new Date('2026-11-02T12:00:00Z').getTime()
const histRow = (id, text, extra = {}) => ({
  id,
  time: '2026-11-02T11:00:00Z',
  op: 'add',
  scope: 'own',
  text,
  by: 'user',
  restored: false,
  ...extra,
})

test('History: undo reload during in-flight Load more discards stale page and keeps post-undo rows and cursor', async () => {
  const { History, h, render, unmount } = createHarness()
  const stalePage = deferred()
  const reloadPage = deferred()
  const nextPage = deferred()
  let call = 0
  const actions = {
    memoryHistory: (_id, before) => {
      call += 1
      if (call === 1) return Promise.resolve({ rows: [histRow('r1', 'Initial row')], more: 'cursor-1' })
      if (call === 2) { assert.equal(before, 'cursor-1'); return stalePage.promise }
      if (call === 3) { assert.equal(before, undefined); return reloadPage.promise }
      assert.equal(before, 'cursor-fresh')
      return nextPage.promise
    },
  }
  const el = () => h(History, { owner: { id: 'b1' }, actions, undo: async () => true, now: NOW })
  let tree = render(el())
  await flush()
  tree = render(el())
  assert.match(textOf(tree), /Initial row/)

  // Click Load more (call #2 stays in flight).
  const loadMoreBtn = () => findAll(tree, n => n.type === 'button' && n.props.className === 'bt-soft bt-soft-sm')[0]
  loadMoreBtn().props.onClick()
  tree = render(el())
  assert.equal(loadMoreBtn().props.disabled, true)

  // Confirm Undo twice to trigger reload (call #3).
  const undoBtn = () => findAll(tree, n => n.type === 'button' && n.props.className === 'bt-mem-remove')[0]
  undoBtn().props.onClick()
  tree = render(el())
  undoBtn().props.onClick()
  await flush()

  // Post-undo reload resolves first.
  reloadPage.resolve({ rows: [histRow('r1', 'Initial row', { restored: true })], more: 'cursor-fresh' })
  await flush()
  tree = render(el())
  assert.match(textOf(tree), /Undone/)
  assert.equal(loadMoreBtn().props.disabled, false)

  // Start a new Load more (call #4) so paging is true, then settle the old Load more (call #2).
  loadMoreBtn().props.onClick()
  tree = render(el())
  assert.equal(loadMoreBtn().props.disabled, true)

  stalePage.resolve({ rows: [histRow('r-stale', 'Stale duplicate row')], more: null })
  await flush()
  tree = render(el())
  assert.doesNotMatch(textOf(tree), /Stale duplicate row/)
  assert.equal(loadMoreBtn().props.disabled, true, 'stale finally must not clear newer paging state')

  nextPage.resolve({ rows: [histRow('r2', 'Fresh second page')], more: null })
  await flush()
  tree = render(el())
  assert.match(textOf(tree), /Fresh second page/)
  assert.equal(loadMoreBtn(), undefined)
  unmount()
})

test('History: changing owner drops stale memoryHistory resolution and error', async () => {
  const { History, h, render, unmount } = createHarness()
  const owner1 = deferred()
  const owner2 = deferred()
  const actions = {
    memoryHistory: (id) => (id === 'b1' ? owner1.promise : owner2.promise),
  }
  let owner = { id: 'b1' }
  const el = () => h(History, { owner, actions, undo: async () => true, now: NOW })
  let tree = render(el())

  owner = { id: 'b2' }
  tree = render(el())
  owner2.resolve({ rows: [histRow('r-b2', 'Owner two row')], more: null })
  await flush()
  tree = render(el())
  assert.match(textOf(tree), /Owner two row/)

  owner1.reject(new Error('owner one failed'))
  await flush()
  tree = render(el())
  assert.match(textOf(tree), /Owner two row/)
  assert.doesNotMatch(textOf(tree), /owner one failed/)
  unmount()
})

test('History: unmounting before pending load and Load more settle causes zero state updates', async () => {
  const { History, h, render, unmount, getStateUpdates, resetStateUpdates } = createHarness()
  const page2 = deferred()
  let call = 0
  const actions = {
    memoryHistory: () => (++call === 1
      ? Promise.resolve({ rows: [histRow('r1', 'Row one')], more: 'c1' })
      : page2.promise),
  }
  const el = () => h(History, { owner: { id: 'b1' }, actions, undo: async () => true, now: NOW })
  let tree = render(el())
  await flush()
  tree = render(el())

  findAll(tree, n => n.type === 'button' && n.props.className === 'bt-soft bt-soft-sm')[0].props.onClick()
  tree = render(el())

  unmount()
  resetStateUpdates()
  page2.resolve({ rows: [histRow('r2', 'Ghost row')], more: null })
  await flush()
  assert.equal(getStateUpdates(), 0)
})
