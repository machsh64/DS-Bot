import { createElement as h, Fragment, useState } from 'react'
import { mdLabels, t } from './i18n.js'
import { ChevronRightIcon } from './icons.js'
import { MarkdownText } from './dsh-primitives.js'
import { isVisibleWorkerReceipt } from './transcript-compaction.js'
import { DeepView } from './ui/deep-view.js'
import { DeepViewActions, DeepViewFields, useCardAction } from './ui/deep-view-blocks.js'
import { asksUser, workerState, workerSummary } from './worker-model.js'
import { WorkerFiles } from './worker-view.js'
import { WorkSource } from './work-source.js'
export { WorkerIslandPod } from './worker-island.js'
export { WorkerDetail, WorkerInspectorView } from './worker-view.js'

const detailsAction = (worker, sessionId, actions) => (typeof actions.openWorker === 'function'
  ? h('button', {
      type: 'button', className: 'bt-icon-btn bt-wk-open', 'aria-label': `${t('View details')}: ${worker.title}`, title: t('View details'),
      onClick: () => actions.openWorker(sessionId, worker),
    }, h(ChevronRightIcon))
  : null)

// The question is what the user reads and answers, so it is the title.
function WorkerReply({ botId, worker, actions, readOnly, sessionId }) {
  const [text, setText] = useState('')
  const { busy, error, run } = useCardAction(
    () => actions.sendWorker(botId, worker.id, text.trim(), worker.revision, worker.roomId),
    { readOnly, onSuccess: () => setText('') },
  )
  const submit = () => { if (text.trim()) void run() }
  const { summary, gap } = worker.report
  return h('div', { className: 'bt-q-inline' },
    h(DeepView, {
      title: summary, busy, error,
      detail: h(Fragment, null,
        h(WorkSource, { title: worker.title, onOpen: actions.openWorker && (() => actions.openWorker(sessionId, worker)) }),
        [gap, worker.pending ? `${t('Queued')} · ${worker.pending}` : null].filter(Boolean).join(' · ')),
      dataAttrs: { 'data-worker-question': worker.id },
      footer: h(DeepViewActions, { actions: [
        { variant: 'primary', label: t('Send'), disabled: readOnly || busy || !text.trim(), onClick: submit },
      ] }),
    }, h(DeepViewFields, {
      fields: [{ id: 'answer', ariaLabel: summary, placeholder: t('Reply'), value: text, onChange: setText, disabled: readOnly }],
      busy, onSubmit: submit,
    })))
}

export function WorkerQuestionTail({ ctx }) {
  const owner = ctx.use.roster(r => r?.byId?.[ctx.sessionId] ?? r?.roomsById?.[ctx.sessionId])
  if (ctx.isClassic || !owner?.workers) return null
  const current = (owner.sessionId ?? owner.id) === ctx.sessionId
  return owner.workers.map(worker => {
    const props = { key: worker.id, botId: worker.botId ?? ctx.botId, worker, actions: ctx.actions, sessionId: ctx.sessionId }
    if (current && asksUser(worker)) return h(WorkerReply, { ...props, readOnly: ctx.readOnly })
    return worker.resultSessionId === ctx.sessionId && worker.resultTurn === null && isVisibleWorkerReceipt(worker)
      ? h(WorkerResult, props) : null
  })
}

function WorkerResult({ botId, worker, actions, sessionId, rowKey, rowSession }) {
  const { gap, artifacts } = worker.report
  const { label, tone } = workerState(worker)
  return h('div', {
    className: 'bt-q-inline',
    ...(rowKey ? { 'data-bt-row-key': rowKey } : {}),
    ...(rowKey && rowSession ? { 'data-bt-row-session': rowSession } : {}),
  },
    h(DeepView, {
      settled: true, wide: true, title: worker.title,
      checked: tone === 'done', checkedLabel: t(label),
      badge: tone === 'done' ? null : h('span', { className: 'bt-q-badge' }, t(label)),
      headerAction: detailsAction(worker, sessionId, actions),
      dataAttrs: { 'data-worker-result': worker.status },
      summary: h('div', { className: 'bt-wk-card' },
        h(MarkdownText, { text: workerSummary(worker), labels: mdLabels(), variant: 'compact' }),
        gap ? h('div', { className: 'bt-wk-note' }, gap) : null,
        h(WorkerFiles, { artifacts, workDir: worker.workDir, bot: { id: botId }, sessionId, actions })),
    }))
}

export function WorkerTurnTail({ sessionId, turn, useRoster, actions, rowKey }) {
  const bot = useRoster(r => r?.byId?.[sessionId]?.workers ? r.byId[sessionId] : null)
  if (!bot) return null
  const matched = bot.workers.filter(w => (w.resultSessionId ?? w.parentSessionId) === sessionId
    && w.resultTurn !== null && (w.resultTurn ?? w.parentTurn) === turn?.turn && isVisibleWorkerReceipt(w))
  if (matched.length === 0) return null
  return matched.map((worker, index) => h(WorkerResult, {
    key: worker.id,
    botId: bot.id,
    worker,
    actions,
    sessionId,
    rowKey: index === 0 ? rowKey : undefined,
    rowSession: index === 0 ? sessionId : undefined,
  }))
}
