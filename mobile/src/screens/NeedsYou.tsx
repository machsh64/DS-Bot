import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { AppState, KeyboardAvoidingView, Platform, Pressable, ScrollView, SectionList, StyleSheet, Text, View } from 'react-native'
import * as Haptics from 'expo-haptics'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { canCallEndpoint } from '../../../ds-bot/src/shared/browser-endpoints.js'
import { INBOX_SECTIONS, inboxTag } from '../../../ds-bot/src/shared/inbox-text.js'
import { isComputerHandoff } from '../../../ds-bot/src/shared/mark-states.js'
import type { Bot, Room, TeamState } from '../connection.ts'
import {
  chatTargetOf,
  filterInboxItems,
  formatInboxElapsed,
  inboxSourcesOf,
  inboxUnreadRepliesOf,
  isInboxOnlySecret,
  pendingItemsOf,
  secretRequestOf,
  type PendingGroup,
  type PendingItem,
} from '../nav/pending.ts'
import { useTeam } from '../team/context.tsx'
import { isUnread, seenVersion, subscribeSeen } from '../team/seen.ts'
import { t } from '../ui/i18n.ts'
import { CheckIcon, ChevronRightIcon, InboxIcon } from '../ui/icons.tsx'
import { Avatar, RoomAvatar } from '../ui/marks.tsx'
import { roomTitle } from '../ui/phrases.ts'
import { radius, type as typeScale, useTheme, type Palette } from '../ui/tokens.ts'
import type { ChatTarget } from './TeamList.tsx'
import {
  ApprovalBody,
  ComputerAskBody,
  ConnectorBody,
  HandoffBody,
  LearningBody,
  MailBody,
  QuestionBody,
  SecretBody,
  learningTitle,
  secretTitle,
} from './chat/pending-cards.tsx'
import { DraftProvider, keepDrafts, type Drafts } from './chat/draft-state.ts'
import { createSensitiveWipeRegistry, SensitiveWipeProvider } from './chat/sensitive-wipe.ts'
import { cleanPreview } from './chat/settled.ts'
import { ViewBlueprintBody } from './chat/view.tsx'
import { useForegroundActive } from './use-foreground-active.ts'

type Tab = 'wait' | 'replies'
type Call = (endpoint: string, payload?: unknown) => Promise<unknown>

interface Section {
  group: PendingGroup
  title: string
  left: number
  data: PendingItem[]
}

const GONE_MS = 900

// An answered item shows a quiet Handled strip for a brief grace period before leaving
// so the next card does not jump away under the user's finger (mirrors desktop inbox.js).
function useLeaving(items: PendingItem[]): Map<string, PendingItem> {
  const [gone, setGone] = useState<Map<string, PendingItem>>(() => new Map())
  const last = useRef(items)
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>())
  useEffect(() => () => {
    for (const timer of timers.current) clearTimeout(timer)
    timers.current.clear()
  }, [])

  const ids = new Set(items.map(item => item.key))
  const leftNow = last.current.filter(item => !ids.has(item.key))
  const effective = (() => {
    const back = [...gone.keys()].filter(id => ids.has(id))
    if (back.length === 0 && leftNow.length === 0) return gone
    const next = new Map(gone)
    for (const id of back) next.delete(id)
    for (const item of leftNow) next.set(item.key, item)
    return next
  })()

  useEffect(() => {
    const currentIds = new Set(items.map(item => item.key))
    const left = last.current.filter(item => !currentIds.has(item.key))
    last.current = items
    setGone(current => {
      const back = [...current.keys()].filter(id => currentIds.has(id))
      if (back.length === 0 && left.length === 0) return current
      const next = new Map(current)
      for (const id of back) next.delete(id)
      for (const item of left) next.set(item.key, item)
      return next
    })
    if (left.length === 0) return
    const timer = setTimeout(() => {
      timers.current.delete(timer)
      setGone(current => {
        const next = new Map(current)
        for (const item of left) {
          if (next.get(item.key) === item) next.delete(item.key)
        }
        return next
      })
    }, GONE_MS)
    timers.current.add(timer)
  }, [items])

  return effective
}

function useClock(timestamps: number[]): number {
  const active = useForegroundActive()
  const [now, setNow] = useState(Date.now)
  const hasRecent = timestamps.some(at => at > 0 && now - at < 60_000)
  const hasAny = timestamps.some(at => at > 0)
  useEffect(() => {
    if (!active || !hasAny) return undefined
    setNow(Date.now())
    const interval = setInterval(() => setNow(Date.now()), hasRecent ? 1_000 : 15_000)
    return () => clearInterval(interval)
  }, [active, hasAny, hasRecent])
  return now
}

function hasOwnAction(item: PendingItem, bot: Bot | undefined, team: TeamState | null): boolean {
  if (team === null) return false
  switch (item.kind) {
    case 'approval':
      return Boolean(bot && (team.work?.approvals ?? []).some(entry => entry.id === item.ref))
    case 'computer':
      return Boolean(bot && item.ref && team.computerLive?.asks?.[item.ref])
    case 'question':
      return Boolean(item.sessionId && team.questions?.[item.sessionId])
    case 'view':
      return Boolean(item.sessionId && team.views?.[item.sessionId])
    case 'secret':
      return Boolean(bot && secretRequestOf(team, item))
    case 'connector':
      return Boolean(bot && item.botId && (team.connectorRequests?.[item.botId] ?? []).some(entry => entry.id === item.ref))
    case 'mail':
      return Boolean(bot && item.botId && (team.mailRequests?.[item.botId] ?? []).some(entry => entry.id === item.ref))
    case 'handoff': {
      if (!bot || !item.botId) return false
      if (item.surface === 'computer') return isComputerHandoff(team.computerLive?.holds?.[item.botId])
      return team.browserHolds?.[item.botId]?.callId !== undefined
    }
    case 'room-paused':
      return Boolean(item.roomId)
    case 'blocked':
      return Boolean(item.botId && canCallEndpoint('resume', Platform.OS))
    case 'learning':
      return Boolean(item.botId && (team.learning?.[item.botId] ?? []).some(entry => entry.id === item.ref))
    default:
      return false
  }
}

function groupDotColor(group: PendingGroup, p: Palette): string {
  if (group === 'decide') return p.star
  if (group === 'fix') return p.danger
  return p.accent
}

function groupTagColor(group: PendingGroup, p: Palette, dark: boolean): string {
  if (group === 'decide') return dark ? '#ffb74d' : '#b26200'
  if (group === 'fix') return p.danger
  return p.accent
}

function CompactAction({ text, label, onPress, disabled = false, error, p }: {
  text: string
  label: string
  onPress: () => void
  disabled?: boolean
  error?: string | null
  p: Palette
}) {
  return (
    <View style={{ gap: 6 }}>
      <View style={styles.compactRow}>
        <Text style={[typeScale.rowPreview, { color: p.ink, fontWeight: '500', flex: 1, minWidth: 0 }]}>{text}</Text>
        <Pressable
          accessibilityRole="button"
          disabled={disabled}
          onPress={onPress}
          style={({ pressed }) => [
            styles.compactBtn,
            { backgroundColor: p.accent, opacity: disabled ? 0.35 : pressed ? 0.85 : 1 },
          ]}
        >
          <Text style={[typeScale.small, { color: p.accentInk, fontWeight: '600' }]}>{label}</Text>
        </Pressable>
      </View>
      {error ? <Text accessibilityRole="alert" style={[typeScale.caption, { color: p.danger }]}>{error}</Text> : null}
    </View>
  )
}

function ItemBody({ row, bot, team, call, onOpen, onOpenConnector, onSettled, p }: {
  row: PendingItem
  bot: Bot | undefined
  team: TeamState | null
  call: Call
  onOpen: (target: ChatTarget) => void
  onOpenConnector?: (connectorId: string) => void
  onSettled: () => void
  p: Palette
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const busyRef = useRef(false)
  const target = chatTargetOf(row)
  const openInChat = () => {
    if (target !== null) onOpen(target)
  }
  const runAction = (fn: () => Promise<unknown>) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError(null)
    void Promise.resolve()
      .then(fn)
      .then(() => {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
        onSettled()
      })
      .catch((failure: unknown) => {
        setError(failure instanceof Error ? failure.message : String(failure))
      })
      .finally(() => {
        busyRef.current = false
        setBusy(false)
      })
  }
  const fallback = target !== null
    ? <CompactAction text={row.summary} label={t('Open in chat')} onPress={openInChat} p={p} />
    : <Text style={[typeScale.rowPreview, { color: p.ink2 }]}>{row.summary}</Text>

  if (team === null) return fallback

  switch (row.kind) {
    case 'approval': {
      const approval = (team.work?.approvals ?? []).find(entry => entry.id === row.ref)
      if (!approval || !bot) return fallback
      return (
        <View style={styles.bodyStack}>
          <Text style={[styles.cardTitle, { color: p.ink }]}>{approval.tool || t('Approval')}</Text>
          {approval.taskTitle ? <Text style={[typeScale.caption, { color: p.ink2 }]} numberOfLines={1}>{approval.taskTitle}</Text> : null}
          <ApprovalBody approval={approval} call={call} p={p} />
        </View>
      )
    }
    case 'computer': {
      const ask = row.ref ? team.computerLive?.asks?.[row.ref] : undefined
      if (!ask || !bot) return fallback
      return (
        <View style={styles.bodyStack}>
          <Text style={[styles.cardTitle, { color: p.ink }]}>
            {t('Allow {name} to use {app}?', { name: bot.name, app: ask.appName ?? '' })}
          </Text>
          <ComputerAskBody ask={{ ...ask, botName: bot.name }} call={call} p={p} />
        </View>
      )
    }
    case 'question': {
      const question = row.sessionId ? team.questions?.[row.sessionId] : undefined
      if (!question || !row.sessionId) return fallback
      return (
        <View style={styles.bodyStack}>
          <Text style={[styles.cardTitle, { color: p.ink }]}>{question.question}</Text>
          <QuestionBody question={question} sessionId={row.sessionId} call={call} p={p} />
        </View>
      )
    }
    case 'view': {
      const view = row.sessionId ? team.views?.[row.sessionId] : undefined
      if (!view || !row.sessionId) return fallback
      return (
        <View style={styles.bodyStack}>
          {view.title ? <Text style={[styles.cardTitle, { color: p.ink }]}>{view.title}</Text> : null}
          <ViewBlueprintBody sessionId={row.sessionId} id={view.id} root={view.view} p={p} onSettled={onSettled} />
        </View>
      )
    }
    case 'secret': {
      const request = secretRequestOf(team, row)
      if (!request || !bot) return fallback
      return (
        <View style={styles.bodyStack}>
          <Text style={[styles.cardTitle, { color: p.ink }]}>{secretTitle(request, bot.name)}</Text>
          <SecretBody key={`${request.id}:${request.kind ?? ''}`} secret={request} botName={bot.name} call={call} p={p} />
        </View>
      )
    }
    case 'connector': {
      const request = row.botId ? (team.connectorRequests?.[row.botId] ?? []).find(entry => entry.id === row.ref) : undefined
      if (!request || !bot) return fallback
      return (
        <View style={styles.bodyStack}>
          <Text style={[styles.cardTitle, { color: p.ink }]}>
            {t('{bot} needs {name}', { bot: bot.name, name: request.name || request.connectorId })}
          </Text>
          <ConnectorBody request={request} onConnect={onOpenConnector} call={call} p={p} />
        </View>
      )
    }
    case 'mail': {
      const request = row.botId ? (team.mailRequests?.[row.botId] ?? []).find(entry => entry.id === row.ref) : undefined
      if (!request || !bot) return fallback
      return (
        <View style={styles.bodyStack}>
          <Text selectable style={[styles.cardTitle, { color: p.ink }]}>{request.subject || t('Send email')}</Text>
          <MailBody request={request} call={call} p={p} />
        </View>
      )
    }
    case 'handoff': {
      if (!bot || !row.botId) return fallback
      if (row.surface === 'computer') {
        const hold = team.computerLive?.holds?.[row.botId]
        if (!isComputerHandoff(hold)) return fallback
        const detail = hold?.note || hold?.reason || row.summary
        return (
          <View style={styles.bodyStack}>
            <Text style={[styles.cardTitle, { color: p.ink }]}>{t('Computer handoff')}</Text>
            {detail ? <Text style={[typeScale.small, { color: p.ink2 }]}>{detail}</Text> : null}
            <Text style={[typeScale.small, { color: p.ink3, marginTop: 2 }]}>{t('Answer on the computer.')}</Text>
          </View>
        )
      }
      const hold = team.browserHolds?.[row.botId]
      if (!hold || hold.callId === undefined) return fallback
      return (
        <View style={styles.bodyStack}>
          <Text style={[styles.cardTitle, { color: p.ink }]}>{t('Browser handoff')}</Text>
          <HandoffBody handoff={{ callId: hold.callId, reason: hold.reason, note: hold.note }} botId={row.botId} call={call} p={p} />
        </View>
      )
    }
    case 'room-paused': {
      if (!row.roomId) return fallback
      const roomId = row.roomId
      return (
        <CompactAction
          text={row.summary}
          label={t('Continue')}
          disabled={busy}
          error={error}
          onPress={() => runAction(() => call('resume-room-pause', { roomId }))}
          p={p}
        />
      )
    }
    case 'blocked': {
      if (!row.botId || !canCallEndpoint('resume', Platform.OS)) return fallback
      const botId = row.botId
      return (
        <CompactAction
          text={row.summary}
          label={t('Retry')}
          disabled={busy}
          error={error}
          onPress={() => runAction(() => call('resume', {
            botId,
            ...(row.sessionId !== undefined ? { sessionId: row.sessionId } : {}),
            ...(row.roomId !== undefined ? { roomId: row.roomId } : {}),
          }))}
          p={p}
        />
      )
    }
    case 'learning': {
      const proposal = row.botId ? (team.learning?.[row.botId] ?? []).find(entry => entry.id === row.ref) : undefined
      if (!proposal) return fallback
      return (
        <View style={styles.bodyStack}>
          <Text style={[styles.cardTitle, { color: p.ink }]}>{learningTitle(proposal)}</Text>
          <LearningBody proposal={proposal} call={call} p={p} />
        </View>
      )
    }
    default:
      return fallback
  }
}

function EmptyState({ text, p }: { text: string; p: Palette }) {
  return (
    <View style={styles.empty}>
      <View style={[styles.emptyMark, { backgroundColor: p.hover }]}>
        <InboxIcon size={22} color={p.ink3} />
      </View>
      <Text style={[typeScale.rowPreview, { color: p.ink2, fontWeight: '500', textAlign: 'center' }]}>{text}</Text>
    </View>
  )
}

// Unified Inbox screen aligned with desktop ds-bot/src/client/inbox.js:
// "Waiting for you" (filterable single-column direct triage cards across decide / fix / suggest,
// with a brief Handled grace period) + "New replies" (unread Bot DMs and group chats).
export function NeedsYou({ onOpen, onOpenConnector }: {
  onOpen: (target: ChatTarget) => void
  onOpenConnector?: (connectorId: string) => void
}) {
  const { team, call, refresh, computer, online, onFeed } = useTeam()
  const { p, dark } = useTheme()
  const insets = useSafeAreaInsets()
  const hostId = computer?.hostDeviceId ?? ''
  const [tab, setTab] = useState<Tab>('wait')
  const [who, setWho] = useState<string>('all')
  const seenVer = useSyncExternalStore(subscribeSeen, seenVersion)
  useEffect(() => { refresh?.() }, [refresh])

  // Draft store for virtualized inbox cards and fail-closed wipe registry for secret inputs.
  const drafts = useMemo<Drafts>(() => new Map(), [hostId])
  const wipeRegistry = useMemo(createSensitiveWipeRegistry, [hostId])
  useEffect(() => () => wipeRegistry.wipeAll(), [wipeRegistry])
  useEffect(() => {
    if (!online) wipeRegistry.wipeAll()
  }, [online, wipeRegistry])
  useEffect(() => {
    if (onFeed === undefined) return
    return onFeed(event => { if (event === 'hello') wipeRegistry.wipeAll() })
  }, [onFeed, wipeRegistry])
  useEffect(() => {
    const appSub = AppState.addEventListener('change', state => { if (state !== 'active') wipeRegistry.wipeAll() })
    const doc = Platform.OS === 'web' && typeof document !== 'undefined' ? document : undefined
    const win = Platform.OS === 'web' && typeof window !== 'undefined' ? window : undefined
    const onVisibility = () => { if (doc?.hidden) wipeRegistry.wipeAll() }
    const onPageHide = () => wipeRegistry.wipeAll()
    doc?.addEventListener('visibilitychange', onVisibility)
    win?.addEventListener('pagehide', onPageHide)
    return () => {
      appSub.remove()
      doc?.removeEventListener('visibilitychange', onVisibility)
      win?.removeEventListener('pagehide', onPageHide)
    }
  }, [wipeRegistry])

  const bots = Array.isArray(team?.bots) ? team.bots : []
  const rooms = Array.isArray(team?.rooms) ? team.rooms : []
  const botById = useMemo(() => new Map(bots.map(bot => [bot.id, bot])), [bots])
  const roomById = useMemo(() => new Map(rooms.map(room => [room.id, room])), [rooms])

  const items = useMemo(() => pendingItemsOf(team), [team])
  const questionDraftSig = Object.entries(team?.questions ?? {}).map(([sid, q]) => `${sid}:${q.id}`).join()
  const viewDraftSig = Object.entries(team?.views ?? {}).map(([sid, v]) => `${sid}:${v.id ?? ''}`).join()
  useEffect(() => {
    keepDrafts(drafts, 'question:', Object.entries(team?.questions ?? {}).map(([sid, q]) => `question:${sid}:${q.id}`))
    keepDrafts(drafts, 'view:', Object.entries(team?.views ?? {}).map(([sid, v]) => `view:${sid}:${v.id ?? ''}`))
  }, [drafts, questionDraftSig, viewDraftSig])
  const gone = useLeaving(items)
  const visible = useMemo(() => {
    const seenKeys = new Set<string>()
    const merged: PendingItem[] = []
    for (const item of [...items, ...gone.values()]) {
      if (seenKeys.has(item.key)) continue
      seenKeys.add(item.key)
      merged.push(item)
    }
    return merged
  }, [items, gone])

  const sources = useMemo(() => inboxSourcesOf(visible), [visible])
  const activeWho = who !== 'all' && !sources.includes(who) ? 'all' : who
  useEffect(() => {
    if (who !== 'all' && !sources.includes(who)) setWho('all')
  }, [who, sources])

  const shown = useMemo(() => filterInboxItems(visible, activeWho), [visible, activeWho])
  const sections: Section[] = useMemo(() => (
    (INBOX_SECTIONS as [PendingGroup, string][])
      .map(([group, title]) => {
        const data = shown
          .filter(item => item.group === group)
          .sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        const left = data.filter(item => !gone.has(item.key)).length
        return { group, title: t(title), left, data }
      })
      .filter(section => section.data.length > 0)
  ), [shown, gone])

  const replies = useMemo(() => inboxUnreadRepliesOf(team, hostId, isUnread), [team, hostId, seenVer])
  const timestamps = useMemo(() => (
    tab === 'wait' ? shown.map(item => item.at) : replies.map(entry => entry.at)
  ), [tab, shown, replies])
  const now = useClock(timestamps)

  const nameOfSource = (id: string) => {
    const bot = botById.get(id)
    if (bot) return bot.name
    const room = roomById.get(id)
    return room ? roomTitle(room) : ''
  }
  const onSettled = () => { refresh?.() }
  const count = items.length

  return (
    <DraftProvider value={drafts}>
    <SensitiveWipeProvider value={wipeRegistry}>
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      style={[styles.root, { backgroundColor: dark ? p.main : p.sidebar }]}
    >
      <View style={[styles.topBar, { borderBottomColor: p.line }]}>
        <View style={[styles.segmented, { backgroundColor: p.hover }]}>
          <Pressable
            accessibilityRole="tab"
            accessibilityState={{ selected: tab === 'wait' }}
            onPress={() => { void Haptics.selectionAsync(); setTab('wait') }}
            style={[styles.segBtn, tab === 'wait' && [styles.segActive, { backgroundColor: p.card, borderColor: p.line }]]}
          >
            <Text style={[typeScale.small, { color: tab === 'wait' ? p.ink : p.ink2, fontWeight: tab === 'wait' ? '600' : '500' }]} numberOfLines={1}>
              {t('Waiting for you')}
            </Text>
            {count > 0 ? (
              <Text style={[styles.tabCount, { color: tab === 'wait' ? p.ink2 : p.ink3 }]}>{count}</Text>
            ) : null}
          </Pressable>
          <Pressable
            accessibilityRole="tab"
            accessibilityState={{ selected: tab === 'replies' }}
            onPress={() => { void Haptics.selectionAsync(); setTab('replies') }}
            style={[styles.segBtn, tab === 'replies' && [styles.segActive, { backgroundColor: p.card, borderColor: p.line }]]}
          >
            <Text style={[typeScale.small, { color: tab === 'replies' ? p.ink : p.ink2, fontWeight: tab === 'replies' ? '600' : '500' }]} numberOfLines={1}>
              {t('New replies')}
            </Text>
            {replies.length > 0 ? (
              <Text style={[styles.tabCount, { color: tab === 'replies' ? p.ink2 : p.ink3 }]}>{replies.length}</Text>
            ) : null}
          </Pressable>
        </View>

        {tab === 'wait' && sources.length > 1 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.pills}
            accessibilityLabel={t('Filter by Bot or group chat')}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: activeWho === 'all' }}
              onPress={() => setWho('all')}
              style={[styles.pill, activeWho === 'all' && { backgroundColor: p.active }]}
            >
              <Text style={[typeScale.caption, { color: activeWho === 'all' ? p.ink : p.ink2, fontWeight: '500' }]}>
                {t('All')}
              </Text>
            </Pressable>
            {sources.map(id => {
              const sourceBot = botById.get(id)
              const sourceRoom = roomById.get(id)
              const selected = activeWho === id
              return (
                <Pressable
                  key={id}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => setWho(current => (current === id ? 'all' : id))}
                  style={[styles.pill, selected && { backgroundColor: p.active }]}
                >
                  {sourceBot ? <Avatar bot={sourceBot} dark={dark} size={16} ring={p.main} badge={false} />
                    : sourceRoom ? <RoomAvatar room={sourceRoom} bots={bots} dark={dark} size={16} ring={p.main} /> : null}
                  <Text style={[typeScale.caption, { color: selected ? p.ink : p.ink2, fontWeight: '500' }]} numberOfLines={1}>
                    {nameOfSource(id)}
                  </Text>
                </Pressable>
              )
            })}
          </ScrollView>
        ) : null}
      </View>

      {tab === 'wait' ? (
        <SectionList
          style={styles.list}
          contentContainerStyle={[styles.listContent, { paddingBottom: insets.bottom + 28 }]}
          sections={sections}
          stickySectionHeadersEnabled={false}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
          keyExtractor={row => row.key}
          renderSectionHeader={({ section }) => (
            <View style={styles.sectionHead}>
              <View style={[styles.sectionDot, { backgroundColor: groupDotColor(section.group, p) }]} />
              <Text style={[typeScale.caption, { color: p.ink2, fontWeight: '600' }]}>{section.title}</Text>
              {section.left > 0 ? (
                <Text style={[typeScale.caption, { color: p.ink3, fontVariant: ['tabular-nums'] }]}>{section.left}</Text>
              ) : null}
            </View>
          )}
          renderItem={({ item: row }) => {
            const room = row.roomId ? roomById.get(row.roomId) : undefined
            const bot = row.botId ? botById.get(row.botId) : undefined
            const groupName = room ? roomTitle(room) : undefined
            const whoLabel = [bot?.name, groupName].filter(Boolean).join(' · ')
            const showBot = Boolean(bot && !(row.kind === 'room-paused' || row.kind === 'goal'))
            const isGone = gone.has(row.key)
            const target = chatTargetOf(row)
            const showOpenLink = !isGone && target !== null && !isInboxOnlySecret(team, row) && hasOwnAction(row, bot, team)
            const elapsed = !isGone && row.at > 0 ? formatInboxElapsed(Math.max(1_000, now - row.at)) : null
            return (
              <View style={[styles.card, { backgroundColor: p.card, borderColor: p.line }, isGone && { opacity: 0.52 }]}>
                <View style={[styles.cardBar, { borderBottomColor: p.line }]}>
                  <View style={styles.cardWho}>
                    {showBot && bot ? <Avatar bot={bot} dark={dark} size={20} ring={p.card} badge={false} />
                      : room ? <RoomAvatar room={room} bots={bots} dark={dark} size={20} ring={p.card} /> : null}
                    {whoLabel !== '' ? (
                      <Text style={[typeScale.small, { color: p.ink, fontWeight: '500', flexShrink: 1 }]} numberOfLines={1}>
                        {whoLabel}
                      </Text>
                    ) : null}
                    {whoLabel !== '' ? <Text style={[typeScale.caption, { color: p.ink3 }]}>·</Text> : null}
                    <Text style={[typeScale.caption, { color: groupTagColor(row.group, p, dark), fontWeight: '500', flexShrink: 0 }]}>
                      {t(inboxTag(row))}
                    </Text>
                    {elapsed !== null ? (
                      <>
                        <Text style={[typeScale.caption, { color: p.ink3 }]}>·</Text>
                        <Text style={[styles.elapsed, { color: p.ink3 }]}>{elapsed}</Text>
                      </>
                    ) : null}
                  </View>
                  {isGone ? (
                    <View style={styles.handledPill}>
                      <CheckIcon size={13} color={p.green} />
                      <Text style={[typeScale.caption, { color: p.green, fontWeight: '500' }]}>{t('Handled')}</Text>
                    </View>
                  ) : showOpenLink && target !== null ? (
                    <Pressable
                      accessibilityRole="button"
                      hitSlop={6}
                      onPress={() => onOpen(target)}
                      style={({ pressed }) => [styles.openLink, pressed && { backgroundColor: p.hover }]}
                    >
                      <Text style={[typeScale.caption, { color: p.ink2, fontWeight: '500' }]}>{t('Open in chat')}</Text>
                      <ChevronRightIcon size={13} color={p.ink3} />
                    </Pressable>
                  ) : null}
                </View>
                {isGone ? (
                  <Text style={[typeScale.small, styles.goneSummary, { color: p.ink2 }]} numberOfLines={1}>
                    {row.summary || whoLabel}
                  </Text>
                ) : (
                  <View style={styles.cardBody}>
                    <ItemBody
                      row={row}
                      bot={bot}
                      team={team}
                      call={call}
                      onOpen={onOpen}
                      onOpenConnector={onOpenConnector}
                      onSettled={onSettled}
                      p={p}
                    />
                  </View>
                )}
              </View>
            )
          }}
          ListEmptyComponent={<EmptyState text={t('Nothing waits for you')} p={p} />}
        />
      ) : (
        <ScrollView style={styles.list} contentContainerStyle={[styles.repliesContent, { paddingBottom: insets.bottom + 28 }]}>
          {replies.length === 0 ? (
            <EmptyState text={t('No new replies')} p={p} />
          ) : replies.map(entry => {
            const title = entry.bot ? entry.bot.name : entry.room ? roomTitle(entry.room) : ''
            const preview = entry.bot ? cleanPreview(entry.preview) : entry.preview
            const elapsed = entry.at > 0 ? formatInboxElapsed(Math.max(1_000, now - entry.at)) : null
            return (
              <Pressable
                key={`${entry.kind}-${entry.id}`}
                accessibilityRole="button"
                onPress={() => onOpen({ kind: entry.kind, id: entry.id })}
                style={({ pressed }) => [styles.replyRow, pressed && { backgroundColor: p.hover }]}
              >
                {entry.bot ? <Avatar bot={entry.bot} dark={dark} size={36} ring={p.main} badge={false} />
                  : entry.room ? <RoomAvatar room={entry.room} bots={bots} dark={dark} size={36} ring={p.main} />
                    : <View style={{ width: 36, height: 36 }} />}
                <View style={styles.replyCopy}>
                  <View style={styles.replyHead}>
                    <View style={styles.replyNameWrap}>
                      <View style={[styles.unreadDot, { backgroundColor: p.accent }]} />
                      <Text style={[typeScale.rowPreview, { color: p.ink, fontWeight: '500', flexShrink: 1 }]} numberOfLines={1}>
                        {title}
                      </Text>
                    </View>
                    {elapsed !== null ? <Text style={[styles.elapsed, { color: p.ink3 }]}>{elapsed}</Text> : null}
                  </View>
                  {preview ? (
                    <Text style={[typeScale.small, { color: p.ink2 }]} numberOfLines={2}>{preview}</Text>
                  ) : null}
                </View>
                <ChevronRightIcon size={16} color={p.ink3} />
              </Pressable>
            )
          })}
        </ScrollView>
      )}
    </KeyboardAvoidingView>
    </SensitiveWipeProvider>
    </DraftProvider>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  topBar: { paddingHorizontal: 16, paddingTop: 4, paddingBottom: 10, gap: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  segmented: { flexDirection: 'row', borderRadius: radius.card, padding: 3, gap: 2 },
  segBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, minHeight: 38, paddingHorizontal: 10, borderRadius: radius.card - 3 },
  segActive: { borderWidth: StyleSheet.hairlineWidth },
  tabCount: { fontSize: 11, lineHeight: 16, fontWeight: '600', fontVariant: ['tabular-nums'] },
  pills: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingRight: 4 },
  pill: { flexDirection: 'row', alignItems: 'center', gap: 6, height: 32, paddingHorizontal: 12, borderRadius: radius.pill },
  list: { flex: 1 },
  listContent: { paddingHorizontal: 16, paddingTop: 6 },
  sectionHead: { flexDirection: 'row', alignItems: 'center', gap: 7, paddingHorizontal: 2, paddingTop: 14, paddingBottom: 8 },
  sectionDot: { width: 6, height: 6, borderRadius: 3 },
  card: { borderRadius: radius.card, borderWidth: StyleSheet.hairlineWidth, marginBottom: 10, overflow: 'hidden' },
  cardBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, minHeight: 44, paddingLeft: 16, paddingRight: 8, paddingVertical: 7, borderBottomWidth: StyleSheet.hairlineWidth },
  cardWho: { flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 },
  elapsed: { fontSize: 11, lineHeight: 16, fontVariant: ['tabular-nums'], flexShrink: 0 },
  openLink: { flexDirection: 'row', alignItems: 'center', gap: 2, paddingHorizontal: 6, paddingVertical: 4, borderRadius: radius.item, flexShrink: 0 },
  handledPill: { flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 },
  cardBody: { paddingHorizontal: 16, paddingVertical: 14 },
  bodyStack: { gap: 4 },
  cardTitle: { fontSize: 15, lineHeight: 21, fontWeight: '600' },
  goneSummary: { paddingHorizontal: 16, paddingVertical: 10 },
  compactRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  compactBtn: { minHeight: 34, paddingHorizontal: 14, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  repliesContent: { paddingHorizontal: 8, paddingTop: 8, gap: 2 },
  replyRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 12, paddingVertical: 11, borderRadius: radius.row },
  replyCopy: { flex: 1, minWidth: 0, gap: 3 },
  replyHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  replyNameWrap: { flexDirection: 'row', alignItems: 'center', gap: 7, flex: 1, minWidth: 0 },
  unreadDot: { width: 6, height: 6, borderRadius: 3, flexShrink: 0 },
  empty: { alignItems: 'center', gap: 12, marginTop: 96, paddingHorizontal: 24 },
  emptyMark: { width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center' },
})
