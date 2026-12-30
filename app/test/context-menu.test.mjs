import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { attachContextMenu, buildContextMenuTemplate } from '../src/context-menu.mjs'

function fakeWebContents() {
  const calls = []
  const wc = new EventEmitter()
  wc.isDestroyed = () => false
  wc.showDefinitionForSelection = () => calls.push(['lookup'])
  wc.replaceMisspelling = word => calls.push(['replace', word])
  wc.copyImageAt = (x, y) => calls.push(['copyImage', x, y])
  wc.downloadURL = url => calls.push(['download', url])
  wc.inspectElement = (x, y) => calls.push(['inspect', x, y])
  wc.session = {
    addWordToSpellCheckerDictionary: word => calls.push(['addDict', word]),
  }
  return { wc, calls }
}

test('macOS selected text builds native Look Up, Copy, Select All, and Speech menu', () => {
  const { wc, calls } = fakeWebContents()
  const tpl = buildContextMenuTemplate(
    { selectionText: '  日系大眼高光  ', isEditable: false },
    { platform: 'darwin', lang: 'zh', webContents: wc },
  )
  assert.equal(tpl[0].label, '查询“日系大眼高光”')
  tpl[0].click()
  assert.deepEqual(calls, [['lookup']])
  assert.ok(tpl.some(item => item.role === 'copy'))
  assert.ok(tpl.some(item => item.role === 'selectAll'))
  const speech = tpl.find(item => item.label === '语音')
  assert.ok(speech)
  assert.deepEqual(speech.submenu.map(i => i.role), ['startSpeaking', 'stopSpeaking'])
})

test('Windows/Linux selected text omits macOS-only Look Up and Speech items', () => {
  const { wc } = fakeWebContents()
  const tpl = buildContextMenuTemplate(
    { selectionText: 'hello world', isEditable: false },
    { platform: 'win32', lang: 'en', webContents: wc },
  )
  assert.deepEqual(tpl.map(i => i.role), ['copy', 'selectAll'])
})

test('editable fields include spellcheck suggestions, full OS edit roles, and respect editFlags', () => {
  const { wc, calls } = fakeWebContents()
  const tpl = buildContextMenuTemplate(
    {
      isEditable: true,
      misspelledWord: 'teh',
      dictionarySuggestions: ['the', 'tea'],
      editFlags: { canUndo: true, canRedo: false, canCut: false, canCopy: true, canPaste: true, canDelete: false, canSelectAll: true },
    },
    { platform: 'darwin', lang: 'en', webContents: wc },
  )
  assert.equal(tpl[0].label, 'the')
  assert.equal(tpl[1].label, 'tea')
  assert.equal(tpl[2].label, 'Add to Dictionary')
  tpl[0].click()
  tpl[2].click()
  assert.deepEqual(calls, [['replace', 'the'], ['addDict', 'teh']])

  const byRole = new Map(tpl.filter(i => i.role).map(i => [i.role, i]))
  assert.equal(byRole.get('undo')?.enabled, true)
  assert.equal(byRole.get('redo')?.enabled, false)
  assert.equal(byRole.get('cut')?.enabled, false)
  assert.equal(byRole.get('copy')?.enabled, true)
  assert.equal(byRole.get('paste')?.enabled, true)
  assert.equal(byRole.get('pasteAndMatchStyle')?.enabled, true)
  assert.equal(byRole.get('delete')?.enabled, false)
  assert.equal(byRole.get('selectAll')?.enabled, true)
})

test('links and images expose safe open/copy/save actions and reject unsafe schemes', () => {
  const { wc, calls } = fakeWebContents()
  const copied = []
  const opened = []
  const safeTpl = buildContextMenuTemplate(
    { linkURL: 'https://example.com/docs', mediaType: 'image', srcURL: 'https://example.com/a.png', x: 12, y: 34 },
    {
      platform: 'win32',
      lang: 'en',
      webContents: wc,
      clipboard: { writeText: text => copied.push(text) },
      openExternal: url => opened.push(url),
    },
  )
  safeTpl.find(i => i.label === 'Open Link in Browser').click()
  safeTpl.find(i => i.label === 'Copy Link Address').click()
  safeTpl.find(i => i.label === 'Copy Image').click()
  safeTpl.find(i => i.label === 'Save Image As…').click()
  assert.deepEqual(opened, ['https://example.com/docs'])
  assert.deepEqual(copied, ['https://example.com/docs'])
  assert.deepEqual(calls, [['copyImage', 12, 34], ['download', 'https://example.com/a.png']])

  const unsafeTpl = buildContextMenuTemplate(
    { linkURL: 'javascript:alert(1)', mediaType: 'image', srcURL: 'file:///etc/passwd', x: 1, y: 2 },
    { platform: 'win32', lang: 'en', webContents: wc },
  )
  assert.deepEqual(unsafeTpl, [])

  const badSchemesTpl = buildContextMenuTemplate(
    { linkURL: 'http:not-a-host', mediaType: 'image', srcURL: 'data:text/html,<script>alert(1)</script>', x: 1, y: 2 },
    { platform: 'win32', lang: 'en', webContents: wc },
  )
  assert.deepEqual(badSchemesTpl, [])

  const safeDataImgTpl = buildContextMenuTemplate(
    { mediaType: 'image', srcURL: 'data:image/png;base64,AAAA', x: 5, y: 6 },
    { platform: 'win32', lang: 'en', webContents: wc },
  )
  assert.ok(safeDataImgTpl.some(i => i.label === 'Save Image As…'))
})

test('destroyed webContents guards clicks, rejected openExternal does not throw, and password fields omit Look Up / Speech / spellcheck', async () => {
  const { wc, calls } = fakeWebContents()
  let destroyed = false
  wc.isDestroyed = () => destroyed
  const tpl = buildContextMenuTemplate(
    {
      selectionText: 'secret',
      isEditable: true,
      misspelledWord: 'teh',
      dictionarySuggestions: ['the'],
      linkURL: 'mailto:user@example.com',
      mediaType: 'image',
      srcURL: 'https://example.com/pic.png',
      x: 10,
      y: 20,
    },
    {
      platform: 'darwin',
      lang: 'en',
      isPackaged: false,
      webContents: wc,
      openExternal: () => Promise.reject(new Error('no mail client')),
    },
  )
  // Destroy webContents after menu opens, before user clicks an item.
  destroyed = true
  for (const item of tpl) {
    if (typeof item.click === 'function') item.click()
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [], 'destroyed webContents callbacks must no-op cleanly')

  const pwTpl = buildContextMenuTemplate(
    {
      selectionText: 'my-pass',
      isEditable: true,
      inputFieldType: 'password',
      misspelledWord: 'mypass',
      dictionarySuggestions: ['my pass'],
      editFlags: { canCut: true, canCopy: true, canPaste: true },
    },
    { platform: 'darwin', lang: 'en', webContents: wc },
  )
  assert.equal(pwTpl.some(i => i.label?.includes('Look Up')), false)
  assert.equal(pwTpl.some(i => i.label === 'Speech'), false)
  assert.equal(pwTpl.some(i => i.label === 'Add to Dictionary'), false)
  assert.equal(pwTpl.find(i => i.role === 'cut')?.enabled, false)
  assert.equal(pwTpl.find(i => i.role === 'copy')?.enabled, false)
  assert.equal(pwTpl.find(i => i.role === 'paste')?.enabled, true)
})

test('attachContextMenu pops native Electron Menu only when template is non-empty and adds Inspect when unpackaged', () => {
  const { wc, calls } = fakeWebContents()
  const win = { webContents: wc, isDestroyed: () => false }
  const popped = []
  const Menu = {
    buildFromTemplate: template => ({
      popup: opts => popped.push({ template, opts }),
    }),
  }
  const detach = attachContextMenu(win, { Menu, platform: 'darwin', getLang: () => 'en', isPackaged: false })

  wc.emit('context-menu', {}, { isEditable: false, selectionText: '' })
  assert.equal(popped.length, 0, 'empty non-editable click pops nothing')

  wc.emit('context-menu', {}, { isEditable: false, selectionText: 'selected', x: 40, y: 50 })
  assert.equal(popped.length, 1)
  assert.equal(popped[0].opts.window, win)
  const inspect = popped[0].template.find(i => i.label === 'Inspect Element')
  assert.ok(inspect)
  inspect.click()
  assert.deepEqual(calls, [['inspect', 40, 50]])

  detach()
  wc.emit('context-menu', {}, { isEditable: false, selectionText: 'again' })
  assert.equal(popped.length, 1, 'detached listener no longer pops')
})

const EDIT_AND_SPEECH_ROLES = [
  'undo',
  'redo',
  'cut',
  'copy',
  'paste',
  'pasteAndMatchStyle',
  'delete',
  'selectAll',
  'startSpeaking',
  'stopSpeaking',
]

function collectRoleItems(template) {
  const map = new Map()
  for (const item of template) {
    if (item.role) map.set(item.role, item)
    if (Array.isArray(item.submenu)) {
      for (const sub of item.submenu) {
        if (sub.role) map.set(sub.role, sub)
      }
    }
  }
  return map
}

test('darwin + de editable context menu sets explicit German labels on all edit and speech roles (#1626)', () => {
  const { wc } = fakeWebContents()
  const tpl = buildContextMenuTemplate(
    { isEditable: true, selectionText: 'Hallo', editFlags: { canUndo: true, canRedo: false, canCut: true, canCopy: true, canPaste: true, canDelete: true, canSelectAll: true } },
    { platform: 'darwin', lang: 'de', webContents: wc },
  )
  const byRole = collectRoleItems(tpl)
  const expected = {
    undo: 'Widerrufen',
    redo: 'Wiederholen',
    cut: 'Ausschneiden',
    copy: 'Kopieren',
    paste: 'Einsetzen',
    pasteAndMatchStyle: 'Einsetzen und Stil anpassen',
    delete: 'Löschen',
    selectAll: 'Alles auswählen',
    startSpeaking: 'Sprachausgabe starten',
    stopSpeaking: 'Sprachausgabe stoppen',
  }
  for (const role of EDIT_AND_SPEECH_ROLES) {
    const item = byRole.get(role)
    assert.ok(item, `missing role ${role}`)
    assert.equal(item.role, role)
    assert.equal(item.label, expected[role], `role ${role} should use macOS German label`)
  }
  assert.equal(byRole.get('redo').enabled, false)
  assert.equal(byRole.get('undo').enabled, true)
  assert.ok(tpl.some(item => item.label === 'Sprachausgabe' && Array.isArray(item.submenu)))
})

test('all 8 locales localize every edit and speech role without falling back to English (#1626)', () => {
  const { wc } = fakeWebContents()
  const locales = ['en', 'zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']
  const enTpl = buildContextMenuTemplate(
    { isEditable: true, selectionText: 'hello' },
    { platform: 'darwin', lang: 'en', webContents: wc },
  )
  const enByRole = collectRoleItems(enTpl)
  for (const role of EDIT_AND_SPEECH_ROLES) {
    const item = enByRole.get(role)
    assert.ok(item, `en missing role ${role}`)
    assert.equal(typeof item.label, 'string')
    assert.ok(item.label.trim().length > 0, `en role ${role} label must be non-empty`)
  }

  for (const lang of locales.slice(1)) {
    const tpl = buildContextMenuTemplate(
      { isEditable: true, selectionText: 'hello' },
      { platform: 'darwin', lang, webContents: wc },
    )
    const byRole = collectRoleItems(tpl)
    for (const role of EDIT_AND_SPEECH_ROLES) {
      const item = byRole.get(role)
      assert.ok(item, `${lang} missing role ${role}`)
      assert.equal(item.role, role)
      assert.equal(typeof item.label, 'string', `${lang} role ${role} must have explicit string label`)
      assert.ok(item.label.trim().length > 0, `${lang} role ${role} label must be non-empty`)
      assert.notEqual(item.label, enByRole.get(role).label, `${lang} role ${role} must not fall back to English`)
    }
    const winTpl = buildContextMenuTemplate(
      { isEditable: true, selectionText: 'hello' },
      { platform: 'win32', lang, webContents: wc },
    )
    const winByRole = collectRoleItems(winTpl)
    for (const role of ['undo', 'redo', 'cut', 'copy', 'paste', 'delete', 'selectAll']) {
      assert.equal(winByRole.get(role)?.label, byRole.get(role)?.label)
      assert.equal(winByRole.get(role)?.role, role)
    }
    assert.equal(winByRole.has('pasteAndMatchStyle'), false)
    assert.equal(winByRole.has('startSpeaking'), false)
    assert.equal(winByRole.has('stopSpeaking'), false)
  }
})

test('non-editable selection keeps roles and localizes copy, selectAll, and macOS speech submenu (#1626)', () => {
  const { wc } = fakeWebContents()
  const deTpl = buildContextMenuTemplate(
    { isEditable: false, selectionText: 'Hallo Welt' },
    { platform: 'darwin', lang: 'de', webContents: wc },
  )
  const deByRole = collectRoleItems(deTpl)
  assert.equal(deByRole.get('copy')?.label, 'Kopieren')
  assert.equal(deByRole.get('copy')?.role, 'copy')
  assert.equal(deByRole.get('selectAll')?.label, 'Alles auswählen')
  assert.equal(deByRole.get('selectAll')?.role, 'selectAll')
  assert.equal(deByRole.get('startSpeaking')?.label, 'Sprachausgabe starten')
  assert.equal(deByRole.get('startSpeaking')?.role, 'startSpeaking')
  assert.equal(deByRole.get('stopSpeaking')?.label, 'Sprachausgabe stoppen')
  assert.equal(deByRole.get('stopSpeaking')?.role, 'stopSpeaking')

  const zhWinTpl = buildContextMenuTemplate(
    { isEditable: false, selectionText: '你好' },
    { platform: 'win32', lang: 'zh', webContents: wc },
  )
  const zhWinByRole = collectRoleItems(zhWinTpl)
  assert.equal(zhWinByRole.get('copy')?.label, '复制')
  assert.equal(zhWinByRole.get('copy')?.role, 'copy')
  assert.equal(zhWinByRole.get('selectAll')?.label, '全选')
  assert.equal(zhWinByRole.get('selectAll')?.role, 'selectAll')
  assert.equal(zhWinByRole.has('startSpeaking'), false)
})
