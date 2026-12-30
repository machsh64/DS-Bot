import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const approvalCardCss = readFileSync(new URL('../../ds-bot/src/client/approval-card.js', import.meta.url), 'utf8')

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { PartialArguments } from '@deepseek-ai/dsh-util-values'
      export { createSlotRegistry } from './ui/src/slots.js'
      export { ToolCallCard, AutoReviewDeniedCard } from './ui/src/tool-card.js'
      export {
        AskQuestionToolView,
        BUILTIN_TOOL_PRIORITY,
        hasSpillNotice,
        parseAskQuestionState,
        parseExitStatus,
        registerBuiltinToolViews,
      } from './ui/src/builtin-tool-views.js'
      export { SUBAGENT_TOOL_NAMES, BackgroundJobPanel } from './ui/src/subagent-job-tool-views.js'
      export { ApprovalTail, foregroundApprovalsOf } from './ui/src/approval-tail.js'
      export { ChatTail } from './ui/src/chat-tail.js'
      export { makeTailContext } from '../ds-bot/src/client/request-registry.js'
      export { ComposerArea } from './ui/src/composer-area.js'
      export { SubagentLineageBar } from './ui/src/subagent-viewer.js'
      export { ClassicHeader } from './ui/src/classic-sidebar.js'
      export { ClassicQuestionTail, ClassicPlanReviewTail, clearClassicQuestionProgress } from './ui/src/classic-questions.js'
      export { ClassicPlanCard } from './ui/src/classic-plan-view.js'
      export { groupClassicTurnRows } from './ui/src/classic-turn-groups.js'
      export { buildSessionRows } from './ui/src/session-transcript.js'
      export { SessionTranscript, TurnProcessBar } from './ui/src/session-chat.js'
      export { WorkspacePaneBody, buildWorkspaceTabs } from './ui/src/right-panel.js'
      export { createTeam } from './ui/src/team.js'
      export { applyFrame, emptyLog } from '../ds-bot/src/client/session-log.js'
    `,
    resolveDir: appDir,
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  nodePaths: [join(appDir, 'node_modules')],
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'b4-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /\/api\.js$/ }, (args) => {
        if (args.path.includes('ds-bot/src/client/api.js') || args.importer.includes('ds-bot/src/client')) {
          return { path: 'client-api', namespace: 'b4-stub' }
        }
        if (args.path === './api.js' && args.importer.includes('app/ui/src')) {
          return { path: 'app-api', namespace: 'b4-stub' }
        }
        return undefined
      })
      bundler.onLoad({ filter: /^client-api$/, namespace: 'b4-stub' }, () => ({
        contents: `
          export const call = (...args) => globalThis.__b4Call(...args)
          export const callKeepalive = () => {}
          export const hostUrl = p => p
          export const apiBase = () => '/api/bot'
        `,
        loader: 'js',
      }))
      bundler.onLoad({ filter: /^app-api$/, namespace: 'b4-stub' }, () => ({
        contents: `
          export const openFeed = () => () => {}
          export const openSessionFollow = () => ({ close() {}, reopen() {} })
        `,
        loader: 'js',
      }))
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives', namespace: 'b4-stub' }))
      bundler.onLoad({ filter: /^dsh-primitives$/, namespace: 'b4-stub' }, () => ({
        contents: `
          import { createElement as h } from 'react'
          export const MarkdownText = ({ text }) => h('div', { className: 'md-stub' }, text ?? '')
          export const FishLogo = () => h('span', { className: 'fish-stub' })
          export const writeClipboard = async (text) => { globalThis.__b4Clip.push(text); return true }
          export const fileSizeText = (b) => b >= 1024 ? Math.round(b / 1024) + ' KB' : b + ' B'
          export const fileExtension = (n = '') => (n.includes('.') ? n.split('.').pop() : '')
        `,
        loader: 'js',
      }))
      bundler.onResolve({ filter: /code-highlight\.js$/ }, () => ({ path: 'code-hl', namespace: 'b4-stub' }))
      bundler.onLoad({ filter: /^code-hl$/, namespace: 'b4-stub' }, () => ({
        contents: `
          export const normalizeLanguage = l => l || ''
          export const useHighlightedLines = () => null
          export const renderTokenList = () => null
        `,
        loader: 'js',
      }))
      bundler.onResolve({ filter: /workspace-terminal\.js$/ }, () => ({ path: 'ws-term', namespace: 'b4-stub' }))
      bundler.onLoad({ filter: /^ws-term$/, namespace: 'b4-stub' }, () => ({
        contents: 'export const WorkspaceTerminal = () => null',
        loader: 'js',
      }))
    },
  }],
})

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

function createHarness(callHandler = async () => ({})) {
  let active = null
  const clip = []
  const createElement = (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), children: children.flat(Infinity) },
  })
  let idSeq = 0
  const reactStub = {
    createElement,
    createContext: value => ({ Provider: ({ children }) => children, _currentValue: value }),
    useContext: ctx => ctx?._currentValue,
    memo: fn => fn,
    forwardRef: fn => fn,
    Suspense: ({ children }) => children,
    Fragment: ({ children }) => ({ type: 'fragment', props: { children } }),
    Component: class Component {
      constructor(props) { this.props = props; this.state = {} }
      setState(next) { Object.assign(this.state, typeof next === 'function' ? next(this.state) : next) }
    },
    useId() {
      const i = active.i++
      if (!(i in active.s)) active.s[i] = `id-${++idSeq}`
      return active.s[i]
    },
    useState(init) {
      const i = active.i++
      const slots = active.s
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
      const set = (next) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next }
      return [slots[i], set]
    },
    useRef(init) {
      const i = active.i++
      if (!(i in active.s)) active.s[i] = { current: init }
      return active.s[i]
    },
    useMemo(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        active.s[i] = { deps, val: fn() }
      }
      return active.s[i].val
    },
    useCallback: fn => fn,
    useEffect(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        active.e.push({ i, fn, deps, prev })
      }
    },
    useLayoutEffect(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        active.e.push({ i, fn, deps, prev })
      }
    },
    useSyncExternalStore(_sub, getSnap) {
      return getSnap()
    },
  }
  const storageMap = new Map()
  const storage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)) },
    removeItem: k => { storageMap.delete(k) },
    clear: () => { storageMap.clear() },
  }
  const win = {
    location: { origin: 'http://127.0.0.1:41901', href: 'http://127.0.0.1:41901/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false }),
    localStorage: storage,
    innerWidth: 1280,
    innerHeight: 800,
  }
  const doc = {
    body: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} }, toggleAttribute: () => {}, removeAttribute: () => {} },
    documentElement: { dataset: {} },
    hidden: false,
    activeElement: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
  }
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    AbortSignal,
    URL,
    URLSearchParams,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    localStorage: storage,
    sessionStorage: storage,
    window: win,
    document: doc,
    navigator: { platform: 'MacIntel', userAgent: 'Mac OS X' },
    Element: class {},
    HTMLElement: class {},
    __b4Call: callHandler,
    __b4Clip: clip,
    module: { exports: {} },
    exports: {},
    require: (id) => (id === 'react' ? reactStub : id === 'react-dom' ? { createPortal: node => node } : {}),
  }
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)

  function mount(Comp, initialProps) {
    let props = initialProps
    const states = new Map()
    const renderNode = (node, path) => {
      if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
      if (Array.isArray(node)) return node.map((c, idx) => renderNode(c, `${path}.${idx}`))
      if (typeof node.type === 'function') {
        const key = `${path}:${node.props?.key ?? ''}:${node.type.name || 'fn'}`
        if (node.type.prototype && typeof node.type.prototype.render === 'function') {
          const inst = new node.type(node.props ?? {})
          return renderNode(inst.render(), `${key}:cls`)
        }
        const st = states.get(key) ?? { s: [] }
        states.set(key, st)
        const prev = active
        active = { i: 0, s: st.s, e: [] }
        const out = node.type(node.props ?? {})
        const queued = active.e
        active = prev
        for (const item of queued) {
          if (typeof item.prev?.cleanup === 'function') item.prev.cleanup()
          const cleanup = item.fn()
          st.s[item.i] = { deps: item.deps, cleanup }
        }
        return renderNode(out, `${key}:r`)
      }
      return { ...node, props: { ...(node.props ?? {}), children: renderNode(node.props?.children ?? [], `${path}:c`) } }
    }
    return {
      render(nextProps = props) {
        props = nextProps
        return renderNode(createElement(Comp, props), 'root')
      },
      unmount() {
        for (const st of states.values()) {
          for (const slot of st.s ?? []) if (typeof slot?.cleanup === 'function') slot.cleanup()
        }
      },
    }
  }

  const all = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const child of node) all(child, pred, out); return out }
    if (pred(node)) out.push(node)
    all(node.props?.children, pred, out)
    return out
  }
  const textOf = (node) => {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join(' ')
    return textOf(node.props?.children)
  }
  const makeBlock = (name, argsObj, extra = {}) => {
    const argsRaw = extra.argsRaw ?? JSON.stringify(argsObj ?? {})
    return {
      kind: extra.phase === 'result' || extra.phase === undefined ? 'tool-result' : 'tool-call',
      phase: extra.phase ?? 'result',
      callId: extra.callId ?? `call-${name}`,
      name,
      argsRaw,
      args: sandbox.module.exports.PartialArguments.fromText(argsRaw),
      isError: extra.isError ?? false,
      content: extra.content ?? [],
      meta: extra.meta,
      error: extra.error,
      callTime: 1000,
      time: 2600,
      subCalls: extra.subCalls ?? [],
    }
  }

  return { exports: sandbox.module.exports, mount, all, textOf, makeBlock, clip, storage }
}

test('AskQuestionToolView pairs ALL questions and answers by id and renders waiting/pending/answered/cancelled/interrupted/unknown states', () => {
  const h = createHarness()
  const { registerBuiltinToolViews, createSlotRegistry, ToolCallCard, parseAskQuestionState } = h.exports
  const registry = createSlotRegistry()
  const dispose = registerBuiltinToolViews(registry)
  try {
    const questions = [
      { id: 'q-db', header: 'Database', question: 'Which database?' },
      { id: 'q-auth', header: 'Auth', question: 'Which auth mode?' },
      { id: 'q-notes', question: 'Extra notes?' },
    ]

    // 1. Answered multi-question batch (answers out of order, custom text, skipped).
    const answeredBlock = h.makeBlock('ask_user_question', { questions }, {
      phase: 'result',
      content: [{
        type: 'text',
        text: JSON.stringify({
          answers: [
            { id: 'q-auth', selected: ['OAuth (Recommended)'], custom: 'Use PKCE' },
            { id: 'q-db', selected: ['SQLite'] },
            { id: 'q-notes', selected: [] },
          ],
        }),
      }],
    })
    const parsedAns = parseAskQuestionState(answeredBlock, 'result')
    assert.equal(parsedAns.status, 'answered')
    assert.equal(parsedAns.items.length, 3)
    assert.deepEqual(JSON.parse(JSON.stringify(parsedAns.items[0].answer.selected)), ['SQLite'])
    assert.deepEqual(JSON.parse(JSON.stringify(parsedAns.items[1].answer.selected)), ['OAuth'])
    assert.equal(parsedAns.items[1].answer.custom, 'Use PKCE')

    const inst = h.mount(ToolCallCard, { registry, block: answeredBlock })
    const txt = h.textOf(inst.render())
    assert.match(txt, /3 questions/)
    assert.match(txt, /Answered/)
    assert.match(txt, /Which database\?/)
    assert.match(txt, /SQLite/)
    assert.match(txt, /Which auth mode\?/)
    assert.match(txt, /OAuth/)
    assert.match(txt, /Use PKCE/)
    assert.match(txt, /Extra notes\?/)
    assert.match(txt, /Skipped/)
    inst.unmount()

    // 2. Waiting (running) state.
    const waitBlock = h.makeBlock('ask_user_question', { questions: [questions[0]] }, { phase: 'start' })
    const waitInst = h.mount(ToolCallCard, { registry, block: waitBlock })
    assert.match(h.textOf(waitInst.render()), /Waiting for answer/)
    waitInst.unmount()

    // 3. Timed out / pending state.
    const timedBlock = h.makeBlock('ask_user_question', { questions: [questions[0]] }, {
      phase: 'result',
      isError: true,
      error: { code: 'ASK_TIMED_OUT' },
      content: [{ type: 'text', text: 'ask_user_question timed out before the user answered' }],
    })
    assert.equal(parseAskQuestionState(timedBlock, 'result').status, 'pending')
    const timedInst = h.mount(ToolCallCard, { registry, block: timedBlock })
    assert.match(h.textOf(timedInst.render()), /Timed out/)
    timedInst.unmount()

    // 4. Cancelled (`ASK_CANCELLED`).
    const cancelBlock = h.makeBlock('ask_user_question', { questions: [questions[0]] }, {
      phase: 'result',
      isError: true,
      error: { code: 'ASK_CANCELLED' },
      content: [{ type: 'text', text: 'Cancelled by user' }],
    })
    assert.equal(parseAskQuestionState(cancelBlock, 'result').status, 'cancelled')
    const cancelInst = h.mount(ToolCallCard, { registry, block: cancelBlock })
    assert.match(h.textOf(cancelInst.render()), /Cancelled/)
    cancelInst.unmount()

    // 5. Interrupted (`ASK_ABORTED`).
    const abortBlock = h.makeBlock('ask_user_question', { questions: [questions[0]] }, {
      phase: 'result',
      isError: true,
      error: { code: 'ASK_ABORTED' },
      content: [{ type: 'text', text: 'ask_user_question was aborted before the user answered' }],
    })
    assert.equal(parseAskQuestionState(abortBlock, 'result').status, 'interrupted')
    const abortInst = h.mount(ToolCallCard, { registry, block: abortBlock })
    assert.match(h.textOf(abortInst.render()), /Interrupted/)
    abortInst.unmount()

    // 6. Unknown non-error fallback.
    const unkBlock = h.makeBlock('ask_user_question', { questions: [questions[0]] }, {
      phase: 'result',
      content: [{ type: 'text', text: 'unstructured legacy text' }],
    })
    assert.equal(parseAskQuestionState(unkBlock, 'result').status, 'unknown')
  } finally {
    dispose()
  }
})

test('parseExitStatus handles negative Windows codes & null, ShellToolView shows cwd and guards spilled output, and AUTO_REVIEW_DENIED renders cleanly', () => {
  const h = createHarness()
  const { registerBuiltinToolViews, createSlotRegistry, ToolCallCard, parseExitStatus, hasSpillNotice } = h.exports
  const registry = createSlotRegistry()
  const dispose = registerBuiltinToolViews(registry)
  try {
    // Negative Windows NTSTATUS exit code & null exit code.
    assert.deepEqual(JSON.parse(JSON.stringify(parseExitStatus('crashed\n[exit code: -1073741510]'))), {
      body: 'crashed',
      exitCode: -1073741510,
    })
    assert.deepEqual(JSON.parse(JSON.stringify(parseExitStatus('killed\n[exit code: null]'))), {
      body: 'killed',
      exitCode: null,
    })

    // ShellToolView displays negative exit code and meta.cwd.
    const negInst = h.mount(ToolCallCard, {
      registry,
      cwd: '/repo',
      block: h.makeBlock('pwsh', { command: 'exit -1073741510' }, {
        meta: { cwd: '/repo/packages/core' },
        content: [{ type: 'text', text: 'boom\n[exit code: -1073741510]' }],
      }),
    })
    const negTree = negInst.render()
    assert.match(h.textOf(negTree), /exit -1073741510/)
    assert.match(h.textOf(negTree), /packages\/core/)
    negInst.unmount()

    // ShellToolView guards spilled output from falsely claiming exit 0.
    const spilledText = 'line 1\n(Omitted 50000 bytes. Full formatted result stored at: /tmp/spill-1.txt. Use read tool.)'
    assert.equal(hasSpillNotice(spilledText), true)
    const spillInst = h.mount(ToolCallCard, {
      registry,
      cwd: '/repo',
      block: h.makeBlock('bash', { command: 'npm test', workdir: 'app' }, {
        content: [{ type: 'text', text: spilledText }],
      }),
    })
    const spillTxt = h.textOf(spillInst.render())
    assert.match(spillTxt, /Truncated/)
    assert.match(spillTxt, /app/)
    spillInst.unmount()

    // AUTO_REVIEW_DENIED intercepts any tool cleanly without dumping raw JSON args.
    const deniedInst = h.mount(ToolCallCard, {
      registry,
      block: h.makeBlock('bash', { command: 'rm -rf /tmp/x', secretToken: 'SHOULD_NOT_DUMP' }, {
        phase: 'result',
        isError: true,
        error: { code: 'AUTO_REVIEW_DENIED', reason: 'Destructive command blocked by auto review.' },
        content: [{ type: 'text', text: 'Error: AUTO_REVIEW_DENIED: Destructive command blocked by auto review.' }],
      }),
    })
    const deniedTree = deniedInst.render()
    const deniedTxt = h.textOf(deniedTree)
    assert.match(deniedTxt, /Auto review rejected/)
    assert.match(deniedTxt, /Destructive command blocked by auto review\./)
    assert.doesNotMatch(deniedTxt, /SHOULD_NOT_DUMP/)
    assert.doesNotMatch(deniedTxt, /Arguments/)
    deniedInst.unmount()
  } finally {
    dispose()
  }
})

test('Missing DSH built-in tool families, SkillToolView, DiffToolView NKB preparing badge, WebFetch clickable link, and list_subagent_models render cleanly', () => {
  const h = createHarness()
  const { registerBuiltinToolViews, createSlotRegistry, ToolCallCard, SUBAGENT_TOOL_NAMES } = h.exports
  const registry = createSlotRegistry()
  const dispose = registerBuiltinToolViews(registry)
  try {
    assert.ok(SUBAGENT_TOOL_NAMES.includes('list_subagent_models'), 'list_subagent_models is in SUBAGENT_TOOL_NAMES')

    // All new built-in tool families are registered in the slot registry (never fall back to GenericToolCard).
    const samples = [
      ['terminal_open', { command: 'zsh', cwd: '/repo', cols: 120, rows: 40 }, /Open terminal/],
      ['terminal_send', { terminal_id: 't1', input: 'ls -la' }, /Terminal send/],
      ['terminal_read', { terminal_id: 't1', lines: 50 }, /Terminal read/],
      ['terminal_list', {}, /Terminals/],
      ['terminal_signal', { terminal_id: 't1', signal: 'SIGINT' }, /Terminal signal/],
      ['terminal_close', { terminal_id: 't1' }, /Close terminal/],
      ['session_search', { query: 'deploy' }, /Search sessions/],
      ['session_event_search', { query: 'error', session_id: 's1' }, /Search events/],
      ['session_trace', { session_id: 's1' }, /Session trace/],
      ['session_event_trace', { session_id: 's1', seq: 12 }, /Event trace/],
      ['session_event_read', { session_id: 's1', seq: 12 }, /Read event/],
      ['schedule_create', { name: 'Daily check', cron: '0 9 * * *' }, /Create schedule/],
      ['schedule_list', {}, /Schedules/],
      ['schedule_view', { id: 'sc-1' }, /View schedule/],
      ['schedule_edit', { id: 'sc-1', cron: '0 10 * * *' }, /Edit schedule/],
      ['schedule_update', { id: 'sc-1', enabled: false }, /Update schedule/],
      ['schedule_delete', { id: 'sc-1' }, /Delete schedule/],
      ['create_goal', { title: 'Ship v1' }, /Create goal/],
      ['get_goal', { id: 'g1' }, /Goal/],
      ['update_goal', { id: 'g1', status: 'completed' }, /Update goal/],
      ['ralph', { prompt: 'Run until green', max_iterations: 5 }, /Ralph loop/],
      ['workflow', { name: 'ci-fix', action: 'run' }, /Workflow/],
      ['team_task_create', { subject: 'Audit CSS', owner: 'worker-1' }, /Create team task/],
      ['team_task_get', { task_id: 't-1' }, /Team task/],
      ['team_task_update', { task_id: 't-1', status: 'in_progress' }, /Update team task/],
      ['team_task_list', {}, /Team tasks/],
      ['cordis_define', { name: 'my-plug', code: 'export function apply() {}' }, /Define plugin/],
      ['cordis_run', { name: 'my-plug' }, /Run plugin/],
      ['cordis_stop', { name: 'my-plug' }, /Stop plugin/],
      ['cordis_undefine', { name: 'my-plug' }, /Undefine plugin/],
      ['cordis_inspect_list', {}, /Inspect plugins/],
      ['cordis_inspect_query', { query: 'tools' }, /Inspect query/],
      ['cordis_inspect_self', {}, /Inspect self/],
      ['lsp', { operation: 'hover', file_path: '/repo/src/a.js', line: 10 }, /LSP/],
      ['propose_action', { title: 'Restart host', kind: 'command' }, /Propose action/],
      ['list_subagent_models', {}, /Subagent models/],
      ['load_workspace_dependencies', { packages: ['react'] }, /Load dependencies/],
      ['create_worktree', { branch: 'feat/x', base: 'main' }, /Create worktree/],
    ]
    for (const [name, args, expectedLabel] of samples) {
      const inst = h.mount(ToolCallCard, {
        registry,
        cwd: '/repo',
        block: h.makeBlock(name, args, { content: [{ type: 'text', text: 'ok' }] }),
      })
      const txt = h.textOf(inst.render())
      assert.match(txt, expectedLabel, `${name} should render its dedicated localized label`)
      inst.unmount()
    }

    // SkillToolView renders clean skill name + Loaded badge + collapsible Instructions (not raw Arguments/Result).
    const skillInst = h.mount(ToolCallCard, {
      registry,
      block: h.makeBlock('skill', { name: 'frontend-design' }, {
        content: [{ type: 'text', text: '# Frontend Design\nFollow typography rules.' }],
      }),
    })
    let skillTree = skillInst.render()
    assert.match(h.textOf(skillTree), /frontend-design/)
    assert.match(h.textOf(skillTree), /Loaded/)
    h.all(skillTree, n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0].props.onClick()
    skillTree = skillInst.render()
    const skillBodyTxt = h.textOf(skillTree)
    assert.match(skillBodyTxt, /Instructions/)
    assert.match(skillBodyTxt, /Follow typography rules/)
    assert.doesNotMatch(skillBodyTxt, /\bResult\b/)
    skillInst.unmount()

    // DiffToolView shows NKB preparing size badge while preparing.
    const bigRaw = JSON.stringify({ file_path: '/repo/big.js', content: 'x'.repeat(3072) })
    const diffPrepInst = h.mount(ToolCallCard, {
      registry,
      cwd: '/repo',
      block: h.makeBlock('write', {}, { phase: 'preparing', argsRaw: bigRaw }),
    })
    const prepTree = diffPrepInst.render()
    const sizePill = h.all(prepTree, n => n.props?.['data-preparing-size'] === '')[0]
    assert.ok(sizePill, 'DiffToolView renders preparing size badge')
    assert.match(h.textOf(sizePill), /3KB/)
    diffPrepInst.unmount()

    // WebFetchToolView exposes a clickable anchor in collapsed header.
    const wfInst = h.mount(ToolCallCard, {
      registry,
      block: h.makeBlock('web_fetch', { url: 'https://example.com/docs' }, {
        meta: { url: 'https://example.com/docs', statusCode: 200, truncated: false },
        content: [{ type: 'text', text: 'page body' }],
      }),
    })
    const wfTree = wfInst.render()
    const headLink = h.all(wfTree, n => n.type === 'a' && String(n.props?.className ?? '').includes('dsb-web-head-link'))[0]
    assert.ok(headLink, 'WebFetchToolView renders clickable link while collapsed')
    assert.equal(headLink.props.href, 'https://example.com/docs')
    wfInst.unmount()
  } finally {
    dispose()
  }
})

test('Classic approvals stay visible while viewing a subagent, unfocused ApprovalCard hides <kbd> via CSS, and continuable subagent unlocks live composer', () => {
  const h = createHarness()
  const { foregroundApprovalsOf, ComposerArea, SubagentLineageBar } = h.exports

  // 1. The approval card CSS hides its <kbd> unless focus is within the card.
  assert.match(approvalCardCss, /\.bt-approval \.bt-card-kbd\{display:none\}/)
  assert.match(approvalCardCss, /\.bt-approval:focus-within \.bt-card-kbd\{display:inline-flex\}/)

  // 2. foregroundApprovalsOf matches BOTH parent sessionId and viewed subagentSessionId in Classic mode.
  const approvals = [
    { id: 'ap-parent', sessionId: 'classic-1', tool: 'bash', answerable: true },
    { id: 'ap-sub', sessionId: 'sub-1', ownerSessionId: 'sub-1', tool: 'write', answerable: true },
    { id: 'ap-other', sessionId: 'classic-2', tool: 'bash', answerable: true },
  ]
  const matched = foregroundApprovalsOf(approvals, undefined, 'classic-1', 'sub-1')
  assert.deepEqual(JSON.parse(JSON.stringify(matched.map(a => a.id))), ['ap-parent', 'ap-sub'])

  // 3. ApprovalTail renders inside ChatTail when isClassic && viewingSubagent; ComposerArea keeps only composer/read-only bar.
  const { ChatTail } = h.exports
  const hooks = {
    useRoster: sel => sel({ ready: true, prefs: { enterToSend: true }, byId: {}, roomsById: {}, agentOf: { 'classic-1': 'a1' }, agents: [{ id: 'a1', sessions: ['classic-1'] }] }),
    useUi: sel => sel({}),
    useWork: sel => sel({ approvals }),
    useUserQuestions: sel => sel([]),
    useSessionQueues: sel => sel({}),
    useSessions: sel => sel({ byId: {}, ids: [] }),
    useSessionStatus: sel => sel(new Map()),
    useRescuedDrafts: sel => sel({}),
    useCards: sel => sel({}),
    useHeldCards: sel => sel({}),
    useComputer: sel => sel({}),
    useBrowserHolds: sel => sel({}),
    useBrowserTabs: sel => sel({}),
    useBrowserPages: sel => sel({}),
  }

  // Continuable subagent: shows live Composer (no SubagentReadOnlyBar) and ChatTail renders approval cards.
  const composerActions = {
    answerApproval: async () => {},
    speech: () => ({}),
    hasPluginMic: () => false,
    canReferenceChat: () => false,
    canOpenTerminal: () => false,
  }
  const contInst = h.mount(ComposerArea, {
    activeSessionId: 'classic-1',
    viewedSessionId: 'sub-1',
    isRoom: false,
    isClassic: true,
    name: 'DSH Agent',
    locked: false,
    waitingForModel: false,
    readOnly: false,
    viewingSubagent: { sessionId: 'sub-1', parentSessionId: 'classic-1', mode: 'continuable', label: 'Helper' },
    dmWriting: false,
    pendingQueue: [],
    actions: composerActions,
    hooks,
  })
  const contTree = contInst.render()
  assert.equal(h.all(contTree, n => n.props?.className === 'dsb-sub-readonly').length, 0, 'continuable subagent does not show SubagentReadOnlyBar')
  assert.ok(h.all(contTree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '').length === 1, 'continuable subagent mounts live Composer')
  contInst.unmount()

  const contTail = h.mount(ChatTail, {
    sessionId: 'classic-1',
    subagentSessionId: 'sub-1',
    isRoom: false,
    isClassic: true,
    viewingSubagent: true,
    readOnly: false,
    actions: composerActions,
    hooks,
  })
  assert.ok(h.all(contTail.render(), n => String(n.props?.className ?? '').includes('bt-approval')).length >= 1, 'ChatTail renders approvals in Classic continuable subagent view')
  contTail.unmount()

  // One-shot subagent: ChatTail still renders approvals in Classic mode, and ComposerArea shows SubagentReadOnlyBar instead of Composer.
  const oneShotInst = h.mount(ComposerArea, {
    activeSessionId: 'classic-1',
    viewedSessionId: 'sub-2',
    isRoom: false,
    isClassic: true,
    name: 'DSH Agent',
    locked: false,
    waitingForModel: false,
    readOnly: false,
    viewingSubagent: { sessionId: 'sub-2', parentSessionId: 'classic-1', mode: 'one-shot', label: 'Explorer' },
    dmWriting: false,
    pendingQueue: [],
    actions: { answerApproval: async () => {} },
    hooks,
  })
  const oneShotTree = oneShotInst.render()
  assert.equal(h.all(oneShotTree, n => n.props?.className === 'dsb-sub-readonly').length, 1, 'one-shot subagent keeps SubagentReadOnlyBar')
  oneShotInst.unmount()

  const oneShotTail = h.mount(ChatTail, {
    sessionId: 'classic-1',
    subagentSessionId: 'sub-2',
    isRoom: false,
    isClassic: true,
    viewingSubagent: true,
    readOnly: false,
    actions: { answerApproval: async () => {} },
    hooks,
  })
  assert.ok(h.all(oneShotTail.render(), n => String(n.props?.className ?? '').includes('bt-approval')).length >= 1, 'ChatTail renders approvals for one-shot subagent in Classic mode')
  oneShotTail.unmount()

  // SubagentLineageBar hides Read-only pill for continuable mode.
  const barCont = h.mount(SubagentLineageBar, {
    stack: [{ sessionId: 'sub-1', label: 'Helper', mode: 'continuable' }],
    rootLabel: 'Main',
    onBack: () => {},
  })
  assert.doesNotMatch(h.textOf(barCont.render()), /Read-only/)
  barCont.unmount()
})

test('Classic TurnProcessBar aligns with official DSH: folds context + steps on completion, suppresses intermediate actions, keeps opening input above', () => {
  const h = createHarness()
  const { SessionTranscript, applyFrame, emptyLog } = h.exports
  const T0 = 1_700_000_000_000
  const roster = { bots: [], byId: {}, rooms: [], roomsById: {}, prefs: {}, exchangeTurns: {} }

  // 1. Cleanly completed turn with pre-answer context injections + intermediate steps + final answer.
  const settledLog = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 'c1', cwd: '/repo' },
    cursor: 14,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'user/message', seq: 1, time: T0, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'check repo' }] } } },
      { type: 'event', event: { type: 'turn/start', seq: 2, time: T0 + 10, data: { turn: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: 3, time: T0 + 20, data: { turn: 1, source: { kind: 'hook', hook: 'AGENTS.md' }, content: [{ type: 'text', text: 'agent rules' }] } } },
      { type: 'event', event: { type: 'user/message', seq: 4, time: T0 + 25, data: { turn: 1, source: { kind: 'hook', hook: 'runtime-context' }, content: [{ type: 'text', text: 'cwd=/repo' }] } } },
      { type: 'event', event: { type: 'assistant/message', seq: 5, time: T0 + 200, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Checking files...' }] } } } },
      { type: 'event', event: { type: 'tool/call', seq: 6, time: T0 + 300, data: { turn: 1, step: 1, callId: 't1', name: 'bash', arguments: '{"command":"ls"}' } } },
      { type: 'event', event: { type: 'tool/result', seq: 7, time: T0 + 1500, data: { turn: 1, step: 1, message: { toolCallId: 't1', isError: false, content: [{ type: 'text', text: 'README.md' }] } } } },
      { type: 'event', event: { type: 'assistant/message', seq: 8, time: T0 + 3100, data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'Everything looks clean.' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 9, time: T0 + 3200, data: { turn: 1, reason: { kind: 'completed' } } } },
    ],
  }).log

  const inst = h.mount(SessionTranscript, { log: settledLog, sessionId: 'c1', roster, actions: {}, classic: true })
  let tree = inst.render()
  const proc = h.all(tree, n => n.props?.['data-turn-process'] === '1')[0]
  assert.ok(proc, 'TurnProcessBar renders for multi-step turn')
  assert.equal(proc.props['data-open'], undefined, 'auto-collapsed on clean turn completion')
  assert.match(h.textOf(proc), /Completed/)
  assert.match(h.textOf(proc), /3s/)
  assert.doesNotMatch(h.textOf(proc), /steps|tool/, 'official DSH process row has no invented step/tool count pills')
  // Closing final answer stays visible outside the collapsed bar; folded context + intermediate text stay inside.
  assert.match(h.textOf(tree), /Everything looks clean\./)
  assert.doesNotMatch(h.textOf(tree), /Checking files\.\.\./)
  assert.equal(h.all(tree, n => n.props?.className === 'dsb-ctx-row').length, 0, 'context rows fold inside collapsed TurnProcessBar')

  // Clicking header expands context injections, intermediate assistant row (without copy/action bar), and tool row.
  h.all(proc, n => n.type === 'button' && n.props?.className === 'dsb-turn-proc-head')[0].props.onClick()
  tree = inst.render()
  assert.match(h.textOf(tree), /Checking files\.\.\./)
  assert.equal(h.all(tree, n => n.props?.className === 'dsb-ctx-row').length, 2, 'context injections appear inside expanded TurnProcessBar')
  const asstRows = h.all(tree, n => n.props?.className === 'dsb-dsh-asst')
  assert.equal(asstRows.length, 2)
  assert.equal(asstRows[0].props['data-in-process'], '', 'intermediate assistant row is marked in-process')
  assert.equal(h.all(asstRows[0], n => n.props?.className === 'dsb-dsh-asst-actions').length, 0, 'intermediate assistant row omits copy/action bar')
  assert.equal(asstRows[1].props['data-in-process'], undefined, 'final answer is not in-process')
  assert.equal(h.all(asstRows[1], n => n.props?.className === 'dsb-dsh-asst-actions').length, 1, 'final answer retains action bar')
  inst.unmount()

  // 2. 0-tool turn with hook context injections + final answer still folds context inside TurnProcessBar,
  // and keeps an opening user message ABOVE TurnProcessBar even when a same-turn hook context precedes it.
  const zeroToolLog = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 'c1', cwd: '/repo' },
    cursor: 8,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 1, time: T0, data: { turn: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: 2, time: T0 + 10, data: { turn: 1, source: { kind: 'hook', hook: 'AGENTS.md' }, content: [{ type: 'text', text: 'rules' }] } } },
      { type: 'event', event: { type: 'user/message', seq: 3, time: T0 + 20, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } } },
      { type: 'event', event: { type: 'user/message', seq: 4, time: T0 + 30, data: { turn: 1, source: { kind: 'hook', hook: 'time-context' }, content: [{ type: 'text', text: 'now' }] } } },
      { type: 'event', event: { type: 'assistant/message', seq: 5, time: T0 + 1200, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Hi there!' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 6, time: T0 + 1300, data: { turn: 1, reason: { kind: 'completed' } } } },
    ],
  }).log
  const zeroInst = h.mount(SessionTranscript, { log: zeroToolLog, sessionId: 'c1', roster, actions: {}, classic: true })
  const zeroTree = zeroInst.render()
  const ordered = h.all(zeroTree, n =>
    n.props?.className === 'dsb-dsh-user'
    || n.props?.['data-turn-process'] === '1'
    || n.props?.className === 'dsb-dsh-asst',
  )
  assert.deepEqual(
    ordered.map(n => (n.props?.['data-turn-process'] ? 'turn-process' : n.props.className)),
    ['dsb-dsh-user', 'turn-process', 'dsb-dsh-asst'],
    'order is opening user message -> collapsed TurnProcessBar -> final answer',
  )
  assert.equal(h.all(zeroTree, n => n.props?.className === 'dsb-ctx-row').length, 0, 'pre-answer context rows fold inside collapsed 0-tool TurnProcessBar')
  zeroInst.unmount()

  // 3. Running turn (no turn/end) stays OPEN by default.
  const runningLog = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 'c1', cwd: '/repo' },
    cursor: 5,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 1, time: T0, data: { turn: 2 } } },
      { type: 'event', event: { type: 'tool/call', seq: 2, time: T0 + 100, data: { turn: 2, step: 1, callId: 't2', name: 'bash', arguments: '{"command":"pwd"}' } } },
    ],
  }).log
  const runInst = h.mount(SessionTranscript, { log: runningLog, sessionId: 'c1', roster, actions: {}, classic: true })
  const runProc = h.all(runInst.render(), n => n.props?.['data-turn-process'] === '2')[0]
  assert.equal(runProc.props['data-open'], '', 'running turn process bar defaults to open')
  assert.match(h.textOf(runProc), /Working…/)
  runInst.unmount()

  // 4. Failed vs Stopped turns distinguish labels, default open, and omit elapsed duration;
  // post-answer context rows remain outside TurnProcessBar.
  const failedAndStoppedLog = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 'c1', cwd: '/repo' },
    cursor: 20,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 1, time: T0, data: { turn: 1 } } },
      { type: 'event', event: { type: 'tool/call', seq: 2, time: T0 + 100, data: { turn: 1, step: 1, callId: 'tf', name: 'bash', arguments: '{"command":"false"}' } } },
      { type: 'event', event: { type: 'tool/result', seq: 3, time: T0 + 2100, data: { turn: 1, step: 1, message: { toolCallId: 'tf', isError: true, content: [{ type: 'text', text: 'boom' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 4, time: T0 + 2200, data: { turn: 1, reason: { kind: 'error', error: { message: 'boom' } } } } },
      { type: 'event', event: { type: 'turn/start', seq: 5, time: T0 + 3000, data: { turn: 2 } } },
      { type: 'event', event: { type: 'tool/call', seq: 6, time: T0 + 3100, data: { turn: 2, step: 1, callId: 'ts', name: 'bash', arguments: '{"command":"sleep 9"}' } } },
      { type: 'event', event: { type: 'turn/end', seq: 7, time: T0 + 5100, data: { turn: 2, reason: { kind: 'aborted' } } } },
      { type: 'event', event: { type: 'turn/start', seq: 8, time: T0 + 6000, data: { turn: 3 } } },
      { type: 'event', event: { type: 'user/message', seq: 9, time: T0 + 6010, data: { turn: 3, source: { kind: 'user' }, content: [{ type: 'text', text: 'simple question' }] } } },
      { type: 'event', event: { type: 'assistant/message', seq: 10, time: T0 + 7000, data: { turn: 3, step: 1, message: { content: [{ type: 'text', text: 'simple answer' }] } } } },
      { type: 'event', event: { type: 'user/message', seq: 11, time: T0 + 7010, data: { turn: 3, source: { kind: 'hook', hook: 'post-note' }, content: [{ type: 'text', text: 'trailing note' }] } } },
      { type: 'event', event: { type: 'turn/end', seq: 12, time: T0 + 7020, data: { turn: 3, reason: { kind: 'completed' } } } },
    ],
  }).log
  const fsInst = h.mount(SessionTranscript, { log: failedAndStoppedLog, sessionId: 'c1', roster, actions: {}, classic: true })
  const fsTree = fsInst.render()
  const failProc = h.all(fsTree, n => n.props?.['data-turn-process'] === '1')[0]
  const stopProc = h.all(fsTree, n => n.props?.['data-turn-process'] === '2')[0]
  assert.equal(failProc.props['data-open'], '', 'failed turn defaults open')
  assert.equal(h.textOf(h.all(failProc, n => n.props?.className === 'dsb-turn-proc-head')[0]).trim(), 'Failed')
  assert.equal(stopProc.props['data-open'], '', 'stopped turn defaults open')
  assert.equal(h.textOf(h.all(stopProc, n => n.props?.className === 'dsb-turn-proc-head')[0]).trim(), 'Stopped')
  assert.equal(h.all(fsTree, n => n.props?.['data-turn-process'] === '3').length, 0, '0-tool turn with only post-answer context renders no TurnProcessBar')
  assert.equal(h.all(fsTree, n => n.props?.className === 'dsb-ctx-row').length, 1, 'post-answer context remains visible outside TurnProcessBar')
  fsInst.unmount()

  // 5. Mid-turn steering stays unwrapped both while streaming (activeAttempt) and after settlement.
  const steeredBase = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 'c1', cwd: '/repo' },
    cursor: 8,
    hasMore: false,
    activeAttempt: { turn: 1, step: 2, text: 'Continuing after steer...' },
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 1, time: T0, data: { turn: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: 2, time: T0 + 10, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'start' }] } } },
      { type: 'event', event: { type: 'tool/call', seq: 3, time: T0 + 100, data: { turn: 1, step: 1, callId: 't1', name: 'bash', arguments: '{"command":"ls"}' } } },
      { type: 'event', event: { type: 'tool/result', seq: 4, time: T0 + 500, data: { turn: 1, step: 1, message: { toolCallId: 't1', isError: false, content: [{ type: 'text', text: 'ok' }] } } } },
      { type: 'event', event: { type: 'user/message', seq: 5, time: T0 + 600, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'actually check git status too' }] } } },
      { type: 'event', event: { type: 'tool/call', seq: 6, time: T0 + 700, data: { turn: 1, step: 2, callId: 't2', name: 'bash', arguments: '{"command":"git status"}' } } },
      { type: 'event', event: { type: 'tool/result', seq: 7, time: T0 + 900, data: { turn: 1, step: 2, message: { toolCallId: 't2', isError: false, content: [{ type: 'text', text: 'clean' }] } } } },
    ],
  }).log
  const steerInst = h.mount(SessionTranscript, { log: steeredBase, sessionId: 'c1', roster, actions: {}, classic: true })
  assert.equal(h.all(steerInst.render(), n => n.props?.['data-turn-process'] === '1').length, 0, 'mid-turn steering stays unwrapped even while streaming')
  steerInst.unmount()

  // 6. Reasoning-only intermediate step with showThinking off does not render an empty TurnProcessBar.
  const reasoningOnlyLog = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 'c1', cwd: '/repo' },
    cursor: 5,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 1, time: T0, data: { turn: 1 } } },
      { type: 'event', event: { type: 'assistant/message', seq: 2, time: T0 + 200, data: { turn: 1, step: 1, message: { content: [{ type: 'thinking', thinking: 'hmm' }] } } } },
      { type: 'event', event: { type: 'assistant/message', seq: 3, time: T0 + 1500, data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'Done.' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 4, time: T0 + 1600, data: { turn: 1, reason: { kind: 'completed' } } } },
    ],
  }).log
  const noThinkInst = h.mount(SessionTranscript, { log: reasoningOnlyLog, sessionId: 'c1', roster: { ...roster, prefs: { showThinking: false } }, actions: {}, classic: true })
  assert.equal(h.all(noThinkInst.render(), n => n.props?.['data-turn-process'] === '1').length, 0, 'empty process bar is suppressed when hidden thinking leaves zero visible steps')
  noThinkInst.unmount()
})

test('BackgroundJobPanel renders ANSI color spans cleanly and ClassicHeader exposes Subagent Catalog + Jobs popovers', async () => {
  const calls = []
  const h = createHarness(async (endpoint, params) => {
    calls.push({ endpoint, params })
    if (endpoint === 'job-list') {
      return {
        jobs: [
          { id: 'job-1', status: 'running', label: 'npm run dev', startedAt: Date.now() - 3000 },
        ],
      }
    }
    if (endpoint === 'job-read') {
      return {
        job: { id: 'job-1', status: 'running', label: 'npm run dev', startedAt: Date.now() - 3000 },
        chunks: [{ text: '\x1b[32mREADY\x1b[0m on port 3000\n' }],
        next: 1,
      }
    }
    if (endpoint === 'job-kill') return { ok: true }
    return {}
  })
  const { BackgroundJobPanel, ClassicHeader } = h.exports

  // 1. BackgroundJobPanel routes output through ANSI span rendering (no raw ESC sequences).
  const jobInst = h.mount(BackgroundJobPanel, { sessionId: 'c1', jobId: 'job-1', initialStatus: 'running' })
  jobInst.render()
  await tick()
  const jobTree = jobInst.render()
  const jobTxt = h.textOf(jobTree)
  assert.match(jobTxt, /READY/)
  assert.doesNotMatch(jobTxt, /\x1b\[/, 'ANSI escape codes must not leak as raw text')
  assert.ok(h.all(jobTree, n => n.type === 'span' && String(n.props?.className ?? '').includes('dsb-ansi')).length >= 1, 'ANSI color span rendered')
  jobInst.unmount()

  // 2. ClassicHeader Subagent Catalog dropdown + Jobs popover.
  const openedSubagents = []
  const hdrInst = h.mount(ClassicHeader, {
    sessionId: 'c1',
    agent: { id: 'a1', sessions: ['c1'] },
    useSessions: sel => sel({ byId: { c1: { id: 'c1', title: 'Refactor', blank: false } } }),
    useSessionStatus: sel => sel(new Map([['sub-1', { running: true }]])),
    useUi: sel => sel({}),
    actions: {},
    subagentCatalog: [
      { childSessionId: 'sub-1', name: 'scout', mode: 'continuable', label: 'Code Scout' },
      { childSessionId: 'sub-2', name: 'writer', mode: 'one-shot', label: 'Doc Writer' },
    ],
    onOpenSubagent: entry => openedSubagents.push(entry),
  })
  hdrInst.render()
  await tick()
  let hdrTree = hdrInst.render()

  // Open Subagents dropdown & click child subagent.
  const subBtn = h.all(hdrTree, n => n.type === 'button' && n.props?.['data-classic-subagents'] === '')[0]
  assert.ok(subBtn, 'ClassicHeader renders Subagent Catalog button')
  subBtn.props.onClick()
  hdrTree = hdrInst.render()
  const subRows = h.all(hdrTree, n => n.type === 'button' && n.props?.className === 'dsb-classic-pop-row')
  assert.equal(subRows.length, 2)
  assert.match(h.textOf(subRows[0]), /Code Scout/)
  assert.match(h.textOf(subRows[0]), /Running/)
  subRows[0].props.onClick()
  assert.equal(openedSubagents.length, 1)
  assert.equal(openedSubagents[0].sessionId, 'sub-1')
  assert.equal(openedSubagents[0].mode, 'continuable')

  // Open Background Jobs popover.
  const jobsBtn = h.all(hdrTree, n => n.type === 'button' && n.props?.['data-classic-jobs'] === '')[0]
  assert.ok(jobsBtn, 'ClassicHeader renders Background Jobs button')
  jobsBtn.props.onClick()
  hdrTree = hdrInst.render()
  assert.match(h.textOf(hdrTree), /npm run dev/)
  hdrInst.unmount()
})

test('Timed ClassicQuestionCard supports Take my time hold, multi-select Recommended, draft rescue via reconcileBlocking, and Plan cards open in right panel', async () => {
  const holdCalls = []
  let serverUserQuestions = [{
    id: 'q-timed-1',
    callId: 'call-q1',
    sessionId: 'classic-1',
    kind: 'question',
    mode: 'blocking',
    timed: true,
    deadlineAt: Date.now() + 30_000,
    questions: [{
      id: 'q1',
      question: 'Pick targets',
      multiSelect: true,
      options: [
        { label: 'macOS (Recommended)' },
        { label: 'Linux (Recommended)' },
        { label: 'Windows' },
      ],
    }],
  }]
  const h = createHarness(async (endpoint, params) => {
    if (endpoint === 'state') {
      return {
        revision: 1,
        bots: [],
        rooms: [],
        agents: [{ id: 'a1', name: 'Agent', sessions: ['classic-1'] }],
        userQuestions: serverUserQuestions,
      }
    }
    if (endpoint === 'session-question-hold') {
      holdCalls.push(params)
      return { accepted: true, held: params.held }
    }
    return {}
  })
  const {
    ClassicQuestionTail,
    ClassicPlanReviewTail,
    ClassicPlanCard,
    WorkspacePaneBody,
    buildWorkspaceTabs,
    clearClassicQuestionProgress,
    createTeam,
    makeTailContext,
  } = h.exports
  clearClassicQuestionProgress()

  // 1. Timed ClassicQuestionCard: multiSelect Recommended + Take my time + end-to-end draft rescue via reconcileBlocking.
  const team = createTeam()
  const stopTeam = team.start()
  try {
    await tick()
    await tick()
    const useRoster = sel => sel({ ready: true, prefs: { enterToSend: true }, byId: {}, roomsById: {}, agentOf: { 'classic-1': 'a1' } })

    const qInst = h.mount(ClassicQuestionTail, {
      ctx: makeTailContext({
        sessionId: 'classic-1',
        hooks: {
          useUserQuestions: team.hooks.useUserQuestions,
          useRoster,
        },
        actions: team.actions,
      }),
    })
    let qTree = qInst.render()
    const opts = h.all(qTree, n => n.type === 'button' && n.props?.className === 'bt-q-opt')
    assert.equal(opts[0].props['aria-pressed'], true, 'first Recommended multi-select option pre-selected')
    assert.equal(opts[1].props['aria-pressed'], true, 'second Recommended multi-select option pre-selected')
    assert.equal(opts[2].props['aria-pressed'], false, 'non-Recommended option not pre-selected')

    // Click "Take my time" -> pauses countdown and notifies host hold API.
    const holdBtn = h.all(qTree, n => n.type === 'button' && n.props?.className === 'dsb-cq-hold-btn')[0]
    assert.ok(holdBtn, 'Take my time button renders on timed question')
    holdBtn.props.onClick()
    await tick()
    qTree = qInst.render()
    assert.match(h.textOf(qTree), /Paused/)
    assert.ok(holdCalls.some(c => c.sessionId === 'classic-1' && c.requestId === 'q-timed-1' && c.held === true))

    // Type unsubmitted custom text -> recorded in questionDrafts.
    const ta = h.all(qTree, n => n.type === 'textarea' && n.props?.className === 'bt-q-input')[0]
    ta.props.onChange({ target: { value: 'Also test ARM64 builds' } })
    qTree = qInst.render()
    assert.equal(team.actions.readQuestionDraft('blocking', 'classic-1:call-q1', 'q1'), 'Also test ARM64 builds')

    // Simulate external question disappearance -> state pull drops userQuestions to [] -> reconcileBlocking rescues text!
    serverUserQuestions = []
    await team.actions.refreshLocale()
    await tick()
    const RescueProbe = () => team.hooks.useRescuedDrafts(s => s['classic-1'] ?? '')
    const probe = h.mount(RescueProbe, {})
    assert.equal(probe.render(), 'Also test ARM64 builds', 'unsubmitted custom answer rescued to Classic session composer draft')
    probe.unmount()
    qInst.unmount()

    // 2. Plan cards "Open in panel" opens virtual Markdown tab in right panel without calling workspace-read.
    const planMd = '# Migration Plan\n\n- Step 1\n- Step 2'
    const planReviewInst = h.mount(ClassicPlanReviewTail, {
      ctx: makeTailContext({
        sessionId: 'classic-1',
        hooks: {
          useUserQuestions: sel => sel([{
            id: 'pr-1',
            callId: 'plan-call-1',
            sessionId: 'classic-1',
            kind: 'plan-review',
            mode: 'blocking',
            questions: [{
              id: 'p1',
              question: 'Review plan',
              detail: planMd,
              intent: { kind: 'plan-review', approve: 'Approve' },
              options: [{ label: 'Approve' }, { label: 'Keep planning' }],
            }],
          }]),
          useRoster,
        },
        actions: team.actions,
      }),
    })
    const prTree = planReviewInst.render()
    const openBtn = h.all(prTree, n => n.type === 'button' && n.props?.['data-plan-open-panel'] === '')[0]
    assert.ok(openBtn, 'ClassicPlanReviewCard renders Open in panel button')
    openBtn.props.onClick()
    planReviewInst.unmount()

    const panel = team.snapshots.ui().rightPanel
    const tabs = buildWorkspaceTabs(panel)
    assert.equal(tabs.length, 1)
    assert.equal(tabs[0].label, 'Migration Plan')

    // Render WorkspacePaneBody on the virtual tab: displays Markdown immediately without workspace-read RPC!
    const wsInst = h.mount(WorkspacePaneBody, {
      sessionId: 'classic-1',
      panel,
      team,
      readOnly: false,
      visible: true,
    })
    wsInst.render()
    await tick()
    const wsTree = wsInst.render()
    assert.match(h.textOf(wsTree), /Step 1/)
    wsInst.unmount()

    // ClassicPlanCard (transcript card) also renders Open in panel button.
    const openedDocs = []
    const planCardInst = h.mount(ClassicPlanCard, {
      callId: 'call-plan-2',
      sessionId: 'classic-1',
      block: h.makeBlock('exit_plan_mode', { plan: planMd }, {
        content: [{ type: 'text', text: 'Plan approved — plan mode exited.' }],
      }),
      actions: { openMarkdownPreview: doc => openedDocs.push(doc) },
    })
    const pcTree = planCardInst.render()
    const pcOpenBtn = h.all(pcTree, n => n.type === 'button' && n.props?.['data-plan-open-panel'] === '')[0]
    assert.ok(pcOpenBtn, 'ClassicPlanCard renders Open in panel button')
    pcOpenBtn.props.onClick({ stopPropagation() {} })
    assert.equal(openedDocs.length, 1)
    assert.equal(openedDocs[0].title, 'Migration Plan')
    assert.equal(openedDocs[0].content, planMd)
    planCardInst.unmount()
  } finally {
    stopTeam()
  }
})
