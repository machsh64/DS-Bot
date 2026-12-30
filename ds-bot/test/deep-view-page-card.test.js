import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { toTraditional } from '../src/client/locales/zh-tw.js'
import { serializeHostThemeDeclarations } from '../src/deep-view/react/canvas/theme-bridge.js'
import { uiEn } from '../src/deep-view/copy.js'

// The copy helper reaches the JSX engine, so it is bundled the way the client is.
const { outputFiles } = await build({
  stdin: { contents: "export { engineT, viewT } from './src/client/deep-view-copy.js'; export { english } from './src/deep-view/react.js'; export { installLocale, registerLocalePack } from './src/client/i18n.js'", resolveDir: fileURLToPath(new URL('..', import.meta.url)) },
  bundle: true, write: false, format: 'cjs', platform: 'browser', jsx: 'automatic', logLevel: 'silent',
  external: ['react', 'react-dom', 'react/jsx-runtime', '@deepseek-ai/*'],
})
const load = createRequire(import.meta.url)
const copy = { exports: {} }
new Function('require', 'module', 'exports', outputFiles[0].text)(id => (id.startsWith('@deepseek-ai/') ? {} : load(id)), copy, copy.exports)
const { engineT, english, installLocale, registerLocalePack, viewT } = copy.exports

const page = (vars) => {
  const style = { getPropertyValue: name => vars[name] ?? '' }
  const node = { hasAttribute: () => false, getAttribute: () => null, classList: { contains: () => false } }
  return { documentElement: node, body: node, defaultView: { getComputedStyle: () => style } }
}

test('a page in a card gets the colours under the names it was written with', () => {
  const declared = serializeHostThemeDeclarations(page({ '--bt-hover': 'rgba(0,0,0,.05)', '--bt-ink': '#111' })).split(';')
  for (const line of ['--bt-hover:rgba(0,0,0,.05)', '--view-hover:rgba(0,0,0,.05)', '--bt-ink:#111', '--view-ink:#111']) {
    assert.ok(declared.includes(line), line)
  }
  assert.ok(!declared.some(line => line.startsWith('--bt-accent:')), 'a colour the host does not set is left out')
})

test('a value that could leave its declaration never reaches the page', () => {
  const declared = serializeHostThemeDeclarations(page({ '--bt-ink': 'red;}body{display:none' }))
  assert.doesNotMatch(declared, /display/)
})

test('a card reads the wording of the engine, never its keys', () => {
  for (const key of ['canvasFrame', 'canvasLoading', 'canvasErrors']) assert.notEqual(viewT(key), key)
  assert.equal(viewT('canvasFrame'), uiEn.canvasFrame)
})

test('wording only the engine has follows the script the reader chose', () => {
  registerLocalePack('zh-TW', { dict: {}, toTraditional })
  let active = 'zh-TW'
  const off = installLocale({ register: () => () => {}, bind: () => english, getLocale: () => ({ active, locales: [] }) })
  try {
    assert.equal(engineT('options'), '選項')
    assert.equal(engineT('selectedValues', { n: 2, values: '选项' }), '已選擇 2 項：选项', 'what the card holds is left as written')
    active = 'zh'
    assert.equal(engineT('options'), '选项')
    active = 'fr'
    assert.equal(engineT('options'), uiEn.options)
    // Without a language from the host, the page's own decides.
    active = ''
    globalThis.document = { documentElement: { lang: 'zh-CN' } }
    assert.equal(engineT('options'), '选项')
    globalThis.document = { documentElement: { lang: 'zh-Hant' } }
    assert.equal(engineT('options'), '選項')
  } finally {
    delete globalThis.document
    off()
  }
})
