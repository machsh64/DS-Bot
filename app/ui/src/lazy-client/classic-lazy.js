// Desktop-only lazy wrappers for Classic Agent UI modules so Bot-mode cold start never
// downloads or parses classic-sidebar, classic-controls, classic-questions, or tool views.
import { createElement as h, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { probeClassicPlan, probeClassicQuestion } from '../../../../ds-bot/src/client/request-registry.js'
import { createChunkLoader, createLazyGate, createLazyPass, createRetryableLazy } from '../retryable-lazy.js'

const loadClassicFeedbackStateChunk = createChunkLoader(
  () => import('../classic-feedback-state.js'),
  'classic-feedback-state',
)
let cachedFeedbackState = null
let inflightFeedbackState = null
function loadClassicFeedbackState() {
  if (cachedFeedbackState) return Promise.resolve(cachedFeedbackState)
  if (!inflightFeedbackState) {
    inflightFeedbackState = loadClassicFeedbackStateChunk(0)
      .catch(() => loadClassicFeedbackStateChunk(1))
      .then((mod) => { cachedFeedbackState = mod; return mod })
      .finally(() => { inflightFeedbackState = null })
  }
  return inflightFeedbackState
}

const EMPTY_FEEDBACK_STATE = Object.freeze({ available: false, items: new Map(), pendingIds: new Set() })
const STALE_FEEDBACK_RESULT = () => Promise.resolve({ ok: false, stale: true })

export function useSessionFeedback(sessionId, enabled) {
  const [state, setState] = useState(EMPTY_FEEDBACK_STATE)
  const ctrlRef = useRef(null)

  useEffect(() => {
    setState(EMPTY_FEEDBACK_STATE)
    if (!enabled || !sessionId) {
      ctrlRef.current = null
      return undefined
    }
    let alive = true
    let ctrl = null
    void loadClassicFeedbackState()
      .then((mod) => {
        if (!alive) return
        ctrl = mod.createSessionFeedbackController(sessionId, (next) => {
          if (alive) setState(next)
        })
        ctrlRef.current = ctrl
      })
      .catch(() => { if (alive) setState(EMPTY_FEEDBACK_STATE) })
    return () => {
      alive = false
      ctrl?.dispose()
      if (ctrl && ctrlRef.current === ctrl) ctrlRef.current = null
    }
  }, [sessionId, enabled])

  const submit = useCallback(
    (messageId, payload) => ctrlRef.current?.submit(messageId, payload) ?? STALE_FEEDBACK_RESULT(),
    [],
  )
  const retract = useCallback(
    messageId => ctrlRef.current?.retract(messageId) ?? STALE_FEEDBACK_RESULT(),
    [],
  )
  return useMemo(() => ({ ...state, submit, retract }), [state, submit, retract])
}

const loadClassicSidebar = createChunkLoader(
  () => import('../classic-sidebar.js'),
  'classic-sidebar',
)
const loadClassicControls = createChunkLoader(
  () => import('../classic-controls.js'),
  'classic-controls',
)
const loadClassicQuestions = createChunkLoader(
  () => import('../classic-questions.js'),
  'classic-questions',
)
const loadClassicSessionUi = createChunkLoader(
  () => import('../classic-session-ui.js'),
  'classic-session-ui',
)
const loadClassicFeedback = createChunkLoader(
  () => import('../classic-feedback.js'),
  'classic-feedback',
)
const loadClassicGoalIsland = createChunkLoader(
  () => import('../classic-goal-island.js'),
  'classic-goal-island',
)
const loadSubagentViewer = createChunkLoader(
  () => import('../subagent-viewer.js'),
  'subagent-viewer',
)
const loadComputerToolView = createChunkLoader(
  () => import('../browser-computer-tool-views.js'),
  'browser-computer-tool-views',
)

const LazyContextMeter = createRetryableLazy(loadClassicControls, m => m.ContextMeter)
const LazyClassicPlanReviewTail = createRetryableLazy(loadClassicQuestions, m => m.ClassicPlanReviewTail)
const LazyClassicQuestionTail = createRetryableLazy(loadClassicQuestions, m => m.ClassicQuestionTail)
const lazyIf = (load, name, check) => {
  const Lazy = createRetryableLazy(load, m => m[name])
  return props => (check(props) ? h(Suspense, { fallback: null }, h(Lazy, props)) : null)
}

export const isComputerToolName = name => name === 'cua' || name === 'cua_run_code' || name === 'computer_handoff' || String(name ?? '').startsWith('cua_driver_native__')

const nonEmptyStr = (...vals) => vals.find(v => typeof v === 'string' && v !== '') ?? ''

export function resolveSubagentCatalog(log) {
  const byId = new Map()
  const add = (raw) => {
    if (!raw || typeof raw !== 'object') return
    const childSessionId = nonEmptyStr(raw.id, raw.childId, raw.childSessionId, raw.sessionId)
    if (!childSessionId) return
    const prev = byId.get(childSessionId) ?? {}
    byId.set(childSessionId, {
      childSessionId,
      name: nonEmptyStr(raw.name, prev.name),
      mode: nonEmptyStr(raw.mode, prev.mode) || 'unknown',
      label: nonEmptyStr(raw.label, prev.label),
      createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : (Number.isFinite(raw.childCreatedAt) ? raw.childCreatedAt : prev.createdAt),
    })
  }
  const proj = log?.projections?.values?.subagentCatalog
  if (Array.isArray(proj)) proj.forEach(add)
  else if (proj && typeof proj === 'object') Object.values(proj).forEach(add)
  for (const event of Array.isArray(log?.events) ? log.events : []) {
    if (event?.type === 'subagent/catalog') add(event.data)
  }
  return [...byId.values()]
}

export const ClassicSidebar = createLazyPass(loadClassicSidebar, 'ClassicSidebar')
export const ClassicHeader = createLazyPass(loadClassicSidebar, 'ClassicHeader')
export const AgentEmptyHero = createLazyPass(loadClassicSidebar, 'AgentEmptyHero')
export const ClassicControls = createLazyPass(loadClassicControls, 'ClassicControls')
export function ContextMeter(props) {
  const windowTokens = props?.pressure?.contextWindow
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) return null
  if (props?.subtle) {
    const rawUsed = Number.isFinite(props.pressure?.projectedTokens)
      ? props.pressure.projectedTokens
      : (Number.isFinite(props.pressure?.pressureTokens) ? props.pressure.pressureTokens : null)
    const bd = props.breakdown
    const breakdownSum = bd ? (bd.systemTokens ?? 0) + (bd.toolsTokens ?? 0) + (bd.messageTokens ?? 0) : 0
    const used = rawUsed ?? (breakdownSum > 0 ? breakdownSum : 0)
    const pct = Math.min(100, Math.round(Math.max(0, Math.min(1, used / windowTokens)) * 100))
    if (pct < 70) return null
  }
  return h(Suspense, { fallback: null }, h(LazyContextMeter, props))
}
export const ComputerToolView = createLazyPass(loadComputerToolView, 'ComputerToolView')
export const ClassicGoalIslandPod = lazyIf(loadClassicGoalIsland, 'ClassicGoalIslandPod', p => Boolean(p?.goal) && p.goal.phase !== 'complete')
export const ClassicFeedbackActions = lazyIf(loadClassicFeedback, 'ClassicFeedbackActions', p => Boolean(p?.messageId) && !p.readOnly)
export const ClassicFeedbackDialog = createLazyGate(loadClassicFeedback, 'ClassicFeedbackDialog', props => Boolean(props?.draft))
export const ClassicSessionFeedbackDialog = createLazyGate(loadClassicFeedback, 'ClassicSessionFeedbackDialog', props => Boolean(props?.open))

export function ClassicPlanReviewTail(props) {
  const { ctx } = props
  const hasPlan = ctx.use.userQuestions(list => probeClassicPlan(list, ctx.sessionId))
  if (!hasPlan) return null
  return h(Suspense, { fallback: null }, h(LazyClassicPlanReviewTail, props))
}
export function ClassicQuestionTail(props) {
  const { ctx } = props
  const hasQuestion = ctx.use.userQuestions(list => probeClassicQuestion(list, ctx.sessionId))
  if (!hasQuestion) return null
  return h(Suspense, { fallback: null }, h(LazyClassicQuestionTail, props))
}

export function useClassicTab() {
  const id = useId()
  const [tab, setTab] = useState('conversation')
  return {
    id,
    tab,
    setTab,
    panelProps: panel => ({
      id: `${id}-panel-${panel}`,
      role: 'tabpanel',
      'aria-labelledby': `${id}-tab-${panel}`,
    }),
  }
}
export const ClassicSessionBar = createLazyPass(loadClassicSessionUi, 'ClassicSessionBar')
export const ClassicPromptTrace = createLazyGate(loadClassicSessionUi, 'ClassicPromptTrace', props => Boolean(props?.active))
export const ClassicStatsFooter = createLazyPass(loadClassicSessionUi, 'ClassicStatsFooter')
export const SubagentLineageBar = lazyIf(loadSubagentViewer, 'SubagentLineageBar', p => Array.isArray(p?.stack) && p.stack.length > 0)
export const SubagentReadOnlyBar = createLazyPass(loadSubagentViewer, 'SubagentReadOnlyBar')
