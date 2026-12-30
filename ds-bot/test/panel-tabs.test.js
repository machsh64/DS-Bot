import test from 'node:test'
import assert from 'node:assert/strict'
import { activeTabKey, arrange, listPanelTabs, mergeOrder, moveKey, tabAfterClose } from '../src/client/panel-tabs.js'
import { createTeamStore } from '../src/client/team-core/store.js'

const calls = []
const note = name => (...args) => { calls.push([name, ...args]) }
const source = {
  ids: ['t1'], pages: { t1: { url: 'https://www.example.com/', title: '' } }, browserId: 'b1',
  sides: [{ id: 's1', entries: [{ question: ' why? ' }] }],
  workers: [{ id: 'w1', title: 'Audit', tone: 'working' }],
  workspace: { tabs: [{ id: 'files', label: 'Files' }, { id: 'fixed', label: 'Fixed', closable: false }], active: 'files', onSelect: note('ws-select'), onCloseTab: note('ws-close') },
  files: [], apps: [{ id: 'app1', title: 'App' }], subject: 'part-1', view: 'details', onView: note('view'), onCloseSideApp: note('app-close'),
  actions: {
    browserActivate: note('browser-activate'), browserCloseTab: note('browser-close'),
    openSideChat: note('side-open'), closeSideChat: note('side-close'),
    openWorker: note('worker-open'), closeWorker: note('worker-close'),
  },
}

test('every kind of page becomes a tab of one shape', () => {
  const tabs = listPanelTabs(source)
  assert.deepEqual(tabs.map(tab => [tab.key, tab.label, tab.closable, tab.bulk]), [
    ['browser:t1', 'example.com', true, true],
    ['side:s1', 'why?', true, false],
    ['worker:w1', 'Audit', true, true],
    ['ws:files', 'Files', true, true],
    ['ws:fixed', 'Fixed', false, true],
    ['app:app1', 'App', true, true],
  ])
  assert.equal(new Set(tabs.map(tab => Object.keys(tab).filter(key => key !== 'favicon' && key !== 'icon' && key !== 'workerTone').sort().join())).size, 1)
  for (const tab of tabs) { tab.select(); tab.close() }
  assert.deepEqual(calls, [
    ['browser-activate', 'b1', 't1'], ['view', 'browser'], ['browser-close', 'b1', 't1'],
    ['side-open', 'part-1', 's1'], ['side-close', 's1'],
    ['worker-open', 'part-1', source.workers[0]], ['worker-close', 'part-1', 'w1'],
    ['view', 'workspace'], ['ws-select', 'files'], ['ws-close', 'files'],
    ['view', 'workspace'], ['ws-select', 'fixed'], ['ws-close', 'fixed'],
    ['view', 'app1'], ['app-close', 'app1'],
  ])
})

test('the active key matches the key its tab is listed under', () => {
  const at = { active: 't1', side: 's1', worker: 'w1', workspace: { active: 'files' }, fileKey: 'k' }
  assert.equal(activeTabKey({ ...at, view: 'details' }), 'details')
  assert.equal(activeTabKey({ ...at, view: 'browser' }), 'browser:t1')
  assert.equal(activeTabKey({ ...at, view: 'side' }), 'side:s1')
  assert.equal(activeTabKey({ ...at, view: 'worker' }), 'worker:w1')
  assert.equal(activeTabKey({ ...at, view: 'workspace' }), 'ws:files')
  assert.equal(activeTabKey({ ...at, view: 'reader' }), 'file:k')
  assert.equal(activeTabKey({ ...at, view: 'app1' }), 'app:app1')
})

test('tabs stand in the order they were opened, whatever their kind', () => {
  const order = mergeOrder(mergeOrder([], ['ws:files']), ['browser:t1', 'ws:files'])
  assert.deepEqual(order, ['ws:files', 'browser:t1'])
  assert.equal(mergeOrder(order, ['browser:t1']), order, 'nothing new keeps the same list')
  assert.deepEqual(arrange([{ key: 'browser:t1' }, { key: 'ws:files' }], order).map(tab => tab.key), order)
})

test('a moved tab takes the place it was dropped on, both ways', () => {
  assert.deepEqual(moveKey(['a', 'b', 'c'], 'a', 'c'), ['b', 'c', 'a'])
  assert.deepEqual(moveKey(['a', 'b', 'c'], 'c', 'a'), ['c', 'a', 'b'])
  const order = ['a', 'b']
  assert.equal(moveKey(order, 'a', 'a'), order)
  assert.equal(moveKey(order, 'a', 'gone'), order)
})

test('closing leads to the open tab used last, else a neighbour, else details', () => {
  const tabs = ['a', 'b', 'c'].map(key => ({ key }))
  assert.equal(tabAfterClose(tabs, ['c', 'details', 'a', 'gone', 'b'], 'b'), 'a')
  assert.equal(tabAfterClose(tabs, ['details', 'b'], 'b'), 'details')
  assert.equal(tabAfterClose(tabs, [], 'b'), 'c')
  assert.equal(tabAfterClose(tabs, [], 'c'), 'b')
  assert.equal(tabAfterClose([{ key: 'a' }], [], 'a'), 'details')
  assert.equal(tabAfterClose([{ key: 'a' }], ['details', 'a'], 'a', false), null)
  // Externally removed middle tab uses prevKeys to fall back to its former right neighbour.
  assert.equal(tabAfterClose([{ key: 'a' }, { key: 'c' }], [], 'b', true, ['a', 'b', 'c']), 'c')
  assert.equal(tabAfterClose([{ key: 'a' }, { key: 'b' }], [], 'c', true, ['a', 'b', 'c']), 'b')
})

test('a closed panel keeps its tabs per Bot, clears stale snapshots on open-panel switch, and strips peek', () => {
  const { ui, roster, closedPanel } = createTeamStore({ storage: null, extraUi: { rightPanel: null }, initialViewport: 1200 })
  const bot = { id: 'b1' }
  roster.set(state => ({ ...state, byId: { b1: bot, 'b1-part2': bot, b2: { id: 'b2' } }, roomsById: {} }))
  const panel = { tabs: ['files', 'terminal'], tab: 'terminal', peek: 'preview:x', peekFrom: { view: 'details' } }
  const close = () => ui.set(state => ({ ...state, details: null, rightPanel: null, view: 'details' }))
  ui.set(state => ({ ...state, details: 'b1', view: 'workspace', rightPanel: panel }))
  close()
  assert.equal(closedPanel('b1-part2').view, 'workspace')
  assert.equal(closedPanel('b1-part2').rightPanel.peek, null)
  assert.equal(closedPanel('b1-part2').rightPanel.peekFrom, null)
  ui.set(state => ({ ...state, details: 'b2' }))
  assert.equal(ui.getSnapshot().rightPanel, null, 'another Bot does not get them')
  // Switching while the panel is open clears any stale closedPanels entry for the target Bot.
  ui.set(state => ({ ...state, details: 'b1', rightPanel: null }))
  assert.equal(closedPanel('b1'), undefined)
  close()
  ui.set(state => ({ ...state, details: 'b1-part2' }))
  assert.equal(ui.getSnapshot().rightPanel, null)
})
