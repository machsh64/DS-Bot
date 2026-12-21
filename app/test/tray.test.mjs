// The system tray: the icon, its menu and the way it goes away.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, test } from 'node:test'
import { createTray, supportsTraySublabel } from '../src/tray.mjs'

function harness({ platform = 'win32', osRelease, withBots = false, withSettings = false, withReload = false } = {}) {
  const trays = []
  const menus = []
  const titles = []
  const createdIcons = []
  const Menu = { buildFromTemplate: template => template }
  const Tray = class extends EventEmitter {
    constructor(image) { super(); this.image = image; trays.push(this) }
    setToolTip(value) { this.tooltip = value }
    setTitle(value, options) { this.title = value; titles.push({ value, options }) }
    setContextMenu(menu) { this.menu = menu; menus.push(menu) }
    destroy() { this.destroyed = true }
  }
  const calls = { open: 0, reload: 0, settings: 0, quit: 0, openedBots: [] }
  const tray = createTray({
    Tray, Menu, platform, osRelease, image: { empty: false }, tooltip: 'DS Bot',
    open: { label: 'Open', run: () => { calls.open += 1 } },
    reload: withReload ? { label: 'Reload team view', run: () => { calls.reload += 1 } } : undefined,
    settings: withSettings ? { label: 'Settings…', accelerator: 'CommandOrControl+,', run: () => { calls.settings += 1 } } : undefined,
    quit: { label: 'Quit', run: () => { calls.quit += 1 } },
    bots: withBots
      ? {
          header: () => 'Recent Bots',
          statusLabel: state => (state === 'waiting' ? 'Waiting for you' : state === 'working' ? 'Working' : ''),
          onOpen: (id) => { calls.openedBots.push(id) },
          createIcon: (dataUrl) => {
            const icon = { dataUrl }
            createdIcons.push(dataUrl)
            return icon
          },
        }
      : undefined,
    log: { warn: () => {} },
  })
  return { tray, trays, menus, titles, createdIcons, calls }
}

describe('the tray', () => {
  test('the icon carries the tooltip and a menu with Open and Quit', () => {
    const app = harness()
    assert.equal(app.trays.length, 1)
    assert.equal(app.trays[0].tooltip, 'DS Bot')
    assert.deepEqual(app.menus[0].map(item => item.label ?? 'separator'), ['Open', 'separator', 'Quit'])
  })

  test('a click opens the window, and the menu opens and quits it', () => {
    const app = harness()
    app.trays[0].emit('click')
    assert.equal(app.calls.open, 1)
    app.menus[0][0].click()
    assert.equal(app.calls.open, 2)
    app.menus[0].at(-1).click()
    assert.equal(app.calls.quit, 1)
  })

  test('on macOS the menu of the icon is the way back, not a click', () => {
    const app = harness({ platform: 'darwin' })
    assert.equal(app.trays[0].listenerCount('click'), 0, 'the icon has no click of its own')
    app.menus[0][0].click()
    assert.equal(app.calls.open, 1)
  })

  test('the icon goes away once', () => {
    const app = harness()
    app.tray.dispose()
    app.tray.dispose()
    assert.equal(app.trays[0].destroyed, true)
  })

  test('identical setComputer updates do not rebuild the native menu', () => {
    const app = harness()
    assert.equal(app.menus.length, 1)
    app.tray.setComputer([])
    assert.equal(app.menus.length, 1, 'empty -> empty skips menu rebuild')
    app.tray.setComputer([{ label: 'River · Notes', botId: 'w1' }])
    assert.equal(app.menus.length, 2)
    app.tray.setComputer([{ label: 'River · Notes', botId: 'w1' }])
    assert.equal(app.menus.length, 2, 'identical entries skip menu rebuild')
    app.tray.setComputer([{ label: 'River · Safari', botId: 'w1' }])
    assert.equal(app.menus.length, 3, 'changed entries rebuild menu')
  })

  test('setBots renders macOS native sublabels, icons, localized copy, and Settings entry', () => {
    const app = harness({ platform: 'darwin', withBots: true, withSettings: true })
    const png = 'data:image/png;base64,iVBORw0KGgo='
    app.tray.setBots({
      bots: [
        { id: 'b1', name: 'Rate', role: 'Ops', state: 'waiting', icon: png },
        { id: 'b2', name: 'Lark', role: '', state: 'working', icon: png },
        { id: 'b3', name: 'Helm', role: 'Design', state: 'unread', icon: 'javascript:alert(1)' },
        { id: 'b4', name: 'Cicada', role: 'Business', state: 'idle' },
      ],
      labels: {
        recentBots: '最近的 Bot',
        waiting: '等你处理',
        working: '进行中',
        unread: '有未读',
        open: '打开 DS Bot',
        settings: '设置…',
        quit: '退出 DS Bot',
      },
    })
    const menu = app.menus.at(-1)
    assert.deepEqual(menu.map(item => item.label ?? 'separator'), [
      '最近的 Bot',
      'Rate · Ops',
      'Lark',
      'Helm · Design',
      'Cicada · Business',
      'separator',
      '打开 DS Bot',
      '设置…',
      'separator',
      '退出 DS Bot',
    ])
    assert.deepEqual(menu.slice(1, 5).map(item => item.sublabel), ['等你处理', '进行中', '有未读', undefined])
    assert.equal(menu[0].enabled, false)
    assert.deepEqual(menu[1].icon, { dataUrl: png })
    assert.deepEqual(menu[2].icon, { dataUrl: png })
    assert.equal(app.createdIcons.length, 1, 'identical icon data URL reuses cache')
    assert.equal(menu[3].icon, undefined, 'non-PNG data URLs are ignored')
    assert.equal(menu[7].accelerator, 'CommandOrControl+,')
    assert.equal(app.trays[0].tooltip, 'DS Bot · 1 等你处理, 1 进行中')

    menu[1].click()
    menu[7].click()
    assert.deepEqual(app.calls.openedBots, ['b1'])
    assert.equal(app.calls.settings, 1)

    const countBefore = app.menus.length
    app.tray.setBots({
      bots: [
        { id: 'b1', name: 'Rate', role: 'Ops', state: 'waiting', icon: png },
        { id: 'b2', name: 'Lark', role: '', state: 'working', icon: png },
        { id: 'b3', name: 'Helm', role: 'Design', state: 'unread', icon: 'javascript:alert(1)' },
        { id: 'b4', name: 'Cicada', role: 'Business', state: 'idle' },
      ],
      labels: {
        recentBots: '最近的 Bot',
        waiting: '等你处理',
        working: '进行中',
        unread: '有未读',
        open: '打开 DS Bot',
        settings: '设置…',
        quit: '退出 DS Bot',
      },
    })
    assert.equal(app.menus.length, countBefore, 'identical setBots payload skips menu rebuild')
  })

  test('setBots falls back to compact single-line labels on macOS < 14.4 and non-macOS platforms', () => {
    assert.equal(supportsTraySublabel('darwin', '25.2.0'), true)
    assert.equal(supportsTraySublabel('darwin', '23.4.0'), true)
    assert.equal(supportsTraySublabel('darwin', '23.3.0'), false)
    assert.equal(supportsTraySublabel('darwin', '22.6.0'), false)
    assert.equal(supportsTraySublabel('win32', '10.0.22631'), false)

    for (const cfg of [{ platform: 'win32' }, { platform: 'darwin', osRelease: '23.3.0' }]) {
      const app = harness({ ...cfg, withBots: true })
      app.tray.setBots({
        bots: [
          { id: 'b1', name: 'Rate', role: 'Ops', state: 'waiting' },
          { id: 'b2', name: 'Lark', role: '', state: 'working' },
          { id: 'b3', name: 'Helm', role: 'Design', state: 'unread' },
          { id: 'b4', name: 'Cicada', role: 'Business', state: 'idle' },
        ],
      })
      const menu = app.menus.at(-1)
      assert.deepEqual(menu.slice(1, 5).map(item => item.label), [
        '• Rate · Ops · Waiting for you',
        '• Lark · Working',
        '• Helm · Design',
        'Cicada · Business',
      ])
      assert.deepEqual(menu.slice(1, 5).map(item => item.sublabel), [undefined, undefined, undefined, undefined])
    }
  })

  test('setBadge updates macOS menu bar title and skips non-macOS platforms', () => {
    const mac = harness({ platform: 'darwin' })
    mac.tray.setBadge(5)
    mac.tray.setBadge(5)
    mac.tray.setBadge(120)
    mac.tray.setBadge(0)
    assert.deepEqual(mac.titles.map(entry => entry.value), ['5', '99+', ''])
    assert.deepEqual(mac.titles[0].options, { fontType: 'monospacedDigit' })

    const win = harness({ platform: 'win32' })
    win.tray.setBadge(5)
    assert.equal(win.titles.length, 0)
  })

  test('sanitizes Unicode bidi/zero-width control characters and slices emoji safely by code point', () => {
    const app = harness({ platform: 'darwin', withBots: true })
    const longEmoji = '🐳'.repeat(30)
    app.tray.setBots({
      bots: [
        { id: 'b1', name: 'Safe\u202eSpoof\u200bName', role: 'Ops\u2066Role', state: 'idle' },
        { id: 'b2', name: longEmoji, role: '', state: 'idle' },
      ],
    })
    const menu = app.menus.at(-1)
    assert.equal(menu[1].label, 'Safe Spoof Name · Ops Role')
    assert.equal([...menu[2].label].length, 24)
    assert.ok(menu[2].label.endsWith('…'))
    assert.equal(/\p{Cs}/u.test(menu[2].label), false, 'must not leave broken lone surrogates')
  })
})

test('the tray offers to reload the team view right after Open', () => {
  const { menus, calls } = harness({ withReload: true, withSettings: true })
  const menu = menus.at(-1)
  assert.deepEqual(menu.map(item => item.label ?? 'separator'), ['Open', 'Reload team view', 'Settings…', 'separator', 'Quit'])
  menu[1].click()
  assert.equal(calls.reload, 1)
  assert.equal(calls.open, 0)
})

test('the reload entry follows the team view\'s language, not only the system\'s', () => {
  const app = harness({ withReload: true, withBots: true })
  app.tray.setBots({ bots: [], labels: { reloadTeam: '重新载入团队界面' } })
  assert.ok(app.menus.at(-1).some(item => item.label === '重新载入团队界面'))
})
