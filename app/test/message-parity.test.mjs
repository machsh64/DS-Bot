import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { remarkCjkAutolink } from '../ui/src/cjk-autolink.js'
import { DICTIONARY, installLocale, loadAllLocales, t } from '../../ds-bot/src/client/i18n.js'
import { installMiniDom } from './mini-dom.mjs'

const entryCode = `
  export {
    MarkdownText,
    markdownUrlTransform,
    projectUserText,
    FileTypeIcon,
    JsonBlock,
  } from './ui/src/primitives.js'
  export { ensureLanguage, isLanguageLoaded, highlightSync } from './ui/src/code-highlight.js'
  export { ensureKatex, normalizeMathDelimiters, escapeCurrencyDollars, serializeMathCopySelection } from './ui/src/math-render.js'
  export { fromMarkdown as dshFromMarkdown } from 'mdast-util-from-markdown'
  export { gfmFromMarkdown as dshGfmFromMarkdown } from 'mdast-util-gfm'
  export { mathFromMarkdown as dshMathFromMarkdown } from 'mdast-util-math'
  export { gfm as dshGfm } from 'micromark-extension-gfm'
  export { math as dshMath } from 'micromark-extension-math'
  export { cjkFriendlyStrong as dshCjkFriendlyStrong } from '@deepseek-ai/dsh-client-ui-primitives/src/client/markdown/cjkFriendlyStrong.ts'
  export { parseFileTarget, parseLocalFileHref, isInlineCodeFilePath, extractUserFileRefs, extractProseFileRefs, matchFileMention } from './ui/src/file-references.js'
  export { UserMessageText, tokenizeUserText, copyableUserText } from './ui/src/user-text.js'
  export { SessionTranscript } from './ui/src/session-chat.js'
  export { adaptRoomItem } from './ui/src/chat-transcript.js'
  export { buildSessionRows } from './ui/src/session-transcript.js'
  export { feedbackErrorMessage } from './ui/src/classic-feedback.js'
  export { FilePreview } from './ui/src/file-preview.js'
  export { resolveMarkdownImagePath } from './ui/src/markdown-image.js'
  export { WorkspacePaneBody, normalizeRevealPath } from './ui/src/right-panel.js'
  export { createTeam } from './ui/src/team.js'
  export { ChatRows } from '../ds-bot/src/client/cells.js'
  export { BtwCardView } from '../ds-bot/src/client/btw.js'
  export { SideChatView } from '../ds-bot/src/client/side-chat.js'
  export { hasEscapeLayer } from '../ds-bot/src/client/overlay-hooks.js'
  export { QueueDock } from '../ds-bot/src/client/queue-dock.js'
`

const { outputFiles } = await build({
  stdin: {
    contents: entryCode,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
  external: ['react', 'react-dom', 'react-dom/client'],
  plugins: [{
    name: 'parity-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^@xterm\/(xterm|addon-fit)$/ }, args => ({ path: args.path, namespace: 'stub' }))
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({
        path: fileURLToPath(new URL('../ui/src/primitives.js', import.meta.url)),
      }))
      bundler.onResolve({ filter: /ds-bot\/src\/client\/api\.js$|^\.\/api\.js$/ }, (args) => {
        if (args.path === './api.js' && !args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: 'api.js', namespace: 'stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
        if (args.path === 'api.js') return { contents: 'export const call = (...args) => globalThis.__testCall(...args)\nexport const callKeepalive = () => {}\n', loader: 'js' }
        return { contents: 'export class Terminal {}\nexport class FitAddon {}\n', loader: 'js' }
      })
    },
  }],
})

const React = await import('react')
const ReactJsxRuntime = await import('react/jsx-runtime')
const ReactDOM = await import('react-dom')
const ReactDOMClient = await import('react-dom/client')

const { document, window } = installMiniDom()
const { Element, HTMLElement, Node, Event } = window
const windowListeners = new Map()
window.addEventListener = (type, fn) => {
  let set = windowListeners.get(type)
  if (!set) { set = new Set(); windowListeners.set(type, set) }
  set.add(fn)
}
window.removeEventListener = (type, fn) => {
  windowListeners.get(type)?.delete(fn)
}
window.dispatchEvent = (ev) => {
  for (const fn of [...(windowListeners.get(ev.type) ?? [])]) fn(ev)
  return !ev.defaultPrevented
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const copied = []
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    language: 'en',
    platform: 'MacIntel',
    clipboard: { writeText: async (value) => { copied.push(value) } },
  },
})

const mod = { exports: {} }
const sandbox = {
  ...globalThis,
  module: mod,
  exports: mod.exports,
  __testCall: async () => ({}),
  navigator: globalThis.navigator,
  window,
  document,
  Element,
  HTMLElement,
  Node,
  Event,
  TextEncoder,
  AbortController,
  URL,
  Blob,
  setTimeout,
  clearTimeout,
  requestAnimationFrame: fn => setTimeout(() => fn(Date.now()), 0),
  cancelAnimationFrame: id => clearTimeout(id),
  require: (name) => {
    if (name === 'react') return React
    if (name === 'react/jsx-runtime') return ReactJsxRuntime
    if (name === 'react-dom') return ReactDOM
    if (name === 'react-dom/client') return ReactDOMClient
    throw new Error(`unexpected require ${name}`)
  },
}
runInNewContext(outputFiles[0].text, sandbox)

const {
  MarkdownText,
  markdownUrlTransform,
  projectUserText,
  FileTypeIcon,
  JsonBlock,
  ensureLanguage,
  ensureKatex,
  normalizeMathDelimiters,
  escapeCurrencyDollars,
  serializeMathCopySelection,
  dshFromMarkdown,
  dshGfmFromMarkdown,
  dshMathFromMarkdown,
  dshGfm,
  dshMath,
  dshCjkFriendlyStrong,
  parseFileTarget,
  parseLocalFileHref,
  isInlineCodeFilePath,
  extractUserFileRefs,
  extractProseFileRefs,
  matchFileMention,
  UserMessageText,
  copyableUserText,
  SessionTranscript,
  adaptRoomItem,
  buildSessionRows,
  feedbackErrorMessage,
  FilePreview,
  resolveMarkdownImagePath,
  WorkspacePaneBody,
  normalizeRevealPath,
  ChatRows,
  BtwCardView,
  SideChatView,
  hasEscapeLayer,
  QueueDock,
} = mod.exports

const flush = async (ms = 20) => {
  await React.act(async () => {
    await new Promise(resolve => setTimeout(resolve, ms))
  })
}

function mountDom(element) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  React.act(() => { root.render(element) })
  return {
    host,
    update(next) { React.act(() => { root.render(next) }) },
    unmount() { React.act(() => { root.unmount() }); host.remove() },
  }
}

const join = (...parts) => parts.join('')
const plain = v => JSON.parse(JSON.stringify(v))
const findBtn = (root, pred) => Array.from(root.querySelectorAll('button')).find(pred)
const reactProps = (el) => {
  const key = Object.keys(el).find(k => k.startsWith('__reactProps$'))
  return key ? el[key] : {}
}
const clickEl = (el, extra) => reactProps(el).onClick?.({ preventDefault() {}, stopPropagation() {}, currentTarget: el, target: el, ...extra })
const submitForm = el => reactProps(el).onSubmit?.({ preventDefault() {}, stopPropagation() {}, currentTarget: el, target: el })

test('expanding a desktop group post links an attachment-only mention under the Bot’s current name', async () => {
  const chief = { id: 'chief', name: 'Chief' }
  const editor = { id: 'writer', name: 'Editor' }
  const room = { id: 'room', members: [chief.id, editor.id] }
  const file = { attachmentId: 'long-post', name: 'Post.txt' }
  const prefix = 'x'.repeat(2048) + '\n'
  const text = prefix + '@Writer check this'
  const row = adaptRoomItem({
    id: '2', kind: 'bot', botId: chief.id, name: chief.name,
    text: `[A long message: ${text.length} characters.]\n${prefix.slice(0, 1000)}…`,
    mentionRefs: [],
    whole: { file, length: text.length, mentionRefs: [{ start: prefix.length, end: prefix.length + 7, botId: editor.id }] },
  })
  const view = mountDom(React.createElement(ChatRows, {
    items: [row], sessionId: room.id,
    roster: { bots: [chief, editor], byId: { chief, writer: editor }, roomsById: { room }, prefs: {} },
    actions: { fileText: async () => ({ text, whole: true }) },
  }))
  try {
    assert.equal(view.host.querySelector('[href="https://bots.local/writer"]'), null)
    const show = findBtn(view.host, el => el.textContent.startsWith('Show all'))
    assert.ok(show)
    await React.act(async () => { clickEl(show) })
    assert.equal(view.host.querySelector('[href="https://bots.local/writer"]')?.textContent, 'Editor')
  } finally {
    view.unmount()
  }
})

test('primitives exports projectUserText, FileTypeIcon, and real JsonBlock to prevent Vite warnings', () => {
  assert.equal(projectUserText, undefined)
  assert.equal(FileTypeIcon, undefined)
  assert.equal(typeof JsonBlock, 'function')
})

test('copying a code block releases the copy button focus once the write completes', async () => {
  copied.length = 0
  const view = mountDom(React.createElement(MarkdownText, {
    text: ['```bash', 'first line', 'second line', '```'].join('\n'),
    labels: { code: { copyLabel: 'Copy', copiedLabel: 'Copied' } },
  }))
  try {
    await flush()
    const button = view.host.querySelector('.md-copy')
    assert.ok(button, 'copy button rendered')
    button.focus()
    assert.equal(document.activeElement, button, 'the press focuses the copy button')
    await React.act(async () => { clickEl(button, { detail: 1 }); await Promise.resolve() })
    assert.equal(copied.at(-1), 'first line\nsecond line', 'the copy writes the block text')
    assert.equal(document.activeElement === button, false, 'the copy button releases focus after the write')
  } finally {
    view.unmount()
  }
})

test('copying a code block by keyboard keeps the copy button focus', async () => {
  copied.length = 0
  const view = mountDom(React.createElement(MarkdownText, {
    text: ['```bash', 'first line', 'second line', '```'].join('\n'),
    labels: { code: { copyLabel: 'Copy', copiedLabel: 'Copied' } },
  }))
  try {
    await flush()
    const button = view.host.querySelector('.md-copy')
    assert.ok(button, 'copy button rendered')
    button.focus()
    assert.equal(document.activeElement, button, 'keyboard navigation focuses the copy button')
    await React.act(async () => { clickEl(button, { detail: 0 }); await Promise.resolve() })
    assert.equal(copied.at(-1), 'first line\nsecond line', 'the keyboard copy writes the block text')
    assert.equal(document.activeElement, button, 'the copy button keeps focus after a keyboard activation')
  } finally {
    view.unmount()
  }
})

test('UserRow masks credentials in Bot chat and Classic session, supports per-secret reveal, and Copy keeps mask unless revealed', async () => {
  copied.length = 0
  const sk = join('sk-', '1234567890', 'AbCdEfGhIjKlMnOpQr')
  const ghp = join('ghp_', '1234567890abcdefABCDEF1234567890abcd')
  const raw = `Keys: ${sk} and ${ghp}`
  const log = {
    header: { cwd: '/repo' },
    events: [
      { seq: 1, time: 1000, type: 'user/message', data: { turn: 1, content: [{ type: 'text', text: raw }], source: { kind: 'user' } } },
    ],
    writing: null,
  }
  const roster = { bots: [{ id: 'b1', name: 'Chief', sessions: ['b1'] }], byId: { b1: { id: 'b1', name: 'Chief' } }, rooms: [], roomsById: {}, prefs: {} }
  const actions = { openSession() {}, openFile() {}, revealFolder() {}, notice() {} }

  for (const classic of [false, true]) {
    copied.length = 0
    sandbox.__testCall = async (ep) => (ep === 'engine-feedback-list' ? { available: false, items: [] } : {})
    const view = mountDom(React.createElement(SessionTranscript, {
      log,
      sessionId: classic ? 'as1' : 'b1',
      bot: classic ? undefined : roster.byId.b1,
      roster,
      actions,
      classic,
    }))
    try {
      await flush()
      const text = view.host.textContent
      assert.equal(text.includes(sk), false, `sk must be masked by default (classic=${classic})`)
      assert.equal(text.includes(ghp), false, `ghp must be masked by default (classic=${classic})`)
      assert.equal(text.includes('sk-12345***'), true)

      // Copy while masked must keep BOTH secrets masked.
      const copyBtn = findBtn(view.host, el => el.getAttribute('aria-label') === 'Copy')
      assert.ok(copyBtn, 'Copy button exists')
      await React.act(async () => { clickEl(copyBtn); await Promise.resolve() })
      assert.equal(copied.at(-1).includes(sk), false, 'Copy keeps sk masked')
      assert.equal(copied.at(-1).includes(ghp), false, 'Copy keeps ghp masked')

      // Reveal ONLY the first secret.
      const toggles = view.host.querySelectorAll('.dsb-secret-toggle')
      assert.equal(toggles.length, 2)
      assert.equal(toggles[0].getAttribute('aria-pressed'), 'false')
      await React.act(async () => { clickEl(toggles[0]) })
      assert.equal(toggles[0].getAttribute('aria-pressed'), 'true')
      assert.equal(view.host.textContent.includes(sk), true, 'First secret revealed on demand')
      assert.equal(view.host.textContent.includes(ghp), false, 'Second secret stays masked')

      // Copy now includes first secret raw, second still masked.
      await React.act(async () => { clickEl(copyBtn); await Promise.resolve() })
      assert.equal(copied.at(-1).includes(sk), true, 'Copy includes revealed secret')
      assert.equal(copied.at(-1).includes(ghp), false, 'Copy keeps unrevealed secret masked')

      // Hide again -> Copy re-masks.
      await React.act(async () => { clickEl(toggles[0]) })
      await React.act(async () => { clickEl(copyBtn); await Promise.resolve() })
      assert.equal(copied.at(-1).includes(sk), false, 'Copy re-masks after hiding')
    } finally {
      view.unmount()
    }
  }

  // QueueDock fallback preview masks secrets without corrupting edit buffer.
  const queuedToken = join('npm_', '1234567890abcdefABCDEF1234567890abcd')
  const qView = mountDom(React.createElement(QueueDock, {
    useProjection: () => ({ 'next-turn': [{ id: 'q1', source: { kind: 'user' }, content: [{ type: 'text', text: `token ${queuedToken}` }] }] }),
    useSession: sel => sel({ pendingSubmissions: [], running: false }),
    updateQueue: async () => ({ ok: true }),
    actions: { reportError() {} },
  }))
  try {
    assert.equal(qView.host.textContent.includes(queuedToken), false, 'QueueDock preview masks secret')
    assert.equal(qView.host.textContent.includes('npm_1234***'), true)
  } finally {
    qView.unmount()
  }
  assert.equal(copyableUserText(`ok ${sk}`, new Set()).includes(sk), false)
})

test('folded user messages, URL credentials, group chats, and earlier parts never leak secrets and keep reveal/copy parity', async () => {
  copied.length = 0
  const sk = join('sk-', 'proj123456', 'AbCdEfGhIjKlMnOpQrSt')
  const pemBegin = join('-----BEGIN ', 'RSA PRIVATE KEY-----')
  const pemEnd = join('-----END ', 'RSA PRIVATE KEY-----')
  const pem = `${pemBegin}\nMIIEowIBAAKCAQEAfoldedSecretBodyLine1\nsecondFoldedSecretLine2\n${pemEnd}`
  const roster = { bots: [{ id: 'b1', name: 'Chief', sessions: ['b1'] }], byId: { b1: { id: 'b1', name: 'Chief' } }, rooms: [], roomsById: {}, prefs: {} }
  const actions = { openSession() {}, openFile() {}, revealFolder() {}, notice() {} }

  // 1. Secret crossing the 600-char fold cut stays masked while folded and matches Copy after reveal.
  const crossedText = `${'a'.repeat(587)} ${sk}\n${'b'.repeat(1200)}`
  const crossedView = mountDom(React.createElement(SessionTranscript, {
    log: { header: { cwd: '/repo' }, events: [{ seq: 1, time: 1000, type: 'user/message', data: { turn: 1, content: [{ type: 'text', text: crossedText }], source: { kind: 'user' } } }], writing: null },
    sessionId: 'b1', bot: roster.byId.b1, roster, actions, classic: false,
  }))
  try {
    await flush()
    assert.equal(crossedView.host.textContent.includes('123456'), false, 'chars past 8-char prefix stay masked across fold cut')
    const toggle = crossedView.host.querySelector('.dsb-secret-toggle')
    assert.ok(toggle, 'clipped secret still has reveal toggle')
    const copyBtn = findBtn(crossedView.host, el => el.getAttribute('aria-label') === 'Copy')
    await React.act(async () => { clickEl(copyBtn); await Promise.resolve() })
    assert.equal(copied.at(-1).includes(sk), false, 'Copy keeps folded secret masked')
    await React.act(async () => { clickEl(toggle) })
    await React.act(async () => { clickEl(copyBtn); await Promise.resolve() })
    assert.equal(copied.at(-1).includes(sk), true, 'Reveal-then-copy matches full secret even while folded')
  } finally {
    crossedView.unmount()
  }

  // 2. PEM key cut before `-----END` keeps full-text key so reveal-then-copy matches cleanly.
  const pemText = `${'p'.repeat(540)}\n${pem}\n${'q'.repeat(1200)}`
  const pemView = mountDom(React.createElement(SessionTranscript, {
    log: { header: { cwd: '/repo' }, events: [{ seq: 1, time: 1000, type: 'user/message', data: { turn: 1, content: [{ type: 'text', text: pemText }], source: { kind: 'user' } } }], writing: null },
    sessionId: 'b1', bot: roster.byId.b1, roster, actions, classic: false,
  }))
  try {
    await flush()
    assert.equal(pemView.host.textContent.includes('MIIEowIBAAKCAQEA'), false, 'truncated PEM body is masked while folded')
    const toggle = pemView.host.querySelector('.dsb-secret-toggle')
    const copyBtn = findBtn(pemView.host, el => el.getAttribute('aria-label') === 'Copy')
    assert.ok(toggle && copyBtn)
    await React.act(async () => { clickEl(toggle) })
    await React.act(async () => { clickEl(copyBtn); await Promise.resolve() })
    assert.equal(copied.at(-1).includes(pem), true, 'Revealing folded PEM lets Copy include the full PEM')
  } finally {
    pemView.unmount()
  }

  // 3. URL credential cut before `@host` stays masked while folded; full URL never turns `@host/path` into a FileRefChip.
  const urlFolded = `${'u'.repeat(583)} https://admin:TopS3cretPwd!@db.example.com/src/demo.js\n${'z'.repeat(1200)}`
  const urlView = mountDom(React.createElement(SessionTranscript, {
    log: { header: { cwd: '/repo' }, events: [{ seq: 1, time: 1000, type: 'user/message', data: { turn: 1, content: [{ type: 'text', text: urlFolded }], source: { kind: 'user' } } }], writing: null },
    sessionId: 'b1', bot: roster.byId.b1, roster, actions, classic: false,
  }))
  try {
    await flush()
    assert.equal(urlView.host.textContent.includes('TopS3'), false, 'URL password cut before @host stays masked')
    assert.ok(urlView.host.querySelector('.dsb-secret-toggle'))
  } finally {
    urlView.unmount()
  }

  const opened = []
  const urlChipView = mountDom(React.createElement(UserMessageText, {
    text: 'Check https://admin:s3cr3tPass!@db.example.com/src/demo.js and @src/real.js',
    onOpenFile: target => opened.push(target),
  }))
  try {
    const chips = Array.from(urlChipView.host.querySelectorAll('.dsb-file-ref'))
    assert.deepEqual(chips.map(el => el.getAttribute('data-file-ref')), ['src/real.js'])
    assert.equal(urlChipView.host.textContent.includes('s3cr3tPass!'), false)
  } finally {
    urlChipView.unmount()
  }

  // 4. Folded group/earlier user message containing fenced code with a secret never bypasses masking,
  //    and own-window group chats share mentions + file refs + secret masking identically to DMs.
  const fencedSecret = `Intro\n\n\`\`\`sh\nexport KEY=${sk}\n${'echo hi\n'.repeat(180)}\`\`\``
  const groupOpened = []
  const groupBots = []
  const pluginGroupView = mountDom(React.createElement(ChatRows, {
    items: [{ kind: 'user', text: fencedSecret, time: 1000 }],
    sessionId: 'r1',
    roster,
    actions,
  }))
  try {
    assert.equal(pluginGroupView.host.textContent.includes(sk), false, 'folded fenced secret in EarlierUser is masked even in plugin fallback')
    assert.equal(pluginGroupView.host.querySelectorAll('.bt-fold-pre').length, 0, 'secret-bearing user message never leaks into raw foldArea')
  } finally {
    pluginGroupView.unmount()
  }

  const renamedGroupView = mountDom(React.createElement(ChatRows, {
    items: [{ kind: 'user', text: '@Chief inspect this', time: 1000 }],
    sessionId: 'r1',
    roster,
    actions,
    renderUserText: ({ text, time }) => React.createElement(UserMessageText, {
      text,
      time,
      bots: [
        { id: 'b1', name: 'Editor', mentionNames: [{ name: 'Chief', until: 2000 }] },
        { id: 'b2', name: 'Chief', createdAt: 3000 },
      ],
      onOpenBot: id => groupBots.push(id),
    }),
  }))
  try {
    const mentionBtn = renamedGroupView.host.querySelector('.bt-umention')
    assert.equal(mentionBtn?.getAttribute('title'), '@Editor')
    assert.equal(mentionBtn?.lastChild?.textContent, 'Editor')
    await React.act(async () => { clickEl(mentionBtn) })
    assert.deepEqual(plain(groupBots.splice(0)), ['b1'])
  } finally {
    renamedGroupView.unmount()
  }

  const storedMentionView = mountDom(React.createElement(ChatRows, {
    items: [{ kind: 'user', text: '@Chief inspect this', time: 1000, mentionRefs: [{ start: 0, end: 6, botId: 'b1' }] }],
    sessionId: 'r1',
    roster,
    actions,
    renderUserText: ({ text, time, mentionRefs }) => React.createElement(UserMessageText, {
      text,
      time,
      mentionRefs,
      bots: [
        { id: 'b1', name: 'Editor', mentionNames: [{ name: 'Chief', until: 1000 }] },
        { id: 'b2', name: 'Chief', createdAt: 1000 },
      ],
      onOpenBot: id => groupBots.push(id),
    }),
  }))
  try {
    const mention = storedMentionView.host.querySelector('.bt-umention')
    assert.equal(mention?.getAttribute('title'), '@Editor')
    await React.act(async () => { clickEl(mention) })
    assert.deepEqual(plain(groupBots.splice(0)), ['b1'])
  } finally {
    storedMentionView.unmount()
  }

  const ownGroupView = mountDom(React.createElement(ChatRows, {
    items: [{ kind: 'user', text: `@Chief inspect @README.md:42 with ${sk}`, time: 1000 }],
    sessionId: 'r1',
    roster,
    actions,
    renderUserText: ({ text, fullText, revealedSecrets, onToggleSecret }) => React.createElement(UserMessageText, {
      text,
      fullText,
      bots: roster.bots,
      revealedSecrets,
      onToggleSecret,
      onOpenBot: id => groupBots.push(id),
      onOpenFile: target => groupOpened.push(target),
    }),
  }))
  try {
    assert.equal(ownGroupView.host.textContent.includes(sk), false, 'group chat masks secret')
    const mentionBtn = ownGroupView.host.querySelector('.bt-umention')
    const fileBtn = ownGroupView.host.querySelector('.dsb-file-ref')
    assert.ok(mentionBtn, 'group chat keeps Bot @mention alongside secret')
    assert.equal(fileBtn?.getAttribute('data-file-ref'), 'README.md')
    assert.equal(fileBtn?.getAttribute('data-file-line'), '42')
    await React.act(async () => { clickEl(mentionBtn); clickEl(fileBtn) })
    assert.deepEqual(plain(groupBots), ['b1'])
    assert.deepEqual(plain(groupOpened), [{ path: 'README.md', line: 42 }])
  } finally {
    ownGroupView.unmount()
  }
})

test('desktop messages keep API routes literal alongside real and explicit file references', () => {
  // A query token may contain CJK punctuation; separate the real file with whitespace.
  const prose = 'GET /api/v1/users，/api/v1.0，/v1/models/gpt-4.1，/v1beta/models/list，/v1alpha/models，/apis/apps/v1/deployments，/login/callback?file=a.json， /tmp/users.md and /v2/teams/42?file=a.json'
  for (const path of ['/api/users.js', '/api/tools/README', '/api/tools/build:7', '/usr/local/bin/node', './api/v1/users']) {
    assert.equal(isInlineCodeFilePath(path)?.display, path)
    assert.deepEqual(plain(extractProseFileRefs(path).map(ref => ref.target.display)), [path])
  }
  for (const path of ['/api/v1.0', '/v1/models/gpt-4.1', '/v1beta/models/list', '/v1alpha/models', '/apis/apps/v1/deployments', '/login/callback?file=a.json', '/v1.0/robot/oToMessages/batchSend']) {
    assert.equal(isInlineCodeFilePath(path), null)
    assert.deepEqual(plain(extractProseFileRefs(path)), [])
  }
  for (const [Component, suffix] of [
    [MarkdownText, '`/api/posts/` [local](file:///api/tools/build)'],
    [UserMessageText, '/api/posts/ @/api/tools/build'],
  ]) {
    const view = mountDom(React.createElement(Component, { text: prose + ' ' + suffix, onOpenFile() {} }))
    try {
      const chips = Array.from(view.host.querySelectorAll('.dsb-file-ref'))
      const refs = chips.map(el => el.getAttribute('data-file-ref'))
      assert.deepEqual(refs, ['/tmp/users.md', '/api/tools/build'])
      assert.ok(view.host.textContent.includes('GET /api/v1/users，'))
      assert.ok(view.host.textContent.includes('/api/posts/'))
    } finally {
      view.unmount()
    }
  }
})

test('file and folder references parse cleanly with no false positives and open files or reveal folders', async () => {
  assert.deepEqual(plain(parseFileTarget('src/app.js:42')), { path: 'src/app.js', line: 42, endLine: null, isDir: false, display: 'src/app.js:42' })
  assert.deepEqual(plain(parseFileTarget('app/ui/src/')), { path: 'app/ui/src', line: null, endLine: null, isDir: true, display: 'app/ui/src/' })
  assert.equal(parseFileTarget('https://example.com/a.js'), null)

  // Inline code: true positives vs false positives.
  assert.equal(isInlineCodeFilePath('src/app.js:12')?.path, 'src/app.js')
  assert.equal(isInlineCodeFilePath('README.md')?.path, 'README.md')
  assert.deepEqual(plain(isInlineCodeFilePath('README.md:42')), { path: 'README.md', line: 42, endLine: null, isDir: false, display: 'README.md:42' })
  assert.deepEqual(plain(isInlineCodeFilePath('src/')), { path: 'src', line: null, endLine: null, isDir: true, display: 'src/' })
  assert.deepEqual(plain(isInlineCodeFilePath('subdir/')), { path: 'subdir', line: null, endLine: null, isDir: true, display: 'subdir/' })
  assert.equal(isInlineCodeFilePath('src/main.c')?.path, 'src/main.c')
  assert.equal(isInlineCodeFilePath('include/box.h')?.path, 'include/box.h')
  assert.equal(isInlineCodeFilePath('./docs/plans/')?.isDir, true)
  assert.equal(isInlineCodeFilePath('console.log'), null)
  assert.equal(isInlineCodeFilePath('Math.max'), null)
  assert.equal(isInlineCodeFilePath('box.h'), null)
  assert.equal(isInlineCodeFilePath('color.r'), null)
  assert.equal(isInlineCodeFilePath('macOS/Linux/Windows'), null)
  assert.equal(isInlineCodeFilePath('yes/no/maybe'), null)
  assert.equal(isInlineCodeFilePath('github.com/Fei-Craft/DS-Bot'), null)
  assert.equal(isInlineCodeFilePath('tel:123456'), null)
  assert.equal(isInlineCodeFilePath('application/json'), null)
  assert.equal(isInlineCodeFilePath('light/dark'), null)
  assert.equal(isInlineCodeFilePath('2026/11/26'), null)
  assert.equal(isInlineCodeFilePath('--flag'), null)
  assert.equal(isInlineCodeFilePath('plainword'), null)
  assert.equal(isInlineCodeFilePath('@scope/pkg'), null)

  // Bare filename with `:line` in parseLocalFileHref and matchFileMention basename isolation.
  assert.equal(parseLocalFileHref('README.md:42')?.line, 42)
  assert.equal(parseLocalFileHref('mailto:user@example.com'), null)
  assert.equal(parseFileTarget('file://server/share/project/src/main.js'), null, 'remote/UNC file:// authority must not drop host and dispatch /share/...')
  assert.equal(parseLocalFileHref('file://server/share/project/src/main.js'), null)
  assert.equal(parseFileTarget('file://localhost/repo/src/main.js')?.path, '/repo/src/main.js')
  assert.equal(parseFileTarget('file:///repo/src/main.js')?.path, '/repo/src/main.js')
  const turnMentions = new Map([['src/foo.js', { path: 'src/foo.js' }], ['foo.js', { path: 'src/foo.js' }]])
  assert.equal(matchFileMention('foo.js:5', turnMentions)?.path, 'src/foo.js')
  assert.equal(matchFileMention('other/foo.js', turnMentions), null, 'explicit different path must not resolve to delivered basename')

  // User refs: `@"quoted"`, `@path`, `@README.md:42`, relative/absolute, no plain words or `/help`.
  const refs = extractUserFileRefs('Check @"docs/my spec.md", @README.md:42, @src/app.js:10, ./folder/, and /help or hello@example.com')
  assert.deepEqual(plain(refs.map(r => [r.target.path, r.target.line, r.target.isDir])), [
    ['docs/my spec.md', null, false],
    ['README.md', 42, false],
    ['src/app.js', 10, false],
    ['./folder', null, true],
  ])

  // Full-width CJK punctuation ends an unquoted path; quoted `@"..."` keeps it.
  for (const extract of [extractUserFileRefs, extractProseFileRefs]) {
    for (const [text, path] of [
      ['请先阅读 /tmp/demo-config.md，再核对端口配置。', '/tmp/demo-config.md'],
      ['请检查 ./config/app.yaml、再核对端口。', './config/app.yaml'],
      ['请看 /tmp/demo-config.md；然后重启服务。', '/tmp/demo-config.md'],
      ['请看 /tmp/demo-config.md（最新版）。', '/tmp/demo-config.md'],
      ['打开 C:\\repo\\notes.md：第二节', 'C:/repo/notes.md'],
      ['请先阅读 /tmp/demo-config.md， 再核对端口配置。', '/tmp/demo-config.md'],
    ]) {
      assert.deepEqual(plain(extract(text).map(r => r.target.path)), [path], text)
    }
  }
  assert.deepEqual(plain(extractUserFileRefs('看 @docs/spec.md，然后改。').map(r => r.target.path)), ['docs/spec.md'])
  assert.deepEqual(plain(extractUserFileRefs('请检查 @"/tmp/my，config.md" 文件。').map(r => r.target.path)), ['/tmp/my，config.md'])
  // URLs keep dev's token boundaries: CJK punctuation or an apostrophe inside or after one never starts a chip mid-URL.
  for (const [text, userPaths, prosePaths] of [
    ['看 https://example.com/a，docs/usage.md 也改', [], []],
    ['见 https://example.com/x，/tmp/a/b.md', [], []],
    ["看 https://example.com/team'更新/assets，docs/usage.md", [], []],
    ['看 https://example.com/路径，测试/x，./a.md', [], []],
    ['看 "https://example.com/a"，@"/tmp/a.md"', ['/tmp/a.md'], []],
    ["看 'https://example.com/a'，./a.md", ['./a.md'], ['./a.md']],
    ['见 `https://example.com/a`，/tmp/a.md', ['/tmp/a.md'], ['/tmp/a.md']],
    ['看（https://example.com/a）。', [], []],
    ['看 https://example.com/a docs/usage.md', ['docs/usage.md'], ['docs/usage.md']],
    ["看 https://example.com/team'@file.md，notes", [], []],
    ['看 //example.com/a，docs/usage.md', [], []],
    ['看，//example.com/a，docs/usage.md', [], []],
    ['请看、//example.com/a，docs/usage.md', [], []],
    // A token holding `//` keeps the old boundaries, like dev.
    ['/tmp//example.com/a，docs/usage.md', ['/tmp//example.com/a，docs/usage.md'], ['/tmp//example.com/a，docs/usage.md']],
    ['看 ./项目//config.d/app.yaml，然后重启', ['./项目//config.d/app.yaml，然后重启'], ['./项目//config.d/app.yaml，然后重启']],
    ['看 api/v1,//example.com/a，docs/usage.md', [], []],
    ['看 src/a.js,//example.com/a，docs/usage.md', ['src/a.js'], ['src/a.js']],
    ['看//example.com/a，docs/usage.md', [], []],
    ['看 src/a.js（//example.com/a，docs/usage.md）', ['src/a.js'], ['src/a.js']],
    ['看 //localhost/a，docs/usage.md', [], []],
    ['看 //[::1]/a，docs/usage.md', [], []],
    ['看 ///example.com/a，docs/usage.md', [], []],
    ['看 ////example.com/a，docs/usage.md', [], []],
    ['看 ./x(///example.com/a，docs/usage.md)', ['./x(///example.com/a，docs/usage.md)'], ['./x(///example.com/a，docs/usage.md)']],
    ['看 //例子.test/a，docs/usage.md', [], []],
    ['看 ./x(//[::1]/a，docs/usage.md)', ['./x(//[::1]/a，docs/usage.md)'], ['./x(//[::1]/a，docs/usage.md)']],
    ["[x](https://example.com/(team)'@file.md，notes)", [], []],
    ["看 [x](https://example.com/a\\)'@file.md，notes)", [], []],
    ["看 https:/example.com/(a)'@file.md，notes", [], []],
    ["看 www.example.com/a'@file.md，notes", [], []],
    ['(/tmp/config.md，然后重启)', ['/tmp/config.md'], ['/tmp/config.md']],
    ['看 (https://example.com/a，docs/usage.md)', [], []],
    ['/tmp/a.md、「http:(/」，/health，/tmp/a/b.md', ['/tmp/a.md'], ['/tmp/a.md']],
    ['看 www.example.com/a，docs/usage.md', ['docs/usage.md'], ['docs/usage.md']],
    ['看 /tmp/a.md;[x](http:例/《]/;a/b/c.js/)', ['/tmp/a.md;[x](http:例/《]/;a/b/c.js/)'], ['/tmp/a.md;[x](http:例/《]/;a/b/c.js/)']],
    ['/tmp/x.md，@"/tmp/a.md"', ['/tmp/x.md', '/tmp/a.md'], ['/tmp/x.md', '/tmp/a.md']],
    ['/tmp/x.md，@"/tmp/a，b.md"', ['/tmp/x.md', '/tmp/a，b.md'], ['/tmp/x.md', '/tmp/a，b.md']],
    ['/tmp/x.md，然后，@"/tmp/a.md"', ['/tmp/x.md', '/tmp/a.md'], ['/tmp/x.md', '/tmp/a.md']],
    ['/tmp/c.md、请看@"/tmp/a.md"', ['/tmp/c.md', '/tmp/a.md'], ['/tmp/c.md', '/tmp/a.md']],
    ['./a，@alice，@"/tmp/a，b.md"', ['./a', '/tmp/a，b.md'], ['./a', '/tmp/a，b.md']],
    ['./a》@x，@"/tmp/b，c.md"', ['./a', '/tmp/b，c.md'], ['./a', '/tmp/b，c.md']],
    ['/tmp/a.md，@alice @"/tmp/my dir/c，d.md"', ['/tmp/a.md', '/tmp/my dir/c，d.md'], ['/tmp/a.md']],
    ['看@"〈@alice\'@"/tmp/a，b.md"', ['/tmp/a，b.md'], ['/tmp/a，b.md']],
    ["看 //example.com/team'@file.md，notes", [], []],
    ['看 （https://example.com/a），/tmp/a/b.md', [], []],
    ['/tmp/a.md，https://example.com/a，docs/usage.md', ['/tmp/a.md'], ['/tmp/a.md']],
  ]) {
    assert.deepEqual(plain(extractUserFileRefs(text).map(r => r.target.path)), userPaths, text)
    assert.deepEqual(plain(extractProseFileRefs(text).map(r => r.target.path)), prosePaths, text)
  }
  assert.deepEqual(plain(extractUserFileRefs('看 /tmp/a.md，./b.md').map(r => r.target.path)), ['/tmp/a.md', './b.md'])
  assert.deepEqual(plain(extractUserFileRefs('调用 /health，/tmp/a/b.md').map(r => r.target.path)), ['/tmp/a/b.md'])
  assert.deepEqual(plain(extractProseFileRefs('调用 /health，./b.md').map(r => r.target.path)), ['./b.md'])
  assert.deepEqual(plain(extractUserFileRefs('调用 /health，@"/tmp/my dir/a.md"').map(r => r.target.path)), ['/tmp/my dir/a.md'])

  const openedFiles = []
  const revealedFolders = []
  const md = [
    'Open src/demo.js:4, [readme](README.md:42), [chat](app/ui/src/session-chat.js:42), [local](file:///repo/src/local.js#L9), [win](C:\\repo\\src\\win.js:7), `src/host/channel.js`, `subdir/`, [folder](app/ui/src/), [ext](https://example.com), [bad](javascript:alert(1)), and plain `console.log` or `box.h` or `macOS/Linux/Windows`.',
    '',
    '```js',
    'const path = "src/not-a-link.js"',
    '```',
  ].join('\n')
  const view = mountDom(React.createElement(MarkdownText, {
    text: md,
    labels: { code: { copyLabel: 'Copy', copiedLabel: 'Copied' } },
    onOpenFile: target => openedFiles.push(target),
    onRevealFolder: target => revealedFolders.push(target),
  }))
  try {
    const chips = Array.from(view.host.querySelectorAll('.dsb-file-ref'))
    assert.deepEqual(chips.map(el => el.getAttribute('data-file-ref')), [
      'src/demo.js',
      'README.md',
      'app/ui/src/session-chat.js',
      '/repo/src/local.js',
      'C:/repo/src/win.js',
      'src/host/channel.js',
      'subdir',
      'app/ui/src',
    ])
    // External https link stays an anchor, javascript: is stripped by defaultUrlTransform.
    const anchors = Array.from(view.host.querySelectorAll('a'))
    assert.equal(anchors.some(a => a.getAttribute('href') === 'https://example.com'), true)
    assert.equal(anchors.some(a => String(a.getAttribute('href') ?? '').startsWith('javascript:')), false)
    // Ensure zero file-ref buttons inside fenced code blocks.
    const preBlocks = view.host.querySelectorAll('pre')
    assert.equal(preBlocks.reduce((n, pre) => n + pre.querySelectorAll('.dsb-file-ref').length, 0), 0)
    await React.act(async () => { clickEl(chips[0]) })
    await React.act(async () => { clickEl(chips[1]) })
    await React.act(async () => { clickEl(chips[3]) })
    await React.act(async () => { clickEl(chips[4]) })
    await React.act(async () => { clickEl(chips[6]) })
    await React.act(async () => { clickEl(chips[7]) })
    assert.deepEqual(plain(openedFiles), [
      { path: 'src/demo.js', line: 4 },
      { path: 'README.md', line: 42 },
      { path: '/repo/src/local.js', line: 9 },
      { path: 'C:/repo/src/win.js', line: 7 },
    ])
    assert.deepEqual(plain(revealedFolders), [{ path: 'subdir' }, { path: 'app/ui/src' }])
  } finally {
    view.unmount()
  }

  // UserMessageText: Bot mentions win over file refs, secrets win over both.
  const uOpened = []
  const uBots = []
  const uView = mountDom(React.createElement(UserMessageText, {
    text: '@Chief check @README.md',
    bots: [{ id: 'b1', name: 'Chief' }],
    onOpenBot: id => uBots.push(id),
    onOpenFile: target => uOpened.push(target),
  }))
  try {
    const mentionBtn = uView.host.querySelector('.bt-umention')
    const fileBtn = uView.host.querySelector('.dsb-file-ref')
    assert.ok(mentionBtn)
    assert.equal(fileBtn?.getAttribute('data-file-ref'), 'README.md')
    await React.act(async () => { clickEl(mentionBtn); clickEl(fileBtn) })
    assert.deepEqual(plain(uBots), ['b1'])
    assert.deepEqual(plain(uOpened), [{ path: 'README.md' }])
  } finally {
    uView.unmount()
  }
})

test('desktop Bot replies load local Markdown images through the session-scoped endpoint', async () => {
  const paths = ['sample.png', '/repo/sample.png', 'file:///repo/sample%20image.png', '../outside.png', 'C:%5Cwork%5Cplot.png', '%5C%5Cserver%5Cshare%5Cplot.png']
  const bytes = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII='
  const requests = []
  let allowOutside = false
  const previousCall = sandbox.__testCall
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint !== 'markdown-image') return {}
    requests.push(plain(body))
    if (body.path === '../outside.png' && !allowOutside) throw new Error('Image outside workspace')
    return { mime: 'image/png', bytes }
  }
  const text = [
    ...paths.map((path, i) => `![Local ${i}](${path})`),
    '![Remote](https://example.com/sample.png)',
    '![Network](//example.com/sample.png)',
    '![Data](data:image/png;base64,AAAA)',
    '![Blocked](javascript:alert(1))',
    '[![Linked](https://example.com/linked.png)](https://example.com/page)',
  ].join('\n\n')
  const log = {
    header: { cwd: '/repo' },
    events: [
      { seq: 1, time: 1000, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text }] } } },
    ],
    writing: null,
  }
  const bot = { id: 'b1', name: 'Chief' }
  const roster = { bots: [bot], byId: { b1: bot }, rooms: [], roomsById: {}, prefs: {} }
  const view = mountDom(React.createElement(SessionTranscript, {
    log, sessionId: 's1', bot, roster, actions: { openFile() {} },
  }))
  try {
    await flush()
    assert.deepEqual(requests, paths.map(path => ({ sessionId: 's1', botId: 'b1', path })))
    const sources = Object.fromEntries(Array.from(view.host.querySelectorAll('img'))
      .map(img => [img.getAttribute('alt'), img.getAttribute('src')]))
    assert.deepEqual(sources, {
      'Local 0': `data:image/png;base64,${bytes}`,
      'Local 1': `data:image/png;base64,${bytes}`,
      'Local 2': `data:image/png;base64,${bytes}`,
      'Local 4': `data:image/png;base64,${bytes}`,
      'Local 5': `data:image/png;base64,${bytes}`,
      Remote: 'https://example.com/sample.png',
      Network: '//example.com/sample.png',
      Data: null,
      Blocked: null,
      Linked: 'https://example.com/linked.png',
    })
    // Loaded reply images open the shared lightbox on click; images inside links stay plain.
    const imgByAlt = alt => Array.from(view.host.querySelectorAll('img')).find(img => img.getAttribute('alt') === alt)
    for (const alt of ['Local 0', 'Remote']) {
      assert.equal(imgByAlt(alt).parentNode.getAttribute('class'), 'dsb-md-img-btn', `${alt} is wrapped in a zoom button`)
    }
    // Failed local image renders a clean retryable fallback instead of a broken <img>.
    const fallbacks = () => Array.from(view.host.querySelectorAll('.dsb-md-img-fallback'))
    const fallbackLabelOf = el => el?.querySelector('.dsb-md-img-fallback-main')?.getAttribute('aria-label')
    const localFail = fallbacks().find(el => fallbackLabelOf(el) === 'Local 3')
    assert.ok(localFail, 'failed local image renders a clean fallback placeholder')
    assert.match(localFail.getAttribute('class') ?? '', /\bis-error\b/)
    assert.equal(imgByAlt('Local 3'), undefined, 'failed local image does not leave a bare broken <img>')
    const retryBtn = localFail.querySelector('.dsb-md-img-retry')
    assert.ok(retryBtn, 'failed local image offers a Retry button')
    assert.equal(retryBtn.parentNode.getAttribute('role'), null, 'Retry button is not nested inside role="img"')
    allowOutside = true
    await React.act(async () => { clickEl(retryBtn) })
    await flush()
    assert.equal(imgByAlt('Local 3')?.getAttribute('src'), `data:image/png;base64,${bytes}`, 'Retry reloads a recovered local image')
    assert.equal(imgByAlt('Linked').parentNode.tagName, 'A', 'an image inside a link keeps the link click')
    // A remote image that fails to load degrades to a clean fallback and is no longer zoomable.
    await React.act(async () => { imgByAlt('Remote').dispatchEvent(new Event('error')) })
    assert.equal(imgByAlt('Remote'), undefined, 'a remote image that failed to load leaves no bare broken <img>')
    const remoteFail = fallbacks().find(el => fallbackLabelOf(el) === 'Remote')
    assert.ok(remoteFail && /\bis-error\b/.test(remoteFail.getAttribute('class') ?? ''), 'a remote image that failed to load degrades to an error fallback')
    assert.equal(document.querySelector('.dsb-lightbox'), null)
    await React.act(async () => { clickEl(imgByAlt('Local 0').parentNode) })
    const box = document.querySelector('.dsb-lightbox')
    assert.ok(box, 'clicking a reply image opens the lightbox')
    assert.equal(box.querySelector('.dsb-lightbox-img')?.getAttribute('src'), `data:image/png;base64,${bytes}`)
    await React.act(async () => { clickEl(box.querySelector('.dsb-lightbox-close')) })
    assert.equal(document.querySelector('.dsb-lightbox'), null, 'the close button dismisses the lightbox')
  } finally {
    view.unmount()
    sandbox.__testCall = previousCall
  }
})

test('desktop Bot replies in earlier parts resolve Markdown images in the original session', async () => {
  const requests = []
  const previousCall = sandbox.__testCall
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint !== 'markdown-image') return {}
    requests.push(plain(body))
    return { mime: 'image/png', bytes: 'AAAA' }
  }
  const sessionId = 'current-part'
  const log = { header: { cwd: '/repo' }, events: [], writing: null }
  for (const classic of [false, true]) {
    const partSessionId = classic ? 'earlier-part-classic' : 'earlier-part-bot'
    const bot = { id: 'b1', name: 'Chief', sessionId, parts: [partSessionId] }
    const roster = { bots: [bot], byId: { b1: bot, [sessionId]: bot }, rooms: [], roomsById: {}, prefs: {} }
    requests.length = 0
    const view = mountDom(React.createElement(SessionTranscript, {
      log, sessionId, bot, roster, classic,
      actions: {
        earlier: async () => ({
          items: [{ kind: 'bot', text: '![Earlier](sample.png)', time: 1000, sessionId: partSessionId }],
          partIndex: 0, cursor: null,
        }),
      },
    }))
    try {
      await flush()
      assert.deepEqual(requests, [{ sessionId: partSessionId, botId: 'b1', path: 'sample.png' }])
      assert.equal(view.host.querySelector('img')?.getAttribute('src'), 'data:image/png;base64,AAAA')
    } finally {
      view.unmount()
    }
  }
  sandbox.__testCall = previousCall
})

test('group chat posts, Markdown file previews, and unattached Markdown resolve or cleanly fall back for local images', async () => {
  const bytes = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII='
  const requests = []
  const previousCall = sandbox.__testCall
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint !== 'markdown-image') return {}
    requests.push(plain(body))
    return { mime: 'image/png', bytes }
  }
  const writer = { id: 'b2', name: 'Writer', color: 'blue' }
  const room = { id: 'room-1', name: 'Design', sessionId: 'room-s2', members: ['b2'] }
  const roster = { bots: [writer], byId: { b2: writer }, rooms: [room], roomsById: { 'room-1': room }, prefs: {} }
  const groupView = mountDom(React.createElement(ChatRows, {
    sessionId: 'room-1',
    roster,
    actions: { openSession() {}, openFile() {} },
    items: [
      { kind: 'post', id: 1, sessionId: 'room-s1', botId: 'b2', text: '![Old chart](./old.png)', time: 1000 },
      { kind: 'post', id: 2, botId: 'b2', text: '![Live chart](file:///repo/live.png)', time: 2000 },
    ],
  }))
  try {
    await flush()
    assert.deepEqual(requests, [
      { sessionId: 'room-s1', botId: 'b2', path: './old.png' },
      { sessionId: 'room-1', botId: 'b2', path: 'file:///repo/live.png' },
    ])
    const imgs = Array.from(groupView.host.querySelectorAll('img'))
    assert.deepEqual(
      imgs.map(img => [img.getAttribute('alt'), img.getAttribute('src')]),
      [
        ['Old chart', `data:image/png;base64,${bytes}`],
        ['Live chart', `data:image/png;base64,${bytes}`],
      ],
    )
    assert.equal(imgs[0].parentNode.getAttribute('class'), 'dsb-md-img-btn')
  } finally {
    groupView.unmount()
  }

  requests.length = 0
  const pvView = mountDom(React.createElement(FilePreview, {
    sessionId: 's1',
    file: {
      kind: 'markdown',
      path: 'docs/guide/readme.md',
      name: 'readme.md',
      text: '![Rel](./img/chart.png)\n\n![Up](../shared.png)\n\n![Abs](/repo/root.png)',
    },
  }))
  try {
    await flush()
    assert.deepEqual(requests, [
      { sessionId: 's1', path: 'docs/guide/img/chart.png' },
      { sessionId: 's1', path: 'docs/shared.png' },
      { sessionId: 's1', path: '/repo/root.png' },
    ])
    assert.equal(pvView.host.querySelectorAll('img').length, 3)
  } finally {
    pvView.unmount()
  }

  requests.length = 0
  const detachedView = mountDom(React.createElement(MarkdownText, { text: '![Detached](./orphan.png)' }))
  try {
    await flush()
    assert.deepEqual(requests, [])
    assert.equal(detachedView.host.querySelector('img'), null, 'detached local image never renders a 404 broken <img>')
    const detachedFallback = detachedView.host.querySelector('.dsb-md-img-fallback')
    assert.equal(detachedFallback?.querySelector('.dsb-md-img-fallback-main')?.getAttribute('aria-label'), 'Detached')
    assert.match(detachedFallback?.getAttribute('class') ?? '', /\bis-error\b/)
  } finally {
    detachedView.unmount()
  }

  // resolveMarkdownImagePath encodes filesystem baseDir segments (keeping `#`/`?`/`%` intact),
  // preserves URI-encoded target paths without double-decoding, and keeps POSIX/Windows roots.
  assert.equal(resolveMarkdownImagePath('./img/plot%231.png', 'docs/guide'), 'docs/guide/img/plot%231.png')
  assert.equal(resolveMarkdownImagePath('./plot%252fmini.png?v=1', 'docs'), 'docs/plot%252fmini.png')
  assert.equal(resolveMarkdownImagePath('./img.png', 'docs#team'), 'docs%23team/img.png')
  assert.equal(resolveMarkdownImagePath('./img.png', 'docs?team'), 'docs%3Fteam/img.png')
  assert.equal(resolveMarkdownImagePath('./img.png', '100%25'), '100%2525/img.png')
  assert.equal(resolveMarkdownImagePath('./img.png', '/'), '/img.png')
  assert.equal(resolveMarkdownImagePath('./img/chart.png', '/repo/docs/guide'), '/repo/docs/guide/img/chart.png')
  assert.equal(resolveMarkdownImagePath('../shared.png', 'C:/C#/docs/guide'), 'C:/C%23/docs/shared.png')
  assert.equal(resolveMarkdownImagePath('../../../../root.png', 'C:/repo/docs'), 'C:/root.png')

  // Cross-session Markdown preview in WorkspacePaneBody uses entry.sessionId rather than the panel sessionId.
  requests.length = 0
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint === 'workspace-read') {
      return { kind: 'markdown', path: 'docs/note.md', name: 'note.md', text: '![Cross](./pic%231.png)', size: 22 }
    }
    if (endpoint === 'markdown-image') {
      requests.push(plain(body))
      return { mime: 'image/png', bytes }
    }
    return {}
  }
  const crossView = mountDom(React.createElement(WorkspacePaneBody, {
    sessionId: 'panel-session',
    panel: { tabs: ['preview'], tab: 'preview', file: 'docs/note.md', fileSessionId: 'entry-session' },
    team: { actions: { openFile() {}, revealFolder() {}, closeWorkspaceTab() {} }, chat: { on: () => () => {} } },
    visible: true,
  }))
  try {
    await flush(30)
    assert.deepEqual(requests, [{ sessionId: 'entry-session', path: 'docs/pic%231.png' }])
    assert.equal(crossView.host.querySelector('img')?.getAttribute('src'), `data:image/png;base64,${bytes}`)
  } finally {
    crossView.unmount()
  }

  // BtwCardView and SideChatView forward their sessionId so local Markdown images resolve.
  requests.length = 0
  const btwView = mountDom(React.createElement(BtwCardView, {
    sessionId: 's-current',
    card: { id: 'c1', partId: 's-part', status: 'answered', question: 'q', answer: '![Aside](aside.png)' },
    actions: { deleteBtw: async () => ({ deleted: false }), reportError() {} },
  }))
  const sideView = mountDom(React.createElement(SideChatView, {
    subject: 's-side',
    chat: { id: 'sc1', entries: [{ id: 'e1', status: 'answered', question: 'q', answer: '![Side](side.png)' }] },
    roster: { prefs: {} },
    actions: {},
  }))
  try {
    await flush()
    assert.deepEqual(requests, [
      { sessionId: 's-part', path: 'aside.png' },
      { sessionId: 's-side', path: 'side.png' },
    ])
    assert.equal(btwView.host.querySelector('img')?.getAttribute('src'), `data:image/png;base64,${bytes}`)
    assert.equal(sideView.host.querySelector('img')?.getAttribute('src'), `data:image/png;base64,${bytes}`)
  } finally {
    btwView.unmount()
    sideView.unmount()
    sandbox.__testCall = previousCall
  }
})

test('Classic session renders reply feedback (submit, dialog, retract) and never renders it in Bot chats', async () => {
  const rpcCalls = []
  const notices = []
  sandbox.__testCall = async (ep, body) => {
    rpcCalls.push([ep, body])
    if (ep === 'engine-feedback-list') return { available: true, items: [] }
    if (ep === 'engine-feedback-put') {
      return { ok: true, item: { sessionId: body.sessionId, messageId: body.messageId, rating: body.rating, category: body.category, note: body.note, version: 'v1' } }
    }
    if (ep === 'engine-feedback-delete') return { ok: true, absent: true }
    return {}
  }

  const log = {
    header: { cwd: '/repo' },
    events: [
      { seq: 1, time: 1000, type: 'assistant/message', data: { turn: 1, message: { id: 'msg-42', content: [{ type: 'text', text: 'Here is the answer.' }] } } },
    ],
    writing: null,
  }
  const roster = { bots: [{ id: 'b1', name: 'Chief' }], byId: { b1: { id: 'b1', name: 'Chief' } }, rooms: [], roomsById: {}, prefs: {} }
  const actions = { openSession() {}, openFile() {}, revealFolder() {}, notice: msg => notices.push(msg), toggleReaction() {} }

  // Bot chat must NOT mount classic feedback buttons.
  const botView = mountDom(React.createElement(SessionTranscript, {
    log, sessionId: 'b1', bot: roster.byId.b1, roster, actions, classic: false,
  }))
  try {
    await flush()
    assert.equal(botView.host.querySelectorAll('.dsb-fb-btn').length, 0, 'Bot chat has no classic feedback row')
  } finally {
    botView.unmount()
  }

  // Read-only window (string reason from host) must hide classic feedback buttons.
  const roView = mountDom(React.createElement(SessionTranscript, {
    log, sessionId: 'as1', roster: { ...roster, readOnly: 'Team is open in another window' }, actions, classic: true,
  }))
  try {
    await flush()
    assert.equal(roView.host.querySelectorAll('.dsb-fb-btn').length, 0, 'String roster.readOnly hides classic feedback buttons')
  } finally {
    roView.unmount()
  }

  // Read-only Classic Agent subagent child transcript in a writable window must suppress
  // both the feedback fetch and rating controls even when the feedback service is available.
  let subagentFeedbackCalls = 0
  const prevTestCall = sandbox.__testCall
  sandbox.__testCall = async (ep, body) => {
    if (ep === 'engine-feedback-list') { subagentFeedbackCalls += 1; return { available: true, items: [] } }
    return prevTestCall?.(ep, body)
  }
  const subagentView = mountDom(React.createElement(SessionTranscript, {
    log, sessionId: 'child-1', parent: 'as1', readOnly: true, roster, actions, classic: true,
  }))
  try {
    await flush()
    assert.equal(subagentFeedbackCalls, 0, 'Read-only subagent child transcript must not fetch feedback')
    assert.equal(subagentView.host.querySelectorAll('.dsb-fb-btn').length, 0, 'Read-only subagent child transcript hides classic feedback buttons')
  } finally {
    subagentView.unmount()
    sandbox.__testCall = prevTestCall
  }

  // Distinct real DSH failure codes map to specific user-facing messages.
  assert.match(feedbackErrorMessage({ code: 'note-too-large', maxBytes: 128 }, 'fallback'), /128/)
  assert.equal(feedbackErrorMessage({ code: 'note-blank' }, 'fallback'), 'Feedback note cannot be blank')
  assert.equal(feedbackErrorMessage({ code: 'target-not-found' }, 'fallback'), 'This message can no longer receive feedback')
  assert.equal(feedbackErrorMessage({ code: 'session-not-found' }, 'fallback'), 'This session is no longer available')

  // Classic session: Escape when closed does not throw or block shortcuts; Escape when open closes dialog;
  // version-conflict reconciles `current` without wiping unsaved edits; retry submits reconciled version;
  // success does NOT emit an error toast (`actions.notice`).
  let putAttempt = 0
  sandbox.__testCall = async (ep, body) => {
    rpcCalls.push([ep, body])
    if (ep === 'engine-feedback-list') return { available: true, items: [] }
    if (ep === 'engine-feedback-put') {
      putAttempt += 1
      if (putAttempt === 1) {
        return {
          ok: false,
          error: {
            code: 'version-conflict',
            current: { messageId: body.messageId, rating: 'positive', version: 'v-remote' },
          },
        }
      }
      return { ok: true, item: { sessionId: body.sessionId, messageId: body.messageId, rating: body.rating, category: body.category, note: body.note, version: 'v2' } }
    }
    if (ep === 'engine-feedback-delete') return { ok: true, absent: true }
    return {}
  }

  const dispatchEscape = () => {
    const ev = new Event('keydown', { cancelable: true })
    ev.key = 'Escape'
    window.dispatchEvent(ev)
  }

  const classicView = mountDom(React.createElement(SessionTranscript, {
    log, sessionId: 'as1', roster, actions, classic: true,
  }))
  try {
    await flush()
    assert.equal(hasEscapeLayer(), false, 'Closed feedback dialog must not register an Escape layer')
    dispatchEscape() // Must not throw when closed.

    const up = findBtn(classicView.host, el => el.getAttribute('data-feedback-rating') === 'positive')
    const down = findBtn(classicView.host, el => el.getAttribute('data-feedback-rating') === 'negative')
    assert.ok(up && down, 'Classic assistant reply shows thumbs up and thumbs down')

    // Open and close with Escape.
    await React.act(async () => { clickEl(up) })
    await flush()
    assert.equal(hasEscapeLayer(), true, 'Open feedback dialog registers an Escape layer')
    assert.ok(document.body.querySelector('.dsb-fb-dialog'))
    await React.act(async () => { dispatchEscape() })
    await flush(200)
    assert.equal(document.body.querySelector('.dsb-fb-dialog'), null, 'Escape closes open feedback dialog')
    assert.equal(hasEscapeLayer(), false)

    // Open thumbs down, select category + type unsaved note, trigger `version-conflict`,
    // confirm unsaved note/category survive, then retry and succeed with reconciled `v-remote`.
    await React.act(async () => { clickEl(down) })
    await flush()
    const dialog = document.body.querySelector('.dsb-fb-dialog')
    assert.ok(dialog, 'Clicking thumbs down opens feedback dialog')
    const catBtn = dialog.querySelector('.dsb-fb-cat')
    const noteEl = dialog.querySelector('.dsb-fb-note')
    await React.act(async () => {
      clickEl(catBtn)
      reactProps(noteEl).onChange?.({ target: { value: 'Keep my draft note' } })
    })
    await React.act(async () => { submitForm(dialog) })
    await flush()

    assert.ok(document.body.querySelector('.dsb-fb-err')?.textContent.includes('Feedback changed elsewhere'))
    assert.equal(document.body.querySelector('.dsb-fb-note')?.value, 'Keep my draft note', 'version-conflict preserves unsaved note')
    assert.equal(document.body.querySelector('.dsb-fb-cat')?.getAttribute('aria-pressed'), 'true', 'version-conflict preserves unsaved category')

    // Retry submit immediately uses reconciled version `v-remote`.
    await React.act(async () => { submitForm(document.body.querySelector('.dsb-fb-dialog')) })
    await flush()
    const putCalls = rpcCalls.filter(([ep]) => ep === 'engine-feedback-put')
    assert.equal(putCalls[0][1].ifVersion, null)
    assert.equal(putCalls[1][1].ifVersion, 'v-remote')
    assert.equal(putCalls[1][1].category, 'task-result')
    assert.equal(putCalls[1][1].note, 'Keep my draft note')
    assert.equal(findBtn(classicView.host, el => el.getAttribute('data-feedback-rating') === 'negative')?.getAttribute('aria-pressed'), 'true')
    assert.equal(notices.length, 0, 'Successful feedback submission must not trigger error-styled actions.notice')

    // Click active thumbs down again to retract.
    await React.act(async () => { clickEl(findBtn(classicView.host, el => el.getAttribute('data-feedback-rating') === 'negative')) })
    await flush()
    const delCall = rpcCalls.find(([ep]) => ep === 'engine-feedback-delete')
    assert.equal(delCall?.[1]?.ifVersion, 'v2')
    assert.equal(findBtn(classicView.host, el => el.getAttribute('data-feedback-rating') === 'negative')?.getAttribute('aria-pressed'), 'false')
    assert.equal(notices.length, 0, 'Successful feedback retraction must not trigger error-styled actions.notice')
  } finally {
    classicView.unmount()
  }
})

test('escaped currency in a reply does not close an inline math span', async () => {
  await ensureKatex()
  const view = mountDom(React.createElement(MarkdownText, {
    text: String.raw`currency $5 and $10, escaped \$20

Prices are $5 and \$ 20.

Price range: $5-\$ 10. Difference: $20-5$.

Price: $5,\$ 10. Difference: $20-5$.`,
  }))
  try {
    await flush()
    assert.equal(view.host.querySelector('p')?.textContent, 'currency $5 and $10, escaped $20')
    assert.match(view.host.textContent, /Prices are \$5 and \$ 20\./)
    assert.match(view.host.textContent, /Price range: \$5-\$ 10\. Difference: /)
    assert.match(view.host.textContent, /Price: \$5,\$ 10\. Difference: /)
    const math = Array.from(view.host.querySelectorAll('.dsb-math-inline'))
    assert.deepEqual(math.map(el => el.getAttribute('data-tex')), ['20-5', '20-5'])
  } finally {
    view.unmount()
  }
})

test('syntax highlighting highlights fenced code blocks and FilePreview, and math renders KaTeX without currency false positives', async () => {
  await ensureLanguage('javascript')
  await ensureKatex()

  assert.equal(normalizeMathDelimiters('Inline \\(x+1\\) and `\\(code\\)`'), 'Inline $x+1$ and `\\(code\\)`')
  assert.match(normalizeMathDelimiters('Block \\[a^2 + b^2\\]'), /\$\$\na\^2 \+ b\^2\n\$\$/)
  // CommonMark indented code blocks & blockquoted code blocks must stay untouched (both displayed and copied).
  const indentedSrc = 'Intro paragraph\n\n    const raw = "\\\\(x\\\\)"\n    \\(keep_me\\)\n'
  assert.equal(normalizeMathDelimiters(indentedSrc), indentedSrc)
  assert.equal(escapeCurrencyDollars('    $5 and $10\n'), '    $5 and $10\n')
  assert.equal(escapeCurrencyDollars(">     echo '$5 and $10'\n"), ">     echo '$5 and $10'\n", 'quoted indented code keeps literal $')
  assert.equal(escapeCurrencyDollars('> ~~~\n> $5 and $10\n> ~~~\n'), '> ~~~\n> $5 and $10\n> ~~~\n', 'quoted tilde fence keeps literal $')
  assert.equal(escapeCurrencyDollars('> Costs $5 and $10\n'), '> Costs \\$5 and $10\n', 'quoted prose still disambiguates currency')

  const md = [
    'Price is $5 and $10, range $100-$200 or $10–$20 or $5/$10, 价格$5和$10.',
    '',
    'The item costs $5 and the answer is $x^2$, while $E = mc^2$, $10-3$, $1/2$, and \\(a + b\\) are math.',
    '',
    '    literal \\(indented\\) code',
    '',
    ">     echo '$5 and $10'",
    '',
    '> ~~~',
    '> $5 and $10',
    '> ~~~',
    '',
    '$$',
    '\\int_0^1 x\\,dx = \\frac{1}{2}',
    '$$',
    '',
    '```math',
    'x^2 + y^2 = r^2',
    '```',
    '',
    '```javascript',
    'const answer = 42',
    '```',
  ].join('\n')

  copied.length = 0
  const view = mountDom(React.createElement(MarkdownText, {
    text: md,
    labels: { code: { copyLabel: 'Copy', copiedLabel: 'Copied' } },
  }))
  try {
    await flush()
    assert.equal(view.host.textContent.includes('$5 and $10'), true, 'spaced currency stays plain text')
    assert.equal(view.host.textContent.includes('$100-$200'), true, 'hyphen currency range stays plain text')
    assert.equal(view.host.textContent.includes('$10–$20'), true, 'en-dash currency range stays plain text')
    assert.equal(view.host.textContent.includes('$5/$10'), true, 'slash currency stays plain text')
    assert.equal(view.host.textContent.includes('价格$5和$10'), true, 'CJK currency stays plain text')
    assert.equal(view.host.textContent.includes('costs $5 and the answer is '), true, 'leading price before equation stays plain text')
    assert.equal(view.host.textContent.includes('$10-3$'), false, 'inline arithmetic $10-3$ renders as math rather than literal dollar text')
    assert.equal(view.host.textContent.includes('$1/2$'), false, 'inline fraction $1/2$ renders as math rather than literal dollar text')
    assert.equal(view.host.querySelectorAll('.dsb-math-inline').length, 5, 'mixed price+equation ($x^2$), $E = mc^2$, $10-3$, $1/2$, and \\(a + b\\) all render as math')
    assert.equal(view.host.querySelectorAll('.dsb-math-block').length, 2, '$$...$$ and ```math render as display math')
    const mathEl = view.host.querySelector('.dsb-math-inline')
    assert.equal(mathEl?.textContent.includes('class="katex"'), true, 'KaTeX markup rendered')
    // Indented code block and blockquoted code blocks keep literal text both displayed and copied.
    const preBlocks = Array.from(view.host.querySelectorAll('pre'))
    const indentedPre = preBlocks.find(el => el.textContent.includes('indented'))
    assert.ok(indentedPre?.textContent.includes('\\(indented\\)'), 'indented code block displays literal LaTeX delimiters')
    const indentedCopy = indentedPre?.parentNode?.querySelector('.md-copy')
    await React.act(async () => { clickEl(indentedCopy); await Promise.resolve() })
    assert.equal(copied.at(-1), 'literal \\(indented\\) code', 'indented code block copies literal LaTeX delimiters')
    const quotedIndentedPre = preBlocks.find(el => el.textContent.includes("echo '$5 and $10'"))
    assert.ok(quotedIndentedPre, 'quoted indented code block displays unescaped $5 and $10')
    assert.equal(quotedIndentedPre.textContent.includes('\\$5'), false, 'quoted indented code block has no extra backslash')
    await React.act(async () => { clickEl(quotedIndentedPre.parentNode?.querySelector('.md-copy')); await Promise.resolve() })
    assert.equal(copied.at(-1), "echo '$5 and $10'", 'quoted indented code block copies without extra backslash')
    const quotedFencePre = preBlocks.find(el => el.textContent.trim() === '$5 and $10')
    assert.ok(quotedFencePre, 'quoted tilde-fenced code block displays unescaped $5 and $10')
    await React.act(async () => { clickEl(quotedFencePre.parentNode?.querySelector('.md-copy')); await Promise.resolve() })
    assert.equal(copied.at(-1), '$5 and $10', 'quoted tilde-fenced code block copies without extra backslash')
    const hljsCode = view.host.querySelector('.hljs')
    assert.ok(hljsCode?.querySelector('.hljs-keyword'), 'fenced JS code block is syntax highlighted')
    assert.equal(view.host.querySelector('.md-code-lang')?.textContent, 'javascript')
  } finally {
    view.unmount()
  }

  // FilePreview CodeLines highlights code and marks target line.
  const pv = mountDom(React.createElement(FilePreview, {
    file: { kind: 'code', language: 'javascript', name: 'demo.js', path: 'src/demo.js', size: 42, text: 'const a = 1\nexport const b = 2' },
    line: 2,
  }))
  try {
    await flush()
    assert.ok(pv.host.querySelector('.hljs-keyword'), 'FilePreview highlights syntax tokens')
    const targetRow = Array.from(pv.host.querySelectorAll('tr')).find(el => el.getAttribute('data-target-line') !== null)
    assert.ok(targetRow, 'target line row is marked')
    assert.equal(targetRow.querySelector('.dsb-pv-ln')?.textContent, '2')
  } finally {
    pv.unmount()
  }
})

test('WorkspacePaneBody reveals folders in FileTree (including when workspace-read returns kind:dir)', async () => {
  const revealed = []
  const closed = []
  sandbox.__testCall = async (ep, body) => {
    if (ep === 'workspace-read' && body.path === 'app/ui') {
      return { kind: 'dir', name: 'ui', path: 'app/ui', root: '/repo' }
    }
    if (ep === 'workspace-list') {
      if (body.path === '') return { root: '/repo', rootName: 'repo', path: '', truncated: false, entries: [{ name: 'app', path: 'app', kind: 'dir', size: 0, ext: '' }] }
      if (body.path === 'app') return { root: '/repo', rootName: 'repo', path: 'app', truncated: false, entries: [{ name: 'ui', path: 'app/ui', kind: 'dir', size: 0, ext: '' }] }
      if (body.path === 'app/ui') return { root: '/repo', rootName: 'repo', path: 'app/ui', truncated: false, entries: [{ name: 'src', path: 'app/ui/src', kind: 'dir', size: 0, ext: '' }] }
    }
    return {}
  }

  const fakeTeam = {
    actions: {
      openFile() {},
      revealFolder: target => revealed.push(target),
      closeWorkspaceTab: tab => closed.push(tab),
    },
    chat: { on: () => () => {} },
  }

  // Clicking a folder path without trailing `/` triggers workspace-read -> kind:'dir' -> revealFolder.
  const dirView = mountDom(React.createElement(WorkspacePaneBody, {
    sessionId: 'b1',
    panel: { tabs: ['preview'], tab: 'preview', file: 'app/ui', fileSessionId: 'b1' },
    team: fakeTeam,
    visible: true,
  }))
  try {
    await flush(30)
    assert.deepEqual(plain(revealed), [{ path: '/repo/app/ui', sessionId: 'b1' }])
    assert.deepEqual(plain(closed), ['preview'])
  } finally {
    dirView.unmount()
  }

  // normalizeRevealPath: out-of-workspace detection, filesystem root `/`, and Windows case-insensitive root match.
  assert.deepEqual(plain(normalizeRevealPath('/etc/ssh', '/repo')), { status: 'outside', raw: '/etc/ssh' })
  assert.deepEqual(plain(normalizeRevealPath('/', '/repo')), { status: 'outside', raw: '/' })
  assert.deepEqual(plain(normalizeRevealPath('/etc/ssh', '/')), { status: 'ok', path: 'etc/ssh' })
  assert.deepEqual(plain(normalizeRevealPath('/', '/')), { status: 'ok', path: '' })
  assert.deepEqual(plain(normalizeRevealPath('/a/../b', '/')), { status: 'ok', path: 'b' })
  assert.deepEqual(plain(normalizeRevealPath('../outside', '/repo')), { status: 'outside', raw: '../outside' })
  assert.deepEqual(plain(normalizeRevealPath('D:\\other\\dir', 'C:\\Repo')), { status: 'outside', raw: 'D:/other/dir' })
  assert.deepEqual(plain(normalizeRevealPath('c:\\repo\\src\\nested', 'C:\\Repo')), { status: 'ok', path: 'src/nested' })
  assert.deepEqual(plain(normalizeRevealPath('C:\\src\\nested', 'C:\\')), { status: 'ok', path: 'src/nested' })
  assert.deepEqual(plain(normalizeRevealPath('C:\\', 'C:\\')), { status: 'ok', path: '' })
  assert.deepEqual(plain(normalizeRevealPath('D:\\other', 'C:\\')), { status: 'outside', raw: 'D:/other' })
  assert.deepEqual(plain(normalizeRevealPath('C:\\repo', '/')), { status: 'outside', raw: 'C:/repo' })
  assert.deepEqual(plain(normalizeRevealPath('/repo/app/ui', '/repo')), { status: 'ok', path: 'app/ui' })

  // Opening FileTree with revealDir expands ancestors, flashes reveal highlight, rejects out-of-workspace
  // paths with an explicit alert, and consumes dotfolder reveals once so Hide dotfiles works cleanly.
  const dotListCalls = []
  sandbox.__testCall = async (ep, body) => {
    if (ep === 'workspace-list') {
      dotListCalls.push([body.path, body.includeHidden])
      if (body.path === '') {
        const entries = [{ name: 'app', path: 'app', kind: 'dir', size: 0, ext: '' }]
        if (body.includeHidden) entries.unshift({ name: '.github', path: '.github', kind: 'dir', size: 0, ext: '' })
        return { root: '/repo', rootName: 'repo', path: '', truncated: false, entries }
      }
      if (body.path === 'app') return { root: '/repo', rootName: 'repo', path: 'app', truncated: false, entries: [{ name: 'ui', path: 'app/ui', kind: 'dir', size: 0, ext: '' }] }
      if (body.path === 'app/ui') return { root: '/repo', rootName: 'repo', path: 'app/ui', truncated: false, entries: [{ name: 'src', path: 'app/ui/src', kind: 'dir', size: 0, ext: '' }] }
      if (body.path === '.github') return { root: '/repo', rootName: 'repo', path: '.github', truncated: false, entries: [] }
    }
    return {}
  }

  const treeView = mountDom(React.createElement(WorkspacePaneBody, {
    sessionId: 'b1',
    panel: { tabs: ['files'], tab: 'files', revealDir: 'app/ui', revealNonce: 1 },
    team: fakeTeam,
    visible: true,
  }))
  try {
    await flush(50)
    const row = Array.from(treeView.host.querySelectorAll('.dsb-ft-row')).find(el => el.getAttribute('data-tree-path') === 'app/ui')
    assert.ok(row, 'nested folder app/ui expanded and rendered in FileTree')
    assert.equal(row.getAttribute('data-revealed') !== null, true, 'revealed folder flashes highlight')

    // Revealing an out-of-workspace path surfaces an explicit alert notice without hiding the tree.
    treeView.update(React.createElement(WorkspacePaneBody, {
      sessionId: 'b1',
      panel: { tabs: ['files'], tab: 'files', revealDir: '/etc/ssh', revealNonce: 2 },
      team: fakeTeam,
      visible: true,
    }))
    await flush(50)
    const alert = treeView.host.querySelector('.dsb-ft-notice')
    assert.ok(alert?.textContent.includes('/etc/ssh'), 'out-of-workspace path shows explicit alert notice')

    // Revealing `.github` turns hidden files on once; clicking Hide dotfiles keeps them off without replaying reveal.
    treeView.update(React.createElement(WorkspacePaneBody, {
      sessionId: 'b1',
      panel: { tabs: ['files'], tab: 'files', revealDir: '.github', revealNonce: 3 },
      team: fakeTeam,
      visible: true,
    }))
    await flush(60)
    const hideBtn = findBtn(treeView.host, el => el.textContent === 'Hide dotfiles')
    assert.ok(hideBtn, 'dotfolder reveal enables dotfiles')
    await React.act(async () => { clickEl(hideBtn) })
    await flush(60)
    const showBtn = findBtn(treeView.host, el => el.textContent === 'Show hidden')
    assert.ok(showBtn, 'Hide dotfiles stays off and does not replay previous dotfolder reveal')
  } finally {
    treeView.unmount()
  }
})

test('every t() key in app/ui/src exists across all supported locales and previously hardcoded English translates', async () => {
  await loadAllLocales()
  const dir = new URL('../ui/src/', import.meta.url)
  const locales = ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']
  const missing = []
  for (const name of readdirSync(dir).filter(f => f.endsWith('.js'))) {
    const text = readFileSync(new URL(name, dir), 'utf8')
    for (const m of text.matchAll(/\bt\(\s*(['"])((?:\\.|(?!\1).)*)\1/g)) {
      const key = m[2].replace(/\\(['"])/g, '$1')
      for (const loc of locales) {
        if (!Object.hasOwn(DICTIONARY[loc] ?? {}, key)) missing.push(`${loc}:${name}: ${key}`)
      }
    }
    for (const m of text.matchAll(/labelKey:\s*(['"])((?:\\.|(?!\1).)*)\1/g)) {
      const key = m[2].replace(/\\(['"])/g, '$1')
      for (const loc of locales) {
        if (!Object.hasOwn(DICTIONARY[loc] ?? {}, key)) missing.push(`${loc}:${name}: ${key}`)
      }
    }
  }
  assert.deepEqual(missing, [])

  // Verify previously hardcoded strings translate in zh.
  let active = 'zh'
  const dicts = new Map()
  const off = installLocale({
    getLocale: () => ({ active, locales: [] }),
    addLanguage: () => () => {},
    register: (ns, localeOrMap, dict) => {
      if (!dicts.has(ns)) dicts.set(ns, new Map())
      const map = dicts.get(ns)
      if (typeof localeOrMap === 'string') map.set(localeOrMap.toLowerCase(), dict)
      else for (const [k, v] of Object.entries(localeOrMap ?? {})) map.set(k.toLowerCase(), v)
      return () => dicts.delete(ns)
    },
    bind: ns => (key, params) => {
      const val = dicts.get(ns)?.get(active.toLowerCase())?.[key] ?? key
      return params ? val.replace(/\{(\w+)\}/g, (_, k) => String(params[k])) : val
    },
  })
  try {
    assert.equal(t('No newline at end of file'), '文件末尾无换行符')
    assert.equal(t('Column {n}', { n: 3 }), '第 3 列')
    assert.equal(t('Binary'), '二进制')
    assert.equal(t('Large'), '大文件')
  } finally {
    off()
  }
})

test('W6 Markdown details: upstream CJK strong parity, zero non-prose leaks, single-tilde disabled, and math/table copy serialization', async () => {
  await ensureKatex()

  // 1. Desktop CJK strong handles both closing-side (matching upstream DSH `cjkFriendlyStrong`)
  //    and opening-side CJK punctuation (`预算先写**「待报价」**，`, `WWST**「认证」**API`),
  //    while keeping pure ASCII CommonMark, single-tilde disabled, and non-prose contexts leak-free.
  const collectStrongText = (mdast) => {
    const out = []
    const plain = n => (n.value ?? (Array.isArray(n.children) ? n.children.map(plain).join('') : ''))
    const walk = (n) => {
      if (!n || typeof n !== 'object') return
      if (n.type === 'strong') { out.push(plain(n)); return }
      if (Array.isArray(n.children)) n.children.forEach(walk)
    }
    walk(mdast)
    return out
  }
  const paritySamples = [
    '**“重要”**内容',
    '前缀 **“重要”**内容',
    '中文**重要！**后续',
    '中文**步骤（一）**说明',
    '前缀 **「含`code`标题」**后续',
    '\\*\\*重要！\\*\\*后续',
    '[x](https://example.com "中文**重要！**后续")',
    '[x](<https://example.com/中文**重要！**后续>)',
    'visit www.这是.com/普通**词**/末尾',
    '![中文**重要！**后续](https://example.com/a.png)',
    '<div>中文**重要！**后续</div>',
    '行内公式 $中文**+1$ 结束',
    '用户\u200A窄空格\uE000\uE001私用区⚠️表情与中文**重点！**后续',
  ]
  for (const sample of paritySamples) {
    const upstreamAst = dshFromMarkdown(sample, {
      extensions: [dshGfm({ singleTilde: false }), dshCjkFriendlyStrong(), dshMath()],
      mdastExtensions: [dshGfmFromMarkdown(), dshMathFromMarkdown()],
    })
    const expectedStrongs = collectStrongText(upstreamAst)
    const sampleView = mountDom(React.createElement(MarkdownText, {
      text: sample,
      labels: { code: { copyLabel: 'Copy', copiedLabel: 'Copied' } },
    }))
    try {
      const actualStrongs = Array.from(sampleView.host.querySelectorAll('strong')).map(el => el.textContent)
      assert.deepEqual(actualStrongs, expectedStrongs, `desktop must match upstream DSH cjkFriendlyStrong for: ${sample}`)
    } finally {
      sampleView.unmount()
    }
  }

  // Opening-side and bidirectional CJK punctuation strong cases (beyond upstream close-only),
  // plus negative matrix for non-opening punctuation (`@`, `#`, `/`, `-`, `%`, `&`) and pure ASCII.
  const bidirectionalSamples = [
    { md: '预算先写**「三星 Find 接入与认证：待报价」**，三星自家', strong: ['「三星 Find 接入与认证：待报价」'], em: [], literalStars: false },
    { md: '主张写**「宠物走失时，借助附近参与网络的 Galaxy 设备辅助查找」**。', strong: ['「宠物走失时，借助附近参与网络的 Galaxy 设备辅助查找」'], em: [], literalStars: false },
    { md: '这是**“重要”**内容', strong: ['“重要”'], em: [], literalStars: false },
    { md: '支持**（可选）**功能与**(括号)**说明', strong: ['（可选）', '(括号)'], em: [], literalStars: false },
    { md: '中文**"引号"**后面', strong: ['"引号"'], em: [], literalStars: false },
    { md: '运行**`npm test`**验证与中文**`code`**后续', strong: ['npm test', 'code'], em: [], literalStars: false },
    { md: '中文**[链接](https://example.com)**后续', strong: ['链接'], em: [], literalStars: false },
    { md: 'WWST**「认证」**API 和 2026**（草案）**v2', strong: ['「认证」', '（草案）'], em: [], literalStars: false },
    { md: '**中文**「补充」**更多**', strong: ['中文', '更多'], em: [], literalStars: false },
    { md: '*一**中文**，后面*', strong: ['中文'], em: ['一中文，后面'], literalStars: false },
    { md: '中文**@mention**后续', strong: [], em: [], literalStars: true },
    { md: '中文**#tag**后续', strong: [], em: [], literalStars: true },
    { md: '中文**/tmp**后续', strong: [], em: [], literalStars: true },
    { md: '中文**-flag**后续', strong: [], em: [], literalStars: true },
    { md: '中文**%s**后续', strong: [], em: [], literalStars: true },
    { md: '中文**&foo**后续', strong: [], em: [], literalStars: true },
    { md: 'foo**(bar)**baz', strong: [], em: [], literalStars: true },
    { md: '**foo(bar)**baz', strong: [], em: [], literalStars: true },
  ]
  for (const { md: sample, strong: expectedStrongs, em: expectedEms, literalStars } of bidirectionalSamples) {
    const sampleView = mountDom(React.createElement(MarkdownText, {
      text: sample,
      labels: { code: { copyLabel: 'Copy', copiedLabel: 'Copied' } },
    }))
    try {
      const actualStrongs = Array.from(sampleView.host.querySelectorAll('strong')).map(el => el.textContent)
      const actualEms = Array.from(sampleView.host.querySelectorAll('em')).map(el => el.textContent)
      assert.deepEqual(actualStrongs, expectedStrongs, `bidirectional CJK strong for: ${sample}`)
      assert.deepEqual(actualEms, expectedEms, `no accidental <em> for: ${sample}`)
      assert.equal(sampleView.host.textContent.includes('**'), literalStars, `literal ** expectation for: ${sample}`)
    } finally {
      sampleView.unmount()
    }
  }

  const md = [
    '前缀 **“重要”**内容，还有中文**重点！**后续和前缀 **「含`code`标题」**后续，以及预算先写**「待报价」**，还有\\*\\*重要！\\*\\*后续。',
    '',
    '耗时约~100ms到~200ms，而~~已删除~~保留删除线。',
    '',
    '链接 [x](https://example.com "中文**重点！**后续") 与 [y](<https://example.com/这是**「y」**>) 与 visit www.这是.com/普通**词**/末尾 与 ![这是**「y」**](https://example.com/pic.png)。',
    '',
    '<div>这是**「y」**内容</div>',
    '',
    '原文保留：\u200A窄空格、\uE000\uE001私用区、⚠️❤️1️⃣变体选择符。',
    '',
    '行内公式 $E = mc^2$ 与块级公式：',
    '',
    '$$',
    'a^2 + b^2 = c^2',
    '$$',
    '',
    '```js',
    'const x = 1',
    '```',
    '',
    '| A | B |',
    '| --- | --- |',
    '| $x$ | $y$ |',
    '| 1 | 2 |',
  ].join('\n')

  const view = mountDom(React.createElement(MarkdownText, {
    text: md,
    labels: { code: { copyLabel: 'Copy', copiedLabel: 'Copied' } },
  }))
  try {
    await flush()
    const strongs = Array.from(view.host.querySelectorAll('strong')).map(el => el.textContent)
    assert.deepEqual(strongs, ['“重要”', '重点！', '「含code标题」', '「待报价」'])
    assert.ok(view.host.textContent.includes('**重要！**后续'), 'escaped asterisks stay literal')
    const dels = Array.from(view.host.querySelectorAll('del')).map(el => el.textContent)
    assert.deepEqual(dels, ['已删除'], 'single ~ never triggers strikethrough while ~~ still works')
    assert.ok(view.host.textContent.includes('~100ms到~200ms'))
    // Non-prose link title / angle-bracket href / GFM autolink / image alt / user special chars stay intact.
    const anchors = Array.from(view.host.querySelectorAll('a'))
    assert.equal(anchors[0]?.getAttribute('title'), '中文**重点！**后续')
    assert.equal(/%EE%80|%E2%80%8A/i.test(anchors[1]?.getAttribute('href') ?? ''), false)
    const autolink = anchors.find(a => (a.getAttribute('href') ?? '').includes('www.'))
    assert.ok(autolink?.getAttribute('href')?.endsWith('/%E6%9C%AB%E5%B0%BE'), `GFM autolink intact: ${autolink?.getAttribute('href')}`)
    assert.equal(view.host.querySelector('img')?.getAttribute('alt'), '这是「y」')
    assert.ok(view.host.textContent.includes('\u200A窄空格、\uE000\uE001私用区、⚠️❤️1️⃣变体选择符'))

    // 2. Copy selection restores `$...$` and `$$...$$` for math nodes, returns null for plain text.
    const mdRoot = view.host.querySelector('.md_markdown')
    const inlineMath = mdRoot.querySelector('[data-math-inline]')
    const blockMath = mdRoot.querySelector('[data-math-display]')
    assert.ok(inlineMath && blockMath)

    // Selection inside a single inline math node.
    const insideSel = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({ commonAncestorContainer: inlineMath, startContainer: inlineMath, endContainer: inlineMath }),
    }
    assert.equal(serializeMathCopySelection(insideSel, mdRoot), '$E = mc^2$')

    // Selection inside a display math node.
    const blockSel = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({ commonAncestorContainer: blockMath, startContainer: blockMath, endContainer: blockMath }),
    }
    assert.equal(serializeMathCopySelection(blockSel, mdRoot), '$$a^2 + b^2 = c^2$$')

    // Selection spanning prose + inline math via cloned fragment.
    const mixedFrag = document.createElement('div')
    mixedFrag.appendChild(document.createTextNode('Formula: '))
    const clonedInline = document.createElement('span')
    clonedInline.setAttribute('data-math-inline', '')
    clonedInline.setAttribute('data-tex', 'E = mc^2')
    clonedInline.textContent = 'rendered'
    mixedFrag.appendChild(clonedInline)
    mixedFrag.appendChild(document.createTextNode(' end'))
    const mixedSel = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({
        commonAncestorContainer: mdRoot,
        startContainer: mdRoot,
        endContainer: mdRoot,
        cloneContents: () => mixedFrag,
      }),
    }
    assert.equal(serializeMathCopySelection(mixedSel, mdRoot), 'Formula: $E = mc^2$ end')

    // Plain-text selection without any math leaves native copy untouched.
    const plainFrag = document.createElement('div')
    plainFrag.appendChild(document.createTextNode('Just plain prose'))
    const plainSel = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({
        commonAncestorContainer: mdRoot,
        startContainer: mdRoot,
        endContainer: mdRoot,
        cloneContents: () => plainFrag,
      }),
    }
    assert.equal(serializeMathCopySelection(plainSel, mdRoot), null)

    // 3. Real rendered GFM table (`<thead>` + `<tbody>`) keeps newlines between header and body rows.
    const renderedTable = mdRoot.querySelector('table')
    assert.ok(renderedTable && renderedTable.querySelector('thead') && renderedTable.querySelector('tbody'))
    const tableSel = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({
        commonAncestorContainer: mdRoot,
        startContainer: mdRoot,
        endContainer: mdRoot,
        cloneContents: () => renderedTable,
      }),
    }
    assert.equal(serializeMathCopySelection(tableSel, mdRoot), 'A\tB\n$x$\t$y$\n1\t2')

    // Partial selection inside `<table>` whose `cloneContents()` returns direct `[<thead>, <tbody>]`
    // in a DocumentFragment (no outer `<table>` wrapper), plus `<tfoot>`.
    const cloneDom = (node) => {
      if (node.nodeType === 3) return document.createTextNode(node.nodeValue)
      const el = document.createElement(node.localName)
      for (const [k, v] of node._attrs) el.setAttribute(k, v)
      for (const child of node.childNodes) el.appendChild(cloneDom(child))
      return el
    }
    const partialTableFrag = document.createDocumentFragment()
    partialTableFrag.appendChild(cloneDom(renderedTable.querySelector('thead')))
    partialTableFrag.appendChild(cloneDom(renderedTable.querySelector('tbody')))
    const tfoot = document.createElement('tfoot')
    const footRow = document.createElement('tr')
    const ft1 = document.createElement('td'); ft1.textContent = 'Sum'
    const ft2 = document.createElement('td')
    const footMath = document.createElement('span')
    footMath.setAttribute('data-math-inline', '')
    footMath.setAttribute('data-tex', 'x+y')
    footMath.textContent = 'x+y'
    ft2.appendChild(footMath)
    footRow.appendChild(ft1); footRow.appendChild(ft2)
    tfoot.appendChild(footRow)
    partialTableFrag.appendChild(tfoot)
    const partialTableSel = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({
        commonAncestorContainer: renderedTable,
        startContainer: renderedTable,
        endContainer: renderedTable,
        cloneContents: () => partialTableFrag,
      }),
    }
    assert.equal(serializeMathCopySelection(partialTableSel, mdRoot), 'A\tB\n$x$\t$y$\n1\t2\nSum\t$x+y$')

    // Selection across a single `<tr>` (DocumentFragment with direct `<td>` children) separates cells with \t.
    const singleRowFrag = document.createDocumentFragment()
    const firstBodyRow = renderedTable.querySelector('tbody').querySelectorAll('tr')[0]
    const bodyCells = firstBodyRow.querySelectorAll('td')
    singleRowFrag.appendChild(cloneDom(bodyCells[0]))
    singleRowFrag.appendChild(cloneDom(bodyCells[1]))
    const singleRowSel = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({
        commonAncestorContainer: firstBodyRow,
        startContainer: bodyCells[0],
        endContainer: bodyCells[1],
        cloneContents: () => singleRowFrag,
      }),
    }
    assert.equal(serializeMathCopySelection(singleRowSel, mdRoot), '$x$\t$y$')

    // Empty `<thead>` followed by multiple `<tbody>` groups keeps one newline per row and no leading blank line.
    const multiBodyTable = document.createElement('table')
    multiBodyTable.appendChild(document.createElement('thead'))
    const tbody1 = document.createElement('tbody')
    tbody1.appendChild(cloneDom(firstBodyRow))
    const tbody2 = document.createElement('tbody')
    const secondBodyRow = renderedTable.querySelector('tbody').querySelectorAll('tr')[1]
    tbody2.appendChild(cloneDom(secondBodyRow))
    multiBodyTable.appendChild(tbody1)
    multiBodyTable.appendChild(tbody2)
    const multiBodySel = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({
        commonAncestorContainer: mdRoot,
        startContainer: mdRoot,
        endContainer: mdRoot,
        cloneContents: () => multiBodyTable,
      }),
    }
    assert.equal(serializeMathCopySelection(multiBodySel, mdRoot), '$x$\t$y$\n1\t2')

    // Selection across real rendered prose + code block toolbar + GFM table skips chrome and keeps row newlines.
    const fullSel = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({
        commonAncestorContainer: mdRoot,
        startContainer: mdRoot,
        endContainer: mdRoot,
        cloneContents: () => mdRoot,
      }),
    }
    const fullOut = serializeMathCopySelection(fullSel, mdRoot)
    assert.equal(fullOut.includes('jsCopy'), false, `copy must skip code toolbar chrome, got: ${JSON.stringify(fullOut)}`)
    assert.equal(fullOut.includes('Copy'), false, `copy must skip buttons, got: ${JSON.stringify(fullOut)}`)
    assert.ok(fullOut.includes('const x = 1'), 'code content is preserved')
    assert.ok(fullOut.includes('$E = mc^2$'), 'inline math restored')
    assert.ok(fullOut.includes('$$a^2 + b^2 = c^2$$'), 'display math restored')
    assert.ok(fullOut.includes('A\tB\n$x$\t$y$\n1\t2'), `table rows across thead/tbody must keep newlines, got: ${JSON.stringify(fullOut)}`)
  } finally {
    view.unmount()
  }
})

test('W6 assistant image blocks and cumulative turn thinking duration work across multi-step and paginated turns', async () => {
  const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0s0AAAAASUVORK5CYII='
  const imageRpcCalls = []
  const thinkingRpcCalls = []
  sandbox.__testCall = async (ep, body) => {
    if (ep === 'image') {
      imageRpcCalls.push(body)
      return { mime: 'image/png', data: tinyPngB64 }
    }
    if (ep === 'thinking') {
      thinkingRpcCalls.push(body)
      return { ms: 9000 }
    }
    if (ep === 'engine-feedback-list') return { available: false, items: [] }
    return {}
  }

  // 1. Multi-step turn accumulates reasoningMs across committed steps and feeds priorReasoningMs to live writing.
  const multiStepLog = {
    header: { cwd: '/repo' },
    events: [
      { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } },
      {
        seq: 2, time: 3000, type: 'assistant/message',
        data: {
          turn: 1, step: 1,
          message: { content: [{ type: 'reasoning', text: 'Step 1 thought' }] },
          stream: [{ type: 'reasoning-chunks', time0: 1000, dt: [1000, 1000], texts: ['a', 'b'] }],
        },
      },
      {
        seq: 3, time: 7000, type: 'assistant/message',
        data: {
          turn: 1, step: 2,
          message: {
            content: [
              { type: 'reasoning', text: 'Step 2 thought\n\n**Final** check' },
              { type: 'text', text: 'Here is the generated image:' },
              { type: 'image', attachment: { attachmentId: 'att-asst-1', name: 'chart.png' } },
            ],
          },
          stream: [{ type: 'reasoning-chunks', time0: 4000, dt: [1500, 1500], texts: ['c', 'd'] }],
        },
      },
      // Image-only assistant reply (no text block).
      {
        seq: 4, time: 8000, type: 'assistant/message',
        data: {
          turn: 1, step: 3,
          message: { content: [{ type: 'image', attachment: { attachmentId: 'att-asst-2', name: 'only.png' } }] },
        },
      },
    ],
    writing: null,
  }
  const rows = buildSessionRows(multiStepLog, { sessionId: 'b1' })
  const asstRows = rows.filter(r => r.kind === 'assistant')
  assert.equal(asstRows.length, 3)
  assert.equal(asstRows[0].turnReasoningMs, 5000, 'turn cumulative reasoning sums step 1 (2000ms) + step 2 (3000ms)')
  assert.equal(asstRows[1].turnReasoningMs, 5000)
  assert.equal(asstRows[1].images.length, 1)
  assert.equal(asstRows[1].images[0].attachment.attachmentId, 'att-asst-1')
  assert.equal(asstRows[2].texts.length, 0)
  assert.equal(asstRows[2].images.length, 1, 'image-only assistant message is preserved')

  const roster = { bots: [{ id: 'b1', name: 'Chief', sessions: ['b1'] }], byId: { b1: { id: 'b1', name: 'Chief' } }, rooms: [], roomsById: {}, prefs: { thinking: true } }
  const actions = { openSession() {}, openFile() {}, revealFolder() {}, notice() {}, toggleReaction() {} }
  const view = mountDom(React.createElement(SessionTranscript, {
    log: multiStepLog,
    sessionId: 'b1',
    bot: roster.byId.b1,
    roster,
    actions,
    classic: false,
  }))
  try {
    await flush(40)
    assert.deepEqual(imageRpcCalls.map(c => c.attachmentId), ['att-asst-1', 'att-asst-2'])
    const asstImgContainers = Array.from(view.host.querySelectorAll('.dsb-asst-images'))
    const asstImgs = asstImgContainers.flatMap(el => Array.from(el.querySelectorAll('img')))
    assert.equal(asstImgs.length, 2, 'both assistant images render in Bot mode')
    const thinkTimes = Array.from(view.host.querySelectorAll('.bt-think-time')).map(el => el.textContent)
    assert.ok(thinkTimes.some(txt => txt.includes('5s')), `expected cumulative 5s thinking time, got ${thinkTimes.join(', ')}`)
    const previews = Array.from(view.host.querySelectorAll('.bt-think-preview')).map(el => el.textContent)
    assert.deepEqual(previews, [], 'collapsed thinking row omits inline preview text')
  } finally {
    view.unmount()
  }

  // 2. Paginated multi-step turn missing its start deduplicates and caches `thinking` RPC across rows and remounts.
  const slicedLog = {
    header: { cwd: '/repo' },
    events: [
      {
        seq: 20, time: 9000, type: 'assistant/message',
        data: {
          turn: 3, step: 2,
          message: { content: [{ type: 'reasoning', text: 'Middle step' }] },
          stream: [{ type: 'reasoning-chunks', time0: 8000, dt: [1000], texts: ['x'] }],
        },
      },
      {
        seq: 21, time: 11000, type: 'assistant/message',
        data: {
          turn: 3, step: 3,
          message: { content: [{ type: 'reasoning', text: 'Later step' }, { type: 'text', text: 'Done' }] },
          stream: [{ type: 'reasoning-chunks', time0: 10000, dt: [1000], texts: ['y'] }],
        },
      },
    ],
    writing: null,
  }
  const slicedView = mountDom(React.createElement(SessionTranscript, {
    log: slicedLog,
    sessionId: 'b1',
    bot: roster.byId.b1,
    roster,
    actions,
    classic: false,
  }))
  try {
    await flush(40)
    assert.equal(thinkingRpcCalls.length, 1, 'multiple rows in the same paginated turn share 1 thinking RPC')
    assert.deepEqual(plain(thinkingRpcCalls[0]), { sessionId: 'b1', turn: 3 })
    const slicedTimes = Array.from(slicedView.host.querySelectorAll('.bt-think-time')).map(el => el.textContent)
    assert.ok(slicedTimes.some(txt => txt.includes('9s')), `primary thinking row shows cumulative 9s, got ${slicedTimes.join(', ')}`)
    assert.equal(slicedTimes.filter(txt => txt.includes('9s')).length, 1, 'cumulative turn total is shown once on primary/final reasoning row, not duplicated on every step')
  } finally {
    slicedView.unmount()
  }
  // Remounting same session/turn reuses cached thinking duration with zero extra RPCs.
  const remountedView = mountDom(React.createElement(SessionTranscript, {
    log: slicedLog,
    sessionId: 'b1',
    bot: roster.byId.b1,
    roster,
    actions,
    classic: false,
  }))
  try {
    await flush(40)
    assert.equal(thinkingRpcCalls.length, 1, 'remounting same paginated turn hits shared LRU cache')
  } finally {
    remountedView.unmount()
  }
})

function renderAutolinkSample(text, props) {
  const view = mountDom(React.createElement(MarkdownText, { text, ...props }))
  try {
    return {
      links: Array.from(view.host.querySelectorAll('a')).map(a => a.getAttribute('href')),
      code: Array.from(view.host.querySelectorAll('code')).map(code => code.textContent),
      text: view.host.textContent,
    }
  } finally {
    view.unmount()
  }
}

test('desktop GFM bare links stop at CJK punctuation and restore inline code', () => {
  const url = 'https://github.com/Fei-Craft/DS-Bot/pull/3143'
  const source = '- **PR Link**：' + url + '（`fix(local-agents): isolate Kimi ACP sessions per process`，`RiomQAQ:fix/3119-kimi-session-per-process` → `Fei-Craft/DS-Bot:dev`，允许维护者编辑）'
  const code = ['fix(local-agents): isolate Kimi ACP sessions per process', 'RiomQAQ:fix/3119-kimi-session-per-process', 'Fei-Craft/DS-Bot:dev']
  for (const props of [{}, { onOpenFile() {} }]) {
    assert.deepEqual(renderAutolinkSample(source, props).links, [url])
    assert.deepEqual(renderAutolinkSample(source, props).code, code)
  }

  for (const char of '（）、，。：；！？《》【】「」『』“”‘’〈〉〔〕〖〗') {
    for (const link of ['https://example.com', 'https://example.com/a', 'WWW.example.com/a']) {
      const href = link.startsWith('WWW') ? 'http://' + link : link
      for (const [prefix, suffix] of [['', ''], ['', '说明'], ['', '`code`'], ['.', '说明']]) {
        const input = link + prefix + char + suffix
        const rendered = renderAutolinkSample(input)
        assert.deepEqual(rendered.links, [href], input)
        assert.equal(rendered.text, input.replaceAll('`', ''), input)
      }
    }
  }

  const urlRoot = 'https://example.com'
  assert.deepEqual(renderAutolinkSample('（见 ' + urlRoot + '/a.）').links, [urlRoot + '/a'])
  assert.deepEqual(renderAutolinkSample('"' + urlRoot + '/a."文字').links, [urlRoot + '/a'])
  const direct = renderAutolinkSample(urlRoot + '/a.`code`')
  assert.deepEqual(direct.links, [urlRoot + '/a'])
  assert.deepEqual(direct.code, ['code'])
  assert.deepEqual(renderAutolinkSample('www.example.com（说明）').links, ['http://www.example.com'])
})

test('desktop GFM fallback handles decoded URL prefixes without swallowing delimiters', () => {
  // A character reference at the start bypasses the micromark URL construct.
  for (const [prefix, link] of [['&#104;ttps://example.com', 'https://example.com'], ['&#119;ww.example.com', 'http://www.example.com']]) {
    for (const char of '（）、，。：；！？《》【】「」『』“”‘’〈〉〔〕〖〗`"') {
      const rendered = renderAutolinkSample('**' + prefix + '/a.' + char + '说明**')
      assert.deepEqual(rendered.links, [link + '/a'], char)
      assert.ok(rendered.text.endsWith('/a.' + char + '说明'), char)
    }
  }
  const escapedQuote = renderAutolinkSample('&#104;ttps://example.com/a.&#34;说明，&#119;ww.example.org/次页')
  assert.deepEqual(escapedQuote.links, ['https://example.com/a', 'http://www.example.org/%E6%AC%A1%E9%A1%B5'])
  assert.equal(renderAutolinkSample('&#104;ttps://example.com/a\\`说明').links[0], 'https://example.com/a')
  for (const tail of ['.）', 'Foo_(bar).）', '}）', '~）', '&&（']) {
    const plain = renderAutolinkSample('https://example.com/a' + tail)
    const decoded = renderAutolinkSample('&#104;ttps://example.com/a' + tail)
    assert.deepEqual(decoded, plain, tail)
  }
})

test('desktop GFM bare URL boundaries preserve links, code, and other GFM syntax', () => {
  const url = 'https://example.com'
  const examples = [
    'https://zh.wikipedia.org/wiki/中文',
    url + '/かな/한글?q=测试#章节',
    url + '/%EF%BC%88x%EF%BC%89',
    url + '/Foo_(bar)',
    url + '/a?x=1&y=2#section',
    url + ':8443/a',
    url + '/%22%60',
  ]
  for (const link of examples) {
    assert.deepEqual(renderAutolinkSample(link + '。').links, [encodeURI(link).replaceAll('%25', '%')])
  }
  const explicit = url + '/詞（消歧義）'
  const encoded = encodeURI(explicit)
  assert.deepEqual(renderAutolinkSample('[词](' + explicit + ') <' + explicit + '>').links, [encoded, encoded])
  const fileLink = mountDom(React.createElement(MarkdownText, {
    text: '[文档](/Users/Shared/DS%20Bot/url)',
    onOpenFile() {},
  }))
  try {
    const chip = fileLink.host.querySelector('.dsb-file-ref')
    assert.equal(chip?.textContent, '文档')
    assert.equal(chip.getAttribute('title'), '/Users/Shared/DS Bot/url')
  } finally {
    fileLink.unmount()
  }
  const literal = url + '/a。（示例）'
  assert.deepEqual(renderAutolinkSample('```text\n' + literal + '\n```').code, [literal + '\n'])
  // Desktop intentionally links URLs in inline code; its entire literal value still owns the span.
  assert.deepEqual(renderAutolinkSample('`' + literal + '`').code, [literal])
  assert.deepEqual(renderAutolinkSample('help@example.com help&#64;example.com').links, ['mailto:help@example.com', 'mailto:help@example.com'])
  assert.deepEqual(renderAutolinkSample('[bad](javascript:alert%281%29)').links, [''])
  const view = mountDom(React.createElement(MarkdownText, {
    text: '~~del~~ ~plain~\n\n| a | b |\n| - | - |\n| c | d |\n\n- [x] checked\n\nref[^1]\n\n[^1]: note',
  }))
  try {
    assert.equal(view.host.querySelector('del')?.textContent, 'del')
    assert.match(view.host.textContent, /~plain~/)
    assert.ok(view.host.querySelector('table'))
    assert.ok(view.host.querySelector('.task-list-item')?.querySelector('input'))
    assert.ok(view.host.querySelector('[data-footnotes]'))
  } finally {
    view.unmount()
  }
})

test('desktop fallback scans later bare URLs after an early token end or rejected match', () => {
  for (const [source, expected] of [
    ['[见 https://a.com<https://b.com，说明]', ['https://a.com', 'https://b.com']],
    ['&#104;ttps://a.com<https://b.com，说明', ['https://a.com', 'https://b.com']],
    ['（www.a.com<www.b.com，说明）', ['http://www.a.com', 'http://www.b.com']],
    ['&#119;ww.a.com<www.b.com，说明', ['http://www.a.com', 'http://www.b.com']],
    ['&#104;ttps://a.com](&#104;ttps://b.com，说明', ['https://a.com', 'https://b.com']],
    ['&#104;ttps://a.com](https://b.com，说明', ['https://a.com', 'https://b.com']],
    ['&#104;ttps://_a.com<&#104;ttps://b.com，说明', ['https://b.com']],
  ]) {
    const rendered = renderAutolinkSample(source)
    assert.deepEqual(rendered.links, expected, source)
    const plain = source.replaceAll('&#104;', 'h').replaceAll('&#119;', 'w')
    assert.equal(rendered.text, plain, source)
  }
})

test('desktop fallback keeps bracket and emphasis syntax from decoding as Markdown again', () => {
  const url = 'https://example.com/a/*b*/c?x=&copy;&y=*literal*/end'
  const source = '&#104;ttps://example.com/a/&#42;b&#42;/c?x=&#38;copy;&#38;y=&#42;literal&#42;/end，说明'
  const view = renderAutolinkSample(source)
  assert.deepEqual(view.links, [url])
  assert.equal(view.text, url + '，说明')

  // An invalid first candidate can expose a second URL in decoded bracket text.
  const second = '[&#104;ttps://_a.com<&#104;ttps://example.com/a&#42;b&#42;&#38;copy;?x=1，说明]'
  const expected = 'https://example.com/a*b*&copy;?x=1'
  assert.deepEqual(renderAutolinkSample(second).links, [expected])
  assert.equal(renderAutolinkSample(second).text, '[https://_a.com<' + expected + '，说明]')
})

test('desktop GFM finds its syntax and AST extensions with another plugin in between', () => {
  for (const shape of ['nested', 'flat']) {
    let originalText
    let originalAst
    let originalTransforms
    let unrelatedSyntax
    let unrelatedAst
    function between() {
      const data = this.data()
      originalText = data.micromarkExtensions[0].text[104]
      const gfm = data.fromMarkdownExtensions[0]
      originalAst = gfm.find(extension => extension.enter?.literalAutolink)
      originalTransforms = originalAst.transforms
      unrelatedSyntax = { text: {} }
      unrelatedAst = { transforms: [tree => tree] }
      data.micromarkExtensions.push(unrelatedSyntax)
      data.fromMarkdownExtensions = shape === 'nested' ? [[gfm], unrelatedAst] : [...gfm, unrelatedAst]
    }
    const processor = unified().use(remarkParse).use(remarkGfm).use(between).use(remarkCjkAutolink)
    const [paragraph] = processor.parse('https://a.com（甲） &#119;ww.b.com，乙').children
    assert.deepEqual(paragraph.children.filter(node => node.type === 'link').map(node => node.url), [
      'https://a.com', 'http://www.b.com',
    ])
    const data = processor.data()
    assert.equal(data.micromarkExtensions.at(-1), unrelatedSyntax)
    assert.equal(data.fromMarkdownExtensions.at(-1), unrelatedAst)
    assert.equal(originalText.find(construct => construct.name === 'protocolAutolink').tokenize.name, 'tokenizeProtocolAutolink')
    assert.equal(originalAst.transforms, originalTransforms)
    assert.equal(originalTransforms[0].name, 'transformGfmAutolinkLiterals')
  }
})

test('desktop GFM terminates URL tokens and fallback links at full-width punctuation variants', () => {
  for (const char of '［］｛｝＂＇｀〝〟〘〙〚〛') {
    for (const prefix of ['https://example.com', '&#104;ttps://example.com']) {
      const source = prefix + '/a.' + char + '说明'
      const rendered = renderAutolinkSample(source)
      assert.deepEqual(rendered.links, ['https://example.com/a'], source)
      assert.equal(rendered.text, 'https://example.com/a.' + char + '说明', source)
    }
  }
})
