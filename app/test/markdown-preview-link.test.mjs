// A clicked local-preview link in chat must open the Bot's own right-hand browser
// panel (and switch to it), while every other http(s) link keeps going to the
// system browser and dangerous/credentialed addresses never take the panel path.
// Drives the real MarkdownText (real react-markdown + mini-dom) and asserts on the
// rendered anchors and what a click does. Broken-by-hand: dropping the
// onOpenPreview wiring in elements()/InlineCode must turn these red.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installMiniDom } from './mini-dom.mjs'

installMiniDom()

const appDir = fileURLToPath(new URL('..', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'md-preview-link-'))
const entryCode = `
  export { createElement } from 'react'
  export { createRoot } from 'react-dom/client'
  export { flushSync } from 'react-dom'
  export { MarkdownText } from './ui/src/primitives.js'
`
const { outputFiles } = await build({
  stdin: { contents: entryCode, resolveDir: appDir, loader: 'js' },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  nodePaths: [join(appDir, 'node_modules')],
  plugins: [{
    name: 'dedupe-react',
    setup(bundler) {
      bundler.onResolve({ filter: /^react(?:-dom)?(?:\/|$)/ }, (args) => {
        if (args.pluginData?.deduped) return undefined
        return bundler.resolve(args.path, { kind: args.kind, resolveDir: appDir, pluginData: { deduped: true } })
      })
    },
  }],
})
const bundlePath = join(dir, 'bundle.mjs')
writeFileSync(bundlePath, outputFiles[0].text)
const { createElement: h, createRoot, flushSync, MarkdownText } = await import(pathToFileURL(bundlePath).href)

const labels = { code: { copyLabel: 'Copy', copiedLabel: 'Copied' } }

function mounted() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  return {
    container,
    render(element) { flushSync(() => root.render(element)) },
    unmount() { root.unmount(); container.remove() },
  }
}

function click(el) {
  let prevented = false
  const event = {
    type: 'click',
    preventDefault() { prevented = true },
    stopPropagation() {},
    target: el,
    currentTarget: el,
    bubbles: true,
    composedPath: () => [el],
  }
  el.dispatchEvent?.(event)
  // mini-dom may not route through React's synthetic system; fall back to handlers.
  if (!prevented && typeof el.props?.onClick === 'function') el.props.onClick(event)
  return prevented
}

const DOC = [
  'Preview is ready:',
  '',
  '- [local demo](http://localhost:5173/demo?x=1)',
  '- `http://127.0.0.1:8080/app`',
  '- [public site](https://example.com/page)',
  '- [credentialed](http://user:pass@localhost:5173/admin)',
].join('\n')

test('local preview links open the built-in panel; public links stay external', () => {
  const opened = []
  const view = mounted()
  view.render(h(MarkdownText, {
    text: DOC,
    labels,
    onOpenPreview: url => opened.push(url),
  }))
  const anchors = [...view.container.querySelectorAll('a')]
  assert.ok(anchors.length >= 3, `expected rendered anchors, got ${anchors.length}: ${view.container.innerHTML}`)

  const local = anchors.find(a => (a.getAttribute('href') ?? a.href ?? '') === 'http://localhost:5173/demo?x=1')
  assert.ok(local, 'local preview markdown link renders')
  const localPrevented = click(local)
  assert.deepEqual(opened, ['http://localhost:5173/demo?x=1'])
  assert.equal(localPrevented, true, 'panel path must preventDefault so the system browser never opens')
  assert.equal(local.getAttribute('target'), null, 'panel path carries no _blank target')

  const code = anchors.find(a => (a.className ?? '').includes('dsb-code-url') && (a.getAttribute('href') ?? a.href ?? '') === 'http://127.0.0.1:8080/app')
  assert.ok(code, 'inline-code loopback URL renders as a code link')
  click(code)
  assert.deepEqual(opened, ['http://localhost:5173/demo?x=1', 'http://127.0.0.1:8080/app'])

  const pub = anchors.find(a => (a.getAttribute('href') ?? a.href ?? '') === 'https://example.com/page')
  assert.ok(pub, 'public link renders')
  const pubPrevented = click(pub)
  assert.equal(pubPrevented, false, 'public link keeps default (system browser) behavior')
  assert.equal(pub.getAttribute('target'), '_blank')
  assert.equal(opened.length, 2, 'public link must not open the panel')

  const cred = anchors.find(a => String(a.getAttribute('href') ?? a.href ?? '').includes('localhost:5173/admin'))
  if (cred) {
    click(cred)
    assert.equal(opened.length, 2, 'credentialed local URL must not take the panel path')
  }
  view.unmount()
})

test('without onOpenPreview every link keeps the system-browser behavior', () => {
  const view = mounted()
  view.render(h(MarkdownText, { text: DOC, labels }))
  const anchors = [...view.container.querySelectorAll('a')]
  const local = anchors.find(a => (a.getAttribute('href') ?? a.href ?? '') === 'http://localhost:5173/demo?x=1')
  assert.ok(local)
  assert.equal(local.getAttribute('target'), '_blank')
  assert.equal(click(local), false)
  view.unmount()
})
