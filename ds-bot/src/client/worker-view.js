// The panel's list of a chat's Worker Sessions, and one Worker's own view: what it was
// asked, what it did, what it returned, and the field that continues it.
import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUpIcon, CheckIcon, ChevronLeftIcon, ChevronRightIcon } from './icons.js'
import { Elapsed, Shimmer, workPhrase } from './cells.js'
import { MarkdownText } from './dsh-primitives.js'
import { ApprovalCard } from './member-status.js'
import { ModelMenu } from './model-menu.js'
import { workerModelLabel } from './work-mode.js'
import { keepDraftText, readDraftText } from './draft-keep.js'
import { newSendRequestId } from './send-request.js'
import { NEW_WORKER } from './side-model.js'
import { elapsedLabel, relativeShort } from './text.js'
import { hostText, mdLabels, t } from './i18n.js'
import { isImeComposing, sendsOnEnter, submitModeForKey } from './enter-key.js'
import { Collapse } from './motion.js'
import { DeepViewFileRows } from './ui/file-rows.js'
import { useCardAction } from './ui/deep-view-blocks.js'
import { isWorkerPending } from './transcript-compaction.js'
import { plainMarkdownText } from '../shared/text-count.js'
import { approvalOf, asksUser, endedSteps, groupSteps, groupWorkers, reportFiles, workerState, workerSummary } from './worker-model.js'

const NO_WORK = {}
const NO_HOOK = select => select(NO_WORK)

export function WorkerMark({ tone }) {
  return h('span', { className: 'bt-wk-mark', 'data-tone': tone, 'aria-hidden': true }, tone === 'done' ? h(CheckIcon) : null)
}

/** The line under a Worker's title: what it needs, does or returned. */
export function WorkerLine({ worker, approval, doing }) {
  const { label, tone } = workerState(worker, approval)
  if (tone === 'live') return h(Shimmer, null, `${workPhrase(doing)}…`)
  const state = h('span', { className: 'bt-wk-state', 'data-tone': tone }, t(label))
  const summary = plainMarkdownText(workerSummary(worker)).replace(/\s+/g, ' ').trim()
  if (approval || !summary || isWorkerPending(worker) && !asksUser(worker)) return state
  return tone === 'done' || asksUser(worker) ? summary : h(Fragment, null, state, ` · ${summary}`)
}

export function StopWorker({ worker, actions }) {
  const [stopping, setStopping] = useState(false)
  const stop = () => {
    setStopping(true)
    void Promise.resolve(actions.stopWorker(worker.botId, worker.id, worker.revision, worker.roomId))
      .catch(error => actions.reportError?.(error, 'stop'))
      .finally(() => setStopping(false))
  }
  return h('button', {
    type: 'button', className: 'bt-member-stop', disabled: stopping || worker.status === 'stopping',
    'aria-label': `${t('Stop')} · ${worker.title}`, onClick: stop,
  }, t('Stop'))
}

const ABSOLUTE = /^(?:~?[\\/]|[A-Za-z]:[\\/])/

/** A report names files from the Worker's own folder, which the chat may have left since. */
export function WorkerFiles({ artifacts, workDir, bot, sessionId, actions }) {
  const files = reportFiles(artifacts)
  if (!artifacts) return null
  if (files.length === 0 || typeof actions.openFile !== 'function') return h('div', { className: 'bt-wk-note' }, artifacts)
  return h(DeepViewFileRows, {
    variant: 'chips', files: files.map(path => ({ path, name: path.split(/[\\/]/).at(-1) })),
    onOpen: file => actions.openFile({ path: workDir && !ABSOLUTE.test(file.path) ? `${workDir.replace(/[\\/]+$/, '')}/${file.path}` : file.path, botId: bot?.id, sessionId }),
  })
}

function WorkerListRow({ worker, approval, doing, owner, onOpen }) {
  const { tone } = workerState(worker, approval)
  const pending = isWorkerPending(worker)
  return h('li', { 'data-worker-row': worker.status },
    h('button', { type: 'button', className: 'bt-wk-row', 'data-worker-id': worker.id, onClick: () => onOpen(worker) },
      h(WorkerMark, { tone }),
      h('span', { className: 'bt-wk-text' },
        h('span', { className: 'bt-wk-head' },
          h('span', { className: 'bt-wk-title' }, worker.title),
          pending
            ? Number.isFinite(worker.startedAt) && tone === 'live' ? h(Elapsed, { at: worker.startedAt, className: 'bt-wk-time', dot: false }) : null
            : Number.isFinite(worker.finishedAt) ? h('span', { className: 'bt-wk-time' }, relativeShort(worker.finishedAt)) : null),
        h('span', { className: 'bt-wk-line' },
          owner ? `${owner.name} · ` : null,
          h(WorkerLine, { worker, approval, doing })))))
}

export function WorkerInspectorView({ bot, roster, actions, useWork = NO_HOOK, onOpen, pages }) {
  const doing = useWork(work => work?.workers) ?? NO_WORK
  const approvals = useWork(work => work?.approvals)
  const own = useState()
  // The panel keeps the older pages while one of them is open.
  const [history, setHistory] = pages ?? own
  const latest = bot.workers ?? []
  const roomId = latest[0]?.roomId
  const { busy, error, run: load } = useCardAction(async () => {
    const page = await actions.workerPage(roomId ? undefined : bot.id, roomId, { finishedAt: cursor.finishedAt, id: cursor.id })
    // The latest page moves on as work settles. Keep what was shown so far.
    setHistory({ rows: [...byId.values(), ...page], next: page.find(worker => worker.hasOlder) })
  })
  if (!latest.length) return h('div', { className: 'bt-empty' }, t('No Worker Sessions yet.'))
  const cursor = history ? history.next : latest.find(worker => worker.hasOlder)
  // Live rows supersede older copies, even when a follow-up revives a settled one.
  const byId = new Map(history?.rows.map(worker => [worker.id, worker]))
  for (const worker of latest) byId.set(worker.id, worker)
  const shown = [...byId.values()].filter(worker => !roomId || bot.members.includes(worker.botId))
  const groups = groupWorkers(shown, approvals)
  return h('div', { className: 'bt-wk-groups' },
    groups.map(group => h('section', { key: group.label },
      h('div', { className: 'bt-section-title' }, t(group.label)),
      h('ul', { className: 'bt-wk-list' }, group.workers.map(worker => h(WorkerListRow, {
        key: worker.id, worker, approval: approvalOf(approvals, worker), doing: doing[worker.id],
        owner: roomId ? roster.byId[worker.botId] : null, onOpen,
      }))))),
    cursor ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-wk-more', disabled: busy, onClick: () => void load() }, t('Load more')) : null,
    error ? h('div', { role: 'alert', className: 'bt-error' }, error) : null)
}

const LONG = 280
function Request({ text }) {
  const [open, setOpen] = useState(false)
  const long = text.length > LONG || text.split('\n').length > 6
  return h('div', { className: 'bt-side-qrow' },
    h('div', { className: 'bt-side-q' },
      h('div', { className: long && !open ? 'bt-wk-clamp' : undefined }, text),
      long ? h('button', { type: 'button', className: 'bt-wk-fold', 'aria-expanded': open, onClick: () => setOpen(!open) }, open ? t('Show less') : t('Show more')) : null))
}

const stepText = ({ note, target, text }) => note ?? (target ? `${text} · ${target}` : text)
const STEPS_SHOWN = 3

function Steps({ steps }) {
  const [open, setOpen] = useState(false)
  const list = h('ul', { className: 'bt-wk-steps' }, steps.map((step, index) => h('li', { key: index, 'data-failed': step.ok === false || undefined },
    h('span', { className: 'bt-wk-step' }, stepText(step)),
    step.ok === false ? h('span', { className: 'bt-wk-step-end' }, t('Failed')) : null)))
  if (steps.length <= STEPS_SHOWN) return list
  const failed = steps.filter(step => step.ok === false).length
  return h('div', null,
    h('button', { type: 'button', className: 'bt-wk-fold', 'aria-expanded': open, onClick: () => setOpen(!open) },
      t('{count} steps', { count: steps.length }), failed ? ` · ${t('{count} failed', { count: failed })}` : null,
      h('span', { className: 'bt-wk-fold-chev', 'aria-hidden': true }, h(ChevronRightIcon))),
    h(Collapse, { open }, open ? list : null))
}

// Reads the record again as the run moves on: a finished step, a new revision, a result.
function useHistory(worker, progress, actions, visible) {
  const [state, setState] = useState({})
  const reads = useRef({ at: 0, last: 0, shown: 0 }).current
  useEffect(() => {
    reads.shown = 0
    return () => { clearTimeout(reads.timer); reads.timer = undefined; reads.shown = Infinity }
  }, [])
  // A fixed pace, not a debounce: a Worker that never pauses still shows its steps.
  useEffect(() => {
    if (!visible) return
    reads.timer ??= setTimeout(() => {
      reads.timer = undefined
      reads.at = Date.now()
      const read = ++reads.last
      const show = (next) => {
        if (read < reads.shown) return
        reads.shown = read
        setState(next)
      }
      Promise.resolve(actions.inspectWorker(worker.botId, worker.id, worker.roomId))
        .then(lines => show({ lines }))
        .catch(error => show(prev => ({ ...prev, error: hostText(error.message) })))
    }, Math.max(0, reads.at + 400 - Date.now()))
  }, [worker.id, worker.updatedAt, progress, visible])
  return state
}

function Result({ worker, bot, sessionId, actions }) {
  const { gap, artifacts, verification } = worker.report
  return h('section', { className: 'bt-wk-result', 'data-worker-report': worker.status },
    h(MarkdownText, { text: workerSummary(worker), labels: mdLabels(), variant: 'compact' }),
    gap ? h('div', { className: 'bt-wk-note' }, gap) : null,
    h(WorkerFiles, { artifacts, workDir: worker.workDir, bot, sessionId, actions }),
    verification ? h('div', { className: 'bt-wk-note' }, h('span', { className: 'bt-wk-by' }, t('Worker reported')), verification) : null)
}

function MessageField({ label, name = label, draft, setDraft, send, busy, error, prefs, autoFocus, tools }) {
  const field = useRef(null)
  useLayoutEffect(() => {
    const node = field.current
    if (!node?.style) return
    node.style.height = 'auto'
    if (node.scrollHeight > 0) node.style.height = `${Math.min(node.scrollHeight, 160)}px`
  }, [draft])
  const submit = () => { if (draft.trim()) void send() }
  return h('form', { className: tools ? 'bt-side-form bt-wk-compose' : 'bt-side-form', onSubmit: (event) => { event.preventDefault(); submit() } },
    h('textarea', {
      ref: field, className: 'bt-side-input', rows: 1, value: draft, disabled: busy, autoFocus, placeholder: label, 'aria-label': name,
      onChange: event => setDraft(event.target.value),
      onKeyDown: (event) => {
        if (event.key !== 'Enter' || isImeComposing(event)) return
        const modEnter = (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey
        const plainEnter = !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
        if (!submitModeForKey({ running: false, enterToSend: sendsOnEnter(prefs), plainEnter, modEnter })) return
        event.preventDefault()
        submit()
      },
    }),
    tools,
    h('button', { type: 'submit', className: 'bt-side-send', 'aria-label': t('Send message'), disabled: busy || !draft.trim() }, h(ArrowUpIcon)),
    error ? h('p', { className: 'bt-side-fail', role: 'alert' }, error) : null)
}

function Continue({ worker, roster, actions }) {
  const [draft, setDraft] = useState('')
  const { busy, error, run } = useCardAction(
    () => actions.sendWorker(worker.botId, worker.id, draft.trim(), worker.revision, worker.roomId),
    { onSuccess: () => setDraft('') },
  )
  const label = asksUser(worker) ? t('Reply') : t('Follow-up message')
  return h(MessageField, { label, name: `${label}: ${worker.title}`, draft, setDraft, send: run, busy, error, prefs: roster.prefs })
}

/** The user's own order: what to do and who does it. The tab then becomes that Worker. */
function NewWorker({ tab, bot, roster, actions, onBack }) {
  const draftKey = `worker:${bot.id}`
  const [draft, setText] = useState(() => readDraftText(draftKey))
  const setDraft = (text) => {
    setText(text)
    keepDraftText({ chatId: draftKey, part: draftKey, text })
  }
  // Holds only what the user chose; `effort: null` is the model's own level.
  const [choice, setChoice] = useState({})
  const { defaultModel, defaultEffort, profiles = [] } = roster.prefs?.workerConfig ?? {}
  const profile = profiles.find(({ id }) => id === choice.profile)
  const primary = bot.model ?? bot.appliedModel
  const model = profile?.model ?? choice.model ?? bot.workerModel ?? defaultModel ?? primary
  const effort = choice.effort !== undefined ? choice.effort
    : profile?.effort ?? (model === defaultModel ? defaultEffort : undefined) ?? (model === primary ? bot.effort : undefined)
  // A repeat after a lost answer must find the Worker it already started.
  const request = useRef({})
  const { busy, error, run } = useCardAction(async () => {
    const goal = draft.trim()
    const order = JSON.stringify([goal, choice])
    if (request.current.order !== order) request.current = { order, id: newSendRequestId() }
    await actions.startWorker(bot.sessionId ?? bot.id, bot.id, { goal, requestId: request.current.id, ...choice })
    keepDraftText({ chatId: draftKey, part: draftKey, text: '' })
  })
  return h(Fragment, null, h(PaneHead, { title: tab.title, onBack }),
    h('div', { className: 'bt-drawer-body' }),
    h(MessageField, {
      label: t('What should be done?'), draft, setDraft, send: run, busy, error, prefs: roster.prefs, autoFocus: true,
      tools: h(ModelMenu, {
        bot: { id: 'worker-model', name: t('Worker model'), model, effort: effort ?? undefined }, roster, actions, disabled: busy,
        compact: true, align: 'left', allowEngineSwitch: true,
        presets: { label: t('Worker profiles'), list: profiles, current: profile?.id, pick: id => setChoice({ profile: id }) },
        onPick: ref => setChoice({ model: ref }),
        onStageEngineSwitch: staged => { if (staged) setChoice({ model: staged.target }) },
        onPickEffort: next => setChoice(prev => ({ ...prev, effort: next ?? null })),
      }),
    }))
}

const PaneHead = ({ title, onBack, children }) => h('div', { className: 'bt-subhead' },
  h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Back to details'), onClick: onBack }, h(ChevronLeftIcon)),
  h('span', { className: 'bt-subhead-title bt-wk-title', title }, title),
  children)

/** A panel tab's Worker. Newer ones can push it off the roster's page: it is then read by its ID. */
export function WorkerPane(props) {
  return props.tab.id === NEW_WORKER ? h(NewWorker, { ...props, bot: props.owner }) : h(OpenWorker, props)
}

function OpenWorker({ tab, owner, roster, actions, useWork, visible, onRow, onBack }) {
  const listed = owner?.workers?.find(worker => worker.id === tab.id)
  const [error, setError] = useState()
  useEffect(() => { if (listed) onRow(listed) }, [listed])
  useEffect(() => {
    if (listed) return
    let live = true
    actions.workerPage(owner.members ? undefined : owner.id, owner.members ? owner.id : undefined, undefined, tab.id)
      .then(([row]) => { if (live) onRow(row) })
      .catch((failure) => { if (live) setError(hostText(failure.message)) })
    return () => { live = false }
  }, [!listed])
  if (tab.row) return h(WorkerDetail, { worker: tab.row, owner, roster, actions, useWork, visible, onBack })
  return h(Fragment, null, h(PaneHead, { title: tab.title, onBack }),
    error ? h('div', { className: 'bt-drawer-body bt-wk-body' }, h('div', { role: 'alert', className: 'bt-side-fail' }, error)) : null)
}

export function WorkerDetail({ worker, owner, roster, actions, useWork = NO_HOOK, visible = true, onBack }) {
  const doing = useWork(work => work?.workers?.[worker.id])
  const approval = useWork(work => approvalOf(work?.approvals, worker))
  const bot = roster.byId[worker.botId] ?? owner
  const { label, tone } = workerState(worker, approval)
  const pending = isWorkerPending(worker)
  const { lines, error } = useHistory(worker, JSON.stringify(doing ?? null), actions, visible)
  const body = useRef(null)
  const pinned = useRef(true)
  useLayoutEffect(() => {
    if (body.current && pinned.current) body.current.scrollTop = body.current.scrollHeight
  }, [lines, worker.updatedAt, doing, approval, visible])
  const profile = roster.prefs?.workerConfig?.profiles?.find(entry => entry.id === worker.profile)?.name
  const effort = worker.effort && (roster.models?.find(({ ref }) => ref === worker.model)?.reasoning?.efforts?.find(({ id }) => id === worker.effort)?.name ?? worker.effort)
  const time = pending
    ? tone === 'live' && Number.isFinite(worker.startedAt) ? h(Elapsed, { at: worker.startedAt }) : null
    : Number.isFinite(worker.startedAt) && Number.isFinite(worker.finishedAt)
      ? h('span', null, `· ${elapsedLabel(Math.max(1000, worker.finishedAt - worker.startedAt))}`) : null
  // The step under way is the live line; the closing line of a settled run often repeats its report.
  const settled = tone === 'live' && lines ? endedSteps(lines) : lines
  const story = worker.report && settled?.at(-1)?.role === 'answer' && worker.report.summary?.includes(settled.at(-1).text) ? settled.slice(0, -1) : settled
  return h(Fragment, null,
    h(PaneHead, { title: worker.title, onBack }, pending && !roster.readOnly ? h(StopWorker, { worker, actions }) : null),
    h('div', { className: 'bt-wk-meta' },
      h(WorkerMark, { tone }),
      h('span', { className: 'bt-wk-line bt-wk-state', 'data-tone': tone, role: 'status' }, t(label)),
      time ? h('span', { className: 'bt-wk-time' }, time) : null,
      h('span', { className: 'bt-wk-model', title: worker.model }, [owner?.members ? bot?.name : null, profile, worker.model && workerModelLabel(worker.model, roster), effort].filter(Boolean).join(' · '))),
    h('div', {
      ref: body, className: 'bt-drawer-body bt-wk-body', 'data-worker-detail': worker.id,
      onScroll: ({ currentTarget: node }) => { pinned.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24 },
    },
    error ? h('div', { role: 'alert', className: 'bt-side-fail' }, error) : null,
    groupSteps(story ?? []).map((item, index) => item.role === 'tools' ? h(Steps, { key: index, steps: item.steps })
      : item.role === 'request' ? h(Request, { key: index, text: item.text })
        : item.role === 'unapplied' ? h('div', { key: index, className: 'bt-wk-note' }, h('span', { className: 'bt-wk-by' }, t('Not sent')), item.text)
          : h(MarkdownText, { key: index, text: item.text, labels: mdLabels(), variant: 'compact' })),
    tone === 'live' ? h('div', { className: 'bt-wk-line' }, h(Shimmer, null, `${workPhrase(doing)}…`)) : null,
    approval ? // The view already names the Worker.
      h(ApprovalCard, { approval: { ...approval, workerTitle: undefined }, bot, actions, readOnly: Boolean(roster.readOnly) }) : null,
    worker.report ? h(Result, { worker, bot, sessionId: owner?.sessionId ?? owner?.id, actions }) : null,
    worker.pending ? h('div', { className: 'bt-wk-note' }, `${t('Queued')} · ${worker.pending}`) : null),
    !roster.readOnly && bot?.workMode === 'router' && worker.status !== 'stopping' ? h(Continue, { key: worker.id, worker, roster, actions }) : null)
}

export const WORKER_CSS = `
.bt-wk-mark{flex:none;display:inline-grid;place-items:center;width:16px;height:18px;color:var(--bt-ink-3)}
.bt-wk-mark:not([data-tone=done])::before{content:"";width:7px;height:7px;border-radius:50%;corner-shape:round;background:var(--bt-ink-3)}
.bt-wk-mark[data-tone=live]::before{background:var(--bt-accent)}
.bt-wk-mark:is([data-tone=ask],[data-tone=warn])::before{background:var(--bt-star)}
.bt-wk-mark[data-tone=fail]::before{background:var(--bt-danger)}
.bt-wk-mark svg{width:14px;height:14px}
.bt-wk-groups{display:flex;flex-direction:column;gap:20px}
.bt-wk-groups .bt-section-title{margin:0 0 4px}
.bt-wk-list{list-style:none;display:flex;flex-direction:column;gap:2px;margin:0 -8px;padding:0}
.bt-wk-row{display:flex;align-items:flex-start;gap:8px;width:100%;box-sizing:border-box;padding:8px;border:0;border-radius:10px;background:none;color:var(--bt-ink);font:inherit;text-align:left;cursor:pointer;transition:background-color .12s ease}
.bt-wk-row:hover{background:var(--bt-hover)}
.bt-wk-row:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-wk-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.bt-wk-head{display:flex;align-items:baseline;gap:8px;min-width:0}
.bt-wk-title{flex:1;min-width:0;font-size:13px;line-height:18px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-subhead-title.bt-wk-title{text-wrap:nowrap;font-size:15px;line-height:24px;font-weight:600}
.bt-wk-time{flex:none;font-size:12px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-wk-line{min-width:0;font-size:12px;line-height:16px;color:var(--bt-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-wk-state:is([data-tone=ask],[data-tone=warn]){color:var(--bt-warn)}
.bt-wk-state[data-tone=fail]{color:var(--bt-danger)}
.bt-wk-more{align-self:center}
.bt-wk-meta{flex:none;display:flex;align-items:center;gap:6px;min-width:0;padding:0 16px 10px 18px;border-bottom:.5px solid var(--bt-line)}
.bt-wk-meta .bt-wk-line{flex:none}
.bt-wk-model{flex:1;min-width:0;margin-left:8px;text-align:right;font-size:12px;line-height:16px;color:var(--bt-ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-wk-compose{margin:0 12px 12px;padding:4px 6px 6px;gap:4px;border:.5px solid var(--bt-line-2);border-radius:18px;background:var(--bt-card);transition:border-color .12s ease}
.bt-wk-compose:focus-within{border-color:color-mix(in srgb,var(--bt-ink) 24%,transparent)}
.bt-wk-compose .bt-side-input{flex:1 0 100%;min-height:78px;padding:8px 10px 4px;border:0;border-radius:12px;background:none}
.bt-wk-compose .bt-side-send{width:32px;height:32px;margin-left:auto}
.bt-wk-compose>.bt-side-fail{padding:0 10px 6px}
.bt-wk-compose .bt-model-trigger-compact{flex:0 1 auto;gap:6px;height:32px;padding:0 10px;border-radius:999px;background:none;color:var(--bt-ink-2);font-size:13px;line-height:18px}
.bt-wk-compose .bt-model-trigger-compact:is(:hover,[aria-expanded=true]){background:var(--bt-hover);color:var(--bt-ink)}
.bt-wk-compose .bt-model-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:inherit;color:inherit}
.bt-wk-compose .bt-model-compact-effort{flex:none;color:var(--bt-ink-3)}
.bt-wk-body{gap:14px;padding:16px}
.bt-wk-body>*{flex:none;min-width:0}
:is(.bt-wk-body,.bt-wk-card) .bt-md>:first-child{margin-top:0}
:is(.bt-wk-body,.bt-wk-card) .bt-md>:last-child{margin-bottom:0}
.bt-mw-island-row .bt-wk-mark{align-self:flex-start;margin:0 5px 0 -5px}
.bt-wk-clamp{display:-webkit-box;-webkit-line-clamp:6;-webkit-box-orient:vertical;overflow:hidden}
.bt-wk-fold{display:inline-flex;align-items:center;gap:2px;min-height:28px;padding:0;border:0;background:none;color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:16px;cursor:pointer}
.bt-wk-fold:hover{color:var(--bt-ink)}
.bt-wk-fold:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px;border-radius:6px}
.bt-wk-fold-chev{display:inline-flex;transition:rotate .16s ease}
.bt-wk-fold[aria-expanded=true] .bt-wk-fold-chev{rotate:90deg}
.bt-wk-steps{list-style:none;display:flex;flex-direction:column;gap:6px;margin:0;padding:0}
.bt-wk-steps li{display:flex;align-items:baseline;gap:8px;min-width:0;font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-wk-step{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-wk-step-end{flex:none;color:var(--bt-danger)}
.bt-wk-result{display:flex;flex-direction:column;gap:8px;padding-top:14px;border-top:.5px solid var(--bt-line);color:var(--bt-ink)}
.bt-wk-note{font-size:12px;line-height:17px;color:var(--bt-ink-2);white-space:pre-wrap;overflow-wrap:anywhere}
.bt-wk-by{margin-right:6px;color:var(--bt-ink-3)}
.bt-icon-btn.bt-wk-open{margin:-4px -8px -4px 0}
.bt-wk-modes{width:100%}
.bt-wk-remove{margin-inline-end:auto}
.bt-wk-card{display:flex;flex-direction:column;gap:8px;margin-top:2px;color:var(--bt-ink)}
@media (prefers-reduced-motion:reduce){.bt-wk-fold-chev{transition:none}}
`
