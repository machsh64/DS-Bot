import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { BotAvatar, BotMark } from './mark.js'
import { CheckIcon, ChevronDownIcon } from './icons.js'
import { SPRING_SHAPE, SPRING_TAP, spring } from './motion.js'
import { DynamicIsland, useIslandExit } from './ui/island.js'
import { t } from './i18n.js'
import { canSetGoal, goalEventText, goalView, hasGoalAdmin, isGoalRunning, isTaskReported } from './goal-model.js'
export { canSetGoal, goalEventText, goalView, hasGoalAdmin }

// -------------------------------------------------------------------------
// Group goal: the header island is the goal's status screen. One surface wraps
// the pill (title and progress on the top row) with a pod hanging under it —
// a status bar while closed, the full plan while open, a draft form while the
// user writes the brief. `goalView` derives everything shown as plain data.

const FACES_MAX = 4

// One mark says how far the goal is: a ring filled by the stages behind it (the
// current one counts half), a check once it is reached. Its color is the state's.
const RING = 2 * Math.PI * 6
function GoalRing({ view }) {
  if (view.status === 'complete') return h('span', { className: 'bt-goal-ring', 'aria-hidden': true }, h(CheckIcon))
  const passed = view.stages.filter(stage => stage.kind === 'passed').length
  const share = view.count === 0 ? 0 : Math.min(1, (passed + (view.stages.some(stage => stage.kind === 'current') ? 0.5 : 0)) / view.count)
  return h('span', { className: 'bt-goal-ring', 'aria-hidden': true },
    h('svg', { viewBox: '0 0 16 16', fill: 'none', strokeWidth: 2 },
      h('circle', { className: 'bt-goal-ring-track', cx: 8, cy: 8, r: 6 }),
      share > 0 ? h('circle', { className: 'bt-goal-ring-arc', cx: 8, cy: 8, r: 6, strokeLinecap: 'round', strokeDasharray: `${share * RING} ${RING}`, transform: 'rotate(-90 8 8)' }) : null))
}

// The pod's one row: the ring, the state in words, the members at work right now
// (the group's avatar above already shows everyone), and the chevron. Open, the
// stage list below names the current stage, so the row keeps only the state.
function GoalBar({ view, open, room, actions }) {
  const busy = view.faces.filter(face => face.working)
  return h('button', { type: 'button', className: 'bt-goal-bar', 'aria-expanded': open, onClick: () => actions.toggleGoal(room.id) },
    h(GoalRing, { view }),
    h('span', { className: 'bt-goal-label' }, open ? view.stateLabel : view.barLabel),
    busy.length > 0 ? h('span', { className: 'bt-goal-faces', 'aria-hidden': true },
      busy.slice(0, FACES_MAX).map(face => h('span', { key: face.bot.id, className: 'bt-goal-face' },
        h(BotMark, { bot: face.bot, size: 18, state: 'working' }))),
      busy.length > FACES_MAX ? h('span', { className: 'bt-goal-more' }, `+${busy.length - FACES_MAX}`) : null) : null,
    h('span', { className: 'bt-goal-chev', 'aria-hidden': true }, h(ChevronDownIcon)))
}

// One task in the selected stage: avatar carries the state (pulse while it
// works, a small check once reported or done, dimmed before it starts).
function TaskRow({ task, working }) {
  const live = working.has(task.bot?.id) || task.status === 'working'
  const returned = isTaskReported(task.status)
  return h('div', { className: 'bt-goal-task', 'data-task': task.status === 'pending' ? 'pending' : undefined },
    h('span', { className: 'bt-goal-tav' },
      task.bot ? h(BotAvatar, { bot: task.bot, size: 20, state: live ? 'working' : 'idle' }) : null,
      returned ? h('span', { className: 'bt-goal-tdone', 'aria-hidden': true }, h(CheckIcon)) : null),
    h('span', { className: 'bt-goal-ttext' },
      h('span', { className: 'bt-goal-tname' }, task.bot?.name ?? t('a Bot')),
      ' ', task.task))
}

const STOP_ARM_MS = 3000

// The open pod lists the stages by name; the selected one unfolds its checks and
// tasks in place. A bottom row holds the rest.
function GoalPanel({ goal, view, room, roster, actions, working }) {
  const at = isGoalRunning(view.status) && goal.current < view.stages.length ? goal.current : -1
  const [selected, setSelected] = useState(at)
  const [checks, setChecks] = useState(false)
  const [armed, setArmed] = useState(false)
  // The selected stage follows the goal's current one as stages pass.
  useEffect(() => setSelected(at), [at])
  useEffect(() => {
    if (!armed) return undefined
    const timer = setTimeout(() => setArmed(false), STOP_ARM_MS)
    return () => clearTimeout(timer)
  }, [armed])
  const control = action => void Promise.resolve(actions.goalControl(room.id, goal.id, action))
    .catch(error => actions.reportError(error, 'goal'))
  const sec = (key, label, ...body) => h('div', { key, className: 'bt-goal-sec' },
    h('div', { className: 'bt-goal-sub' }, label), ...body.map((line, i) => h('div', { key: i, className: 'bt-goal-text' }, line)))
  const hasChecks = Boolean(goal.objective || goal.acceptance || goal.constraints?.length > 0)
  // A reached goal opens on its result, if it has one; the stages behind it wait with the checks.
  const showStages = view.stages.length > 0 && (view.status !== 'complete' || checks || !hasChecks || !(goal.summary || goal.evidence))
  const sentBack = (stage, i) => i === at && stage.reworks > 0 && stage.feedback
  const hasDetails = (stage, i) => Boolean(stage.acceptance || stage.tasks.length > 0 || (stage.evidence !== undefined && stage.status === 'passed') || sentBack(stage, i))
  const admin = roster.byId?.[room.admin]?.name ?? t('a Bot')
  const stopWork = () => void Promise.resolve(actions.stopRoomWork(room.id)).catch(error => actions.reportError(error, 'stop'))
  return h('div', { className: 'bt-goal-panel', role: 'region', 'aria-label': view.title },
    h('div', { className: 'bt-goal-body' },
    view.status === 'drafting'
      ? (goal.brief ? h('div', { className: 'bt-goal-lead bt-goal-btext' }, goal.brief) : null)
      : !isGoalRunning(view.status) && (goal.summary || goal.evidence || (view.status === 'stopped' && goal.reason))
        ? h('div', { className: 'bt-goal-lead' },
          goal.summary ? h('div', { className: 'bt-goal-btext' }, goal.summary) : null,
          goal.evidence ? h('div', { className: 'bt-goal-line' }, goal.evidence) : null,
          view.status === 'stopped' && goal.reason ? h('div', { className: 'bt-goal-line' }, goal.reason) : null)
        : null,
    showStages ? h('div', { className: 'bt-goal-stages', role: 'group', 'aria-label': t('Stages') },
      view.stages.map((stage, i) => h('div', {
        key: stage.n, className: 'bt-goal-stage',
        'data-step': stage.kind === 'current' && (view.status === 'paused' || view.idle === true) ? 'waiting' : stage.kind,
      },
      // A stage with nothing under its name is a row, not a control.
      h(hasDetails(stage, i) ? 'button' : 'div', {
        className: 'bt-goal-step', 'aria-current': i === at ? 'step' : undefined,
        ...(hasDetails(stage, i) ? { type: 'button', 'aria-expanded': i === selected, onClick: () => setSelected(i === selected ? -1 : i) } : {}),
      },
      h('span', { className: 'bt-goal-node', 'aria-hidden': true }, stage.status === 'passed' ? h(CheckIcon) : null),
      h('span', { className: 'bt-goal-stitle' }, stage.title)),
      i === selected && hasDetails(stage, i) ? h('div', { className: 'bt-goal-bstage' },
        stage.acceptance ? h('div', { className: 'bt-goal-line' }, t('Done when: {text}', { text: stage.acceptance })) : null,
        sentBack(stage, i)
          ? h('div', { className: 'bt-goal-rw' }, stage.reworks > 1
            ? t('Sent back {n} times by {admin}. Last time: {feedback}', { n: stage.reworks, admin, feedback: stage.feedback })
            : t('Sent back by {admin}: {feedback}', { admin, feedback: stage.feedback })) : null,
        stage.evidence !== undefined && stage.status === 'passed' ? h('div', { className: 'bt-goal-line' }, t('Evidence: {text}', { text: stage.evidence })) : null,
        stage.tasks.length > 0 ? h('div', { className: 'bt-goal-tasks' }, stage.tasks.map((task, k) => h(TaskRow, { key: k, task, working }))) : null) : null))) : null,
    checks && hasChecks ? h('div', { className: 'bt-goal-ckbody' },
      goal.objective ? sec('objective', t('Objective'), goal.objective) : null,
      goal.acceptance ? sec('acceptance', t('Done when'), goal.acceptance) : null,
      goal.constraints?.length > 0 ? sec('rules', t('Rules'), h('ul', { className: 'bt-goal-rules' },
        goal.constraints.map((rule, i) => h('li', { key: i }, rule)))) : null) : null),
    h('div', { className: 'bt-goal-foot' },
      hasChecks ? h('button', {
        type: 'button', className: 'bt-goal-checks', 'aria-expanded': checks, onClick: () => setChecks(!checks),
      }, h('span', { className: 'bt-goal-mchev', 'aria-hidden': true }, h(ChevronDownIcon)), t('Goal and checks')) : h('span'),
      h('span', { className: 'bt-goal-facts' },
        view.status === 'paused' && working.size > 0 ? h('button', { type: 'button', className: 'bt-goal-back', onClick: stopWork }, t('Stop current work too')) : null,
        view.status === 'active' ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => control('pause') }, t('Pause')) : null,
        view.status === 'paused' ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => control('resume') }, t('Resume')) : null,
        view.status === 'active' || view.status === 'paused' ? h('button', {
          type: 'button', className: 'bt-soft bt-soft-sm bt-goal-danger', 'data-armed': armed || undefined,
          onClick: () => { setArmed(!armed); if (armed) control('stop') },
        }, armed ? t('Stop the goal?') : t('Stop')) : null,
        view.status === 'complete' || view.status === 'stopped'
          ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => control('clear') }, t('Clear')) : null,
        view.status === 'drafting'
          ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => control('clear') }, t('Cancel')) : null)))
}

// The pod while the user writes the brief: the message goes to the admin, who
// aligns the goal in the chat before starting it.
function GoalCompose({ room, roster, actions }) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const admin = roster.byId?.[room.admin]?.name ?? t('a Bot')
  const close = () => { actions.closeGoalCompose(); actions.closeGoal() }
  const submit = () => {
    const brief = text.trim()
    if (brief === '' || sending) return
    setSending(true)
    void Promise.resolve(actions.goalDraft(room.id, brief)).then(
      () => { actions.closeGoalCompose(); actions.closeGoal() },
      (error) => { actions.reportError(error, 'goal'); setSending(false) },
    )
  }
  return h('div', { className: 'bt-goal-compose' },
    h('label', { className: 'bt-goal-clabel', htmlFor: 'bt-goal-brief' }, t('What should this group achieve?')),
    h('textarea', {
      id: 'bt-goal-brief', className: 'bt-input bt-input-area bt-goal-input', rows: 2, value: text,
      onChange: (event) => {
        setText(event.target.value)
        const box = event.currentTarget
        box.style.height = 'auto'
        box.style.height = `${box.scrollHeight}px`
      },
      onKeyDown: (event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); submit() }
        if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.stopPropagation(); close() }
      },
      // eslint-disable-next-line jsx-a11y/no-autofocus
      autoFocus: true,
    }),
    h('div', { className: 'bt-goal-chint' }, t('{admin} asks what is still open, then writes the goal with its checks and stages.', { admin })),
    h('div', { className: 'bt-goal-cbtns' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: close }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: text.trim() === '' || sending, onClick: submit }, t('Start'))))
}

// Goal pod rendered inside DynamicIsland: either the compose form or the status bar + panel.
export function GoalIslandPod({ room, goal, view, open, composing, roomWork, roster, actions }) {
  const working = new Set((roomWork ?? []).map(entry => entry.botId))
  const panelSlot = useIslandExit(!composing && view !== null && open, view !== null ? h(GoalPanel, { goal, view, room, roster, actions, working }) : null)
  if (composing) return h(GoalCompose, { room, roster, actions })
  if (view === null) return null
  return h(Fragment, null,
    h(GoalBar, { view, open, room, actions }),
    panelSlot)
}

// The most of a status the capsule shows when it stretches, and what it leaves for the header's buttons.
const STRETCH_MAX = 240
const HEAD_EDGE = 56

// A lone `inline` pod rests as a live mark beside the pill's name. Pointed at, the capsule
// stretches to say the status the way the pill has always stretched to show its arrow. The
// spring needs a real width, so this keeps the text's, cut to the room beside the capsule.
// While the panel's own morph runs (`data-morph`) the stretch waits: both drive the width.
function useIslandStretch(id) {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const island = ref.current?.closest('.bt-island')
    const text = island?.querySelector('.bt-island-fit')
    if (!text || typeof ResizeObserver === 'undefined') return undefined
    const head = island.parentElement
    const label = text.parentElement
    const fit = () => {
      const rest = island.querySelector('.bt-island-top').offsetWidth + label.parentElement.offsetWidth - label.offsetWidth
      const room = Math.min(STRETCH_MAX, (head.clientWidth - rest) / 2 - HEAD_EDGE)
      island.style.setProperty('--bt-fit-w', `${Math.max(0, Math.min(text.offsetWidth, room))}px`)
      island.toggleAttribute('data-fit-cut', text.offsetWidth > room)
    }
    const observer = new ResizeObserver(fit)
    observer.observe(text)
    observer.observe(head)
    return () => observer.disconnect()
  }, [id])
  return ref
}

// Backward-compatible wrapper delegating to the single canonical `DynamicIsland` carrier.
export function GoalIsland({ room, goal, view, open, composing, approvalPod = null, approvalOpen = false, approvalsCount = 0, taskPod = null, taskOpen = false, taskCount = 0, taskHoverReveal = false, taskBadge = null, extraPods = [], extraOpen = false, onCloseExtra = null, roomWork, roster, actions, pill }) {
  const hasApprovals = approvalPod !== null
  const hasTasks = taskPod !== null
  const apvExpanded = approvalOpen && hasApprovals && !extraOpen
  const taskExpanded = taskOpen && hasTasks && !apvExpanded && !extraOpen
  const goalExpanded = open && !apvExpanded && !taskExpanded && !extraOpen
  const hasGoalRow = composing || view !== null
  const pods = [
    ...extraPods.filter(p => p && p.placement !== 'after'),
    hasApprovals ? { id: 'approvals', node: approvalPod, open: apvExpanded, inline: true } : null,
    hasTasks ? { id: 'tasks', node: taskPod, open: taskExpanded } : null,
    hasGoalRow ? { id: 'goal', node: h(GoalIslandPod, { room, goal, view, open: goalExpanded, composing, roomWork, roster, actions }), open: goalExpanded || composing } : null,
    ...extraPods.filter(p => p && p.placement === 'after'),
  ].filter(Boolean)
  const extraKey = extraPods.map(p => `${p.id}:${p.open ? `1:${p.count ?? ''}` : '0'}:${p.fit ?? ''}`).join(',')
  const morphKey = apvExpanded ? `apv:${approvalsCount}` : taskExpanded ? `task:${taskCount}` : extraOpen ? `extra:${extraKey}` : goalExpanded ? 'goal' : composing ? 'compose' : `closed:${extraKey}`
  const close = () => {
    if (composing) actions.closeGoalCompose?.()
    if (open) actions.closeGoal?.()
    if (approvalOpen) actions.closeApproval?.()
    if (taskOpen) actions.closeTaskDeck?.()
    onCloseExtra?.()
  }
  const expanded = goalExpanded || apvExpanded || taskExpanded || extraOpen
  const inline = Boolean(pill) && pods.length === 1 && pods[0].inline === true
  const mark = useIslandStretch(inline ? pods[0].id : null)
  return h(DynamicIsland, {
    pill: inline ? h(Fragment, null, pill, h('span', { ref: mark, hidden: true })) : pill,
    // Such a pod's `node` is a function: it draws the mark or a row.
    pods: pods.map(pod => (typeof pod.node === 'function' ? { ...pod, node: pod.node({ inline }) } : pod)),
    compactBadge: taskBadge,
    hoverReveal: taskHoverReveal && hasTasks && !hasGoalRow && !hasApprovals && extraPods.length === 0,
    expanded,
    dismissible: composing,
    morphKey,
    onClose: close,
    dataAttrs: {
      'data-inline': inline || undefined,
      'data-goal': view?.status ?? (composing ? 'compose' : undefined),
      'data-idle': view?.idle || undefined,
      'data-approval': hasApprovals || undefined,
      'data-tasks-open': taskExpanded || undefined,
    },
  })
}

export const GOAL_CSS = `
/* One Liquid Glass surface: luminous frosted crystal glass with high text
   legibility over scrolling chat content, crisp specular top bevel, and soft
   atmospheric depth. Reshapes smoothly on SPRING_SHAPE. */
.bt-island{position:relative;z-index:6;align-self:flex-start;display:flex;flex-direction:column;overflow:hidden;pointer-events:auto;width:min(380px,calc(100% - 120px));background:linear-gradient(168deg,color-mix(in srgb,var(--bt-card) 93%,transparent) 0%,color-mix(in srgb,var(--bt-main) 86%,transparent) 54%,color-mix(in srgb,var(--bt-card) 90%,transparent) 100%);-webkit-backdrop-filter:blur(40px) saturate(185%) brightness(1.02);backdrop-filter:blur(40px) saturate(185%) brightness(1.02);border:1px solid var(--bt-island-rim);border-radius:20px;box-shadow:var(--bt-island-shadow);color:var(--bt-ink);font-family:inherit;font-size:14px;line-height:20px;box-sizing:border-box;transition:${spring(SPRING_SHAPE, 'border-radius')}}
.bt-island::before{content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none;background:var(--bt-island-sheen);z-index:0}
.bt-island>*{position:relative;z-index:1}
body[data-ds-dark-theme] .bt-island{background:linear-gradient(168deg,color-mix(in srgb,var(--bt-card) 86%,transparent) 0%,color-mix(in srgb,var(--bt-main) 80%,transparent) 54%,color-mix(in srgb,var(--bt-card) 84%,transparent) 100%);-webkit-backdrop-filter:blur(40px) saturate(185%) brightness(1.05);backdrop-filter:blur(40px) saturate(185%) brightness(1.05)}
body:is([data-bt-effects=reduced],[data-bt-effects=off]) .bt-island{background:var(--bt-card);-webkit-backdrop-filter:none;backdrop-filter:none;border:.5px solid var(--bt-glass-rim);box-shadow:var(--bt-glass-shadow)}
body:is([data-bt-effects=reduced],[data-bt-effects=off]) .bt-island::before{display:none}
.bt-island[data-open]{width:min(560px,calc(100% - 48px));border-radius:22px}
.bt-island[data-open][data-tasks-open]{width:min(450px,calc(100% - 48px))}
.bt-island[data-compact]{width:auto;max-width:min(380px,calc(100% - 120px));border-radius:20px}
.bt-island-top{flex:none;display:flex;align-items:center;min-width:0;height:40px;white-space:nowrap}
.bt-island[data-morph]{overflow:hidden}
.bt-island .bt-pill{width:100%;max-width:none;background:none;-webkit-backdrop-filter:none;backdrop-filter:none;border:0;box-shadow:none;border-radius:20px}
.bt-island[data-compact] .bt-pill{width:auto;padding-right:10px}
.bt-island[data-compact] .bt-pill-go{display:none}
.bt-island[data-inline]{--bt-fit-w:0px;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,auto) auto minmax(0,1fr);transition:${spring(SPRING_SHAPE, 'border-radius', 'margin-right')}}
.bt-island[data-inline] .bt-island-top{grid-area:1/2}
.bt-island[data-inline]:not([data-open]){width:auto;max-width:calc(100% - 96px)}
.bt-island[data-inline][data-open]{width:min(440px,calc(100% - 48px))}
.bt-island[data-inline] .bt-pill-go{display:none}
.bt-island[data-inline] .bt-goal-pod{display:contents}
.bt-island[data-inline] :is(.bt-island-pod-bar,.bt-apv-bar){grid-area:1/3;width:auto;height:32px;margin:4px 4px 4px 0;padding:0 10px 0 8px;gap:6px}
.bt-island[data-inline] .bt-pill{padding-right:14px}
.bt-island[data-inline] :is(.bt-island-pod-bar,.bt-apv-bar)::before{inset:0}
.bt-island[data-inline] :is(.bt-island-pod-label,.bt-apv-label){flex:none;width:0;max-width:none;margin-left:-6px;overflow:hidden;text-overflow:clip;white-space:nowrap;transition:${spring(SPRING_SHAPE, 'width', 'margin-left')}}
.bt-island[data-inline] .bt-island-fit{display:inline-block;opacity:0;filter:blur(6px);transform:translateX(-6px);transition:opacity .18s ease,filter .18s ease,${spring(SPRING_SHAPE, 'transform')}}
.bt-island[data-inline][data-fit-cut] :is(.bt-island-pod-label,.bt-apv-label){mask-image:linear-gradient(to right,#000 calc(100% - 20px),transparent)}
.bt-island[data-inline]:not([data-open],[data-morph]):is(:hover,:has(:focus-visible)){margin-right:calc(-1 * var(--bt-fit-w) - 6px)}
.bt-island[data-inline]:not([data-open],[data-morph]):is(:hover,:has(:focus-visible)) :is(.bt-island-pod-label,.bt-apv-label){width:var(--bt-fit-w);margin-left:0}
.bt-island[data-inline]:not([data-open],[data-morph]):is(:hover,:has(:focus-visible)) .bt-island-fit{opacity:1;filter:none;transform:none}
@media (prefers-reduced-motion:reduce){.bt-island[data-inline],.bt-island[data-inline] :is(.bt-island-pod-label,.bt-apv-label,.bt-island-fit){transition:none}.bt-island[data-inline] .bt-island-fit{filter:none;transform:none}}
.bt-island[data-inline] :is(.bt-goal-chev,.bt-goal-faces){display:none}
.bt-island[data-inline] :is(.bt-island-pod-dot,.bt-apv-dot){position:relative;width:8px;height:8px;margin:0}
/* The mark sends out a ring that slows as it spreads, the way a ripple loses speed. */
.bt-island[data-inline] :is(.bt-island-pod-dot:not([data-tone=idle]),.bt-apv-dot)::after{content:"";position:absolute;inset:0;border-radius:50%;corner-shape:round;background:inherit;animation:bt-island-ripple 2.2s ease-out infinite}
@keyframes bt-island-ripple{0%{transform:scale(1);opacity:.5}80%,100%{transform:scale(2.2);opacity:0}}
.bt-island[data-inline] .bt-goal-pod>.bt-island-slot{grid-area:2/1/auto/-1}
.bt-island[data-inline] .bt-goal-pod>.bt-island-slot:not([data-closing]){margin-top:0}
.bt-island[data-inline] .bt-island-panel{border-top:0}
.bt-island[data-inline] .bt-mw-island-panel .bt-island-panel-body{padding-top:0}
body:is([data-bt-effects=reduced],[data-bt-effects=off]) .bt-island[data-inline] :is(.bt-island-pod-dot,.bt-apv-dot)::after{display:none}
@media (prefers-reduced-motion:reduce){.bt-island[data-inline] :is(.bt-island-pod-dot,.bt-apv-dot)::after{display:none}}
.bt-island-chip{flex:none;display:inline-flex;align-items:center;gap:5px;height:24px;margin-right:8px;padding:0 9px;border:0;border-radius:999px;background:color-mix(in srgb,var(--bt-accent) 13%,transparent);color:var(--bt-accent);font:inherit;font-size:12px;line-height:16px;font-weight:600;font-variant-numeric:tabular-nums;cursor:pointer;transition:background-color .14s ease,${spring(SPRING_TAP, 'scale')}}
.bt-island-chip:hover{background:color-mix(in srgb,var(--bt-accent) 22%,transparent)}
.bt-island-chip:active{scale:.94}
.bt-island-chip[data-approval]{background:color-mix(in srgb,var(--bt-star) 16%,transparent);color:var(--bt-warn)}
.bt-island-chip[data-approval]:hover{background:color-mix(in srgb,var(--bt-star) 25%,transparent)}
.bt-island-chip-dot{width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.bt-island .bt-pill:active{transform:none}
/* The swap area holds the goal title and the group name in one cell, so hover
   only swaps the text and never resizes the pill. */
.bt-pill-swap{flex:1 1 auto;min-width:0;display:grid;justify-items:start;text-align:left}
.bt-pill-swap>*{grid-area:1/1;min-width:0;transition:opacity .18s ease,filter .18s ease}
.bt-pill-goal{display:flex;align-items:center;gap:6px;min-width:0}
.bt-pill-swap>.bt-pill-name{opacity:0;filter:blur(4px)}
.bt-pill:hover .bt-pill-swap>.bt-pill-goal,.bt-pill:focus-visible .bt-pill-swap>.bt-pill-goal,.bt-pill[aria-expanded=true] .bt-pill-swap>.bt-pill-goal{opacity:0;filter:blur(4px)}
.bt-pill:hover .bt-pill-swap>.bt-pill-name,.bt-pill:focus-visible .bt-pill-swap>.bt-pill-name,.bt-pill[aria-expanded=true] .bt-pill-swap>.bt-pill-name{opacity:1;filter:none}
.bt-pill-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
.bt-pill-count{flex:none;font-size:12px;line-height:16px;color:var(--bt-ink-2);font-variant-numeric:tabular-nums}
.bt-goal-pod{display:flex;flex-direction:column;min-width:0}
/* Every row lights up as one capsule: 32px high, 4px in from the rim, on the rim's own
   center (20 - 4 = 16). So no row meets the rim's curve or a line between rows. */
.bt-goal-pod:not(:has(>.bt-island-slot:last-child:not([data-closing]))){padding-bottom:4px}
.bt-island[data-no-pill] .bt-goal-pod{padding-top:4px}
.bt-goal-pod>*+:not(.bt-island-slot){margin-top:2px}
.bt-goal-pod>.bt-island-slot:not([data-closing]){margin-top:4px}
.bt-island .bt-pill{position:relative;z-index:0}
:is(.bt-island .bt-pill,.bt-goal-bar,.bt-apv-bar,button.bt-island-pod-bar)::before{content:"";position:absolute;z-index:-1;inset:0 4px;border-radius:16px;pointer-events:none;transition:background-color .12s ease}
.bt-island .bt-pill::before{inset:4px}
:is(.bt-island .bt-pill,.bt-goal-bar,.bt-apv-bar,button.bt-island-pod-bar):hover::before{background:var(--bt-hover)}
:is(.bt-island .bt-pill,.bt-goal-bar,.bt-apv-bar,button.bt-island-pod-bar):focus-visible{outline:none}
:is(.bt-island .bt-pill,.bt-goal-bar,.bt-apv-bar,button.bt-island-pod-bar):focus-visible::before{box-shadow:inset 0 0 0 2px var(--bt-accent)}
/* Every row under the pill is one row: same height, same type, and a 16px lead
   centered under the pill's avatar, so all the text starts on the title's edge.
   Color marks a state that needs the user; the rest stays in ink. */
.bt-goal-bar,.bt-apv-bar{position:relative;z-index:1;display:flex;align-items:center;gap:12px;height:32px;padding:0 12px 0 11.5px;border:0;background:none;color:var(--bt-ink-2);font:inherit;font-size:13px;line-height:18px;cursor:pointer;text-align:left}
.bt-apv-bar,.bt-island[data-idle] .bt-goal-label{color:var(--bt-ink);font-weight:500}
.bt-apv-dot{flex:none;width:7px;height:7px;margin:0 4.5px;border-radius:50%;corner-shape:round;background:var(--bt-star)}
.bt-apv-label{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-apv-count{flex:none;font-size:12px;line-height:16px;font-weight:400;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
.bt-apv-bar[aria-expanded=true] .bt-goal-chev svg{transform:rotate(180deg)}
.bt-apv-panel{display:flex;flex-direction:column;gap:8px;padding:8px 10px 10px;max-height:min(62vh,520px);overflow-y:auto;overflow-x:hidden;border-radius:0 0 18px 18px;animation:bt-veil-in .22s ease-out backwards}
.bt-island[data-open] .bt-goal-pod>*:last-child{border-radius:0 0 18px 18px}
.bt-goal-ring{flex:none;display:inline-flex;width:16px;height:16px;color:var(--bt-accent)}
.bt-goal-ring svg{width:16px;height:16px}
.bt-goal-ring-track{stroke:var(--bt-line-2)}
.bt-goal-ring-arc{stroke:currentColor;transition:${spring(SPRING_SHAPE, 'stroke-dasharray')}}
.bt-island:is([data-goal=paused],[data-goal=stopped]) .bt-goal-ring{color:var(--bt-ink-3)}
.bt-island[data-idle] .bt-goal-ring{color:var(--bt-star)}
.bt-island[data-goal=complete] .bt-goal-ring{color:var(--bt-green)}
.bt-goal-label{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-goal-faces{display:inline-flex;align-items:center;flex:none;margin-left:auto}
.bt-goal-face{display:inline-flex;flex:none;border-radius:50%;background:var(--bt-main);box-shadow:0 0 0 2px var(--bt-main)}
.bt-goal-face+.bt-goal-face{margin-left:-6px}
.bt-goal-more{font-size:11px;line-height:16px;color:var(--bt-ink-3);margin-left:3px}
.bt-goal-chev{flex:none;display:inline-flex;margin-left:auto;color:var(--bt-ink-3)}
.bt-goal-faces+.bt-goal-chev{margin-left:0}
.bt-goal-chev svg{width:14px;height:14px;transition:${spring(SPRING_SHAPE, 'transform')}}
.bt-goal-bar[aria-expanded=true] .bt-goal-chev svg{transform:rotate(180deg)}
/* The faces hand off to the open panel. */
.bt-goal-bar[aria-expanded=true] .bt-goal-faces,.bt-apv-bar[aria-expanded=true] .bt-goal-faces{display:none}
.bt-goal-bar[aria-expanded=true] .bt-goal-chev,.bt-apv-bar[aria-expanded=true] .bt-goal-chev{margin-left:auto}
.bt-goal-panel{display:flex;flex-direction:column;max-height:min(62vh,520px);overflow:hidden;border-radius:0 0 18px 18px;animation:bt-veil-in .22s ease-out backwards}
.bt-goal-body{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden}
.bt-goal-lead{display:flex;flex-direction:column;gap:2px;padding:2px 16px 8px 39.5px;font-size:13px;line-height:18px}
/* The stages by name; the selected one unfolds under its own row. */
.bt-goal-stages{display:flex;flex-direction:column;padding:0 6px 8px}
.bt-goal-step{display:flex;align-items:center;gap:12px;width:100%;min-height:28px;padding:5px 10px 5px 5.5px;border:0;border-radius:8px;background:none;color:var(--bt-ink-2);font:inherit;font-size:13px;line-height:18px;text-align:left;box-sizing:border-box;transition:background-color .12s ease}
button.bt-goal-step{cursor:pointer}
button.bt-goal-step:hover{background:var(--bt-hover)}
.bt-goal-step:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-goal-step[aria-current]{color:var(--bt-ink);font-weight:500}
.bt-goal-stage[data-step=upcoming] .bt-goal-step{color:var(--bt-ink-3)}
.bt-goal-stitle{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
.bt-goal-node{flex:none;display:inline-grid;place-items:center;width:16px;height:16px;color:var(--bt-ink-3)}
.bt-goal-node svg{width:14px;height:14px}
.bt-goal-stage:not([data-step=passed]) .bt-goal-node::before{content:"";box-sizing:border-box;width:7px;height:7px;border-radius:50%;corner-shape:round;border:1.5px solid var(--bt-line-2)}
.bt-goal-stage[data-step=current] .bt-goal-node::before{border:0;background:var(--bt-accent)}
.bt-goal-stage[data-step=waiting] .bt-goal-node::before{border:0;background:var(--bt-ink-3)}
.bt-island[data-idle] .bt-goal-stage[data-step=waiting] .bt-goal-node::before{background:var(--bt-star)}
.bt-goal-bstage{display:flex;flex-direction:column;gap:2px;padding:0 10px 8px 33.5px;font-size:13px;line-height:18px;animation:bt-veil-in .22s ease-out backwards}
.bt-goal-back{flex:none;border:0;background:none;padding:0;font:inherit;font-size:12px;line-height:16px;color:var(--bt-accent);cursor:pointer}
.bt-goal-btext{overflow-wrap:anywhere}
.bt-goal-line{min-width:0;font-size:12px;line-height:18px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-goal-sec{display:flex;flex-direction:column;gap:4px;min-width:0}
.bt-goal-sub{flex:none;font-size:12px;line-height:16px;font-weight:600;color:var(--bt-ink-2)}
.bt-goal-rw{font-size:12px;line-height:18px;color:var(--bt-ink);overflow-wrap:anywhere}
.bt-goal-text{overflow-wrap:anywhere}
.bt-goal-rules{margin:0;padding-left:18px}
.bt-goal-tasks{display:flex;flex-direction:column;gap:5px;margin-top:5px}
.bt-goal-task{display:flex;align-items:flex-start;gap:8px;min-width:0}
.bt-goal-task[data-task=pending]{opacity:.55}
.bt-goal-tav{position:relative;flex:none;display:inline-flex;margin-top:1px}
.bt-goal-tdone{position:absolute;right:-2px;bottom:-2px;width:12px;height:12px;border-radius:50%;corner-shape:round;background:var(--bt-main);color:var(--bt-ink-2);display:inline-flex;align-items:center;justify-content:center;box-shadow:0 0 0 .5px var(--bt-line-2)}
.bt-goal-tdone svg{width:9px;height:9px}
.bt-goal-ttext{flex:0 1 auto;min-width:0;overflow-wrap:anywhere}
.bt-goal-tname{font-weight:500}
.bt-goal-ckbody{display:flex;flex-direction:column;gap:10px;padding:4px 16px 12px 39.5px;font-size:13px;line-height:18px;text-align:left}
/* The bottom row: disclosure on the left, controls on the right. */
.bt-goal-foot{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;min-height:40px;flex:none;padding:6px 8px 6px 5.5px;box-sizing:border-box;border-top:.5px solid var(--bt-line)}
.bt-goal-checks{display:inline-flex;align-items:center;gap:13px;border:0;background:none;padding:6px 10px 6px 7px;border-radius:8px;font:inherit;font-size:12px;line-height:16px;color:var(--bt-ink-2);cursor:pointer}
.bt-goal-checks:hover{background:var(--bt-hover)}
.bt-goal-mchev{display:inline-flex;width:14px;height:14px;color:var(--bt-ink-3)}
.bt-goal-mchev svg{width:14px;height:14px;transition:${spring(SPRING_SHAPE, 'transform')}}
.bt-goal-checks[aria-expanded=true] .bt-goal-mchev svg{transform:rotate(180deg)}
.bt-goal-facts{display:flex;align-items:center;flex-wrap:wrap;gap:6px;flex:0 1 auto;margin-left:auto}
.bt-goal-danger[data-armed]{background:var(--bt-danger-soft);color:var(--bt-danger)}
.bt-goal-compose{display:flex;flex-direction:column;gap:8px;padding:12px 14px}
.bt-goal-clabel{font-size:12px;line-height:16px;font-weight:600;color:var(--bt-ink-2)}
.bt-goal-input{min-height:52px;max-height:124px;resize:none;font-size:13px}
.bt-goal-chint{font-size:12px;line-height:16px;color:var(--bt-ink-3)}
.bt-goal-cbtns{display:flex;justify-content:flex-end;gap:6px}
.bt-event .bt-event-ico{display:inline-flex;width:14px;height:14px;color:var(--bt-accent)}
@media (prefers-reduced-motion:reduce){.bt-island,.bt-pill-swap>*,.bt-goal-chev svg,.bt-goal-ring-arc{transition:none!important}.bt-goal-panel,.bt-apv-panel{animation:none}}
`
