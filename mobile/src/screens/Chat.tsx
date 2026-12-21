import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ActivityIndicator, Animated, AppState, Dimensions, FlatList, KeyboardAvoidingView, Linking, Modal, Platform, Pressable, StyleSheet, Text, View, ScrollView, type ListRenderItem } from 'react-native'
import { useReducedMotion } from 'react-native-reanimated'
import { useIsFocused, useNavigation } from '@react-navigation/native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import { downloadFile } from '../team/file-download'
import { PreviewError, attachmentOpenMode, fileTarget, readFilePreview, type FilePreview, type FileRef } from '../team/file-preview.ts'
import { shareFile } from '../team/share-file'
import { acquireTransferHold } from '../team/transfer-hold.ts'
import type { Agent, Approval, Bot, Room } from '../connection.ts'
import { canCarryBackfilledRoomHistory, createChatCache, createChatHistory, refreshChatHistory, roomHeadPart } from '../team/chat-cache.ts'
import { connectorCanConnectOnMobile } from '../team/connectors.ts'
import { onPrefsChange, peekPrefs, readPrefs } from '../store.ts'
import { enterMode, sendsOnEnter } from './chat/enter-key.ts'
import { useTeam } from '../team/context.tsx'
import { computerAsksForChat, questionsForChat, viewsForChat } from '../nav/pending.ts'
import { markSeen } from '../team/seen.ts'
import { messageClock, t } from '../ui/i18n.ts'
import { ErrorBoundary } from '../ui/error-boundary.tsx'
import { shadow, useTheme } from '../ui/tokens.ts'
import { Avatar, RoomAvatar } from '../ui/marks.tsx'
import { ArrowDownIcon, FishLogo } from '../ui/icons.tsx'
import { roomTitle, workPhrase } from '../ui/phrases.ts'
import { ActionRow } from './chat/action-row.tsx'
import { ACTIVITY_FADE_MS, resolveActivityTransition, type ActivitySnapshot, type ActivityTarget } from './chat/activity.ts'
import { PendingTailCard } from './chat/pending-cards.tsx'
import { buildChatRows, buildTailCards, emptyOf, focusSettled, resolveFocusTarget, tailScrollDecision, type ChatRow } from './chat/tail-model.ts'
import { feedStreamingStores, streamingStoreFor } from './chat/streaming-store.ts'
import { createSensitiveWipeRegistry, SensitiveWipeProvider } from './chat/sensitive-wipe.ts'
import { DraftProvider, keepDrafts, type Drafts } from './chat/draft-state.ts'
import { splitChatViews, viewFocusKey, viewReminderLabel } from './chat/inline-views.ts'
import { learningForChat } from './chat/learning.ts'
import { Composer, type DraftAttachment } from './chat/composer.tsx'
import { newPartCommand, pageArchived, sendPart } from './chat/new-part.ts'
import { canCallEndpoint } from '../../../ds-bot/src/shared/browser-endpoints.js'
import { shouldOpenSideAfterSubmit, type LocalSlashAction } from './chat/composer-picker.ts'
import { abortStagedAttachment, uploadAttachment } from '../team/upload.ts'
import { queueStagedSend } from './chat/staged-send.ts'
import { createOutboxHistory, keysOf, outboxWindow, reconcileOutbox, sendBaseline, type Outgoing } from './chat/rows.ts'
import { DocumentView } from './chat/document-view'
import { Actions, Item, PhotoViewer, PhotoViewerCtx, type ChatItem, type ImageRef } from './chat/items.tsx'
import { bumpMarkdownImageCache } from './chat/markdown.tsx'
import { isComputerHandoff } from '../../../ds-bot/src/shared/mark-states.js'
import { directChatBlock, ownWorkOf, workMarkState } from '../team/mark-state.ts'
import { ModelSheetContent } from './model-menu.tsx'
import { currentChatFailure } from './chat/failure-copy.ts'

// Feed events refresh the chat as things happen; the poll only catches what a
// dropped event missed, so it runs rarely.
const POLL_MS = 15_000
// Room between the composer and an open keyboard; the composer's own bottom margin
// is the safe area, which the keyboard covers.
const KEYBOARD_GAP = 6

interface ChatPage { sessionId?: string; items: ChatItem[]; cursor: unknown; read: number; tip?: { part?: number; sessionId?: string } }
interface Row { item: ChatItem; key: string; stamp?: string }

// A refreshed page reuses the item objects that did not change, so the memoized
// rows keep their identity and only new or changed rows render again.
function keepSame(prev: ChatItem[], next: ChatItem[]): ChatItem[] {
  const prevKeys = keysOf(prev)
  const known = new Map(prev.map((item, index) => [prevKeys[index], item]))
  const nextKeys = keysOf(next)
  let same = prev.length === next.length
  const merged = next.map((item, index) => {
    const old = known.get(nextKeys[index])
    if (old !== undefined && JSON.stringify(old) === JSON.stringify(item)) { if (prev[index] !== old) same = false; return old }
    same = false
    return item
  })
  return same ? prev : merged
}

// The last page of each chat opened in this run, so going back to a chat shows it at
// once and the read only brings what changed. Kept in memory only.
const PAGES_KEPT = 16
const pages = createChatCache<ChatPage, ChatItem>(PAGES_KEPT)

// Remember scroll positions across chat switches and reconnects so reading history
// stays where the user scrolled when new replies or state refreshes land.
const SCROLL_OFFSETS_KEPT = 50
const scrollOffsets = new Map<string, number>()
function keepScrollOffset(key: string, offset: number): void {
  scrollOffsets.delete(key)
  scrollOffsets.set(key, Math.max(0, offset))
  if (scrollOffsets.size > SCROLL_OFFSETS_KEPT) {
    const oldest = scrollOffsets.keys().next().value
    if (oldest !== undefined) scrollOffsets.delete(oldest)
  }
}

// A chat read started before the chat is on screen: on launch the last chat is asked
// for while the team state is still on its way, and the chat takes that answer.
const reads = new Map<string, Promise<ChatPage>>()
type ChatKind = 'bot' | 'room' | 'agent'
const CHAT_READS = { bot: ['chat', 'botId'], room: ['room-chat', 'roomId'], agent: ['agent-chat', 'agentId'] } as const
const historyHead = (kind: ChatKind, page?: ChatPage) => {
  if (page === undefined) return undefined
  return kind === 'room' ? roomHeadPart(page.cursor) : (page.sessionId ?? null)
}
function pageWindow(kind: ChatKind, page: ChatPage) {
  return outboxWindow(historyHead(kind, page), page.read, page.cursor, kind === 'agent')
}
// Stamp reads when they start so cached or late pages cannot retire a confirmed send.
let lastRead = 0
const readChat = async (call: (endpoint: string, payload?: unknown) => Promise<unknown>, kind: ChatKind, id: string, cursor?: unknown): Promise<ChatPage> => {
  const [endpoint, field] = CHAT_READS[kind]
  const read = ++lastRead
  const page = await call(endpoint, { [field]: id, ...(cursor === undefined ? {} : { cursor }), steps: true }) as Omit<ChatPage, 'read'>
  return { ...page, read }
}
// The Session a message to a DSH Agent goes to: its newest, or a new one when all are archived.
// One pending Session per Agent, so two quick sends to an empty Agent chat share it.
const agentSessions = new Map<string, Promise<string>>()

function agentSession(call: (endpoint: string, payload?: unknown) => Promise<unknown>, agentId: string) {
  const pending = agentSessions.get(agentId)
  if (pending !== undefined) return pending
  const next = (async () => {
    const newest = (await readChat(call, 'agent', agentId)).sessionId
    return newest ?? ((await call('agent-session', { agentId })) as { sessionId: string }).sessionId
  })()
  agentSessions.set(agentId, next)
  void next.then(() => agentSessions.delete(agentId), () => agentSessions.delete(agentId))
  return next
}
export function prefetchChat(call: (endpoint: string, payload?: unknown) => Promise<unknown>, computerId: string, target: { kind: ChatKind; id: string }) {
  const key = `${computerId}:${target.kind}:${target.id}`
  if (pages.has(key) || reads.has(key)) return
  const read = readChat(call, target.kind, target.id)
  reads.set(key, read)
  read.catch(() => {}).finally(() => { if (reads.get(key) === read) setTimeout(() => reads.delete(key), 5000) })
}

// Messages the phone sent that the chat has not shown back yet, per chat. They live
// outside the screen so a send keeps going, and stays visible, across chat switches.
const outbox = new Map<string, Outgoing[]>()
const outboxListeners = new Set<() => void>()
const EMPTY: Outgoing[] = []
const outboxOf = (key: string) => outbox.get(key) ?? EMPTY
function setOutbox(key: string, update: (list: Outgoing[]) => Outgoing[]) {
  const prev = outboxOf(key)
  const next = update(prev)
  if (next === prev) return
  if (next.length === 0) outbox.delete(key); else outbox.set(key, next)
  for (const listener of outboxListeners) listener()
}
const subscribeOutbox = (listener: () => void) => { outboxListeners.add(listener); return () => { outboxListeners.delete(listener) } }

function cleanupSettled(prev: Outgoing[], next: Outgoing[]) {
  if (next === prev) return
  const kept = new Set(next.map(o => o.item.localId))
  for (const entry of prev) {
    if (!kept.has(entry.item.localId)) {
      for (const att of entry.attachments) att.item.cleanup?.()
    }
  }
}

// The shared chat body for both shells: an inverted list (newest at the bottom, older
// pages load as it scrolls up), the pending dock and the composer. `header` is the
// shell's own (back row or pill).
export function ChatView({ bot, room, agent, focus, focusToken, header, onMissing }: { bot?: Bot; room?: Room; agent?: Agent; focus?: string; focusToken?: unknown; header: React.ReactNode; onMissing?: () => void }) {
  const navigation = useNavigation<any>()
  const { team, call, callBinary, refresh: refreshTeam, computer, hello, onFeed, online } = useTeam()
  const { p, dark } = useTheme()
  const insets = useSafeAreaInsets()
  const kind: ChatKind = room !== undefined ? 'room' : agent !== undefined ? 'agent' : 'bot'
  const id = bot?.id ?? room?.id ?? agent?.id ?? ''
  const chatKey = `${computer?.hostDeviceId ?? ''}:${kind}:${id}`
  const [prefs, setPrefs] = useState(peekPrefs)
  useEffect(() => {
    const read = () => void readPrefs().then(setPrefs)
    read()
    return onPrefsChange(read)
  }, [])
  const mode = enterMode(prefs ?? undefined, Platform.OS)
  // Do not announce submit behavior to the keyboard before the phone's choice is loaded.
  const sends = prefs !== null && sendsOnEnter(mode, team?.prefs)
  const cached = pages.get(chatKey)
  const [pageState, setPageState] = useState<{ key: string; page: ChatPage | null; older: ChatItem[]; cursor: unknown }>(() => ({
    key: chatKey,
    page: cached?.page ?? null,
    older: cached?.older ?? [],
    cursor: cached?.cursor,
  }))
  const pageStateRef = useRef(pageState)
  pageStateRef.current = pageState
  const page = pageState.key === chatKey ? pageState.page : (cached?.page ?? null)
  const older = pageState.key === chatKey ? pageState.older : (cached?.older ?? [])
  const hasOlder = (pageState.key === chatKey ? pageState.cursor : cached?.cursor) != null
  const history = useRef(createChatHistory(cached?.cursor, historyHead(kind, cached?.page)))
  const [gone, setGone] = useState(false)
  const [openSteps, setOpenSteps] = useState<Record<string, boolean>>({})
  // A failed load clears itself on the next good one.
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [awayFromLatest, setAwayFromLatest] = useState(() => (scrollOffsets.get(chatKey) ?? 0) > 600)
  const [unreadBelow, setUnreadBelow] = useState(0)
  // Each poll loop owns a generation number; a chat switch bumps it so stale
  // loops and in-flight refreshes stop writing instead of fighting the new chat.
  const generation = useRef(0)
  const list = useRef<FlatList<ChatRow<ChatItem>>>(null)
  const offsetRef = useRef(scrollOffsets.get(chatKey) ?? 0)
  const restoredForRef = useRef<string | null>(null)
  const prevPageItemsLenRef = useRef(0)
  const prevSigRef = useRef('')

  useEffect(() => {
    prevSigRef.current = ''
  }, [chatKey])

  // One chat read at a time, like the team state: a burst of messages becomes one
  // read now and at most one more after it.
  const reading = useRef(false)
  const again = useRef(false)
  const checkOutboxHistory = useMemo(createOutboxHistory, [chatKey])
  const refresh = useCallback(async (gen: number): Promise<void> => {
    if (id === '' || generation.current !== gen) return
    if (reading.current) { again.current = true; return }
    reading.current = true
    try {
      const early = reads.get(chatKey)
      reads.delete(chatKey)
      const next = await (early ?? readChat(call, kind, id))
      if (generation.current === gen) {
        let lastBot: ChatItem | undefined
        let botCount = 0
        for (let i = next.items.length - 1; i >= 0; i -= 1) {
          const entry = next.items[i]
          if (entry.kind === 'bot' || entry.kind === 'post') {
            if (lastBot === undefined) lastBot = entry
            botCount += 1
          }
        }
        const sig = `${next.sessionId ?? ''}:${botCount}:${lastBot?.id ?? lastBot?.seq ?? ''}:${lastBot?.text?.length ?? ''}`
        if (prevSigRef.current !== '' && prevSigRef.current !== sig) bumpMarkdownImageCache()
        prevSigRef.current = sig
        const prevSnap = pageStateRef.current
        const carryBackfill = kind === 'room'
          && prevSnap.key === chatKey
          && canCarryBackfilledRoomHistory(prevSnap.page, next)
        const nextHead = historyHead(kind, next)
        const refreshed = carryBackfill
          ? createChatHistory(history.current.cursor, nextHead)
          : refreshChatHistory(history.current, next.cursor, nextHead)
        const replacedHistory = refreshed !== history.current
        const resetHistory = !carryBackfill && replacedHistory
        history.current = refreshed
        if (replacedHistory) setLoadingOlder(false)
        const cursor = refreshed.cursor
        const nextState = (prev: { key: string; page: ChatPage | null; older: ChatItem[]; cursor: unknown }) => {
          if (carryBackfill && prev.key === chatKey && prev.page !== null && canCarryBackfilledRoomHistory(prev.page, next)) {
            return {
              key: chatKey,
              older: [...prev.older, ...prev.page.items],
              cursor: prev.cursor,
              page: next,
            }
          }
          return {
            key: chatKey,
            older: prev.key === chatKey && !resetHistory ? prev.older : [],
            cursor,
            page: prev.key === chatKey && prev.page !== null && prev.page.sessionId === next.sessionId
              ? { ...next, items: keepSame(prev.page.items, next.items) }
              : next,
          }
        }
        pageStateRef.current = nextState(prevSnap)
        setPageState(nextState)
        setLoadError(null)
        const pending = outboxOf(chatKey)
        if (pending.length > 0) {
          const window = pageWindow(kind, next)
          const missed = await checkOutboxHistory(pending, window, next.cursor, async cursor => {
            // A missed background page can be retried on the next regular refresh.
            const older = await readChat(call, kind, id, cursor).catch(() => undefined)
            return older && generation.current === gen && older.sessionId === next.sessionId ? older : undefined
          })
          if (missed && generation.current === gen) {
            setOutbox(chatKey, list => {
              const next = reconcileOutbox(list, missed.items, missed.window, true)
              cleanupSettled(list, next)
              return next
            })
          }
        }
      }
    } catch (failure) {
      if (generation.current !== gen) return
      const code = (failure as { code?: string })?.code
      if (code === 'bot/not-found') { setGone(true); onMissing?.() }
      // Offline is the link's state, not this chat's; the reconnect refreshes.
      else if (code !== 'link/offline') setLoadError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      reading.current = false
      // The latest refresh, not this closure's: the chat may have changed meanwhile.
      if (again.current) { again.current = false; void latest.current(generation.current) }
    }
  }, [call, id, kind, chatKey, checkOutboxHistory])
  const latest = useRef(refresh)
  latest.current = refresh

  useEffect(() => {
    const gen = ++generation.current
    const kept = pages.get(chatKey)
    const initialState = { key: chatKey, page: kept?.page ?? null, older: kept?.older ?? [], cursor: kept?.cursor }
    pageStateRef.current = initialState
    setPageState(initialState)
    history.current = createChatHistory(kept?.cursor, historyHead(kind, kept?.page))
    setLoadingOlder(false)
    setGone(false)
    const saved = scrollOffsets.get(chatKey) ?? 0
    offsetRef.current = saved
    restoredForRef.current = null
    prevPageItemsLenRef.current = kept?.page?.items.length ?? 0
    setAwayFromLatest(saved > 600)
    setUnreadBelow(0)
    setFileError(null)
    setLoadError(null)
    let timer: ReturnType<typeof setTimeout> | undefined
    const loop = async () => {
      await refresh(gen)
      if (generation.current === gen) timer = setTimeout(() => void loop(), POLL_MS)
    }
    void loop()
    return () => { clearTimeout(timer); if (generation.current === gen) generation.current += 1 }
  }, [refresh, chatKey, kind])

  // Track newly appended messages while scrolled up reading history.
  const latestItemsLen = page?.items.length ?? 0
  useEffect(() => {
    const prev = prevPageItemsLenRef.current
    if (prev > 0 && latestItemsLen > prev && awayFromLatest) {
      setUnreadBelow(n => n + (latestItemsLen - prev))
    }
    prevPageItemsLenRef.current = latestItemsLen
  }, [latestItemsLen, awayFromLatest])

  // What this chat shows is kept for the next visit.
  useEffect(() => {
    if (pageState.page !== null) pages.keep(chatKey, pageState.key, { page: pageState.page, older: pageState.older, cursor: pageState.cursor })
  }, [pageState, chatKey])

  // A rollover replaces the history ref so an in-flight page cannot overwrite its cursor.
  const loadMore = useCallback(async () => {
    const active = history.current
    if (active.cursor == null || id === '' || active.loading) return
    const gen = generation.current
    active.loading = true
    setLoadingOlder(true)
    try {
      const next = await readChat(call, kind, id, active.cursor)
      if (generation.current !== gen || history.current !== active) return
      active.cursor = next.cursor
      const nextOlder = (prev: { key: string; page: ChatPage | null; older: ChatItem[]; cursor: unknown }) => (
        prev.key !== chatKey ? prev : { ...prev, older: [...next.items, ...prev.older], cursor: next.cursor }
      )
      pageStateRef.current = nextOlder(pageStateRef.current)
      setPageState(nextOlder)
    } catch { /* keep the page we have */ }
    finally {
      active.loading = false
      if (generation.current === gen && history.current === active) setLoadingOlder(false)
    }
  }, [call, id, kind, chatKey])

  const sessionId = page?.sessionId ?? bot?.sessionId ?? room?.id ?? (agent !== undefined ? agent.sessions.at(-1) ?? '' : id)

  // The streaming seam: one shared external store per session, fed once from the
  // team feed. It survives leaving the chat and coming back mid-turn; its active
  // channel flips empty↔non-empty only, so a fast token stream never redraws the list.
  const streamStore = useMemo(() => streamingStoreFor(sessionId), [sessionId])
  const streamActive = useSyncExternalStore(streamStore.subscribeActive, streamStore.getActive)

  // The in-memory draft store of this chat's interactive cards (questions and view
  // inputs) and the wipe registry of its secret fields: both die with the chat.
  const drafts = useMemo<Drafts>(() => new Map(), [chatKey])
  const wipeRegistry = useMemo(createSensitiveWipeRegistry, [chatKey])
  useEffect(() => () => wipeRegistry.wipeAll(), [wipeRegistry])
  // A dropped link or a move to background wipes every typed-but-unsent secret at once.
  useEffect(() => {
    if (!online) wipeRegistry.wipeAll()
  }, [online, wipeRegistry])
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

  const questions = useMemo(
    () => questionsForChat(team, { room, sessionId }),
    [team?.questions, team?.inbox?.items, team?.bots, room?.id, sessionId],
  )
  const shownViews = useMemo(
    () => viewsForChat(team, { room, sessionId }),
    [team?.views, team?.inbox?.items, room?.id, sessionId],
  )
  const approvals = useMemo(
    () => (team?.work?.approvals ?? []).filter((entry: Approval) => (
      entry.sessionId === sessionId
      || (entry.roomId !== undefined && entry.roomId === room?.id)
    )),
    [team?.work?.approvals, sessionId, room?.id],
  )
  const doing = bot !== undefined ? ownWorkOf(team, bot.id) : undefined
  // Group-origin secret requests (#2925) are handled only in the owner's private Inbox.
  const secrets = useMemo(
    () => (team?.secretRequests?.[bot?.id ?? ''] ?? []).filter(r => r.status === 'pending' && r.roomId === undefined),
    [team?.secretRequests, bot?.id],
  )
  const connectorRequests = useMemo(() => (team?.connectorRequests?.[bot?.id ?? ''] ?? []).filter((r: { status?: string }) => r.status === 'pending'), [team?.connectorRequests, bot?.id])
  const mailRequests = useMemo(() => (team?.mailRequests?.[bot?.id ?? ''] ?? []).filter((r: { status?: string }) => r.status === 'pending'), [team?.mailRequests, bot?.id])
  const handoff = (team as { browserHolds?: Record<string, { callId?: string; reason?: string; note?: string }> } | null)?.browserHolds?.[bot?.id ?? '']
  const browserHold = useMemo(
    () => (handoff !== undefined && handoff.callId !== undefined ? { callId: handoff.callId, reason: handoff.reason, note: handoff.note } : undefined),
    [handoff?.callId, handoff?.reason, handoff?.note],
  )
  const btw = useMemo(
    () => ((team as { btwCards?: Record<string, { id: string; partId?: string; question?: string; answer?: string; failure?: string }[]> } | null)?.btwCards?.[bot?.id ?? ''] ?? []).filter(card => card.partId === undefined || card.partId === sessionId),
    [team?.btwCards, bot?.id, sessionId],
  )
  const roomWork = room !== undefined ? (team?.work?.rooms?.[room.id] ?? []) : []
  const agentWork = agent !== undefined ? team?.work?.agents?.[agent.id] : undefined
  const running = doing !== undefined || roomWork.length > 0 || agentWork !== undefined
  const doingBot = bot ?? (roomWork[0] !== undefined ? team?.bots?.find(b => b.id === roomWork[0].botId) : undefined)
  const doingText = doing !== undefined ? workPhrase(doing) : roomWork[0] !== undefined ? `${doingBot?.name ?? ''} · ${workPhrase(roomWork[0])}` : ''
  const doingState = workMarkState(doing ?? roomWork[0])
  const activityTarget = useMemo<ActivityTarget<Bot> | null>(
    () => (running && doingBot !== undefined ? { bot: doingBot, doing: doingText, state: doingState } : null),
    [running, doingBot, doingText, doingState],
  )
  const activity = useStableActivity(activityTarget, chatKey)
  const reducedMotion = useReducedMotion()
  const activityOpacity = useRef(new Animated.Value(activity.visible ? 1 : 0)).current
  const prevOpacityChatRef = useRef(chatKey)
  useEffect(() => {
    const targetOpacity = activity.visible ? 1 : 0
    if (reducedMotion || prevOpacityChatRef.current !== chatKey) {
      prevOpacityChatRef.current = chatKey
      activityOpacity.stopAnimation()
      activityOpacity.setValue(targetOpacity)
      return
    }
    const anim = Animated.timing(activityOpacity, {
      toValue: targetOpacity,
      duration: ACTIVITY_FADE_MS,
      useNativeDriver: Platform.OS !== 'web',
      isInteraction: false,
    })
    anim.start()
    return () => anim.stop()
  }, [activity.visible, activityOpacity, chatKey, reducedMotion])
  const flat = team?.prefs?.layout === 'flat'
  const width = Math.min(100, Math.max(50, team?.prefs?.width ?? 80))
  const [chatWidth, setChatWidth] = useState(() => Math.max(0, Dimensions.get('window').width - 24))
  const [menuText, setMenuText] = useState<string | null>(null)
  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  const [modelPickerBusy, setModelPickerBusy] = useState(false)
  useEffect(() => { setModelPickerOpen(false); setModelPickerBusy(false) }, [chatKey])
  const [readerText, setReaderText] = useState<string | null>(null)
  const [readerTitle, setReaderTitle] = useState<string | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [preview, setPreview] = useState<{ name: string; body?: FilePreview; error?: string } | null>(null)
  const previewRequest = useRef<AbortController | null>(null)
  const closePreview = useCallback(() => {
    previewRequest.current?.abort()
    setPreview(null)
  }, [])
  useEffect(() => {
    closePreview()
    return () => previewRequest.current?.abort()
  }, [chatKey, closePreview])
  const [photos, setPhotos] = useState<{ sessionId: string; refs: ImageRef[]; index: number } | null>(null)
  // Save hands the file to the phone: the host sends its bytes, the app writes them
  // to a cache file, and the system share sheet lets Android put it in Downloads or
  // open it in a viewer. A refusal names the reason in the same line as file errors.
  const saveFile = useCallback((file: FileRef) => {
    setFileError(null)
    void (async () => {
      try {
        const saved = await downloadFile(call, fileTarget(file, sessionId), { callBinary })
        await shareFile(saved)
      } catch (failure) {
        const msg = (failure as { message?: string })?.message
        setFileError(msg ?? t('Could not save this file'))
      }
    })()
  }, [call, callBinary, sessionId])
  const readLongMessage = useCallback((file: FileRef) => {
    void call('file-text', { file }).then(result => {
      const read = result as { text?: string; truncated?: boolean } | string
      setReaderTitle(file.name)
      setReaderText(typeof read === 'string' ? read : read?.text ?? '')
    }, (failure: { code?: string; message?: string }) => setFileError(failure?.message ?? t('This file cannot be read here')))
  }, [call])
  const openFile = useCallback((file: FileRef) => {
    const mode = attachmentOpenMode(file, Platform.OS === 'android')
    if (mode === 'save') { saveFile(file); return }
    if (mode === 'text') { readLongMessage(file); return }
    previewRequest.current?.abort()
    const request = new AbortController()
    previewRequest.current = request
    setFileError(null)
    setPreview({ name: file.name })
    void readFilePreview(call, file, sessionId, request.signal, callBinary).then(body => {
      if (!request.signal.aborted) setPreview({ name: file.name, body })
    }, failure => {
      if (request.signal.aborted) return
      const msg = failure instanceof PreviewError
        ? t(failure.kind === 'too-large' ? 'This file is too large to preview' : 'This file cannot be read here')
        : ((failure as { message?: string })?.message || t('This file cannot be read here'))
      setPreview({ name: file.name, error: msg })
    })
  }, [call, callBinary, readLongMessage, saveFile, sessionId])
  // One stable toggle per steps row, so a memoized row is not redrawn for a new closure.
  const toggles = useRef(new Map<string, () => void>())
  const toggleOf = (key: string) => {
    let toggle = toggles.current.get(key)
    if (toggle === undefined) { toggle = () => setOpenSteps(prev => ({ ...prev, [key]: !prev[key] })); toggles.current.set(key, toggle) }
    return toggle
  }
  const hostId = computer?.hostDeviceId ?? ''
  const isFocused = useIsFocused()
  const focusedRef = useRef(isFocused)
  focusedRef.current = isFocused
  const latestAt = useMemo(() => {
    let max = bot?.lastAt ?? room?.lastAt ?? 0
    for (const item of page?.items ?? []) {
      if (typeof item.time === 'number' && Number.isFinite(item.time) && item.time > max) max = item.time
    }
    return max
  }, [bot?.lastAt, room?.lastAt, page?.items])
  useEffect(() => {
    if (isFocused && hostId !== '' && id !== '' && (bot !== undefined || room !== undefined) && latestAt > 0) {
      void markSeen(hostId, id, latestAt)
    }
  }, [isFocused, hostId, id, bot !== undefined, room !== undefined, latestAt])
  // Back online after a drop or opening a chat: read what was missed and reconcile team pending state.
  useEffect(() => { refreshTeam?.() }, [refreshTeam, chatKey])
  // A new part started elsewhere (Bot details, the drawer, the computer) shows here at once.
  const botSessionId = bot?.sessionId
  const archived = pageArchived(page?.sessionId, botSessionId, bot?.parts)
  useEffect(() => {
    if (archived) void latest.current(generation.current)
  }, [archived, botSessionId])
  const wasOnline = useRef(online)
  useEffect(() => {
    if (online && !wasOnline.current) { void refresh(generation.current); refreshTeam?.() }
    wasOnline.current = online
  }, [online, refresh, refreshTeam])
  const learning = useMemo(() => learningForChat(team?.learning, bot?.id, bot?.sessionId ?? bot?.id, sessionId), [team?.learning, bot?.id, bot?.sessionId, sessionId])
  const hasChatPending = questions.length > 0 || shownViews.length > 0 || approvals.length > 0 || secrets.length > 0 || connectorRequests.length > 0 || mailRequests.length > 0 || browserHold !== undefined || learning.length > 0
  useEffect(() => {
    if (onFeed === undefined) return
    return onFeed((event, data) => {
      feedStreamingStores(event, data as { sessionId?: string; attemptId?: string; phase?: string; text?: string })
      if (event === 'hello') wipeRegistry.wipeAll()
    })
  }, [onFeed, wipeRegistry])
  useEffect(() => {
    if (onFeed === undefined) return
    const gen = generation.current
    return onFeed((event, data) => {
      if (generation.current !== gen) return
      if (event === 'room' && room !== undefined && data?.roomId === room.id) { void refresh(gen); if (hasChatPending) refreshTeam?.() }
      if (event === 'message' && data?.sessionId === sessionId) {
        const item = data.item
        if (item !== undefined) {
          // Feed rows have no page read number. While a send is pending, publish
          // its echo with the refresh so it is ordered against the send baseline.
          if (item.kind !== 'user' || outboxOf(chatKey).length === 0) {
            setPageState(prev => prev.key !== chatKey || prev.page === null || prev.page.items.some(it => it.seq !== undefined && it.seq === item.seq)
              ? prev
              : { ...prev, page: { ...prev.page, items: [...prev.page.items, item] } })
          }
          if (focusedRef.current && hostId !== '' && id !== '' && typeof item.time === 'number' && Number.isFinite(item.time) && item.time > 0) {
            void markSeen(hostId, id, item.time)
          }
        }
        void refresh(gen)
        if (hasChatPending) refreshTeam?.()
      }
    })
  }, [onFeed, room, sessionId, refresh, refreshTeam, hasChatPending, id, hostId, chatKey])
  // Bubble caps in px — RN cannot parse CSS min(). Narrow phone screens ignore the
  // desktop's wide-window column slider so bubbles do not waste a third of the screen;
  // group rows reserve 30px (22px avatar + 8px gap) on the left.
  const narrow = chatWidth < 520
  const roomOffset = room !== undefined && !flat ? 30 : 0
  const botSpan = Math.max(0, chatWidth - roomOffset)
  const botMax = chatWidth === 0 ? 0 : Math.round(Math.min(botSpan * (narrow ? 0.93 : width / 100), botSpan - (narrow ? 8 : 40)))
  const userMax = Math.round(chatWidth * (narrow ? 0.86 : width / 100))

  const canAttachImages = hello?.capabilities?.includes('send-images') === true
  const canAttachFiles = hello?.capabilities?.includes('stage-file') === true
    || hello?.capabilities?.includes('send-files') === true
    || hello?.capabilities?.includes('stage-upload-chunks') === true
  const canChunkUpload = hello?.capabilities?.includes('stage-upload-chunks') === true

  // Sending: the message shows at once and the composer clears; attachments reuse
  // pre-staged ids or stream over chunked binary RPC, then `send` names them. It stays
  // until the chat shows it back.
  const pending = useSyncExternalStore(subscribeOutbox, () => outboxOf(chatKey))
  const deliver = useCallback(async (key: string, entry: Outgoing) => {
    const localId = entry.item.localId!
    const mark = (local: ChatItem['local']) => setOutbox(key, list => list.map(o => o.item.localId === localId ? { ...o, item: { ...o.item, local } } : o))
    mark('sending')
    const sendMessage = async () => {
      const images: string[] = []
      const files: string[] = []
      for (const att of entry.attachments) {
        const handle = att.handle ?? (att.handle = {})
        let stagedId = handle.stagedId ?? att.stagedId
        const inflight = handle.promise ?? att.promise
        if (stagedId === undefined && inflight !== undefined) {
          try {
            stagedId = (await inflight).id
            handle.stagedId = stagedId
            att.stagedId = stagedId
          } catch {
            // Fall through to a fresh upload attempt.
          }
        }
        if (stagedId === undefined) {
          const abort = new AbortController()
          handle.abort = abort
          handle.uploadId = undefined
          const uploaded = await uploadAttachment(att.item, {
            call,
            callBinary,
            canChunkUpload,
            signal: abort.signal,
            onUploadId: (uploadId) => {
              handle.uploadId = uploadId
              att.uploadId = uploadId
            },
          })
          stagedId = uploaded.id
          handle.stagedId = stagedId
          handle.uploadId = undefined
          att.stagedId = stagedId
          att.uploadId = undefined
        }
        if (att.item.kind === 'image') images.push(stagedId)
        else files.push(stagedId)
      }
      const target = entry.sessionId !== '' || entry.agentId === undefined ? entry.sessionId : await agentSession(call, entry.agentId)
      // A poll can show the host's copy before send returns. Keep the first
      // attempt's baseline across retries, including a lost acknowledgment.
      if (entry.attempt === undefined) {
        const before = await readChat(call, kind, id)
        const attempt = sendBaseline(before.items, pageWindow(kind, before))
        setOutbox(key, list => list.map(o => o.item.localId === localId ? { ...o, attempt } : o))
      }
      const saved = await call('send', {
        sessionId: target,
        text: entry.item.text ?? '',
        requestId: localId,
        ...(images.length > 0 ? { images } : {}),
        ...(files.length > 0 ? { files } : {}),
      })
      if (saved === true) setOutbox(key, list => list.map(o => o.item.localId === localId ? { ...o, confirmedAfter: lastRead } : o))
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
      if (key === latestKey.current) void latest.current(generation.current)
    }
    try {
      if (entry.attachments.length > 0) {
        await queueStagedSend(hostId, async () => {
          if (!outboxOf(key).some(o => o.item.localId === localId)) return
          const release = acquireTransferHold()
          try { await sendMessage() } finally { release() }
        })
      } else {
        await sendMessage()
      }
    } catch (failure) {
      if (!outboxOf(key).some(o => o.item.localId === localId)) return
      if ((failure as { code?: string })?.code === 'bot/stale') {
        for (const att of entry.attachments) {
          att.stagedId = undefined
          att.promise = undefined
          if (att.handle !== undefined) {
            att.handle.stagedId = undefined
            att.handle.promise = undefined
          }
        }
      }
      mark('failed')
      if (key === latestKey.current) setLoadError(failure instanceof Error ? failure.message : String(failure))
    }
  }, [call, callBinary, canChunkUpload, hostId, kind, id])
  const latestKey = useRef(chatKey)
  latestKey.current = chatKey
  const startedPart = useRef<{ key: string; sessionId: string } | null>(null)
  if (
    startedPart.current !== null
    && (
      startedPart.current.key !== chatKey
      || page?.sessionId === startedPart.current.sessionId
      || pageArchived(startedPart.current.sessionId, bot?.sessionId, bot?.parts)
    )
  ) startedPart.current = null
  const sendSessionId = () => sendPart({ started: startedPart.current?.sessionId, shown: page?.sessionId, current: bot?.sessionId, parts: bot?.parts, fallback: sessionId })
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const send = async (text: string, attachments: DraftAttachment[]) => {
    const localId = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const localImages = attachments.filter(a => a.item.kind === 'image' && a.item.previewUri !== undefined).map(a => a.item.previewUri!)
    const pendingFiles = attachments.filter(a => a.item.kind === 'file').map(a => ({ name: a.item.name, bytes: a.item.size }))
    const entry: Outgoing = {
      item: {
        kind: 'user',
        text,
        local: 'sending',
        localId,
        time: Date.now(),
        ...(localImages.length > 0 ? { localImages } : {}),
        // Files picked here show as inert chips until the echo carries their attachment ids.
        ...(pendingFiles.length > 0 ? { fileRefs: pendingFiles } : {}),
      },
      attachments,
      sessionId: sendSessionId(),
      ...(agent !== undefined ? { agentId: agent.id } : {}),
    }
    setOutbox(chatKey, list => [...list, entry])
    // Once the new row is laid out, bring the latest messages into view.
    setTimeout(() => list.current?.scrollToOffset({ offset: 0, animated: true }), 60)
    void deliver(chatKey, entry)
  }
  const retry = useCallback((localId: string, discard?: boolean) => {
    const entry = outboxOf(chatKey).find(o => o.item.localId === localId)
    if (entry === undefined) return
    if (discard === true) {
      for (const att of entry.attachments) {
        ;(att.handle?.abort ?? att.abort)?.abort()
        const uploadId = att.handle?.uploadId ?? att.uploadId
        const stagedId = att.handle?.stagedId ?? att.stagedId
        if (uploadId || stagedId) {
          void abortStagedAttachment(call, { uploadId, id: stagedId })
        }
        att.item.cleanup?.()
      }
      setOutbox(chatKey, list => list.filter(o => o !== entry))
      return
    }
    setLoadError(null)
    void deliver(chatKey, entry)
  }, [call, chatKey, deliver])
  const startingPart = useRef(new Set<string>())
  const [commandError, setCommandError] = useState<{ key: string; text: string } | null>(null)
  const command = (text: string, attachments: number): 'none' | 'kept' | Promise<boolean> => {
    const chat = room !== undefined ? 'group' : agent !== undefined ? 'agent' : 'bot'
    const parsed = newPartCommand(text, { chat, attachments, allowed: canCallEndpoint('new-part', Platform.OS) })
    if (parsed.kind === 'none') return 'none'
    const key = chatKey
    if (parsed.kind === 'refuse') { setCommandError({ key, text: t(parsed.message) }); return 'kept' }
    if (bot === undefined || startingPart.current.has(key)) return 'kept'
    startingPart.current.add(key)
    setCommandError(null)
    const current = sendSessionId()
    return call('new-part', { botId: bot.id, ...(current ? { sessionId: current } : {}), manual: true, clean: true })
      .then(result => {
        const started = (result as { sessionId?: unknown } | undefined)?.sessionId
        if (typeof started === 'string' && started !== '' && key === latestKey.current) startedPart.current = { key, sessionId: started }
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
        refreshTeam?.()
        if (key === latestKey.current) void latest.current(generation.current)
        return true
      })
      .catch(failure => {
        if ((failure as { code?: string })?.code !== 'unlock/canceled' && key === latestKey.current) {
          setCommandError({ key, text: t(failure instanceof Error ? failure.message : String(failure)) })
        }
        return false
      })
      .finally(() => { startingPart.current.delete(key) })
  }
  const stop = () => {
    if (room !== undefined) void call('stop-room-work', { roomId: room.id }).catch(() => {})
    else if (bot !== undefined) void call('stop-chat', { botId: bot.id }).catch(() => {})
    else if (agent !== undefined) void call('stop-agent', { agentId: agent.id }).catch(() => {})
  }
  const canSide = kind === 'bot' && bot !== undefined && sessionId !== undefined
  const canSchedules = kind === 'bot' && bot !== undefined
  const canDetails = (kind === 'bot' && bot !== undefined) || (kind === 'room' && room !== undefined)
  const canMemory = team?.memory !== false && ((kind === 'bot' && bot !== undefined) || (kind === 'room' && room !== undefined))
  const handleSlashAction = useCallback(async (action: Exclude<LocalSlashAction, { kind: 'error' }>) => {
    if (action.kind === 'schedules') {
      if (bot !== undefined) navigation.navigate('Schedules', { botId: bot.id, name: bot.name, sessionId: bot.sessionId })
      return
    }
    if (action.kind === 'details') {
      if (bot !== undefined) navigation.navigate('BotDetails', { botId: bot.id })
      else if (room !== undefined) navigation.navigate('GroupDetails', { roomId: room.id })
      return
    }
    if (action.kind === 'memory') {
      if (bot !== undefined) navigation.navigate('Memory', { id: bot.id, name: bot.name, group: false })
      else if (room !== undefined) navigation.navigate('Memory', { id: room.id, name: roomTitle(room), group: true })
      return
    }
    if (action.kind === 'side' && bot !== undefined && sessionId !== undefined) {
      const activeKey = chatKey
      const res = await call('side-ask', { sessionId, recent: true, text: action.text }) as { chatId?: string } | undefined
      if (!shouldOpenSideAfterSubmit({
        mounted: mountedRef.current,
        focused: focusedRef.current,
        activeKey,
        latestKey: latestKey.current,
      })) return
      navigation.navigate('Side', { bot, sessionId, chatId: res?.chatId })
    }
  }, [bot, room, sessionId, chatKey, call, navigation])

  // Chronological rows (oldest first) with stable keys and the desktop's time stamps.
  const items = useMemo(() => [...older, ...(page?.items ?? [])], [page, older])
  // Render a new echo in the same frame that removes its local bubble.
  const visiblePending = useMemo(() => {
    if (pending.length === 0 || page === null) return pending
    return reconcileOutbox(pending, page.items, pageWindow(kind, page))
  }, [pending, page, kind])
  useEffect(() => {
    if (visiblePending !== pending) {
      setOutbox(chatKey, list => {
        if (list !== pending) return list
        cleanupSettled(list, visiblePending)
        return visiblePending
      })
    }
  }, [chatKey, pending, visiblePending])
  const messageRows = useMemo<Row[]>(() => {
    const all = [...items, ...visiblePending.map(o => o.item)]
    const keys = keysOf(all)
    // Inverted list: index 0 sits at the bottom, so the newest row comes first.
    return all.map((item, index) => ({ item, key: keys[index], stamp: room !== undefined || item.local !== undefined ? undefined : stampOf(all, index) })).reverse()
  }, [items, visiblePending, room !== undefined])

  const { inline: inlineViews, tail: tailViews, inlineByKey } = useMemo(
    () => splitChatViews(messageRows, shownViews),
    [messageRows, shownViews],
  )
  // If a pending view arrived on team state before the chat page fetched its tool call,
  // refresh once per view id so it can render inline at its call site.
  const fetchedViewIds = useRef(new Set<string>())
  useEffect(() => { fetchedViewIds.current.clear() }, [chatKey])
  useEffect(() => {
    if (page === null || tailViews.length === 0) return
    const missing = tailViews.filter(entry => {
      const vid = `${entry.sessionId}:${entry.view.id ?? entry.view.callId ?? ''}`
      if (fetchedViewIds.current.has(vid)) return false
      fetchedViewIds.current.add(vid)
      return true
    })
    if (missing.length > 0) void refresh(generation.current)
  }, [page, tailViews, refresh])
  // The pending tail, in the order the cards hang under the newest message: what
  // blocks the Bot first, then the computer and browser handoffs, the decisions,
  // the open view cards, the jump reminders and the passive asides.
  const computerAsks = useMemo(
    () => computerAsksForChat(team, { bot, room }),
    [team?.computerLive?.asks, team?.bots, bot?.id, room?.id],
  )
  const computerHolds = (team as { computerLive?: { holds?: Record<string, { id?: string; by?: string; fromBot?: boolean; callId?: string; reason?: string; note?: string }> } } | null)?.computerLive?.holds
  const rawComputerHold = bot !== undefined ? computerHolds?.[bot.id] : undefined
  const computerHoldActive = isComputerHandoff(rawComputerHold)
  const computerHold = useMemo(
    () => (computerHoldActive && bot !== undefined ? { hold: { reason: rawComputerHold?.reason, note: rawComputerHold?.note }, botId: bot.id } : undefined),
    [computerHoldActive, bot?.id, rawComputerHold?.reason, rawComputerHold?.note],
  )
  const botBlocked = bot !== undefined && directChatBlock(bot) !== undefined ? bot.blocked : undefined
  const providerNameFor = (provider?: string) => (team?.models ?? []).find(model => model.ref.split('/')[0] === provider)?.providerName ?? provider ?? ''
  const providerName = botBlocked !== undefined ? providerNameFor(botBlocked.provider) : ''
  // The current turn failure of this chat's part, from the host's `bot.failures`
  // (turns.js rememberFailure). A failure a later turn already superseded — or the one
  // `bot.blocked` already reports — must not double as a second card, and a page still
  // on an older part shows none: the host's turn count is the current part's.
  const chatFailure = useMemo(
    () => (bot === undefined ? undefined : currentChatFailure(
      bot.failures,
      sessionId,
      team?.botTails?.[bot.id]?.latestTurn ?? bot.latestTurn,
      directChatBlock(bot),
      bot.sessionId,
    )),
    [bot, team?.botTails, sessionId],
  )
  const failureProviderName = chatFailure !== undefined ? providerNameFor(chatFailure.provider ?? bot?.model?.split('/')[0] ?? bot?.appliedModel?.split('/')[0]) : ''
  // A jump reminder belongs to an inline view card that is not the newest transcript
  // row: the newest one already sits in reach.
  const jumpEntries = useMemo(
    () => inlineViews.filter(entry => entry.rowIndex > 0),
    [inlineViews],
  )
  const tailSpecs = useMemo(() => buildTailCards({
    ...(botBlocked !== undefined && bot !== undefined ? { blocked: { bot, ...(providerName !== '' ? { providerName } : {}) } } : {}),
    ...(chatFailure !== undefined && bot?.name !== undefined
      ? { failure: { failure: chatFailure, botId: bot.id, botName: bot.name, sessionId, ...(failureProviderName !== '' ? { providerName: failureProviderName } : {}) } }
      : {}),
    computerAsks,
    ...(computerHold !== undefined ? { computerHold } : {}),
    learning,
    approvals,
    questions,
    secrets,
    ...(bot?.name !== undefined ? { botName: bot.name } : {}),
    connectorRequests,
    mailRequests,
    ...(browserHold !== undefined ? { handoff: browserHold, ...(bot?.id !== undefined ? { handoffBotId: bot.id } : {}) } : {}),
    views: tailViews,
    jumpRows: jumpEntries.map(entry => ({
      rowKey: `msg:${entry.rowKey}`,
      label: viewReminderLabel(bot?.name, entry.view.title, t),
      viewId: entry.view.id ?? entry.view.callId ?? '',
      sessionId: entry.sessionId,
    })),
    btw,
    sessionId,
  }), [botBlocked, bot, providerName, chatFailure, failureProviderName, computerAsks, computerHold, learning, approvals, questions, secrets, connectorRequests, mailRequests, browserHold, tailViews, jumpEntries, btw, sessionId])

  // FlatList data: index 0 is the screen bottom. The tail rows lead reversed, then
  // the streaming seam, then the newest-first messages — the visual seam between the
  // transcript and the cards never jumps when a stream becomes a saved bubble.
  const rows = useMemo<ChatRow<ChatItem>[]>(
    () => buildChatRows(messageRows, tailSpecs, streamActive, sessionId),
    [messageRows, tailSpecs, streamActive, sessionId],
  )
  const inlineViewEntries = useMemo(
    () => inlineViews.map(entry => ({
      focusKey: viewFocusKey(entry),
      rowKey: `msg:${entry.rowKey}`,
      ...(entry.view.id !== undefined ? { viewId: entry.view.id } : {}),
    })),
    [inlineViews],
  )
  const tailFocusRows = useMemo(
    () => tailSpecs.map(card => ({ key: `tail:${card.id}`, focusKey: card.focusKey })),
    [tailSpecs],
  )

  // Only a genuinely new tail card pulls the list to the bottom, and only while the
  // user already reads the newest messages with no focus jump in flight. Answering
  // or dismissing a card never scrolls.
  const prevTailKeysRef = useRef<Set<string> | null>(null)
  const scrollRetryRowKeyRef = useRef<string | null>(null)
  useEffect(() => { prevTailKeysRef.current = null }, [chatKey])
  useEffect(() => {
    const keys = tailSpecs.map(card => `tail:${card.id}`)
    const decision = tailScrollDecision(prevTailKeysRef.current, keys, offsetRef.current, scrollRetryRowKeyRef.current !== null)
    prevTailKeysRef.current = decision.next
    if (!decision.scroll) return undefined
    const timer = setTimeout(() => list.current?.scrollToOffset({ offset: 0, animated: true }), 80)
    return () => clearTimeout(timer)
  }, [tailSpecs])

  // The draft of an answered or withdrawn card goes with it; what is still open stays.
  const questionsSig = questions.map(q => `${q.sessionId}:${q.question.id}`).join()
  const viewsSig = shownViews.map(v => `${v.sessionId}:${v.view.id ?? ''}`).join()
  useEffect(() => {
    keepDrafts(drafts, 'question:', questions.map(q => `question:${q.sessionId}:${q.question.id}`))
    keepDrafts(drafts, 'view:', shownViews.map(v => `view:${v.sessionId}:${v.view.id ?? ''}`))
  }, [drafts, questionsSig, viewsSig])

  const rowsRef = useRef(rows)
  rowsRef.current = rows
  const scrollRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scrollSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scrollRetryCountRef = useRef(0)
  const clearScrollRetry = useCallback(() => {
    if (scrollRetryTimerRef.current !== null) {
      clearTimeout(scrollRetryTimerRef.current)
      scrollRetryTimerRef.current = null
    }
    if (scrollSettleTimerRef.current !== null) {
      clearTimeout(scrollSettleTimerRef.current)
      scrollSettleTimerRef.current = null
    }
    scrollRetryCountRef.current = 0
    scrollRetryRowKeyRef.current = null
  }, [])
  useEffect(() => clearScrollRetry, [chatKey, clearScrollRetry])
  const jumpToRowKey = useCallback((rowKey: string): boolean => {
    const index = rowsRef.current.findIndex(row => row.key === rowKey)
    if (index < 0) return false
    clearScrollRetry()
    scrollRetryRowKeyRef.current = rowKey
    restoredForRef.current = chatKey
    list.current?.scrollToIndex({ index, animated: true, viewPosition: 0.5 })
    scrollSettleTimerRef.current = setTimeout(() => {
      scrollSettleTimerRef.current = null
      scrollRetryRowKeyRef.current = null
    }, 600)
    return true
  }, [chatKey, clearScrollRetry])
  const handleViewSettled = useCallback(() => {
    refreshTeam?.()
    void refresh(generation.current)
  }, [refreshTeam, refresh])
  // Opening a chat from Needs you scrolls straight to the card it names — the inline
  // transcript card when the transcript already carries it, the tail card otherwise.
  // A tail landing is provisional for views: the refresh that brings the tool call in
  // upgrades the same card inline, and the jump runs once more before it settles.
  const jumpedFocusRef = useRef<{ chatKey: string; focus: string; token: unknown; kind: 'inline' | 'tail' } | null>(null)
  useEffect(() => {
    if (focus === undefined) return
    const prev = jumpedFocusRef.current
    const target = resolveFocusTarget(focus, inlineViewEntries, tailFocusRows)
    if (target === undefined) return
    if (prev !== null && prev.chatKey === chatKey && prev.focus === focus && prev.token === focusToken
      && focusSettled(prev, focus, target.kind)) return
    restoredForRef.current = chatKey
    const timer = setTimeout(() => {
      if (jumpToRowKey(target.rowKey)) {
        jumpedFocusRef.current = { chatKey, focus, token: focusToken, kind: target.kind }
      }
    }, 80)
    return () => clearTimeout(timer)
  }, [chatKey, focus, focusToken, inlineViewEntries, tailFocusRows, jumpToRowKey])
  const inlineViewSig = inlineViews.map(entry => `${entry.rowKey}:${entry.view.id ?? ''}`).join('|')
  const listExtraData = useMemo(() => ({ openSteps, inlineViewSig }), [openSteps, inlineViewSig])
  // Group rows show each member's name, color and mark; a team refresh that changes
  // none of these keeps the same map, so the rows are not drawn again.
  const memberKey = JSON.stringify((team?.bots ?? []).map(entry => [entry.id, entry.name, entry.color, entry.avatar?.shape, entry.avatar?.imageRef ?? entry.avatar?.image?.length]))
  const botsById = useMemo(() => new Map((team?.bots ?? []).map(entry => [entry.id, entry])), [memberKey])
  const canStop = room !== undefined ? roomWork.length > 0 : running
  const inRoom = room !== undefined
  const admin = room?.admin

  const renderRow = useCallback<ListRenderItem<ChatRow<ChatItem>>>(({ item: row }) => {
    if (row.kind === 'tail') {
      return (
        <ErrorBoundary inline>
          <PendingTailCard spec={row.card} p={p} indent={inRoom && !flat} call={call}
            onOpenConnector={connectorId => { if (connectorCanConnectOnMobile(connectorId)) navigation.navigate('Settings', { screen: 'Connectors', params: { focusId: connectorId }, initial: false }) }}
            onViewSettled={handleViewSettled}
            onJumpToRow={jumpToRowKey}
            onOpenProviders={() => navigation.navigate('Settings', { screen: 'Providers', initial: false })}
            onOpenBotDetails={() => { if (bot !== undefined) setModelPickerOpen(true) }}
            onTopUp={() => void Linking.openURL('https://platform.deepseek.com/top_up')} />
        </ErrorBoundary>
      )
    }
    if (row.kind === 'streaming') {
      return <StreamingRow store={streamStore} p={p} flat={flat} maxWidth={botMax} inRoom={inRoom} sessionId={sessionId} />
    }
    const { item } = row
    const skey = row.key
    return (
      <ErrorBoundary inline>
        <Item rowKey={row.rawKey} stamp={row.stamp} author={inRoom && item.botId !== undefined ? botsById.get(item.botId) : undefined} admin={inRoom && item.botId !== undefined && item.botId === admin}
          item={item} p={p} flat={flat} maxWidth={item.kind === 'bot' || item.kind === 'post' ? botMax : userMax} inRoom={inRoom} sessionId={sessionId}
          pendingView={inlineByKey.get(row.rawKey)} onViewSettled={handleViewSettled}
          onLongPress={setMenuText} onOpenFile={openFile} onReadLongMessage={readLongMessage} onSaveFile={saveFile} onRetry={retry} open={openSteps[skey]} onToggle={toggleOf(skey)} />
      </ErrorBoundary>
    )
  }, [inRoom, flat, p, call, handleViewSettled, jumpToRowKey, navigation, bot, botsById, admin, botMax, userMax, sessionId, inlineByKey, streamStore, openFile, readLongMessage, saveFile, retry, openSteps])

  const empty = emptyOf(page !== null, messageRows.length, tailSpecs.length, streamActive)
  return (
    <DraftProvider value={drafts}>
    <SensitiveWipeProvider value={wipeRegistry}>
    <PhotoViewerCtx.Provider value={setPhotos}>
    <KeyboardAvoidingView behavior="padding" keyboardVerticalOffset={KEYBOARD_GAP - insets.bottom} style={[styles.screen, { backgroundColor: p.main }]}>
      {header}
      {room !== undefined && (room as { goal?: Goal }).goal ? <GoalBar goal={(room as { goal?: Goal }).goal!} p={p} /> : null}
      <View style={styles.list} onLayout={event => setChatWidth(event.nativeEvent.layout.width - 24)}>
        {gone
          ? <Text style={[type.caption, { color: p.ink3, textAlign: 'center', marginTop: 24 }]}>{t('No messages yet')}</Text>
          : page === null && loadError !== null
            ? <View style={{ alignItems: 'center', marginTop: 24 }}>
                <Text style={[type.caption, { color: p.ink3, textAlign: 'center' }]}>{loadError}</Text>
                <Text accessibilityRole="button" style={[type.caption, { color: p.accent, marginTop: 8 }]} onPress={() => { setLoadError(null); void refresh(generation.current) }}>{t('Retry')}</Text>
              </View>
          : page === null || chatWidth <= 0
            ? <ActivityIndicator style={styles.loading} color={p.accent} />
            : <FlatList
                key={room === undefined ? undefined : roomHeadPart(page.cursor)}
                ref={list}
                inverted
                data={rows}
                keyExtractor={row => row.key}
                renderItem={renderRow}
                extraData={listExtraData}
                onScrollToIndexFailed={info => {
                  list.current?.scrollToOffset({ offset: Math.max(0, info.averageItemLength * info.index), animated: true })
                  if (scrollRetryCountRef.current >= 3) return
                  scrollRetryCountRef.current += 1
                  if (scrollRetryTimerRef.current !== null) clearTimeout(scrollRetryTimerRef.current)
                  const targetKey = scrollRetryRowKeyRef.current
                  const fallbackIndex = info.index
                  scrollRetryTimerRef.current = setTimeout(() => {
                    scrollRetryTimerRef.current = null
                    const targetIndex = targetKey !== null
                      ? rowsRef.current.findIndex(row => row.key === targetKey)
                      : fallbackIndex
                    if (targetIndex >= 0 && targetIndex < rowsRef.current.length) {
                      list.current?.scrollToIndex({ index: targetIndex, animated: true, viewPosition: 0.5 })
                    }
                  }, 120)
                }}
                contentContainerStyle={styles.listContent}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode="interactive"
                initialNumToRender={14}
                maxToRenderPerBatch={10}
                windowSize={11}
                // An empty new part stays empty until Load earlier is tapped, instead of filling with the last part.
                onEndReached={() => { if (page.items.length > 0 || older.length > 0) void loadMore() }}
                onEndReachedThreshold={0.6}
                maintainVisibleContentPosition={{ minIndexForVisible: 0, autoscrollToTopThreshold: awayFromLatest ? undefined : 60 }}
                onContentSizeChange={() => {
                  const saved = scrollOffsets.get(chatKey) ?? 0
                  if (saved > 0 && restoredForRef.current !== chatKey && rows.length > 0) {
                    restoredForRef.current = chatKey
                    requestAnimationFrame(() => list.current?.scrollToOffset({ offset: saved, animated: false }))
                  }
                }}
                onScroll={event => {
                  const y = event.nativeEvent.contentOffset.y
                  offsetRef.current = y
                  keepScrollOffset(chatKey, y)
                  const away = y > 600
                  if (away !== awayFromLatest) setAwayFromLatest(away)
                  if (y <= 80 && unreadBelow > 0) setUnreadBelow(0)
                }}
                scrollEventThrottle={100}
                ListHeaderComponent={<View style={{ height: 4 }} />}
                ListFooterComponent={hasOlder
                  ? loadingOlder
                    ? <View style={styles.historyFooter}><ActivityIndicator color={p.ink3} /></View>
                    : (
                      <Pressable accessibilityRole="button" onPress={() => void loadMore()} style={styles.historyFooter}>
                        <Text style={[type.small, { color: p.accent }]}>{t('Load earlier')}</Text>
                      </Pressable>
                    )
                  : undefined}
              />}
        {fileError !== null ? (
          <ChatAlertToast text={fileError} p={p} onClose={() => setFileError(null)} />
        ) : commandError !== null && commandError.key === chatKey ? (
          <ChatAlertToast text={commandError.text} p={p} onClose={() => setCommandError(null)} />
        ) : page !== null && loadError !== null ? (
          <ChatAlertToast text={loadError} p={p} onClose={() => setLoadError(null)} onRetry={() => { setLoadError(null); void refresh(generation.current) }} />
        ) : null}
        {empty && !gone ? <EmptyChat bot={bot} room={room} agent={agent} bots={team?.bots ?? []} p={p} dark={dark} /> : null}
        {awayFromLatest || unreadBelow > 0 ? (
          <Pressable accessibilityRole="button" accessibilityLabel={t('Latest messages')}
            onPress={() => { setUnreadBelow(0); keepScrollOffset(chatKey, 0); list.current?.scrollToOffset({ offset: 0, animated: true }) }}
            style={[unreadBelow > 0 ? styles.toLatestPill : styles.toLatest, { backgroundColor: unreadBelow > 0 ? p.accent : p.card, borderColor: unreadBelow > 0 ? p.accent : p.line2 }, shadow(2)]}>
            {unreadBelow > 0 ? <Text style={[type.caption, { color: p.accentInk, fontWeight: '600' }]}>{t('{count} new', { count: unreadBelow })}</Text> : null}
            <ArrowDownIcon size={16} color={unreadBelow > 0 ? p.accentInk : p.ink2} />
          </Pressable>
        ) : null}
      </View>
      {activity.entry !== null ? <ActionRow bot={activity.entry.bot} doing={activity.entry.doing} state={activity.entry.state} p={p} dark={dark} active={activity.visible} opacity={activityOpacity} /> : null}
      <Composer
        key={chatKey}
        chatKey={chatKey}
        chatKind={kind}
        bot={bot}
        room={room}
        bots={team?.bots ?? []}
        capabilities={team?.capabilities ?? []}
        canSide={canSide}
        canSchedules={canSchedules}
        canDetails={canDetails}
        canMemory={canMemory}
        name={bot?.name ?? (room && roomTitle(room)) ?? agent?.name ?? ''}
        running={running}
        canStop={canStop}
        canAttachImages={canAttachImages}
        canAttachFiles={canAttachFiles}
        canChunkUpload={canChunkUpload}
        maxImageBytes={team?.imageLimits?.maxImageBytes}
        maxFileBytes={team?.imageLimits?.maxFileBytes}
        sends={sends}
        onSend={send}
        onCommand={command}
        onSlashAction={handleSlashAction}
        onStop={stop}
        p={p}
        dark={dark}
      />
      <Actions visible={menuText !== null} text={menuText ?? ''} p={p}
        onClose={() => setMenuText(null)}
        onSelect={() => { setReaderTitle(null); setReaderText(menuText); setMenuText(null) }} />
      <Modal visible={readerText !== null} animationType="slide" presentationStyle="pageSheet" onRequestClose={() => setReaderText(null)}>
        <View style={[styles.reader, { backgroundColor: p.main }]}>
          <ScrollView contentContainerStyle={{ padding: 20, paddingTop: 24, paddingBottom: 100 }}>
            {readerTitle !== null ? <Text style={[type.caption, { color: p.ink3, marginBottom: 10 }]}>{readerTitle}</Text> : null}
            <Text selectable style={[type.bubble, { color: p.ink, fontFamily: readerTitle === null || readerTitle.match(/\.(md|markdown|txt)$/i) ? undefined : 'monospace' }]}>{readerText ?? ''}</Text>
          </ScrollView>
          <Pressable accessibilityRole="button" onPress={() => setReaderText(null)} style={[styles.readerClose, { backgroundColor: p.card, borderColor: p.line, bottom: insets.bottom + 16 }]}>
            <Text style={[type.settingsRow, { color: p.accent }]}>{t('Done')}</Text>
          </Pressable>
        </View>
      </Modal>
      <Modal visible={preview !== null} animationType="slide" onRequestClose={closePreview}>
        {preview !== null ? (
          <View style={[styles.reader, { backgroundColor: p.main, paddingTop: insets.top, paddingBottom: insets.bottom }]}>
            <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, paddingTop: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: p.line }}>
              <Text accessibilityRole="header" numberOfLines={1} style={[type.settingsRow, { color: p.ink, flex: 1 }]}>{preview.name}</Text>
              <Pressable accessibilityRole="button" onPress={closePreview} style={{ minHeight: 44, paddingLeft: 16, justifyContent: 'center' }}>
                <Text style={[type.settingsRow, { color: p.accent }]}>{t('Done')}</Text>
              </Pressable>
            </View>
            {preview.error !== undefined ? <Text accessibilityRole="alert" style={[type.bubble, { color: p.ink, margin: 20 }]}>{preview.error}</Text>
              : preview.body === undefined ? <ActivityIndicator style={styles.loading} color={p.accent} />
                : preview.body.kind === 'html' ? <DocumentView content={preview.body.content} p={p} />
                  : <ScrollView contentContainerStyle={{ padding: 20 }}><Text selectable style={[type.bubble, { color: p.ink }]}>{preview.body.content}</Text></ScrollView>}
          </View>
        ) : null}
      </Modal>
      <Modal visible={modelPickerOpen && bot !== undefined} transparent animationType="slide" onRequestClose={() => { if (!modelPickerBusy) setModelPickerOpen(false) }}>
        {modelPickerOpen && bot !== undefined ? (
          <ModelSheetContent
            bot={bot}
            fallback={team?.defaultModel}
            onManage={() => navigation.navigate('Settings', { screen: 'Providers', initial: false })}
            onBusyChange={setModelPickerBusy}
            onClose={() => setModelPickerOpen(false)}
          />
        ) : null}
      </Modal>
      <PhotoViewer open={photos} onClose={() => setPhotos(null)} />
    </KeyboardAvoidingView>
    </PhotoViewerCtx.Provider>
    </SensitiveWipeProvider>
    </DraftProvider>
  )
}

// A chat with nothing in it yet: who it is with, large, where the messages will be.
function EmptyChat({ bot, room, agent, bots, p, dark }: { bot?: Bot; room?: Room; agent?: Agent; bots: Bot[]; p: ReturnType<typeof useTheme>['p']; dark: boolean }) {
  return (
    <View pointerEvents="none" style={styles.empty}>
      {bot !== undefined ? <Avatar bot={bot} dark={dark} size={64} ring={p.main} /> : room !== undefined ? <RoomAvatar room={room} bots={bots} dark={dark} size={64} ring={p.main} /> : agent !== undefined ? <FishLogo size={56} /> : null}
      <Text style={[type.settingsRow, { color: p.ink, fontWeight: '600', marginTop: 12 }]} numberOfLines={1}>{bot?.name ?? (room && roomTitle(room)) ?? agent?.name ?? ''}</Text>
      {bot?.role ? <Text style={[type.small, { color: p.ink3, marginTop: 2 }]} numberOfLines={1}>{bot.role}</Text> : null}
      <Text style={[type.caption, { color: p.ink3, marginTop: 10 }]}>{t('No messages yet')}</Text>
    </View>
  )
}

// As on the desktop, a run of one Bot's bubbles ends with the time of its last one,
// and each user message carries its own.
function stampOf(items: ChatItem[], index: number): string | undefined {
  const item = items[index]
  if (typeof item.time !== 'number') return undefined
  if (item.kind === 'user') return messageClock(item.time)
  if (item.kind !== 'bot' && item.kind !== 'post') return undefined
  const next = items[index + 1]
  if (next !== undefined && (next.kind === 'bot' || next.kind === 'post') && (next.name ?? '') === (item.name ?? '')) return undefined
  return messageClock(item.time)
}

// A group's goal, as the desktop's goal island (goal.js goalView) shows it: the goal
// and the stage it is at, the stage bar, and on a tap every stage with its state.
interface Goal { status?: string; idle?: boolean; title?: string; current?: number; stages?: { title?: string; status?: string; tasks?: { status?: string }[] }[] }
const REPORTED = new Set(['reported', 'done'])
const RUNNING = new Set(['active', 'paused'])

function GoalBar({ goal, p }: { goal: Goal; p: ReturnType<typeof useTheme>['p'] }) {
  const [open, setOpen] = useState(false)
  const stages = goal.stages ?? []
  const at = goal.current ?? 0
  const current = RUNNING.has(goal.status ?? '') ? stages[at] : undefined
  const checking = current !== undefined && (current.tasks ?? []).every(task => REPORTED.has(task.status ?? ''))
  const number = goal.status === 'drafting' ? undefined : goal.status === 'stopped' ? stages.filter(stage => stage.status === 'passed').length : current !== undefined ? at + 1 : stages.length
  const label = goal.status === 'drafting' ? t('Aligning the goal with you')
    : goal.status === 'stopped' ? t('Stopped')
      : goal.status === 'complete' ? t('Goal reached')
        : goal.status === 'paused' ? (current ? t('Paused · {title}', { title: current.title ?? '' }) : t('Paused'))
          : goal.idle === true ? (current ? t('Waiting for you · {title}', { title: current.title ?? '' }) : t('Waiting for you'))
            : current === undefined ? t('Final check')
              : checking ? t('Checking · {title}', { title: current.title ?? '' }) : current.title ?? ''
  const segment = (i: number) => stages[i].status === 'passed' ? p.green : i === at && RUNNING.has(goal.status ?? '') ? p.accent : p.line
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(on => !on)}
      style={[styles.goal, { backgroundColor: p.card, borderColor: p.line }]}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Text style={[type.settingsRow, { color: p.ink, fontWeight: '600', flex: 1 }]} numberOfLines={1}>{goal.title ?? ''}</Text>
        {number !== undefined ? <Text style={[type.caption, { color: p.ink3 }]}>{`${number}/${stages.length}`}</Text> : null}
      </View>
      <Text style={[type.small, { color: p.ink2, marginTop: 2 }]} numberOfLines={open ? undefined : 1}>{label}</Text>
      {stages.length > 0 ? <View style={{ flexDirection: 'row', gap: 3, marginTop: 8 }}>{stages.map((_, i) => <View key={i} style={{ flex: 1, height: 3, borderRadius: 2, backgroundColor: segment(i) }} />)}</View> : null}
      {open ? stages.map((stage, i) => (
        <View key={i} style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
          <Text style={[type.small, { color: p.ink3, minWidth: 18, fontVariant: ['tabular-nums'] }]}>{i + 1}</Text>
          <Text style={[type.small, { color: stage.status === 'passed' ? p.ink3 : p.ink, flex: 1, minWidth: 0 }]}>{stage.title ?? ''}</Text>
          {stage.status === 'passed' ? <Text style={{ color: p.green, fontSize: 13 }}>✓</Text> : null}
        </View>
      )) : null}
    </Pressable>
  )
}

// The turn being streamed by the model. The store outside holds every token, so a
// push redraws this one bubble only; a row remounted after virtualization reads the
// whole accumulated text back. It renders at the seam between the newest message
// and the pending cards, so nothing jumps when the stream becomes the saved item.
function StreamingRow({ store, p, flat, maxWidth, inRoom, sessionId }: { store: ReturnType<typeof streamingStoreFor>; p: ReturnType<typeof useTheme>['p']; flat: boolean; maxWidth: number; inRoom: boolean; sessionId: string }) {
  const text = useSyncExternalStore(store.subscribeText, store.getSnapshot)
  if (text === '') return null
  return <Item item={{ kind: 'bot', text }} p={p} flat={flat} maxWidth={maxWidth} inRoom={inRoom} sessionId={sessionId} />
}

// A recoverable failure in a conversation — a file that would not download, a page
// that would not load — shows as a small floating toast at the top of the message
// area, visible however far the user scrolled, dismissed by hand or by the fix.
function ChatAlertToast({ text, p, onClose, onRetry }: { text: string; p: ReturnType<typeof useTheme>['p']; onClose: () => void; onRetry?: () => void }) {
  return (
    <View accessibilityRole="alert" style={[styles.alertToast, { backgroundColor: p.card, borderColor: p.line2 }, shadow(2)]}>
      <Text style={[type.small, { color: p.danger, flex: 1, minWidth: 0 }]} numberOfLines={2}>{text}</Text>
      {onRetry !== undefined ? (
        <Pressable accessibilityRole="button" accessibilityLabel={t('Retry')} onPress={onRetry} hitSlop={8} style={styles.alertAction}>
          <Text style={[type.small, { color: p.accent, fontWeight: '600' }]}>{t('Retry')}</Text>
        </Pressable>
      ) : null}
      <Pressable accessibilityRole="button" accessibilityLabel={t('Dismiss')} onPress={onClose} hitSlop={8} style={styles.alertAction}>
        <Text style={[type.small, { color: p.ink3 }]}>✕</Text>
      </Pressable>
    </View>
  )
}

// Stabilizes ActionRow across rapid tool switches (phrase hold) and brief
// running -> false -> running poll gaps (exit grace), clearing LiveMark only after
// its fade-out finishes so idle chats do not spin the avatar clock.
function useStableActivity(target: ActivityTarget<Bot> | null, chatKey: string): ActivitySnapshot<Bot> {
  const initialOf = (entry: ActivityTarget<Bot> | null, now: number): ActivitySnapshot<Bot> => (
    entry !== null ? { entry, visible: true, shownAt: now } : { entry: null, visible: false, shownAt: 0 }
  )
  const [state, setState] = useState<{ chatKey: string; snapshot: ActivitySnapshot<Bot> }>(() => ({
    chatKey,
    snapshot: initialOf(target, Date.now()),
  }))
  const effective = state.chatKey === chatKey
    ? state.snapshot
    : initialOf(target, Date.now())
  const stateRef = useRef(effective)
  stateRef.current = effective
  const targetRef = useRef(target)
  targetRef.current = target
  const prevChatKey = useRef(chatKey)

  useEffect(() => {
    let swapTimer: ReturnType<typeof setTimeout> | undefined
    let hideTimer: ReturnType<typeof setTimeout> | undefined
    let unmountTimer: ReturnType<typeof setTimeout> | undefined
    const now = Date.now()

    if (prevChatKey.current !== chatKey) {
      prevChatKey.current = chatKey
      const reset = initialOf(target, now)
      stateRef.current = reset
      setState({ chatKey, snapshot: reset })
      return undefined
    }

    const { snapshot, swapAfterMs, hideAfterMs } = resolveActivityTransition(stateRef.current, target, now)
    if (snapshot !== stateRef.current) {
      stateRef.current = snapshot
      setState({ chatKey, snapshot })
    }
    if (swapAfterMs !== null) {
      swapTimer = setTimeout(() => {
        const latest = targetRef.current
        if (latest === null) return
        const next: ActivitySnapshot<Bot> = { entry: latest, visible: true, shownAt: Date.now() }
        stateRef.current = next
        setState({ chatKey, snapshot: next })
      }, swapAfterMs)
    } else if (hideAfterMs !== null) {
      hideTimer = setTimeout(() => {
        if (targetRef.current !== null) return
        const hiding: ActivitySnapshot<Bot> = { ...stateRef.current, visible: false }
        stateRef.current = hiding
        setState({ chatKey, snapshot: hiding })
        unmountTimer = setTimeout(() => {
          if (targetRef.current !== null) return
          const cleared: ActivitySnapshot<Bot> = { entry: null, visible: false, shownAt: 0 }
          stateRef.current = cleared
          setState({ chatKey, snapshot: cleared })
        }, ACTIVITY_FADE_MS + 20)
      }, hideAfterMs)
    } else if (target === null && stateRef.current.entry !== null && !stateRef.current.visible) {
      unmountTimer = setTimeout(() => {
        if (targetRef.current !== null) return
        const cleared: ActivitySnapshot<Bot> = { entry: null, visible: false, shownAt: 0 }
        stateRef.current = cleared
        setState({ chatKey, snapshot: cleared })
      }, ACTIVITY_FADE_MS + 20)
    }
    return () => {
      if (swapTimer !== undefined) clearTimeout(swapTimer)
      if (hideTimer !== undefined) clearTimeout(hideTimer)
      if (unmountTimer !== undefined) clearTimeout(unmountTimer)
    }
  }, [target, chatKey])

  return effective
}

const type = { caption: { fontSize: 12, lineHeight: 16 }, small: { fontSize: 13, lineHeight: 18 }, bubble: { fontSize: 16, lineHeight: 24 }, settingsRow: { fontSize: 16, lineHeight: 22 } }
const styles = StyleSheet.create({
  screen: { flex: 1 },
  loading: { flex: 1 },
  list: { flex: 1 },
  listContent: { paddingTop: 2, paddingBottom: 8, paddingHorizontal: 12 },
  historyFooter: { minHeight: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12 },
  reader: { flex: 1 },
  empty: { position: 'absolute', left: 24, right: 24, top: '28%', alignItems: 'center' },
  toLatest: { position: 'absolute', right: 14, bottom: 10, width: 38, height: 38, borderRadius: 19, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', justifyContent: 'center' },
  toLatestPill: { position: 'absolute', right: 14, bottom: 10, height: 36, paddingHorizontal: 12, borderRadius: 18, borderWidth: StyleSheet.hairlineWidth, flexDirection: 'row', alignItems: 'center', gap: 6 },
  alertToast: { position: 'absolute', top: 6, left: 16, right: 16, zIndex: 8, flexDirection: 'row', alignItems: 'center', gap: 4, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, paddingLeft: 12, paddingRight: 4, paddingVertical: 8 },
  alertAction: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6 },
  goal: { marginHorizontal: 12, marginBottom: 6, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 14, paddingVertical: 10 },
  readerClose: { position: 'absolute', bottom: 30, alignSelf: 'center', paddingHorizontal: 24, paddingVertical: 10, borderRadius: 20, borderWidth: 1 },
})
