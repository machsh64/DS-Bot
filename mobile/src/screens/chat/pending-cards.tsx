import { useEffect, useRef, useState } from 'react'
import * as Haptics from 'expo-haptics'
import { Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type { Approval, Bot, ConnectorRequest, MailRequest, Question, SecretRequest } from '../../connection.ts'
import { connectorCanConnectOnMobile } from '../../team/connectors.ts'
import { canCallEndpoint } from '../../../../ds-bot/src/shared/browser-endpoints.js'
import { agentEditRows, answerKeepsCard, lineDiff } from '../../../../ds-bot/src/shared/learning-card-model.js'
import { cardFailureReasonText, t } from '../../ui/i18n.ts'
import { DeepViewBadge, DeepViewButton, DeepViewCard, DeepViewMetaChip } from '../../ui/DeepViewCard.tsx'
import { MONO, radius, type as typeScale, type Palette } from '../../ui/tokens.ts'
import type { LearningProposal } from './learning.ts'
import { clearDrafts, useDrafts, usePersistentState } from './draft-state.ts'
import { useSensitiveWipe } from './sensitive-wipe.ts'
import { ViewCard } from './view.tsx'
import type { TailCardSpec } from './tail-model.ts'

type Call = (endpoint: string, payload?: unknown) => Promise<unknown>
const type = typeScale

// The pending card bodies. Every one of them renders content and controls only —
// never its own frame: the chat tail wraps them in DeepViewCard, and the Needs-you
// inbox drops the same body into its own row layout, so one implementation serves
// both entries and neither carries a `bare` switch.

// ---------------------------------------------------------------------------
// Question (ask_user): options, multi-select and a custom answer, drafted so a row
// virtualized away mid-scroll keeps what the user typed.
export function QuestionBody({ question, sessionId, call, p }: { question: Question; sessionId: string; call: Call; p: Palette }) {
  const draftKey = `question:${sessionId}:${question.id}`
  const drafts = useDrafts()
  const [picked, setPicked] = usePersistentState<Set<string>>(`${draftKey}/picked`, () => new Set())
  const [custom, setCustom] = usePersistentState<string>(`${draftKey}/custom`, '')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const options = question.options ?? []

  const send = async (selected: string[]) => {
    setBusy(true); setFailed(false)
    try {
      await call('answer-question', { sessionId, questionId: question.id, answer: { selected, custom: custom.trim() } })
      clearDrafts(drafts, draftKey)
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    } catch { setFailed(true) } finally { setBusy(false) }
  }
  const toggle = (label: string) => {
    if (question.multiSelect !== true) { void send([label]); return }
    const next = new Set(picked)
    if (next.has(label)) next.delete(label); else next.add(label)
    setPicked(next)
  }

  return (
    <View>
      {question.detail ? <Text style={[type.small, { color: p.ink2 }]}>{question.detail}</Text> : null}
      {options.length > 0 ? (
        <View style={{ marginTop: 4, borderRadius: radius.option, borderWidth: 1, borderColor: p.line, overflow: 'hidden' }}>
          {options.map((option, index) => (
            <Pressable key={option.label} accessibilityRole="button" disabled={busy} onPress={() => toggle(option.label)}
              style={({ pressed }) => [styles.option, index > 0 && { borderTopWidth: 1, borderTopColor: p.line }, pressed && { backgroundColor: p.hover }]}>
              <Text style={[type.settingsRow, { color: picked.has(option.label) ? p.accent : p.ink }]}>{option.label}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {question.multiSelect === true || options.length === 0
        ? <View style={styles.answerRow}>
            <TextInput value={custom} onChangeText={setCustom} placeholder={t('Your answer')} placeholderTextColor={p.ink3}
              style={[styles.answerInput, { color: p.ink, backgroundColor: p.hover }]} />
            <DeepViewButton label={t('Submit')} variant="primary" disabled={busy || (picked.size === 0 && custom.trim() === '')}
              flex={false} onPress={() => void send([...picked])} p={p} />
          </View>
        : null}
      {failed ? <Text accessibilityRole="alert" style={[type.small, { color: p.danger, marginTop: 8 }]}>{t('This question is no longer open.')}</Text> : null}
    </View>
  )
}

// ---------------------------------------------------------------------------
// Secret requests. The typed value is component-local state only — never the draft
// store, which persists in memory — and the chat's wipe registry clears it on every
// exit path. The secret's name always shows as a monospace chip with its purpose,
// on both entry points, so an Allow is never blind; an allow without a name cannot
// be approved at all (fail-closed).
export function SecretBody({ secret, botName, call, p }: { secret: SecretRequest; botName?: string; call: Call; p: Palette }) {
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [error, setError] = useState('')
  const allow = secret.kind === 'allow'
  const replace = secret.kind === 'replace'
  const trimmedName = (secret.name ?? '').trim()
  const canAnswer = canCallEndpoint(allow ? 'secret-allow' : 'secret-set', Platform.OS)
  useSensitiveWipe(() => setValue(''))
  useEffect(() => {
    setValue('')
    setError('')
  }, [secret.id, secret.kind])

  const send = async (endpoint: string, payload: Record<string, unknown>) => {
    if (busyRef.current || (!canAnswer && endpoint !== 'secret-cancel')) return
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      // The plaintext leaves memory the moment it is handed over, whatever the
      // answer — a canceled unlock or a network failure finds the field empty.
      await call(endpoint, { requestId: secret.id, ...payload })
    } catch (failure) {
      if ((failure as { code?: string })?.code !== 'unlock/canceled') setError((failure as Error)?.message ?? String(failure))
    } finally {
      setValue('')
      busyRef.current = false
      setBusy(false)
    }
  }
  const save = () => {
    const next = value
    setValue('')
    void send('secret-set', replace ? { value: next, expectedKind: 'replace' } : { value: next })
  }
  const cancel = () => {
    setValue('')
    void send('secret-cancel', {})
  }
  const scope = Array.isArray(secret.scope) ? secret.scope.join(', ') : secret.scope
  return (
    <View>
      {trimmedName !== '' ? <DeepViewMetaChip label={trimmedName} p={p} /> : null}
      {secret.purpose ? <Text style={[type.small, { color: p.ink2, marginTop: 6 }]}>{secret.purpose}</Text> : null}
      {(allow || replace) && scope ? <Text style={[type.caption, { color: p.ink3, marginTop: 4 }]}>{scope}</Text> : null}
      {!allow && canAnswer ? (
        <TextInput style={[styles.secretInput, { color: p.ink, borderColor: p.line }]} value={value} onChangeText={setValue}
          placeholder={replace ? t('New value of {name}', { name: trimmedName }) : t('Value of {name}', { name: trimmedName })} placeholderTextColor={p.ink3}
          autoCapitalize="none" autoCorrect={false} secureTextEntry />
      ) : null}
      {!canAnswer ? (
        <Text style={[type.small, { color: p.ink2, marginTop: 8 }]}>{t('Not available from a browser. Use the phone app or the computer.')}</Text>
      ) : null}
      <View style={styles.answerRow}>
        <DeepViewButton label={t('Cancel')} variant="secondary" disabled={busy} onPress={cancel} p={p} />
        {canAnswer ? (
          allow ? (
            <DeepViewButton label={busy ? t('Allowing…') : t('Allow')} variant="primary"
              disabled={busy || trimmedName === ''}
              accessibilityHint={trimmedName !== '' ? t('Let {bot} use {name}?', { bot: botName ?? t('the Bot'), name: trimmedName }) : undefined}
              onPress={() => void send('secret-allow', {})} p={p} />
          ) : (
            <DeepViewButton label={replace ? (busy ? t('Updating…') : t('Update')) : (busy ? t('Saving…') : t('Save'))} variant="primary" disabled={busy || value.trim() === ''} onPress={save} p={p} />
          )
        ) : null}
      </View>
      {error !== '' ? <Text accessibilityRole="alert" style={[type.small, { color: p.danger, marginTop: 8 }]}>{error}</Text> : null}
    </View>
  )
}

// The title of a secret card (the frame's, and the inbox row's): an allow names the
// key it would hand over; a fill names the Bot that asks.
export function secretTitle(secret: SecretRequest, botName: string): string {
  const trimmedName = (secret.name ?? '').trim()
  if (secret.kind === 'replace') {
    return t('Update existing secret')
  }
  if (secret.kind === 'allow') {
    return trimmedName !== ''
      ? t('Let {bot} use {name}?', { bot: botName, name: trimmedName })
      : t('Allow a secret')
  }
  return t('{name} needs a key', { name: botName })
}

// ---------------------------------------------------------------------------
export function ConnectorBody({ request, onConnect, call, p }: {
  request: ConnectorRequest
  onConnect?: (connectorId: string) => void
  call: Call
  p: Palette
}) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const mobileSupported = connectorCanConnectOnMobile(request.connectorId)
  const canConnect = mobileSupported && onConnect !== undefined
  const dismiss = async () => {
    if (busy) return
    setBusy(true)
    setFailed(false)
    try { await call('connector-request-cancel', { requestId: request.id }) }
    catch { setFailed(true) }
    finally { setBusy(false) }
  }
  return (
    <View>
      {request.purpose ? <Text style={[type.small, { color: p.ink2 }]}>{request.purpose}</Text> : null}
      {!canConnect ? <Text style={[type.small, { color: p.ink2, marginTop: 8 }]}>{mobileSupported ? t('Answer on the computer.') : t('Set up your mailbox on the computer.')}</Text> : null}
      <View style={styles.answerRow}>
        <DeepViewButton label={t('Dismiss')} variant="secondary" disabled={busy} onPress={() => void dismiss()} p={p} />
        {canConnect ? <DeepViewButton label={t('Connect')} variant="primary" disabled={busy} onPress={() => onConnect?.(request.connectorId)} p={p} /> : null}
      </View>
      {failed ? <Text accessibilityRole="alert" style={[type.small, { color: p.danger, marginTop: 8 }]}>{t('This approval is no longer open.')}</Text> : null}
    </View>
  )
}

// ---------------------------------------------------------------------------
export function MailBody({ request, call, p }: { request: MailRequest; call: Call; p: Palette }) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const canAnswer = canCallEndpoint('mail-send-answer', Platform.OS)
  const answer = async (choice: 'send' | 'cancel') => {
    if (busy || !canAnswer) return
    setBusy(true)
    setFailed(false)
    try { await call('mail-send-answer', { requestId: request.id, choice }) }
    catch { setFailed(true) }
    finally { setBusy(false) }
  }
  const rawAttachments = request.attachmentDetails?.length ? request.attachmentDetails : (request.attachments ?? [])
  const attachments = rawAttachments
    .map(file => {
      if (typeof file === 'string') return file
      const label = file?.name || file?.path || ''
      if (!label) return ''
      const size = typeof file.size === 'number' && Number.isFinite(file.size)
        ? ` (${file.size >= 1024 * 1024 ? `${(file.size / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(file.size / 1024))} KB`})`
        : ''
      return `${label}${size}`
    })
    .filter(Boolean)
  return (
    <View>
      {request.to ? <Text selectable style={[type.small, { color: p.ink2 }]}>{`${t('To')}: ${request.to}`}</Text> : null}
      {request.cc ? <Text selectable style={[type.small, { color: p.ink2, marginTop: 2 }]}>{`${t('Cc')}: ${request.cc}`}</Text> : null}
      {request.bcc ? <Text selectable style={[type.small, { color: p.ink2, marginTop: 2 }]}>{`${t('Bcc')}: ${request.bcc}`}</Text> : null}
      {attachments.length > 0 ? <Text selectable style={[type.small, { color: p.ink3, marginTop: 4 }]}>{attachments.join(', ')}</Text> : null}
      {request.body ? <Text selectable style={[type.small, { color: p.ink, marginTop: 6 }]}>{request.body}</Text> : null}
      {!canAnswer ? (
        <Text style={[type.small, { color: p.ink2, marginTop: 8 }]}>{t('Not available from a browser. Use the phone app or the computer.')}</Text>
      ) : (
        <View style={styles.answerRow}>
          <DeepViewButton label={t('Discard')} variant="secondary" disabled={busy} onPress={() => void answer('cancel')} p={p} />
          <DeepViewButton label={t('Send')} variant="primary" disabled={busy} onPress={() => void answer('send')} p={p} />
        </View>
      )}
      {failed ? <Text accessibilityRole="alert" style={[type.small, { color: p.danger, marginTop: 8 }]}>{t('This approval is no longer open.')}</Text> : null}
    </View>
  )
}

// ---------------------------------------------------------------------------
export function ApprovalBody({ approval, call, p }: { approval: Approval; call: Call; p: Palette }) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const answer = async (choice: 'allow' | 'reject') => {
    setBusy(true); setFailed(false)
    try { await call('approval-answer', { id: approval.id, choice }); void Haptics.notificationAsync(choice === 'allow' ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Warning) }
    catch { setFailed(true) } finally { setBusy(false) }
  }
  return (
    <View accessibilityLabel={t('{name} is waiting for your approval', { name: '' })}>
      {typeof approval.detail?.text === 'string' && approval.detail.text !== ''
        ? <Text selectable style={[type.small, { color: p.ink }]}>{approval.detail.text}</Text> : null}
      {approval.reason !== '' ? <Text selectable style={[type.small, { color: p.ink2, marginTop: 4 }]} numberOfLines={4}>{approval.reason}</Text> : null}
      {approval.detail?.code ? <Text selectable style={[type.small, { color: p.ink3, marginTop: 6, fontFamily: Platform.OS === 'ios' ? 'Menlo' : MONO }]} numberOfLines={3}>{approval.detail.code}</Text> : null}
      {approval.answerable === true
        ? <View style={styles.answerRow}>
            <DeepViewButton label={t('Reject')} variant="secondary" disabled={busy} onPress={() => void answer('reject')} p={p} />
            <DeepViewButton label={t('Allow once')} variant="primary" disabled={busy} onPress={() => void answer('allow')} p={p} />
          </View>
        : <Text style={[type.small, { color: p.ink2, marginTop: 8 }]}>{t('Answer on the computer.')}</Text>}
      {failed ? <Text accessibilityRole="alert" style={[type.small, { color: p.danger, marginTop: 8 }]}>{t('This approval is no longer open.')}</Text> : null}
    </View>
  )
}

// ---------------------------------------------------------------------------
// Computer use asks, one card per ask, gated by the same endpoint allowlist the web
// client enforces: a browser shows the read-only note instead of dead buttons.
export function ComputerAskBody({ ask, call, p }: { ask: { id: string; botId: string; botName?: string; appName?: string }; call: Call; p: Palette }) {
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [error, setError] = useState('')
  const canAnswer = canCallEndpoint('computer-app-answer', Platform.OS)
  const answer = (outcome: 'deny' | 'once' | 'always') => {
    if (busyRef.current || !canAnswer) return
    busyRef.current = true
    setBusy(true)
    setError('')
    call('computer-app-answer', { id: ask.id, answer: outcome })
      .then(() => { void Haptics.notificationAsync(outcome === 'deny' ? Haptics.NotificationFeedbackType.Warning : Haptics.NotificationFeedbackType.Success) })
      .catch((failure: Error) => setError(failure?.message ?? String(failure)))
      .finally(() => { busyRef.current = false; setBusy(false) })
  }
  if (!canAnswer) {
    return <Text style={[type.small, { color: p.ink2 }]}>{t('Not available from a browser. Use the phone app or the computer.')}</Text>
  }
  return (
    <View>
      <View style={styles.answerRowNoMargin}>
        <DeepViewButton label={t('Deny')} variant="secondary" disabled={busy} onPress={() => answer('deny')} p={p} />
        <DeepViewButton label={t('This time')} variant="secondary" disabled={busy} onPress={() => answer('once')} p={p} />
        <DeepViewButton label={t('Always')} variant="primary" disabled={busy} onPress={() => answer('always')} p={p} />
      </View>
      {error !== '' ? <Text accessibilityRole="alert" style={[type.small, { color: p.danger, marginTop: 8 }]}>{error}</Text> : null}
    </View>
  )
}

export function ComputerHoldBody({ botId, hold, call, p }: { botId: string; hold: { reason?: string; note?: string }; call: Call; p: Palette }) {
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [error, setError] = useState('')
  const canAnswer = canCallEndpoint('computer-hold-answer', Platform.OS)
  const answer = (outcome: 'skip' | 'done') => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError('')
    call('computer-hold-answer', { botId, outcome })
      .catch((failure: Error) => setError(failure?.message ?? String(failure)))
      .finally(() => { busyRef.current = false; setBusy(false) })
  }
  return (
    <View>
      {hold.note || hold.reason ? <Text style={[type.small, { color: p.ink2 }]}>{hold.note || hold.reason}</Text> : null}
      {!canAnswer ? (
        <Text style={[type.small, { color: p.ink2, marginTop: 8 }]}>{t('Not available from a browser. Use the phone app or the computer.')}</Text>
      ) : (
        <View style={styles.answerRow}>
          <DeepViewButton label={t('Skip')} variant="secondary" disabled={busy} onPress={() => answer('skip')} p={p} />
          <DeepViewButton label={t("I'm done")} variant="primary" disabled={busy} onPress={() => answer('done')} p={p} />
        </View>
      )}
      {error !== '' ? <Text accessibilityRole="alert" style={[type.small, { color: p.danger, marginTop: 8 }]}>{error}</Text> : null}
    </View>
  )
}

// ---------------------------------------------------------------------------
export function HandoffBody({ handoff, botId, onView, call, p }: {
  handoff: { callId: string; reason?: string; note?: string }
  botId: string
  onView?: () => void
  call: Call
  p: Palette
}) {
  const [busy, setBusy] = useState(false)
  const answer = (outcome: string) => {
    if (busy) return
    setBusy(true)
    void call('browser-give-back', { botId, outcome, callId: handoff.callId }).catch(() => {}).finally(() => setBusy(false))
  }
  return (
    <View>
      {handoff.note || handoff.reason ? <Text style={[type.small, { color: p.ink2 }]}>{handoff.note ?? handoff.reason}</Text> : null}
      <View style={styles.answerRow}>
        {onView !== undefined ? <DeepViewButton label={t('Card')} variant="secondary" onPress={onView} p={p} /> : null}
        <DeepViewButton label={t('Skip')} variant="secondary" disabled={busy} onPress={() => answer('skip')} p={p} />
        <DeepViewButton label={t('Done')} variant="primary" disabled={busy} onPress={() => answer('done')} p={p} />
      </View>
    </View>
  )
}

// ---------------------------------------------------------------------------
const LEARNING_COLLAPSE_ROWS = 8
const LEARNING_MONO = Platform.OS === 'ios' ? 'Menlo' : MONO

export function LearningBody({ proposal, call, p }: { proposal: LearningProposal; call: Call; p: Palette }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [showAll, setShowAll] = useState(false)
  const busyRef = useRef(false)
  const canAnswer = canCallEndpoint('learning-answer', Platform.OS)
  const answer = async (approve: boolean) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError('')
    try { await call('learning-answer', { id: proposal.id, approve }) }
    catch (failure) {
      // A stale proposal means the host already settled it: the card drops with the
      // next state instead of staying as an unanswerable ghost (learning-card-model.js).
      if ((failure as { code?: string })?.code !== 'unlock/canceled' && answerKeepsCard(failure as { code?: string })) {
        setError((failure as Error)?.message ?? String(failure))
      }
    }
    finally {
      busyRef.current = false
      setBusy(false)
    }
  }
  const agents = proposal.kind === 'agents'
  const retire = proposal.action === 'retire'
  const rows = agents
    ? (proposal.edits ?? []).flatMap(agentEditRows)
    : lineDiff(proposal.action === 'update' || retire ? proposal.previous?.content ?? '' : '', retire ? '' : proposal.content ?? '')
  const folds = rows.length > LEARNING_COLLAPSE_ROWS
  const visibleRows = folds && !showAll ? rows.slice(0, LEARNING_COLLAPSE_ROWS) : rows
  return (
    <View>
      <Text selectable style={[type.small, { color: p.ink }]}>{agents ? proposal.folder : `skills/${proposal.name}/SKILL.md`}</Text>
      {proposal.description ? <Text style={[type.small, { color: p.ink2, marginTop: 6 }]}>{proposal.description}</Text> : null}
      <View style={{ marginTop: 10 }}>
        <View style={{ paddingHorizontal: 12, paddingVertical: 10, borderRadius: radius.row, backgroundColor: p.hover }}>
          {visibleRows.map((row, index) => <Text selectable key={index} style={{ fontFamily: LEARNING_MONO, fontSize: 12, lineHeight: 19, color: row.kind === 'removed' ? p.danger : row.kind === 'added' ? p.ink : p.ink2 }}>{row.kind === 'added' ? '+ ' : row.kind === 'removed' ? '− ' : '  '}{row.line}</Text>)}
        </View>
        {folds
          ? <Pressable accessibilityRole="button" accessibilityState={{ expanded: showAll }} hitSlop={8} onPress={() => setShowAll(v => !v)} style={{ alignSelf: 'flex-start', marginTop: 6, paddingVertical: 4 }}>
              <Text style={[type.caption, { color: p.accent }]}>{t(showAll ? 'Show less' : 'Show all {count} lines', { count: rows.length })}</Text>
            </Pressable>
          : null}
      </View>
      {(agents ? proposal.edits?.map(edit => edit.why).filter(Boolean) : [proposal.why])?.map((why, index) => why ? <Text key={index} style={[type.small, { color: p.ink2, marginTop: 8 }]}>{why}</Text> : null)}
      {error !== '' ? <Text accessibilityRole="alert" style={[type.small, { color: p.danger, marginTop: 8 }]}>{error}</Text> : null}
      {!canAnswer ? (
        <Text style={[type.small, { color: p.ink2, marginTop: 8 }]}>{t('Not available from a browser. Use the phone app or the computer.')}</Text>
      ) : (
        <View style={styles.answerRow}>
          <DeepViewButton label={t('Decline')} variant="secondary" disabled={busy} onPress={() => void answer(false)} p={p} />
          <DeepViewButton label={t('Approve')} variant="primary" disabled={busy} onPress={() => void answer(true)} p={p} />
        </View>
      )}
    </View>
  )
}

export function learningTitle(proposal: LearningProposal): string {
  if (proposal.kind === 'agents') return t('AGENTS.md update')
  const kind = proposal.action === 'retire' ? 'Retire skill' : proposal.action === 'update' ? 'Skill update' : 'New skill'
  return `${t(kind)} · ${proposal.name}`
}

// ---------------------------------------------------------------------------
// The desktop's repair card copy (turn-error.js) lives in failure-copy.ts so the
// unit tests exercise it without the React Native import chain.
export { blockedActions, failureText, offersModelFix } from './failure-copy.ts'
import { blockedActions, blockedFailureMessage, failureCardActions, failureText } from './failure-copy.ts'

export function BlockedBody({ bot, onOpenProviders, onOpenBotDetails, onTopUp, call, p }: {
  bot: Bot
  onOpenProviders: () => void
  onOpenBotDetails: () => void
  onTopUp: () => void
  call?: Call
  p: Palette
}) {
  const blocked = bot.blocked!
  const actions = blockedActions(blocked, blocked.provider ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const busyRef = useRef(false)
  const mountedRef = useRef(true)
  useEffect(() => () => { mountedRef.current = false }, [])
  const canNewPart = actions.newPart && call !== undefined && canCallEndpoint('new-part', Platform.OS)
  const startNewPart = async () => {
    if (!canNewPart || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      await call('new-part', { botId: bot.id, ...(bot.sessionId !== undefined ? { sessionId: bot.sessionId } : {}) })
    } catch (failure) {
      if (mountedRef.current) setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }
  const hasPrimary = actions.key || actions.topUp || canNewPart
  // The title already names the failure by its code; the reason line only earns its
  // place when the upstream message says more (its extracted/localized detail). A
  // later failure of the part has its own card: its message never lands under this title.
  const message = blockedFailureMessage(blocked, bot.failures)
  const reason = cardFailureReasonText(message, blocked.code, blocked.status)
  return (
    <View>
      {reason !== '' ? <Text selectable style={[type.small, { color: p.ink2, marginBottom: 10 }]}>{reason}</Text> : null}
      <View style={styles.answerRowNoMargin}>
        {actions.key ? <DeepViewButton label={actions.keyLabel} variant="primary" onPress={onOpenProviders} p={p} /> : null}
        {actions.topUp ? <DeepViewButton label={t('Top up ↗')} variant="primary" onPress={onTopUp} p={p} /> : null}
        {canNewPart ? <DeepViewButton label={busy ? t('Starting a new part…') : t('Start a new part')} variant="primary" disabled={busy} onPress={() => void startNewPart()} p={p} /> : null}
        <DeepViewButton label={t('Pick another model')} variant={hasPrimary ? 'secondary' : 'primary'} onPress={onOpenBotDetails} p={p} />
      </View>
      {error !== '' ? <Text accessibilityRole="alert" style={[type.small, { color: p.danger, marginTop: 8 }]}>{error}</Text> : null}
    </View>
  )
}

// A turn failure the Bot does not sit blocked on (a local agent that would not switch
// models, a transient service error): the same repair card shows what went wrong from
// `bot.failures`, which keeps the upstream message `bot.blocked` never carries.
export function FailureBody({ failure, botId, sessionId, onOpenBotDetails, call, p }: {
  failure: { code?: string; message?: string; provider?: string; status?: number }
  botId: string
  sessionId: string
  onOpenBotDetails: () => void
  call: Call
  p: Palette
}) {
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [error, setError] = useState('')
  const reason = cardFailureReasonText(failure.message, failure.code, failure.status)
  const actions = failureCardActions(failure.code, Platform.OS)
  // A paused turn goes on through the desktop card's Continue (channel.js `resume`).
  const resume = () => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError('')
    call('resume', { botId, sessionId })
      .catch((failed: Error) => setError(failed?.message ?? String(failed)))
      .finally(() => { busyRef.current = false; setBusy(false) })
  }
  return (
    <View>
      {reason !== '' ? <Text selectable style={[type.small, { color: p.ink2 }]}>{reason}</Text> : null}
      {actions.resume || actions.modelFix ? (
        <View style={reason !== '' ? styles.answerRow : styles.answerRowNoMargin}>
          {actions.resume ? <DeepViewButton label={busy ? t('Continuing…') : t('Continue')} variant="primary" disabled={busy} onPress={resume} p={p} /> : null}
          {actions.modelFix ? <DeepViewButton label={t('Pick another model')} variant="secondary" onPress={onOpenBotDetails} p={p} /> : null}
        </View>
      ) : null}
      {error !== '' ? <Text accessibilityRole="alert" style={[type.small, { color: p.danger, marginTop: 8 }]}>{error}</Text> : null}
    </View>
  )
}

// ---------------------------------------------------------------------------
export interface BtwCardData { id: string; partId?: string; question?: string; answer?: string; failure?: string; status?: string }

export function BtwBody({ card, p }: { card: BtwCardData; p: Palette }) {
  return (
    <View>
      {card.failure ? <Text accessibilityRole="alert" style={[type.small, { color: p.danger }]}>{card.failure}</Text> : null}
      {card.answer ? <Text style={[type.settingsRow, { color: p.ink2 }]}>{card.answer}</Text> : null}
    </View>
  )
}

// ---------------------------------------------------------------------------
// A jump reminder for an inline view that is not the newest transcript row: one
// compact card with a single View button that scrolls the card into sight. The
// newest row needs none — the card itself is already in reach.
export function ViewJumpBody({ label, onJump, p }: { label: string; onJump: () => void; p: Palette }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
      <Text style={[type.small, { color: p.ink, fontWeight: '500', flex: 1, minWidth: 0 }]} numberOfLines={1}>{label}</Text>
      <DeepViewButton label={t('View')} variant="primary" flex={false} onPress={() => { void Haptics.selectionAsync(); onJump() }} p={p} />
    </View>
  )
}

// ---------------------------------------------------------------------------
// The one composition of tail card specs into framed cards: DeepViewCard owns the
// frame, the title row and the geometry; the bodies own the content. Chat.tsx
// renders spec rows through this and nothing else.
export function PendingTailCard({ spec, p, indent = false, onOpenConnector, onViewBrowser, onViewSettled, onJumpToRow, onOpenProviders, onOpenBotDetails, onTopUp, call }: {
  spec: TailCardSpec
  p: Palette
  indent?: boolean
  onOpenConnector?: (connectorId: string) => void
  onViewBrowser?: () => void
  onViewSettled?: () => void
  onJumpToRow?: (rowKey: string) => void
  onOpenProviders?: () => void
  onOpenBotDetails?: () => void
  onTopUp?: () => void
  call: Call
}) {
  switch (spec.kind) {
    case 'blocked':
      return (
        <DeepViewCard variant="active" tone="alert" indent={indent} p={p}
          title={failureText(spec.bot.blocked?.code ?? '', spec.bot.name, spec.providerName ?? spec.bot.blocked?.provider ?? '', spec.bot.blocked?.status)}>
          <BlockedBody bot={spec.bot} call={call} p={p}
            onOpenProviders={() => onOpenProviders?.()} onOpenBotDetails={() => onOpenBotDetails?.()} onTopUp={() => onTopUp?.()} />
        </DeepViewCard>
      )
    case 'failure':
      return (
        <DeepViewCard variant="active" tone="alert" indent={indent} p={p}
          title={failureText(spec.failure.code ?? '', spec.botName, spec.providerName ?? spec.failure.provider ?? '', spec.failure.status, { canContinue: failureCardActions(spec.failure.code, Platform.OS).resume })}>
          <FailureBody failure={spec.failure} botId={spec.botId} sessionId={spec.sessionId} call={call} p={p}
            onOpenBotDetails={() => onOpenBotDetails?.()} />
        </DeepViewCard>
      )
    case 'computer-ask':
      return (
        <DeepViewCard variant="active" indent={indent} p={p}
          title={t('Allow {name} to use {app}?', { name: spec.ask.botName ?? t('the Bot'), app: spec.ask.appName ?? '' })}>
          <ComputerAskBody ask={spec.ask} call={call} p={p} />
        </DeepViewCard>
      )
    case 'computer-hold':
      return (
        <DeepViewCard variant="active" indent={indent} p={p} title={t('Computer handoff')}>
          <ComputerHoldBody botId={spec.botId} hold={spec.hold} call={call} p={p} />
        </DeepViewCard>
      )
    case 'learning':
      return (
        <DeepViewCard variant="active" indent={indent} p={p} title={learningTitle(spec.proposal)}
          badge={<DeepViewBadge label={t('Awaiting approval')} p={p} />}>
          <LearningBody proposal={spec.proposal} call={call} p={p} />
        </DeepViewCard>
      )
    case 'approval':
      return (
        <DeepViewCard variant="active" indent={indent} p={p} title={spec.approval.tool || t('Approval')}
          detail={spec.approval.taskTitle ? <Text style={[type.caption, { color: p.ink2, marginTop: 2 }]} numberOfLines={1}>{spec.approval.taskTitle}</Text> : undefined}>
          <ApprovalBody approval={spec.approval} call={call} p={p} />
        </DeepViewCard>
      )
    case 'question':
      return (
        <DeepViewCard variant="active" indent={indent} p={p}
          title={spec.botName !== undefined ? `${spec.botName} · ${spec.question.question ?? t('Question')}` : spec.question.question ?? t('Question')}>
          <QuestionBody question={spec.question} sessionId={spec.sessionId} call={call} p={p} />
        </DeepViewCard>
      )
    case 'secret':
      return (
        <DeepViewCard variant="active" indent={indent} p={p} title={secretTitle(spec.secret, spec.botName ?? t('the Bot'))}>
          <SecretBody key={`${spec.secret.id}:${spec.secret.kind ?? ''}`} secret={spec.secret} botName={spec.botName} call={call} p={p} />
        </DeepViewCard>
      )
    case 'connector':
      return (
        <DeepViewCard variant="active" indent={indent} p={p}
          title={t('{bot} needs {name}', { bot: spec.botName ?? t('the Bot'), name: spec.request.name || spec.request.connectorId })}>
          <ConnectorBody request={spec.request} onConnect={onOpenConnector} call={call} p={p} />
        </DeepViewCard>
      )
    case 'mail':
      return (
        <DeepViewCard variant="active" indent={indent} p={p} title={spec.request.subject || t('Send email')}>
          <MailBody request={spec.request} call={call} p={p} />
        </DeepViewCard>
      )
    case 'handoff':
      return (
        <DeepViewCard variant="active" indent={indent} p={p} title={t('Browser handoff')}>
          <HandoffBody handoff={spec.handoff} botId={spec.botId} onView={onViewBrowser} call={call} p={p} />
        </DeepViewCard>
      )
    case 'view':
      return (
        <ViewCard sessionId={spec.sessionId} id={spec.view.id} title={spec.view.title} root={spec.view.view} p={p} indent={indent} onSettled={onViewSettled} />
      )
    case 'view-jump':
      return (
        <DeepViewCard variant="settled" indent={indent} p={p}>
          <ViewJumpBody label={spec.label} onJump={() => onJumpToRow?.(spec.rowKey)} p={p} />
        </DeepViewCard>
      )
    case 'btw':
      return <BtwTailCard spec={spec} p={p} indent={indent} call={call} />
    default:
      return null
  }
}

// An aside's delete lives on the card frame (44×44, aligned with the desktop's card
// dismiss), not on a small inline button inside the body.
function BtwTailCard({ spec, p, indent, call }: { spec: Extract<TailCardSpec, { kind: 'btw' }>; p: Palette; indent: boolean; call: Call }) {
  const [busy, setBusy] = useState(false)
  const drop = () => {
    if (busy) return
    setBusy(true)
    void call('btw-delete', { sessionId: spec.sessionId, cardId: spec.card.id }).catch(() => {}).finally(() => setBusy(false))
  }
  return (
    <DeepViewCard variant="active" indent={indent} p={p}
      title={spec.card.question ?? t('Aside')}
      detail={spec.card.question !== undefined ? <Text style={[type.caption, { color: p.ink3, marginTop: 2 }]}>{t('Aside')}</Text> : undefined}
      onDismiss={drop} dismissDisabled={busy} dismissLabel={t('Delete aside')}>
      <BtwBody card={spec.card} p={p} />
    </DeepViewCard>
  )
}

const styles = StyleSheet.create({
  option: { paddingHorizontal: 12, paddingVertical: 10, minHeight: 44, justifyContent: 'center' },
  answerRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 12 },
  answerRowNoMargin: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  answerInput: { flex: 1, minWidth: 160, minHeight: 44, borderRadius: radius.input, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
  secretInput: { borderWidth: 1, borderRadius: radius.input, paddingHorizontal: 12, minHeight: 44, paddingVertical: 10, marginTop: 10, fontSize: 14 },
})
