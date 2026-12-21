import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { applyShortInputSpellcheck, installShortInputSpellcheck } from '../ui/src/desktop-native.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const appCss = readFileSync(join(ROOT, 'ui', 'src', 'app.css'), 'utf8')
const mainJs = readFileSync(join(ROOT, 'ui', 'src', 'main.js'), 'utf8')

function fakeInput({ tagName = 'INPUT', type = 'text', explicitSpellcheck = null } = {}) {
  const attrs = new Map()
  if (explicitSpellcheck !== null) attrs.set('spellcheck', explicitSpellcheck)
  return {
    tagName,
    type,
    spellcheck: explicitSpellcheck === null ? true : explicitSpellcheck !== 'false',
    hasAttribute(name) {
      return attrs.has(String(name).toLowerCase())
    },
  }
}

test('applyShortInputSpellcheck disables spellcheck only on untagged single-line text inputs', () => {
  for (const type of ['text', 'search', 'url', 'email', '']) {
    const el = fakeInput({ type })
    assert.equal(applyShortInputSpellcheck(el), true, `expected type "${type}" to be disabled`)
    assert.equal(el.spellcheck, false)
  }

  const explicitTrue = fakeInput({ type: 'text', explicitSpellcheck: 'true' })
  assert.equal(applyShortInputSpellcheck(explicitTrue), false)
  assert.equal(explicitTrue.spellcheck, true)

  const textarea = fakeInput({ tagName: 'TEXTAREA', type: 'textarea' })
  assert.equal(applyShortInputSpellcheck(textarea), false)
  assert.equal(textarea.spellcheck, true)

  const password = fakeInput({ type: 'password' })
  assert.equal(applyShortInputSpellcheck(password), false)
  assert.equal(password.spellcheck, true)
})

test('installShortInputSpellcheck attaches and removes a capture focusin listener', () => {
  let handler = null
  let removed = false
  const doc = {
    addEventListener(type, fn, capture) {
      assert.equal(type, 'focusin')
      assert.equal(capture, true)
      handler = fn
    },
    removeEventListener(type, fn, capture) {
      assert.equal(type, 'focusin')
      assert.equal(fn, handler)
      assert.equal(capture, true)
      removed = true
    },
  }
  const dispose = installShortInputSpellcheck(doc)
  const input = fakeInput({ type: 'search' })
  handler({ target: input })
  assert.equal(input.spellcheck, false)
  const composer = fakeInput({ tagName: 'TEXTAREA', type: 'textarea' })
  handler({ target: composer })
  assert.equal(composer.spellcheck, true)
  const shadowInput = fakeInput({ type: 'text' })
  const shadowHost = fakeInput({ tagName: 'DIV', type: '' })
  handler({ target: shadowHost, composedPath: () => [shadowInput, shadowHost] })
  assert.equal(shadowInput.spellcheck, false)
  dispose()
  assert.equal(removed, true)
})

function findRuleDeclarations(css, requiredSelector) {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = []
  const ruleRe = /([^{}]+)\{([^{}]+)\}/g
  for (const match of withoutComments.matchAll(ruleRe)) {
    const selectors = match[1].split(',').map(s => s.trim()).filter(Boolean)
    const decls = match[2].split(';').map(d => d.trim().replace(/\s*:\s*/, ':')).filter(Boolean)
    if (selectors.includes(requiredSelector)) rules.push({ selectors, decls })
  }
  return rules
}

test('app.css sets native desktop selection, drag, and overscroll defaults without blocking content', () => {
  assert.match(appCss, /html,body,#root\{[^}]*overscroll-behavior:none/)
  assert.match(appCss, /body\{[^}]*-webkit-user-select:none;user-select:none/)
  assert.match(appCss, /img:not\(\[draggable="true"\]\),a:not\(\[draggable="true"\]\)\{-webkit-user-drag:none\}/)

  const selectableRules = findRuleDeclarations(appCss, '[data-text-interaction-source]')
    .filter(r => r.decls.includes('-webkit-user-select:text') && r.decls.includes('user-select:text'))
  assert.equal(selectableRules.length, 1, 'expected exactly one canonical selectable allowlist rule')
  const allowlist = new Set(selectableRules[0].selectors)
  for (const selector of [
    'input',
    'textarea',
    '[contenteditable="true"]',
    '[contenteditable="plaintext-only"]',
    '[contenteditable=""]',
    '[data-text-interaction-source]',
    '[role="alert"]',
    '.bt-bubble',
    '.bt-ububble',
    ':not(.bt-q-fold)>.bt-q-text',
    '.bt-q-error',
    '.bt-q-summary',
    '.bt-q-expand',
    '.bt-q-kv-val',
    '.bt-card-error-min',
    '.dv-view-body',
    '.dsb-dsh-user-bubble',
    '.dsb-dsh-asst-body',
    '.dsb-dsh-plugin-surface',
    '.md_markdown',
    '.dsb-tool-body',
    '.dsb-composer-error',
    '.dsb-failed-meta',
    '.dsb-composer-notice-text',
    '.dsb-plan-card-note',
    '.dsb-risk-body',
    '.dsb-risk-error',
    '.dsb-term-cwd',
    '.dsb-rp-error',
    '.dsb-pv-path',
    '.dsb-pv-body',
    '.dsb-chg-banner',
    '.dsb-chg-summary',
    '.dsb-chg-body',
  ]) {
    assert.ok(allowlist.has(selector), `expected ${selector} in canonical user-select:text rule`)
  }
  assert.equal(allowlist.has('.xterm'), false, '.xterm must stay governed by xterm.css user-select:none')

  const quoteNoteRules = findRuleDeclarations(appCss, '.dsb-quote-note')
    .filter(r => r.decls.includes('-webkit-user-select:text') && r.decls.includes('user-select:text'))
  assert.equal(quoteNoteRules.length, 1, 'expected .dsb-quote-note to restore user-select:text')

  assert.match(appCss, /button,summary,\[role="tab"\],\[role="switch"\],\[role="menuitem"\],\.bt-q-fold,\.bt-q-fold \.bt-q-text\{-webkit-user-select:none;user-select:none\}/)
  assert.match(mainJs, /installShortInputSpellcheck\(document\)/)
})
