import { createElement as h, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTurnFacts } from './btw.js'
import { agentEditRows, lineDiff, proposalCards, proposalPlacement } from '../shared/learning-card-model.js'
import { currentPart } from './text.js'
import { t } from './i18n.js'
import { CheckIcon, MemoryIcon, PencilIcon } from './icons.js'
import { useLinger } from './motion.js'
import { useEscape } from './overlay-hooks.js'
import { DeepView } from './ui/deep-view.js'
import { DeepViewActions, DeepViewDiff, useCardAction } from './ui/deep-view-blocks.js'
import { IslandPanel, IslandPod } from './ui/island.js'
import { clearFailedAnswer, failedAnswerError, failedAnswers, recordFailedAnswer, useFailedAnswersVersion, usePendingLearning } from './learning-state.js'
export { usePendingLearning }

// Learning proposals rendered as a native pod + panel inside DynamicIsland.
export function LearningIslandPod({ proposals, open, onToggle, actions, onFailure = recordFailedAnswer, onResolved = clearFailedAnswer }) {
  if (!proposals || proposals.length === 0) return null
  return h(IslandPod, {
    dotTone: 'star',
    label: t('Awaiting approval'),
    count: proposals.length,
    open,
    onClick: onToggle,
    barClassName: 'bt-learning-island-bar',
    panel: h(IslandPanel, { label: t('Awaiting approval'), className: 'bt-learning-island-panel' },
      proposals.map(proposal => h(ProposalCard, {
        key: proposal.id,
        proposal,
        initialError: failedAnswerError(proposal.id),
        onFailure,
        onResolved,
        actions,
      }))),
  })
}

export function PendingLearning({ sessionId, useRoster, actions }) {
  const { proposals, onFailure, onResolved } = usePendingLearning(sessionId, useRoster)
  const [open, setOpen] = useState(false)
  const root = useRef(null)
  const [shown, leaving] = useLinger(open, 120)
  useEffect(() => { setOpen(false) }, [sessionId, proposals.length === 0])
  useEffect(() => {
    if (!open) return
    const outside = event => { if (!root.current?.contains(event.target)) setOpen(false) }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])
  if (proposals.length === 0) return null
  return h('div', { className: 'bt-learning-pending', ref: root },
    h('button', { type: 'button', className: 'bt-learning-pending-toggle', 'aria-expanded': open, onClick: () => setOpen(!open) },
      h('span', { className: 'bt-learning-dot', 'aria-hidden': true }),
      h('span', { className: 'bt-learning-pending-label' }, t('Awaiting approval'), ` · ${proposals.length}`)),
    shown ? h(PendingLearningPanel, { proposals, actions, onFailure, onResolved, leaving, close: () => { setOpen(false); root.current?.querySelector('button')?.focus() } }) : null)
}

function PendingLearningPanel({ proposals, actions, onFailure, onResolved, close, leaving }) {
  useEscape(close)
  return h('div', { className: 'bt-learning-pending-panel', 'data-leaving': leaving || undefined, role: 'region', 'aria-label': t('Awaiting approval') },
    proposals.map(proposal => h(ProposalCard, {
      key: proposal.id,
      proposal,
      initialError: failedAnswerError(proposal.id),
      onFailure,
      onResolved,
      actions,
    })))
}

// `proposal.outcome` set: an answered card, read-only and folded to one row (what
// it was, how it ended, its name); the row opens the change.
export function ProposalCard({ proposal, initialError = '', onFailure, onResolved, actions }) {
  const outcome = proposal.outcome
  const [open, setOpen] = useState(false)
  const titleId = useId()
  const { busy, error, run: runAnswer } = useCardAction(
    approve => actions.learningAnswer(proposal.id, approve),
    {
      initialError,
      formatError: raw => String(raw ?? ''),
      onSuccess: () => onResolved?.(proposal.id),
      onError: failure => onFailure?.(proposal, failure),
    },
  )
  const update = proposal.action === 'update'
  const retire = proposal.action === 'retire'
  const agents = proposal.kind === 'agents'
  const rows = useMemo(() => lineDiff(update || retire ? proposal.previous?.content : '', retire ? '' : proposal.content), [update, retire, proposal.previous?.content, proposal.content])
  const diffFiles = agents
    ? [{
        key: 'agents',
        name: 'AGENTS.md',
        path: proposal.folder,
        state: proposal.exists === false ? 'Added' : 'Modified',
        blocks: proposal.edits.map(agentEditRows),
        why: proposal.edits.map(edit => edit.why).filter(Boolean),
      }]
    : [{
        key: 'skill',
        name: 'SKILL.md',
        path: `skills/${proposal.name}`,
        state: retire ? 'Removed' : update ? 'Updated' : 'Added',
        blocks: [rows],
        why: proposal.why || null,
      }]
  const change = h(DeepViewDiff, { files: diffFiles })
  const kind = t(agents ? 'AGENTS.md update' : retire ? 'Retire skill' : update ? 'Skill update' : 'New skill')
  if (outcome) {
    const what = agents ? proposal.folder : proposal.name
    return h(DeepView, {
      settled: true,
      wide: true,
      className: 'bt-learning-card bt-learning-settled',
      ariaLabel: `${kind} · ${what}`,
      dataAttrs: { 'data-outcome': outcome },
      title: h('span', { className: 'bt-learning-kind' }, kind),
      icon: h('span', { className: 'bt-learning-icon', 'aria-hidden': true }, h(agents ? PencilIcon : MemoryIcon)),
      badge: h('span', { className: 'bt-learning-sum' }, `${t(outcome === 'approved' ? 'Approved' : 'Declined')} · ${what}`),
      expandable: true,
      open,
      onToggle: () => setOpen(!open),
      showBody: open,
    }, change)
  }
  const blocked = proposal.approvalBlocked === true
  const oldDetail = update && typeof proposal.previous?.description === 'string' && proposal.previous.description !== proposal.description ? proposal.previous.description : undefined
  return h(DeepView, {
    wide: true,
    className: 'bt-learning-card',
    titleId,
    busy,
    error,
    icon: h('span', { className: 'bt-learning-icon', 'aria-hidden': true }, h(agents ? PencilIcon : MemoryIcon)),
    title: agents ? kind : proposal.name,
    detail: agents ? null : kind,
    headMeta: agents ? null : [
      oldDetail ? h('p', { key: 'old', className: 'bt-learning-description bt-learning-old' }, h('del', null, oldDetail)) : null,
      proposal.description ? h('p', { key: 'desc', className: retire ? 'bt-learning-description bt-learning-old' : 'bt-learning-description' }, retire ? h('del', null, proposal.description) : proposal.description) : null,
      blocked ? h('p', { key: 'blocked', className: 'bt-learning-description' }, t('This Bot cannot edit this skill. Decline the update or retry after access is restored.')) : null,
    ],
    badge: h('span', { className: 'bt-q-badge bt-learning-status' }, h('span', { className: 'bt-learning-dot', 'aria-hidden': true }), blocked ? t('Read-only') : t('Awaiting approval')),
    footer: h(DeepViewActions, {
      actions: [
        { key: 'decline', label: t('Decline'), variant: 'secondary', className: 'bt-learning-decline', disabled: busy, onClick: () => void runAnswer(false) },
        { key: 'approve', label: t('Approve'), icon: h(CheckIcon), variant: 'primary', className: 'bt-learning-approve', disabled: busy || blocked, onClick: () => void runAnswer(true) },
      ],
    }),
  }, change)
}

function LearningProposals({ turn, dock, sessionId, useRoster, actions, rowKey, facts: propFacts }) {
  const roster = useRoster(value => value)
  const storeFacts = useTurnFacts(sessionId, actions, propFacts === undefined)
  const facts = propFacts ?? storeFacts
  useFailedAnswersVersion()
  const bot = roster.byId?.[sessionId]
  // A proposal answered in another window or turn takes its failure with it, so the shared
  // failedAnswers store holds only the answers still waiting for another try (#1339).
  const settledIds = (bot === undefined ? [] : roster.learningSettled?.[bot.id] ?? []).map(entry => entry.id)
  useEffect(() => {
    if (settledIds.length === 0) return
    for (const id of settledIds) clearFailedAnswer(id)
  }, [settledIds.join('|')])
  if (!bot || currentPart(bot) !== sessionId) return null
  const proposals = roster.learning?.[bot.id] ?? []
  // Answered cards stay in place, read-only; a waiting copy of the same card wins.
  const settled = roster.learningSettled?.[bot.id] ?? []
  const settledIdSet = settledIds.length > 0 ? new Set(settledIds) : null
  const remembered = Object.fromEntries(Array.from(failedAnswers.values())
    .filter(entry => entry.proposal.botId === bot.id && !settledIdSet?.has(entry.proposal.id))
    .map(entry => [entry.proposal.id, entry]))
  const visible = proposalCards({ proposals, settled, failures: remembered })
  const cards = visible.filter(proposal => {
    const placement = proposalPlacement(proposal, facts?.turns)
    return dock ? placement.kind === 'dock' : placement.kind === 'turn' && placement.turn === turn?.turn
  })
  if (cards.length === 0) return null
  // An answer the host no longer knows (`bot/stale`) drops the card: the proposal is gone,
  // so a retry cannot work and leaving it up only pins a dead card. Every other failure —
  // network, a host error, a skill of that name already existing — keeps it for another go.
  return h('div', {
    className: 'bt-learning-stack',
    'data-bt-row-key': !dock && rowKey ? rowKey : undefined,
    'data-bt-row-session': !dock && rowKey && sessionId ? sessionId : undefined,
  }, cards.map(proposal => h('div', { className: 'bt-q-inline', key: proposal.id },
    h(ProposalCard, {
      proposal,
      initialError: failedAnswerError(proposal.id),
      onFailure: recordFailedAnswer,
      onResolved: clearFailedAnswer,
      actions,
    }))))
}

export function LearningTurnTail(props) {
  return h(LearningProposals, { ...props, dock: false })
}

export function LearningTail({ ctx }) {
  const { sessionId, actions, use } = ctx
  if (typeof actions.turnFacts !== 'function' || typeof actions.watchTurns !== 'function') return null
  return h(LearningProposals, { dock: true, sessionId, useRoster: use.roster, actions })
}

export const LEARNING_CSS = `
.bt-learning-pending{pointer-events:auto;position:static;flex:0 1 auto;min-width:0;max-width:45%;margin-left:8px;-webkit-app-region:no-drag}
.bt-learning-pending-toggle{display:inline-flex;align-items:center;gap:6px;max-width:100%;min-width:0;height:32px;padding:0 12px;border:1px solid var(--bt-line);border-radius:999px;background:var(--bt-card);color:var(--bt-ink);font:inherit;font-size:12px;white-space:nowrap;cursor:pointer}
.bt-learning-pending-label{min-width:0;overflow:hidden;text-overflow:ellipsis}
.bt-learning-pending-toggle:hover{background:var(--bt-hover)}
.bt-learning-pending-toggle:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-learning-pending-panel{position:absolute;top:48px;left:16px;right:16px;z-index:20;width:auto;max-width:560px;margin:0 auto;max-height:65vh;overflow:auto;display:flex;flex-direction:column;gap:8px;padding:8px;border:1px solid var(--bt-line);border-radius:20px;background:var(--bt-main);box-shadow:var(--bt-dialog-shadow)}
.bt-learning-pending-panel{animation:bt-learning-in .12s ease}
.bt-learning-pending-panel[data-leaving]{opacity:0;pointer-events:none;transition:opacity .12s ease}
.bt-learning-pending-panel .bt-q-head{flex-wrap:wrap}
.bt-learning-pending-panel .bt-q-text{flex-basis:140px}
.bt-learning-pending-panel .bt-learning-status{margin-left:auto}
@keyframes bt-learning-in{from{opacity:0}to{opacity:1}}
@media(prefers-reduced-motion:reduce){.bt-learning-pending-panel{animation:none;transition:none}}
.bt-learning-stack{display:flex;flex-direction:column;gap:4px}
.bt-learning-card .bt-q-head{gap:12px}
.bt-learning-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:10px;background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-learning-icon svg{width:18px;height:18px}
.bt-learning-description{margin:6px 0 0;font-size:13px;line-height:19px;color:var(--bt-ink)}
.bt-learning-old{color:var(--bt-ink-3)}
.bt-learning-status{display:inline-flex;align-items:center;gap:6px;border-style:solid;border-color:color-mix(in srgb,var(--bt-star) 35%,transparent);color:color-mix(in srgb,var(--bt-star) 80%,var(--bt-ink))}
.bt-learning-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--bt-star)}
.bt-learning-settled{gap:10px}
.bt-learning-settled .bt-q-text{flex:0 0 auto}
.bt-learning-settled .bt-q-fold .bt-learning-icon{width:28px;height:28px;border-radius:8px}
.bt-learning-settled .bt-q-fold .bt-learning-icon svg{width:16px;height:16px}
.bt-learning-kind{flex:none;font-size:14px;line-height:20px;font-weight:600}
.bt-learning-sum{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:20px;color:var(--bt-ink-2)}
`
