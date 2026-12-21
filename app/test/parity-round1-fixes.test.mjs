import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { HTML_INTERACTIVE_CSP, prepareInteractiveHtmlPreview } from '../ui/src/html-preview.js'
import { consumeActiveWorkspaceDrag, matchesWorkspaceDragDrop, peekActiveWorkspaceDrag, setActiveWorkspaceDrag } from '../ui/src/workspace-drag.js'

// Lightweight DOM stub verifying sanitizeInteractiveDocument's exact DOM operations
// (no external DOM library required in app/node_modules).
function createMockDomParser(factory) {
  return class MockDOMParser {
    parseFromString(html) {
      return factory(html)
    }
  }
}

function makeEl(tag, attrs = {}, children = []) {
  const el = {
    tagName: tag.toUpperCase(),
    attrs: new Map(Object.entries(attrs).map(([k, v]) => [k.toLowerCase(), v])),
    children: [],
    parentNode: null,
    get firstChild() { return this.children[0] ?? null },
    getAttribute(name) { return this.attrs.has(name.toLowerCase()) ? this.attrs.get(name.toLowerCase()) : null },
    setAttribute(name, value) { this.attrs.set(name.toLowerCase(), String(value)) },
    insertBefore(child, ref) {
      if (child.parentNode) child.remove()
      child.parentNode = this
      const idx = ref ? this.children.indexOf(ref) : -1
      if (idx >= 0) this.children.splice(idx, 0, child)
      else this.children.push(child)
      return child
    },
    remove() {
      if (!this.parentNode) return
      const idx = this.parentNode.children.indexOf(this)
      if (idx >= 0) this.parentNode.children.splice(idx, 1)
      this.parentNode = null
    },
    get outerHTML() {
      const a = [...this.attrs.entries()].map(([k, v]) => ` ${k}="${v.replace(/"/g, '&quot;')}"`).join('')
      const inner = this.children.map(c => (typeof c === 'string' ? c : c.outerHTML)).join('')
      return `<${tag.toLowerCase()}${a}>${inner}</${tag.toLowerCase()}>`
    },
  }
  for (const child of children) {
    if (typeof child === 'object' && child) el.insertBefore(child, null)
  }
  return el
}

test('prepareInteractiveHtmlPreview fails closed (null) when DOMParser is unavailable', () => {
  const prev = globalThis.DOMParser
  delete globalThis.DOMParser
  try {
    assert.equal(prepareInteractiveHtmlPreview('<html><body><p>x</p></body></html>'), null)
  } finally {
    globalThis.DOMParser = prev
  }
})

test('prepareInteractiveHtmlPreview uses DOMParser, removes base/CSP/refresh metas and leading nodes, and prepends HTML_INTERACTIVE_CSP', () => {
  const prev = globalThis.DOMParser
  let passes = 0
  globalThis.DOMParser = createMockDomParser((html) => {
    passes += 1
    // First pass has hostile elements + leading comment node before <head>; second pass is fixed-point
    const base = makeEl('base', { href: 'https://evil.example/' })
    const refresh = makeEl('meta', { 'http-equiv': 'Refresh', content: '0;url=https://evil.example' })
    const badCsp = makeEl('meta', { 'http-equiv': 'Content-Security-Policy', content: 'default-src *' })
    const charset = makeEl('meta', { charset: 'utf-8' })
    const head = makeEl('head', {}, passes === 1 ? [base, refresh, badCsp, charset] : [charset])
    const body = makeEl('body', {}, [makeEl('script', {})])
    const strayComment = makeEl('comment-stub')
    const root = makeEl('html', {}, passes === 1 ? [strayComment, head, body] : [head, body])
    const doc = {
      documentElement: root,
      head,
      createElement: tag => makeEl(tag),
      querySelectorAll(sel) {
        const wanted = new Set(sel.split(',').map(s => s.trim().toUpperCase()))
        const out = []
        const walk = (n) => {
          if (wanted.has(n.tagName)) out.push(n)
          for (const c of n.children) if (typeof c === 'object' && c) walk(c)
        }
        walk(root)
        return out
      },
    }
    void html
    return doc
  })
  try {
    const res = prepareInteractiveHtmlPreview('<!-- <head> --><base href="https://evil.example/">')
    assert.ok(res && typeof res.html === 'string')
    assert.equal(res.blocked, false)
    assert.doesNotMatch(res.html, /<base/i)
    assert.doesNotMatch(res.html, /refresh/i)
    assert.doesNotMatch(res.html, /comment-stub/i)
    assert.ok(res.html.startsWith('<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="' + HTML_INTERACTIVE_CSP.replace(/"/g, '&quot;') + '">'))
    assert.match(res.html, /<meta charset="utf-8">/i)
    assert.match(res.html, /<script><\/script>/i)
  } finally {
    globalThis.DOMParser = prev
  }
})

test('workspace-drag tracks and consumes in-window drag payloads and rejects unrelated external OS drops', () => {
  setActiveWorkspaceDrag({ sessionId: 's1', path: 'docs/README.md', root: '/repo', kind: 'file' })
  assert.deepEqual(peekActiveWorkspaceDrag()?.path, 'docs/README.md')
  const consumed = consumeActiveWorkspaceDrag()
  assert.equal(consumed?.path, 'docs/README.md')
  assert.equal(consumed?.kind, 'file')
  assert.equal(peekActiveWorkspaceDrag(), null)
  // Matching native Electron drop (same basename) substitutes workspace mention
  assert.equal(matchesWorkspaceDragDrop(consumed, [{ name: 'README.md' }], 0), true)
  // Unrelated external OS file drop after native drag ended outside Electron must NOT be hijacked
  assert.equal(matchesWorkspaceDragDrop(consumed, [{ name: 'photo.png' }], 0), false)
  assert.equal(matchesWorkspaceDragDrop(consumed, [{ name: 'README.md' }, { name: 'extra.txt' }], 0), false)
  assert.equal(matchesWorkspaceDragDrop(consumed, [], 0), false)
})

test('FilePreview never opens local HTML via same-origin text/html blob URL', () => {
  const src = readFileSync(fileURLToPath(new URL('../ui/src/file-preview.js', import.meta.url)), 'utf8')
  assert.doesNotMatch(src, /new Blob\(\[file\.text\],\s*\{\s*type:\s*['"]text\/html/i)
})

test('lazy-client wrappers forward ImageContextMenu menu/src and ApprovalTail subagentSessionId', () => {
  const imgLazy = readFileSync(fileURLToPath(new URL('../ui/src/lazy-client/image-lightbox-lazy.js', import.meta.url)), 'utf8')
  assert.match(imgLazy, /if \(!props\?\.menu \|\| !props\?\.src\) return null/)
  const appLazy = readFileSync(fileURLToPath(new URL('../ui/src/lazy-client/approval-tail-lazy.js', import.meta.url)), 'utf8')
  assert.match(appLazy, /subagentSessionId/)
})
