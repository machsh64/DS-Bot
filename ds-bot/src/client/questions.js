import { createElement as h, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { isWaitingCall } from '../shared/closed-cards.js'
import { imPlatform } from '../shared/im-platforms.js'
import { CheckIcon } from './icons.js'
import { CellEmpty } from './cell-empty.js'
import { sendsOnEnter } from './enter-key.js'
import { t } from './i18n.js'
import { useDockHold } from './card-hold.js'
import { blockingQuestionId } from './question-draft.js'
import { SPRING_SLIDE, findScrollParent, noteScrollTop, reducedEffects, reducedMotion, restoreClampedScrollTop, scrollTopBefore, useMorph } from './motion.js'
import { heldCardKey } from './sources.js'
import { DeepView } from './ui/deep-view.js'
import { DeepViewActions, DeepViewOptions, keyLetter, useCardAction, useOptionKeys } from './ui/deep-view-blocks.js'

// -------------------------------------------------------------------------
// Question cards. `ask_user` cards sit inline at their tool call or in the
// conversation tail (`QuestionTail`), never blocking the Bot. Blocking
// `ask_user_question` interactions (`QuestionCard`) also render in the tail
// through `RequestTail` with an own-answer row.

export { keyLetter, useOptionKeys }
const optionsOf = question => (question?.options ?? []).map(option => (typeof option === 'string' ? { label: option } : option))

function QuestionView({
  question,
  onAnswer,
  onDismiss,
  onInteract,
  onOwnChange,
  initialOwn = '',
  busy = false,
  ownAnswer = false,
  inlineOwn = false,
  enterToSend = true,
}) {
  const [own, setOwn] = useState(initialOwn)
  const [picked, setPicked] = useState([])
  const titleId = useId()
  const options = optionsOf(question)
  const withheld = question.imWithheld
  const platform = withheld && imPlatform(withheld.platform)?.name
  const multi = question.multiSelect === true
  const custom = own.trim()
  const canSubmit = multi ? picked.length > 0 || custom !== '' : custom !== ''

  const choose = (label) => {
    if (busy) return
    onInteract?.()
    if (multi) {
      setPicked(current => current.includes(label) ? current.filter(item => item !== label) : [...current, label])
      return
    }
    onAnswer({ selected: [label] })
  }

  const submit = () => {
    if (!canSubmit || busy) return
    onInteract?.()
    onAnswer({ selected: multi ? picked : [], ...(custom ? { custom } : {}) })
  }

  let footActions = null
  if (!inlineOwn && multi) {
    footActions = [
      { key: 'skip', label: t('Skip'), variant: 'secondary', disabled: busy, onClick: onDismiss },
      { key: 'submit', label: t('Submit'), variant: 'primary', type: 'submit', disabled: !canSubmit || busy },
    ]
  } else if ((!inlineOwn || multi) && canSubmit) {
    footActions = [
      { key: 'submit', label: t('Submit'), variant: 'primary', type: 'submit', disabled: busy },
    ]
  }

  const headMeta = [
    withheld ? h('div', { key: 'im', className: 'bt-q-detail' }, t("This question wasn't sent to {platform}; answer it here.", { platform: platform ? t(platform) : 'IM' })) : null,
    !inlineOwn && multi ? h('div', { key: 'multi', className: 'bt-q-detail' }, t('Choose all that apply')) : null,
  ].filter(Boolean)

  return h(DeepView, {
    as: 'form',
    titleId,
    busy,
    title: [question.header ? `${question.header} · ` : '', question.question],
    detail: question.detail || null,
    headMeta: headMeta.length > 0 ? headMeta : null,
    onDismiss,
    dismissLabel: t('Dismiss question'),
    dismissTitle: t('Dismiss'),
    dismissDisabled: busy,
    footer: footActions ? h(DeepViewActions, { actions: footActions }) : null,
    onFocusCapture: onInteract,
    onPointerDownCapture: onInteract,
    onSubmit: (event) => { event.preventDefault(); submit() },
  },
  h(DeepViewOptions, {
    options,
    multi,
    picked,
    onPick: choose,
    busy,
    ownAnswer: ownAnswer
      ? {
          value: own,
          row: inlineOwn ? 'inline' : 'row',
          enterToSend,
          canSubmit,
          onChange: (value) => {
            onInteract?.()
            setOwn(value)
            onOwnChange?.(value)
          },
          onSubmit: submit,
        }
      : null,
  }))
}

// How a card closed without an answer on it reads on its badge.
export const closedLabel = closed => t(closed === 'replied' ? 'Answered by message' : 'Dismissed')

// Carries the pending card's height across unmount when an inline answer lands on a
// separate reply node, so a freshly answered card shrinks smoothly into its folded form
// while historical cards loaded later open at rest without animating.
const JUST_ANSWERED_TTL = 2000
const justAnswered = new Map()
const answerKey = (kind, id) => `${kind}:${id}`

function pruneJustAnswered(now) {
  for (const [key, entry] of justAnswered) {
    if (now - entry.at >= JUST_ANSWERED_TTL) {
      if (entry.timer && typeof clearTimeout === 'function') clearTimeout(entry.timer)
      justAnswered.delete(key)
    }
  }
}

// What the card shows as it is answered: a copy of it, and where its title and options stand.
const LABELS = '.bt-q-label, .dv-q-label'
const placeOf = (label, box) => {
  const rect = label.getBoundingClientRect()
  return { x: rect.left - box.left, y: rect.top - box.top }
}
export function cardScene(card) {
  if (typeof card?.cloneNode !== 'function' || typeof card.querySelectorAll !== 'function') return null
  const box = card.getBoundingClientRect()
  const labels = [...card.querySelectorAll(LABELS)].map(label => ({ text: label.textContent, ...placeOf(label, box) }))
  const title = card.querySelector('.bt-q-title')
  const look = title ? getComputedStyle(title) : null
  return { copy: card.cloneNode(true), labels, title: title ? { ...placeOf(title, box), size: parseFloat(look.fontSize), color: look.color } : null }
}

// The title and the picked options glide from where they were to their place in the folded
// card while the rest of the card fades out over it.
function playScene(node, height, { copy, labels, title }) {
  // Every place is read before anything is drawn: a write in between lays the page out again
  // and may scroll it under the reads that follow.
  if (!node.parentElement?.matches('.bt-q-inline')) return
  const box = node.getBoundingClientRect()
  const frame = node.parentElement.getBoundingClientRect()
  const rows = [...node.querySelectorAll('.bt-q-summary .bt-q-label')].map(label => ({ label, row: label.closest('.bt-q-opt'), to: placeOf(label, box) })).filter(item => item.row)
  const glide = { duration: SPRING_SLIDE.duration, easing: SPRING_SLIDE.easing }
  const heading = node.querySelector('.bt-q-title')
  if (title && heading) {
    const to = placeOf(heading, box)
    const look = getComputedStyle(heading)
    heading.animate([
      { transformOrigin: '0 0', transform: `translate(${title.x - to.x}px, ${title.y - to.y}px) scale(${title.size / parseFloat(look.fontSize)})`, color: title.color },
      { transformOrigin: '0 0', transform: 'none', color: look.color },
    ], glide)
    copy.querySelector('.bt-q-title').style.visibility = 'hidden'
  }
  const picked = new Set()
  for (const { label, row, to } of rows) {
    const from = labels.find(item => item.text === label.textContent && !picked.has(item))
    if (!from) { row.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' }); continue }
    picked.add(from)
    row.animate([{ transform: `translate(${from.x - to.x}px, ${from.y - to.y}px)` }, { transform: 'none' }], glide)
  }
  ;[...copy.querySelectorAll(LABELS)].forEach((label, index) => {
    if (picked.has(labels[index])) label.closest('.bt-q-opt, .dv-q-opt')?.style.setProperty('visibility', 'hidden')
  })
  for (const item of [copy, ...copy.querySelectorAll('[id]')]) item.removeAttribute('id')
  copy.setAttribute('aria-hidden', 'true')
  copy.inert = true
  copy.classList.add('bt-q-ghost')
  // Beside the card, not in it, where it would take on the look of an answered one; its
  // height follows the card's, so nothing shows below the fold.
  Object.assign(copy.style, { left: `${box.left - frame.left}px`, top: `${box.top - frame.top}px`, width: `${box.width}px`, height: `${box.height}px` })
  node.after(copy)
  copy.animate([{ height: `${height}px` }, { height: `${box.height}px` }], glide)
  const fade = copy.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 90, easing: 'ease-out', fill: 'forwards' })
  const drop = () => copy.remove()
  fade.onfinish = drop
  fade.oncancel = drop
}

export function noteJustAnswered(kind, id, height, onClaimed = null, scene = null) {
  if (!id || typeof height !== 'number' || height <= 0) return
  const now = Date.now()
  pruneJustAnswered(now)
  const key = answerKey(kind, id)
  const existing = justAnswered.get(key)
  if (existing?.timer && typeof clearTimeout === 'function') clearTimeout(existing.timer)
  const entry = { height, at: now, onClaimed: typeof onClaimed === 'function' ? onClaimed : null, scene, timer: null }
  if (typeof setTimeout === 'function') {
    entry.timer = setTimeout(() => {
      if (justAnswered.get(key) === entry && Date.now() - entry.at >= JUST_ANSWERED_TTL) {
        justAnswered.delete(key)
      }
    }, JUST_ANSWERED_TTL)
    entry.timer?.unref?.()
  }
  justAnswered.set(key, entry)
}

export function clearJustAnswered(kind, id) {
  if (!id) return
  const key = answerKey(kind, id)
  const entry = justAnswered.get(key)
  if (entry?.timer) clearTimeout(entry.timer)
  justAnswered.delete(key)
}

export function sameCardContainer(pendingNode, settledNode) {
  if (!pendingNode || !settledNode) return false
  const pendingFlow = pendingNode.closest?.('[data-bt-flow]') ?? null
  const settledFlow = settledNode.closest?.('[data-bt-flow]') ?? null
  if (pendingFlow || settledFlow) return pendingFlow !== null && pendingFlow === settledFlow
  const pendingScroll = findScrollParent(pendingNode)
  const settledScroll = findScrollParent(settledNode)
  return pendingScroll !== null && pendingScroll === settledScroll
}

export function takeJustAnswered(kind, id, settledNode = null) {
  if (!id) return undefined
  const now = Date.now()
  pruneJustAnswered(now)
  const key = answerKey(kind, id)
  const entry = justAnswered.get(key)
  if (!entry) return undefined
  if (entry.onClaimed && entry.onClaimed(settledNode) === false) return undefined
  if (entry.timer) clearTimeout(entry.timer)
  justAnswered.delete(key)
  return entry.height
}

// Plays one critically damped SPRING_SLIDE height transition on first mount if a pending card
// with the same id was just answered inline in this turn, hiding the pending copy in the same
// frame when the reply stream arrives before the answer RPC resolves.
export function useAnswerMorph(cardRef, kind, id) {
  useLayoutEffect(() => {
    if (!id || !justAnswered.has(answerKey(kind, id))) return undefined
    const node = cardRef.current
    const scroller = node ? findScrollParent(node) : null
    // The pending copy may have left in this very commit, which has clamped the scroller already.
    const savedTop = scroller ? scrollTopBefore(scroller) : null
    const { scene } = justAnswered.get(answerKey(kind, id))
    const from = takeJustAnswered(kind, id, node)
    if (from === undefined || !node || reducedEffects() || typeof node.animate !== 'function') return undefined
    const to = node.offsetHeight
    const shrunkMax = to < from && scroller
      ? Math.max(0, (scroller.scrollHeight ?? 0) - (scroller.clientHeight ?? 0))
      : null
    if (scene) playScene(node, from, scene)
    if (Math.abs(from - to) < 1) return undefined
    node.dataset.morph = ''
    const animation = node.animate([{ height: `${from}px` }, { height: `${to}px` }], {
      duration: SPRING_SLIDE.duration, easing: SPRING_SLIDE.easing, id: 'bt-morph',
    })
    if (to < from && savedTop !== null) restoreClampedScrollTop(scroller, savedTop, shrunkMax)
    const clear = () => {
      if (!node.getAnimations?.()?.some(other => other.id === 'bt-morph' && other !== animation)) delete node.dataset.morph
    }
    animation.onfinish = clear
    animation.oncancel = clear
    return () => animation.cancel()
  }, [])
}

// Expand/collapse controller shared by settled question and view cards: smoothly morphs
// height on SPRING_SLIDE and lingers the leaving body out-of-flow during collapse so the
// card neither snaps to zero nor shifts when it unmounts.
export function useFoldCard(cardRef, bodyRef, hasDetail) {
  const [open, setOpen] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const foldTopRef = useRef(44)
  useMorph(cardRef, open, { curve: SPRING_SLIDE })
  useLayoutEffect(() => {
    if (open && bodyRef.current) foldTopRef.current = bodyRef.current.offsetTop
  }, [open, hasDetail])
  useEffect(() => {
    if (open || !leaving) return undefined
    if (reducedMotion() || typeof setTimeout !== 'function') { setLeaving(false); return undefined }
    const timer = setTimeout(() => setLeaving(false), SPRING_SLIDE.duration)
    return () => clearTimeout(timer)
  }, [open, leaving])
  const toggle = () => {
    if (!hasDetail) return
    noteScrollTop(cardRef.current)
    if (open && bodyRef.current) foldTopRef.current = bodyRef.current.offsetTop
    if (open && !reducedMotion() && typeof setTimeout === 'function') setLeaving(true)
    else setLeaving(false)
    setOpen(value => !value)
  }
  const onCardClick = (event) => {
    if (open || !hasDetail) return
    if (typeof window !== 'undefined' && window.getSelection?.()?.toString()) return
    if (event?.target?.closest?.('button, a, input, textarea, select, label')) return
    noteScrollTop(cardRef.current)
    setLeaving(false)
    setOpen(true)
  }
  return {
    open,
    showBody: (open || leaving) && hasDetail,
    leaving: !open && leaving && hasDetail,
    foldTop: foldTopRef.current,
    toggle,
    onCardClick,
  }
}

// The settled card left in the transcript, read-only and compact.
export function SettledQuestion({ question, answer, closed }) {
  const options = optionsOf(question)
  const prompt = question?.question || question?.header || ''
  const detail = typeof question?.detail === 'string' ? question.detail.trim() : ''
  const selected = Array.isArray(answer?.selected) ? answer.selected : []
  const custom = typeof answer?.custom === 'string' ? answer.custom.trim() : ''
  const answered = closed === undefined && (selected.length > 0 || custom !== '')
  const chosen = answered ? [
    ...selected.map(label => ({ label, at: options.findIndex(option => option.label === label) })),
    ...(custom !== '' ? [{ label: custom, at: options.length }] : []),
  ] : []
  const hasDetail = detail !== '' || (answered
    ? options.some(option => (typeof option?.description === 'string' && option.description.trim() !== '') || !selected.includes(option.label))
    : options.length > 0)
  const cardRef = useRef(null)
  const bodyRef = useRef(null)
  const fold = useFoldCard(cardRef, bodyRef, hasDetail)
  useAnswerMorph(cardRef, 'question', question?.id)
  const badge = answered ? null : h('span', { className: 'bt-q-badge' }, closedLabel(closed))
  return h(DeepView, {
    settled: true,
    cardRef,
    bodyRef,
    title: prompt || null,
    ariaLabel: prompt,
    badge,
    answered,
    dismissed: !answered,
    expandable: hasDetail,
    open: fold.open,
    onToggle: fold.toggle,
    onCardClick: fold.onCardClick,
    showBody: fold.showBody,
    leaving: fold.leaving,
    foldTop: fold.foldTop,
    summary: chosen.length > 0 ? h('div', { className: 'bt-q-list bt-q-summary', role: 'group', 'aria-label': t('Your answer') }, chosen.map(({ label, at }, index) =>
      h('div', { key: `${label}-${index}`, className: 'bt-q-opt', title: t('Selected') },
        at >= 0 ? h('span', { className: 'bt-key', 'aria-hidden': true }, keyLetter(at)) : null,
        h('span', { className: 'bt-q-body' }, h('span', { className: 'bt-q-label' }, label))))) : null,
  },
  detail !== '' ? h('div', { className: 'bt-q-detail' }, detail) : null,
  options.length > 0 || (answered && custom !== '')
    ? h('div', { className: 'bt-q-list bt-q-full-list', role: 'group', 'aria-label': answered ? t('Your answer') : undefined },
      options.map((option, optionIndex) => {
        const picked = answered && selected.includes(option.label)
        return h('div', {
          key: `${option.label}-${optionIndex}`,
          className: 'bt-q-opt',
          'data-chosen': picked ? '' : undefined,
          title: picked ? t('Selected') : undefined,
        },
        h('span', { className: 'bt-key', 'aria-hidden': true }, keyLetter(optionIndex)),
        h('span', { className: 'bt-q-body' },
          h('span', { className: 'bt-q-label' }, option.label),
          option.description ? h('span', { className: 'bt-q-desc' }, option.description) : null),
        picked ? h('span', { className: 'bt-q-check', title: t('Selected') }, h(CheckIcon)) : null)
      }),
      answered && custom !== '' ? h('div', {
        key: 'own',
        className: 'bt-q-opt',
        'data-chosen': '',
        title: t('Selected'),
      },
      h('span', { className: 'bt-key', 'aria-hidden': true }, keyLetter(options.length)),
      h('span', { className: 'bt-q-body' }, h('span', { className: 'bt-q-label' }, custom)),
      h('span', { className: 'bt-q-check', title: t('Selected') }, h(CheckIcon))) : null)
    : null)
}

export function QuestionCard({ sessionId, matched, actions }) {
  const pending = matched
  const requestId = blockingQuestionId(pending)
  const effectiveSessionId = sessionId ?? pending.sessionId
  const questions = pending.questions ?? []
  const [index, setIndex] = useState(0)
  const [answers, setAnswers] = useState([])
  const { busy, run: runAction } = useCardAction(async ({ outcome, task }) => {
    actions?.beginQuestionSettle?.('blocking', requestId, outcome)
    try {
      await task()
      actions?.finishQuestionSettle?.('blocking', requestId, true)
    } catch (failure) {
      actions?.finishQuestionSettle?.('blocking', requestId, false)
      throw failure
    }
  })
  const isStillOpen = typeof pending.getSnapshot === 'function' ? () => pending.getSnapshot()?.closed === false : undefined
  const question = questions[index]
  if (question === undefined) return null
  const subId = question.id ?? String(index)
  const initialOwn = actions?.readQuestionDraft?.('blocking', requestId, subId) ?? ''
  const onOwnChange = (text) => {
    if (effectiveSessionId) actions?.noteQuestionDraft?.({ kind: 'blocking', id: requestId, subId, sessionId: effectiveSessionId, text, isStillOpen })
  }
  const onAnswer = (answer) => {
    if (busy) return
    const next = [...answers, { id: question.id, ...answer }]
    if (index + 1 < questions.length) {
      if (effectiveSessionId) {
        const keptCustom = typeof answer?.custom === 'string' ? answer.custom.trim() : ''
        actions?.noteQuestionDraft?.({ kind: 'blocking', id: requestId, subId, sessionId: effectiveSessionId, text: keptCustom, isStillOpen })
      }
      setAnswers(next)
      setIndex(index + 1)
      return
    }
    void runAction({ outcome: 'answered', task: () => pending.answer({ answers: next }) })
  }
  const onDismiss = () => { void runAction({ outcome: 'dismissed', task: () => pending.dismiss() }) }
  return h('div', { className: 'bt-q-inline' },
    h(QuestionView, { key: `${requestId}:${index}`, question, initialOwn, onOwnChange, onAnswer, onDismiss, busy, ownAnswer: true, inlineOwn: false }))
}

export function PendingQuestion({ sessionId, question, actions, inline, enterToSend = true, bare = false }) {
  const [answered, setAnswered] = useState(null)
  const claimedIdRef = useRef(null)
  const boxRef = useRef(null)
  const hold = useDockHold(sessionId, 'question', question.id, actions, inline)
  const initialOwn = actions?.readQuestionDraft?.('ask_user', question.id) ?? ''
  const { busy, run: runAction } = useCardAction(async ({ make, settle = false, outcome, onFail }) => {
    hold()
    if (outcome) actions?.beginQuestionSettle?.('ask_user', question.id, outcome)
    try {
      await make()
      if (outcome) actions?.finishQuestionSettle?.('ask_user', question.id, true)
      if (settle) setAnswered(question.id)
    } catch (failure) {
      // A card the settled reply already claimed stays hidden even if its answer RPC
      // failed afterwards: un-hiding it now would re-expand the transcript frame.
      if (claimedIdRef.current === question.id) {
        if (outcome) actions?.finishQuestionSettle?.('ask_user', question.id, true)
        return
      }
      if (outcome) actions?.finishQuestionSettle?.('ask_user', question.id, false)
      onFail?.()
      setAnswered(null)
      actions?.reportError?.(failure, 'question')
      throw failure
    }
  })
  if (answered === question.id) return h(CellEmpty)
  const onOwnChange = (text) => {
    actions?.noteQuestionDraft?.({ kind: 'ask_user', id: question.id, sessionId, text })
  }
  const onAnswer = (answer) => {
    if (busy) return
    const height = boxRef.current?.firstElementChild?.offsetHeight || boxRef.current?.offsetHeight
    if (inline) {
      noteJustAnswered('question', question.id, height, (settledNode) => {
        const current = boxRef.current
        if (!current) return true
        if (settledNode && !sameCardContainer(current, settledNode)) return false
        claimedIdRef.current = question.id
        if (current.dataset) current.dataset.claimed = ''
        setAnswered(question.id)
        return true
      }, reducedEffects() ? null : cardScene(boxRef.current?.firstElementChild))
    }
    void runAction({
      make: () => actions.answerQuestion(sessionId, question.id, { selected: answer.selected ?? [], custom: answer.custom ?? '' }),
      settle: true,
      outcome: 'answered',
      onFail: () => {
        if (boxRef.current?.dataset) delete boxRef.current.dataset.claimed
        clearJustAnswered('question', question.id)
      },
    })
  }
  const onDismiss = () => {
    void runAction({
      make: () => actions.dismissQuestion(sessionId),
      outcome: 'dismissed',
    })
  }
  return h('div', { ref: boxRef, className: bare ? 'bt-q-hold' : 'bt-q-inline' },
    h(QuestionView, {
      key: question.id,
      question,
      initialOwn,
      onOwnChange,
      onAnswer,
      onDismiss,
      onInteract: hold,
      busy,
      ownAnswer: question.allowCustom === true,
      inlineOwn: Boolean(inline),
      enterToSend,
    }))
}

// Inline ask_user call in the transcript: keeps a single wrapper across pending and
// message/dismissed states so settling folds smoothly on SPRING_SLIDE.
export function AskUserCell({ sessionId, callId, modelCallId, callSeq, callTime, closed: closedAs, arg, argValue, roster, actions, heldCards }) {
  const question = roster.questions?.[sessionId]
  const isPending = Boolean(question) && (question.callSessionId ?? sessionId) === sessionId && isWaitingCall(question, { callId, modelCallId, callSeq, callTime })
  const held = isPending && heldCards?.[heldCardKey('question', question.id)] > 0
  const closed = isPending ? undefined : closedAs
  const cellRef = useRef(null)
  const phase = held ? 'held' : isPending ? `pending:${question.id}` : closed !== undefined ? `closed:${closed}` : 'gone'
  useMorph(cellRef, phase)
  if (held) return h(CellEmpty)
  if (isPending) {
    return h('div', { ref: cellRef, className: 'bt-q-inline' },
      h(PendingQuestion, { key: JSON.stringify([sessionId, question.id]), sessionId, question, actions, inline: true, enterToSend: sendsOnEnter(roster.prefs), bare: true }))
  }
  if (closed === undefined) return h(CellEmpty, { className: 'bt-q-gone' })
  const rawOptions = argValue('options')
  const asked = { question: arg('question') ?? '', detail: arg('detail'), options: Array.isArray(rawOptions) ? rawOptions : [], multiSelect: argValue('multiSelect') === true }
  return h('div', { ref: cellRef, className: 'bt-q-inline' }, h(SettledQuestion, { question: asked, closed }))
}

// Tail renderer for questions whose tool call is not drawn inline in the transcript.
export function QuestionTail({ ctx, inlineCards = true }) {
  const { sessionId, actions, use } = ctx
  const question = use.roster(value => value.questions?.[sessionId])
  const enterToSend = use.roster(value => sendsOnEnter(value.prefs))
  const drawn = ctx.useDrawn(question?.id)
  const held = ctx.useHeld('question', question?.id)
  const inPart = (question?.callSessionId ?? sessionId) === sessionId
  const handedOff = inlineCards && inPart && Boolean(question?.callId) && drawn && !held
  const visible = question !== undefined && !handedOff
  const [exiting, setExiting] = useState(null)
  const prevRef = useRef({ sessionId, question: undefined, handedOff: false })
  useEffect(() => {
    const prev = prevRef.current
    prevRef.current = { sessionId, question, handedOff }
    if (visible) {
      if (exiting) setExiting(null)
      return undefined
    }
    if (prev.sessionId === sessionId && prev.question !== undefined && !prev.handedOff && question === undefined && !reducedMotion() && typeof setTimeout === 'function') {
      setExiting(prev.question)
      const timer = setTimeout(() => setExiting(null), 150)
      return () => clearTimeout(timer)
    }
    if (exiting) setExiting(null)
    return undefined
  }, [sessionId, question?.id, visible])
  if (!visible) {
    if (question === undefined && exiting) {
      return h('div', { className: 'bt-q-inline', 'data-leaving': '' },
        h(QuestionView, { key: exiting.id, question: exiting, busy: true, ownAnswer: exiting.allowCustom === true, inlineOwn: false, enterToSend }))
    }
    return null
  }
  const key = JSON.stringify([sessionId, question.id])
  return h(PendingQuestion, { key, sessionId, question, actions, inline: false, enterToSend })
}

// An answered card in the transcript: the question stays where it was asked, with the
// answer marked.
export function AnsweredCell({ node }) {
  const data = node.data ?? {}
  let sent = null
  try { sent = typeof data.text === 'string' ? JSON.parse(data.text) : null } catch { sent = null }
  const asked = Array.isArray(sent?.questions) ? sent.questions.filter(item => typeof item?.id === 'string' && typeof item.question === 'string') : []
  const questions = (Array.isArray(data.questions) ? data.questions : []).map(question => ({ ...asked.find(item => item.id === question.id), ...question }))
  if (questions.length === 0) {
    return data.text ? h('div', { className: 'bt-urow' }, h('div', { className: 'bt-ububble' }, data.text)) : h(CellEmpty)
  }
  const answers = Array.isArray(data.answers) ? data.answers : []
  return h('div', { className: 'bt-q-inline' }, questions.map(question => h(SettledQuestion, {
    key: question.id,
    question,
    answer: answers.find(answer => answer.id === question.id) ?? { selected: [] },
  })))
}
