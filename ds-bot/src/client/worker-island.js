import { createElement as h, useRef } from 'react'
import { t } from './i18n.js'
import { ChevronRightIcon } from './icons.js'
import { Elapsed, Shimmer, workPhrase } from './cells.js'
import { IslandPanel, IslandPod } from './ui/island.js'
import { useScrollFade } from './ui/scroll-fade.js'
import { isWorkerPending } from './transcript-compaction.js'
import { approvalOf, groupWorkers, workerState } from './worker-model.js'
import { StopWorker, WorkerLine, WorkerMark } from './worker-view.js'

const TONES = { ask: 'star', live: 'accent', idle: 'idle' }

// Only work under way. What it returned is in the chat, and all of it in the panel.
export function WorkerIslandPod({ bot, roster, actions, useWork, open, inline = false, onToggle, onClose }) {
  const scroll = useRef(null)
  useScrollFade(scroll, { active: open })
  const doing = useWork(work => work?.workers)
  const approvals = useWork(work => work?.approvals)
  const pending = (bot.workers ?? []).filter(isWorkerPending)
  if (!pending.length) return null
  const list = groupWorkers(pending, approvals).flatMap(group => group.workers)
  const [first] = list
  const { label, tone } = workerState(first, approvalOf(approvals, first))
  const show = worker => { onClose?.(); actions.openWorker(bot.sessionId ?? bot.id, worker) }
  const several = list.length > 1
  const text = `${first.title} · ${tone === 'live' ? `${workPhrase(doing?.[first.id])}…` : t(label)}`
  return h(IslandPod, {
    dotTone: TONES[tone],
    label: tone === 'live' ? h(Shimmer, null, text) : h('span', { className: tone === 'ask' ? 'bt-mw-ask' : undefined }, text),
    count: several ? list.length : null,
    action: several || inline ? null : h('span', { className: 'bt-mw-go', 'aria-hidden': true }, h(ChevronRightIcon)),
    open: several && open, expandable: several,
    onClick: several ? onToggle : () => show(first),
    barClassName: 'bt-mw-island-bar',
    barAttrs: { 'data-worker-island': '', 'aria-label': `${t('Workers')} · ${text}` },
    panel: several ? h(IslandPanel, { label: t('Workers'), className: 'bt-mw-island-panel', bodyRef: scroll },
      h('div', { className: 'bt-mw-island-list', role: 'list' }, list.map((worker) => {
        const approval = approvalOf(approvals, worker)
        const state = workerState(worker, approval)
        const owner = worker.roomId ? roster.byId[worker.botId] : null
        return h('div', { key: worker.id, className: 'bt-mw-island-row', role: 'listitem', 'data-worker-row': worker.status },
          h('button', { type: 'button', className: 'bt-mw-island-btn', 'data-worker-id': worker.id, onClick: () => show(worker) },
            h(WorkerMark, { tone: state.tone }),
            h('span', { className: 'bt-mw-island-text' },
              h('span', { className: 'bt-mw-island-name' }, worker.title),
              h('span', { className: 'bt-mw-island-sub' },
                h('span', { className: 'bt-member-what' }, owner ? `${owner.name} · ` : null, h(WorkerLine, { worker, approval, doing: doing?.[worker.id] })),
                state.tone === 'live' && Number.isFinite(worker.startedAt) ? h(Elapsed, { at: worker.startedAt, className: 'bt-member-time' }) : null))),
          roster.readOnly ? null : h(StopWorker, { worker, actions }))
      }))) : null,
  })
}
