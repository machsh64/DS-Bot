import { createNativeStackNavigator } from '@react-navigation/native-stack'
import { useNavigation, type NavigationProp, type ParamListBase } from '@react-navigation/native'
import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, AppState, Dimensions, Image, Modal, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as SecureStore from '../storage'
import { onPrefsChange, readPrefs } from '../store.ts'
import { canBackOpenDrawer } from './drawer-back.ts'
import { Drawer, useDrawer } from './Drawer.tsx'
import { useTeam } from '../team/context.tsx'
import { useAppUpdate } from '../team/app-update-store.ts'
import { useLiveActivitySync } from '../team/live-activity-bridge.ts'
import { clearChatNotifications, deliverSystemNotice } from '../team/notification-bridge.ts'
import { ALL_NOTICE_KINDS, readNotifyPrefsFromRecord, type NoticeEntry, type OpenChatLink } from '../team/notifications.ts'
import { bannerNotice, dismissNotice, noticeAccessibilityLabel, noticeSender, noticeTarget, type BannerNotice } from './notice-banner.ts'
import { ErrorBoundary } from '../ui/error-boundary.tsx'
import { t } from '../ui/i18n.ts'
import { roomTitle } from '../ui/phrases.ts'
import { shadow, type as typeScale, useTheme } from '../ui/tokens.ts'
import { Avatar, RoomAvatar } from '../ui/marks.tsx'
import { FishLogo, GearIcon, InboxIcon, PeopleIcon, PlusIcon, SearchIcon, SidebarIcon, SideIcon } from '../ui/icons.tsx'
import { Account } from '../screens/Account.tsx'
import { AppUpdate } from '../screens/AppUpdate.tsx'
import { ChatView, prefetchChat } from '../screens/Chat.tsx'
import { NeedsYou } from '../screens/NeedsYou.tsx'
import { NotificationsSettings } from '../screens/NotificationsSettings.tsx'
import { Settings } from '../screens/Settings.tsx'
import { TeamList, type ChatTarget } from '../screens/TeamList.tsx'
import { BotDetails, BotEdit, NewBot, NewGroup, GroupDetails, GroupSettings, Memory, Schedules, Folder, Usage, Computers, Secrets } from '../screens/manage.tsx'
import { Providers, Connectors, Capabilities, TeamUsage, Location, Updates, About } from '../screens/settings-pages.tsx'
import { Side } from '../screens/side.tsx'
import { BotBrowser } from '../screens/manage.tsx'
import type { Agent, Bot, Room } from '../connection.ts'
import { formatInboxBadge, pendingCountOf } from './pending.ts'
import { canCallEndpoint } from '../../../ds-bot/src/shared/browser-endpoints.js'
import { connectorCanConnectOnMobile } from '../team/connectors.ts'
import { RECONNECT_BANNER_DELAY_MS, resolveHeaderBannerMode, shouldShowReconnectImmediately } from '../screens/chat/activity.ts'
import { botMarkState } from '../team/mark-state.ts'
import { activeChatTarget, openChat } from './open-chat.ts'
import { Sheet, SheetHeader } from './sheet.tsx'

const Stack = createNativeStackNavigator()
const LAST_KEY = 'dsbot.lastChat'
const NOTICE_AVATAR = 40

// Drawer content = the desktop sidebar as a drawer: "Needs you" row on top when
// anything is pending, the team list, and a footer with the You mark + gear.
function DrawerContent() {
  const { p } = useTheme()
  const { team, call, refresh, hello } = useTeam()
  const appUpdate = useAppUpdate()
  const insets = useSafeAreaInsets()
  const navigation = useNavigation<NavigationProp<ParamListBase>>()
  const drawer = useDrawer()
  const pending = pendingCountOf(team)
  const fallbackId = (team?.bots?.find(b => b.id === team?.mainBotId) ?? team?.bots?.[0])?.id
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState('')
  const [newOpen, setNewOpen] = useState(false)
  const create = (screen: 'NewBot' | 'NewGroup') => { setNewOpen(false); drawer.close(); navigation.navigate(screen) }
  // A team holds at most one DSH Agent; the entry exists only while there is none.
  const canAddAgent = hello?.capabilities?.includes('agents') === true && (team?.agents ?? []).length === 0
  const [adding, setAdding] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const addAgent = async () => {
    setAdding(true)
    setAddError(null)
    try {
      const agent = await call('add-agent') as Agent
      setNewOpen(false)
      drawer.close()
      refresh?.()
      openChat(navigation, { kind: 'agent', id: agent.id })
    } catch (failure) {
      setAddError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setAdding(false)
    }
  }
  // The chat on screen is marked in the list, as the desktop marks its open chat. The
  // drawer sits outside the navigator, so it follows the container's own state.
  const [current, setCurrent] = useState<string | undefined>(undefined)
  useEffect(() => {
    const update = () => setCurrent(activeChatTarget(navigation.getState(), fallbackId)?.id)
    update()
    return navigation.addListener('state', update)
  }, [navigation, fallbackId])
  // A chat replaces the one on screen; nothing stays stacked under it. Needs you and
  // Settings slide up over the chat and go back down to it.
  const open = (target: ChatTarget | { kind: 'needs' } | { kind: 'settings' }) => {
    drawer.close()
    if (target.kind === 'needs') navigation.navigate('Needs')
    else if (target.kind === 'settings') navigation.navigate('Settings')
    else openChat(navigation, target)
  }
  return (
    <View style={{ flex: 1, backgroundColor: p.sidebar }}>
      {/* The desktop sidebar's head: product name, search, Inbox (with count badge), and New. */}
      <View style={[styles.drawerHead, { paddingTop: insets.top + 8 }]}>
        <Text style={{ color: p.ink, fontSize: 17, fontWeight: '600', flex: 1 }}>DS Bot</Text>
        <Pressable accessibilityRole="button" accessibilityLabel={t('Search')} onPress={() => setSearching(on => !on)} hitSlop={4} style={[styles.round, { borderColor: p.line, backgroundColor: p.card }]}>
          <SearchIcon size={16} color={p.ink2} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={pending > 0 ? t('Inbox, {count} waiting for you', { count: pending }) : t('Inbox')}
          onPress={() => open({ kind: 'needs' })}
          hitSlop={4}
          style={[styles.round, { borderColor: p.line, backgroundColor: p.card }]}
        >
          <InboxIcon size={16} color={p.ink2} />
          {pending > 0 ? (
            <View style={[styles.inboxBadge, { backgroundColor: p.accent, borderColor: p.sidebar }]}>
              <Text style={[styles.inboxBadgeText, { color: p.accentInk }]}>{formatInboxBadge(pending)}</Text>
            </View>
          ) : null}
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={t('New')} onPress={() => { setAddError(null); setNewOpen(true) }} hitSlop={4} style={[styles.round, { borderColor: p.line, backgroundColor: p.card }]}>
          <PlusIcon size={16} color={p.ink2} />
        </Pressable>
      </View>
      {searching ? (
        <View style={[styles.search, { backgroundColor: p.hover }]}>
          <SearchIcon size={15} color={p.ink3} />
          <TextInput value={query} onChangeText={setQuery} placeholder={t('Search the team')} placeholderTextColor={p.ink3} autoFocus
            style={{ flex: 1, fontSize: 15, paddingVertical: 4, color: p.ink }} autoCapitalize="none" autoCorrect={false} />
        </View>
      ) : null}
      <View style={{ flex: 1 }}>
        <TeamList onOpen={open} query={searching ? query : ''} current={current} />
      </View>
      <Modal visible={newOpen} transparent animationType="fade" onRequestClose={() => { setNewOpen(false); setAddError(null) }}>
        <View style={styles.sheetScrim}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => { setNewOpen(false); setAddError(null) }} accessibilityLabel={t('Close')} />
          <View style={[styles.newSheet, { backgroundColor: p.card, borderColor: p.line, marginBottom: insets.bottom + 12 }, shadow(3)]}>
            <Pressable accessibilityRole="button" onPress={() => create('NewBot')} style={({ pressed }) => [styles.newRow, pressed && { backgroundColor: p.hover }]}>
              <View style={[styles.newIcon, { backgroundColor: p.hover }]}><PlusIcon size={18} color={p.ink} /></View>
              <Text style={[typeScale.settingsRow, { color: p.ink }]}>{t('Create new Bot')}</Text>
            </Pressable>
            <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: p.line, marginLeft: 64 }} />
            <Pressable accessibilityRole="button" onPress={() => create('NewGroup')} style={({ pressed }) => [styles.newRow, pressed && { backgroundColor: p.hover }]}>
              <View style={[styles.newIcon, { backgroundColor: p.hover }]}><PeopleIcon size={18} color={p.ink} /></View>
              <Text style={[typeScale.settingsRow, { color: p.ink }]}>{t('Create group chat')}</Text>
            </Pressable>
            {canAddAgent ? <>
              <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: p.line, marginLeft: 64 }} />
              <Pressable accessibilityRole="button" accessibilityState={{ busy: adding }} disabled={adding} onPress={() => void addAgent()} style={({ pressed }) => [styles.newRow, pressed && { backgroundColor: p.hover }]}>
                <View style={[styles.newIcon, { backgroundColor: p.hover }]}><FishLogo size={20} /></View>
                <Text style={[typeScale.settingsRow, { color: p.ink, flex: 1 }]}>{t('Add DSH Agent')}</Text>
                {adding ? <ActivityIndicator size="small" color={p.ink3} /> : null}
              </Pressable>
            </> : null}
            {addError !== null ? <Text style={[typeScale.small, { color: p.danger, paddingHorizontal: 16, paddingBottom: 12 }]} accessibilityRole="alert">{addError}</Text> : null}
          </View>
        </View>
      </Modal>
      <View style={[styles.foot, { paddingBottom: insets.bottom + 8 }]}>
        <Pressable accessibilityRole="button" accessibilityLabel={t('Settings')} onPress={() => open({ kind: 'settings' })} hitSlop={4} style={[styles.round, { borderColor: p.line, backgroundColor: p.card }]}>
          <GearIcon size={18} color={p.ink2} />
          {Platform.OS === 'android' && (appUpdate.hasUpdate || appUpdate.phase === 'ready') ? (
            <View style={{ position: 'absolute', top: 6, right: 6, width: 8, height: 8, borderRadius: 4, backgroundColor: p.accent }} />
          ) : null}
        </Pressable>
      </View>
    </View>
  )
}

function Pill({ title, bot, room, agent, bots }: { title: string; bot?: Parameters<typeof Avatar>[0]['bot']; room?: Room; agent?: Agent; bots: Bot[] }) {
  const { p, dark } = useTheme()
  const { team } = useTeam()
  return (
    <View style={[styles.pill, { backgroundColor: p.card, borderColor: p.line2 }]}>
      {bot ? <Avatar bot={bot} dark={dark} size={24} ring={p.card} state={botMarkState(team, bot)} badge={false} live /> : room ? <RoomAvatar room={room} bots={bots} dark={dark} size={24} ring={p.card} /> : agent ? <FishLogo size={22} /> : null}
      <Text style={{ color: p.ink, fontSize: 14, lineHeight: 20, fontWeight: '500', marginLeft: bot || room || agent ? 8 : 0, flexShrink: 1 }} numberOfLines={1}>{title}</Text>
    </View>
  )
}

// A Bot holding the computer: its state and Stop stay with the title, in reach wherever
// the chat is scrolled. Mounted per host and bot, so switching computers rebuilds it
// instead of dragging the old machine's error along.
function ComputerControl({ botId, team, call }: { botId: string; team: unknown; call: (endpoint: string, payload?: unknown) => Promise<unknown> }) {
  const { p } = useTheme()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const aliveRef = useRef(true)
  useEffect(() => () => { aliveRef.current = false }, [])
  const control = (team as { computerLive?: { bots?: Record<string, { state?: string; app?: string }> } } | null)?.computerLive?.bots?.[botId]
  const active = control?.state !== undefined && control.state !== 'idle'
  const app = control?.app ?? ''
  useEffect(() => {
    setError('')
    if (!active) {
      busyRef.current = false
      setBusy(false)
    }
  }, [active, app])
  if (!active) return null
  const canStop = canCallEndpoint('computer-stop', Platform.OS)
  const stop = () => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError('')
    call('computer-stop', { botId })
      .then(() => { if (aliveRef.current) setError('') })
      .catch((failure: Error) => { if (aliveRef.current) setError(failure?.message ?? String(failure)) })
      .finally(() => { busyRef.current = false; if (aliveRef.current) setBusy(false) })
  }
  return (
    <View style={styles.computer}>
      <View style={[styles.pill, { backgroundColor: p.card, borderColor: p.line2, paddingRight: canStop ? 4 : 14 }]}>
        <Text style={[typeScale.caption, { color: p.ink, flexShrink: 1 }]} numberOfLines={1}>{app !== '' ? `${t('Computer use')} · ${app}` : t('Computer use')}</Text>
        {canStop ? (
          <Pressable accessibilityRole="button" accessibilityState={{ busy }} disabled={busy} onPress={stop} hitSlop={6} style={styles.computerStop}>
            <Text style={[typeScale.caption, { color: p.danger, fontWeight: '600' }]}>{busy ? t('Stopping…') : t('Stop')}</Text>
          </Pressable>
        ) : null}
      </View>
      {error !== '' ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 4 }}>
          <Text accessibilityRole="alert" style={[typeScale.caption, { color: p.danger, flexShrink: 1 }]}>{error}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel={t('Dismiss')} onPress={() => setError('')} hitSlop={8} style={{ minWidth: 32, minHeight: 32, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={[typeScale.caption, { color: p.ink3 }]}>✕</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  )
}

function Header({ title, bot, room, agent, bots = [], onMenu, onPill, onSide, onSignIn }: { title: string; bot?: Parameters<typeof Avatar>[0]['bot']; room?: Room; agent?: Agent; bots?: Bot[]; onMenu: () => void; onPill?: () => void; onSide?: () => void; onSignIn?: () => void }) {
  const { p } = useTheme()
  const { team, online, authError, error, call, computer } = useTeam()
  const pending = pendingCountOf(team) > 0
  const insets = useSafeAreaInsets()
  // Delay non-auth Reconnecting… so sub-second transparent reconnects do not flash or jump the page.
  const offlineWithTeam = team !== null && !online
  const immediateAuth = shouldShowReconnectImmediately({ hasTeam: team !== null, online, hasAuthError: Boolean(authError) })
  const [delayedOffline, setDelayedOffline] = useState(false)
  useEffect(() => {
    if (!offlineWithTeam || immediateAuth) {
      setDelayedOffline(false)
      return undefined
    }
    const timer = setTimeout(() => setDelayedOffline(true), RECONNECT_BANNER_DELAY_MS)
    return () => clearTimeout(timer)
  }, [offlineWithTeam, immediateAuth])
  const bannerMode = resolveHeaderBannerMode({
    hasTeam: team !== null,
    online,
    hasAuthError: Boolean(authError),
    delayedOffline,
  })
  return (
    <View style={{ backgroundColor: p.main, zIndex: 5 }}>
    <View style={{ flexDirection: 'row', alignItems: 'center', paddingTop: insets.top + 4, paddingBottom: 8, paddingHorizontal: 10 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={t('Open team list')} onPress={onMenu} hitSlop={8} style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}>
        <SidebarIcon size={20} color={p.ink2} />
        {pending ? <View style={{ position: 'absolute', top: 8, right: 8, width: 8, height: 8, borderRadius: 4, backgroundColor: p.accent }} /> : null}
      </Pressable>
      {/* A long group name ends in an ellipsis inside the pill instead of pushing past the side buttons. */}
      <View style={{ flex: 1, alignItems: 'center', minWidth: 0 }}>
        {title === '' ? null
          : bot === undefined && room === undefined && agent === undefined ? <Text style={[typeScale.headerTitle, { color: p.ink }]} numberOfLines={1}>{title}</Text>
            : onPill !== undefined ? <Pressable accessibilityRole="button" onPress={onPill} style={{ maxWidth: '100%' }}><Pill title={title} bot={bot} room={room} bots={bots} /></Pressable> : <Pill title={title} bot={bot} room={room} agent={agent} bots={bots} />}
      </View>
      {onSide !== undefined ? (
        <Pressable accessibilityRole="button" accessibilityLabel={t('Side chat')} onPress={onSide} hitSlop={8} style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}>
          <SideIcon size={20} color={p.ink2} />
        </Pressable>
      ) : <View style={{ width: 44 }} />}
    </View>
    {bot !== undefined ? <ComputerControl key={`${computer?.hostDeviceId ?? ''}:${bot.id}`} botId={bot.id} team={team} call={call} /> : null}
    {bannerMode === 'auth-inline' ? (
      <View style={styles.authBannerRow}>
        <View style={[styles.reconnectPill, { backgroundColor: p.card, borderColor: p.line2 }, shadow(1)]} accessibilityRole="alert">
          <Text style={[typeScale.caption, { color: p.danger, flexShrink: 1 }]} numberOfLines={2}>{error ?? t('Sign in with your DS Bot account to use this Relay Server.')}</Text>
          {onSignIn !== undefined ? (
            <Pressable accessibilityRole="button" onPress={onSignIn} hitSlop={8}>
              <Text style={[typeScale.caption, { color: p.accent, fontWeight: '600' }]}>{t('Sign in')}</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    ) : bannerMode === 'reconnecting-float' ? (
      <View pointerEvents="none" style={styles.reconnectFloat}>
        <View style={[styles.reconnectPill, { backgroundColor: p.card, borderColor: p.line2 }, shadow(1)]} accessibilityRole="alert">
          <ActivityIndicator size="small" color={p.ink3} />
          <Text style={[typeScale.caption, { color: p.ink3 }]}>{t('Reconnecting…')}</Text>
        </View>
      </View>
    ) : null}
    </View>
  )
}

function ChatScreenB({ route, navigation }: any) {
  const { team, error, authError, linked, call, computer } = useTeam()
  const { p, dark } = useTheme()
  const drawer = useDrawer()
  const params = route.params as ChatTarget | undefined
  // On launch the saved chat is read while the team state is still on its way.
  useEffect(() => { if (linked === true && team === null && params !== undefined) prefetchChat(call, computer?.hostDeviceId ?? '', params) }, [linked, team === null])
  useEffect(() => { if (params) void SecureStore.setItemAsync(LAST_KEY, JSON.stringify({ kind: params.kind, id: params.id })) }, [params?.kind, params?.id])
  const fallback = team?.bots?.find(b => b.id === team?.mainBotId) ?? team?.bots?.[0]
  const kind = params?.kind ?? 'bot'
  const id = params?.id ?? fallback?.id ?? ''
  const bot = kind === 'bot' ? team?.bots?.find(b => b.id === id) : undefined
  const room = kind === 'room' ? team?.rooms?.find(r => r.id === id) : undefined
  // A DSH Agent just added may not be in the team state yet; its chat read says
  // whether it exists.
  const agent: Agent | undefined = kind === 'agent' ? team?.agents?.find(a => a.id === id) ?? { id, name: 'DSH Agent', sessions: [] } : undefined
  // A saved chat that the team no longer has is dropped and falls back to the
  // first Main Bot instead of opening an empty screen.
  const missing = team !== null && params !== undefined && ((kind === 'bot' && bot === undefined) || (kind === 'room' && room === undefined))
  useEffect(() => {
    if (!missing) return
    void SecureStore.deleteItemAsync(LAST_KEY)
    if (fallback !== undefined) navigation.setParams({ kind: 'bot', id: fallback.id })
  }, [missing])
  const openAccount = () => navigation.navigate('Settings', { screen: 'Account', initial: false })
  const header = <Header title={bot?.name ?? (room && roomTitle(room)) ?? agent?.name ?? ''} bot={bot} room={room} agent={agent} bots={team?.bots ?? []} onMenu={() => drawer.open()} onPill={agent !== undefined ? undefined : () => { if (bot) navigation.navigate('BotDetails', { botId: bot.id }); else if (room) navigation.navigate('GroupDetails', { roomId: room.id }) }} onSide={bot !== undefined && bot.sessionId !== undefined ? () => navigation.navigate('Side', { bot, sessionId: bot.sessionId }) : undefined} onSignIn={openAccount} />
  if (team === null) return (
    <View style={{ flex: 1, backgroundColor: p.main }}>
      {header}
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 }}>
        {authError ? null : <ActivityIndicator color={p.accent} />}
        <Text style={[typeScale.caption, { color: authError ? p.danger : p.ink3, textAlign: 'center' }]}>{error ?? t('Connecting…')}</Text>
        {authError ? (
          <Pressable accessibilityRole="button" onPress={openAccount} hitSlop={8} style={{ minHeight: 40, borderRadius: 20, paddingHorizontal: 18, backgroundColor: p.accent, justifyContent: 'center' }}>
            <Text style={[typeScale.settingsRow, { color: p.accentInk, fontWeight: '600' }]}>{t('Sign in')}</Text>
          </Pressable>
        ) : null}
        <Pressable accessibilityRole="button" onPress={() => navigation.navigate('Settings', { screen: 'Computers', initial: false })} hitSlop={8} style={{ minHeight: 44, justifyContent: 'center' }}>
          <Text style={[typeScale.caption, { color: p.accent }]}>{t('Computers')}</Text>
        </Pressable>
      </View>
    </View>
  )
  const onMissing = () => { void SecureStore.deleteItemAsync(LAST_KEY); if (fallback !== undefined) navigation.setParams({ kind: 'bot', id: fallback.id }) }
  return <ChatView key={`${computer?.hostDeviceId ?? ''}:${kind}:${id}`} bot={bot} room={room} agent={agent} focus={params?.focus} focusToken={params} header={header} onMissing={onMissing} />
}

function NeedsSheet({ navigation }: any) {
  return (
    <Sheet>
      <SheetHeader title={t('Inbox')} right={{ label: t('Done'), onPress: () => navigation.goBack(), strong: true }} />
      <NeedsYou
        onOpen={target => openChat(navigation, target)}
        onOpenConnector={connectorId => {
          if (connectorCanConnectOnMobile(connectorId)) {
            navigation.navigate('Settings', { screen: 'Connectors', params: { focusId: connectorId }, initial: false })
          }
        }}
      />
    </Sheet>
  )
}

// Settings is a sheet with its own pages: they open inside it, and Done takes the
// whole sheet down to the chat underneath.
const SettingsStack = createNativeStackNavigator()
function SettingsHome({ navigation }: any) {
  return (
    <View style={{ flex: 1 }}>
      <SheetHeader title={t('Settings')} right={{ label: t('Done'), onPress: () => navigation.getParent()?.goBack(), strong: true }} />
      <Settings navigation={navigation} />
    </View>
  )
}
function SettingsSheet() {
  const { p } = useTheme()
  return (
    <Sheet>
      <SettingsStack.Navigator screenOptions={{ headerShown: false, contentStyle: { backgroundColor: p.main }, animation: Platform.OS === 'android' ? 'slide_from_right' : 'default' }}>
        <SettingsStack.Screen name="SettingsHome" component={SettingsHome} />
        <SettingsStack.Screen name="Account" component={Account} />
        <SettingsStack.Screen name="NotificationsSettings" component={NotificationsSettings} />
        <SettingsStack.Screen name="AppUpdate" component={AppUpdate} />
        <SettingsStack.Screen name="Computers" component={Computers} />
        <SettingsStack.Screen name="Secrets" component={Secrets} />
        <SettingsStack.Screen name="Providers" component={Providers} />
        <SettingsStack.Screen name="Connectors" component={Connectors} />
        <SettingsStack.Screen name="Capabilities" component={Capabilities} />
        <SettingsStack.Screen name="TeamUsage" component={TeamUsage} />
        <SettingsStack.Screen name="Location" component={Location} />
        <SettingsStack.Screen name="Updates" component={Updates} />
        <SettingsStack.Screen name="About" component={About} />
        <SettingsStack.Screen name="Folder" component={Folder} />
      </SettingsStack.Navigator>
    </Sheet>
  )
}

// A notice that lands while the app is open shows as a banner at the top when
// it belongs to another chat; while backgrounded on Android it posts a native
// system notification. Opening a chat clears any system notification for it.
function NoticeBanner() {
  const { p, dark } = useTheme()
  const { team, computer, hello, onFeed } = useTeam()
  const navigation = useNavigation<NavigationProp<ParamListBase>>()
  const insets = useSafeAreaInsets()
  const [notice, setNotice] = useState<BannerNotice | null>(null)
  const noticeSeq = useRef(0)
  const noticeTimers = useRef(new Set<ReturnType<typeof setTimeout>>())
  useEffect(() => () => {
    for (const timer of noticeTimers.current) clearTimeout(timer)
    noticeTimers.current.clear()
  }, [])
  const banners = useRef(true)
  const fallbackRef = useRef<string | undefined>(undefined)
  const hostIdRef = useRef<string>('')
  const hostNameRef = useRef<string | undefined>(undefined)
  const bootRef = useRef<string | undefined>(undefined)
  const fallbackId = (team?.bots?.find(b => b.id === team?.mainBotId) ?? team?.bots?.[0])?.id
  fallbackRef.current = fallbackId
  hostIdRef.current = computer?.hostDeviceId ?? ''
  hostNameRef.current = computer?.name
  bootRef.current = hello?.boot
  useEffect(() => {
    const read = () => void readPrefs().then(prefs => {
      const parsed = readNotifyPrefsFromRecord(prefs)
      banners.current = Platform.OS === 'android' ? parsed.enabled && parsed.banners : parsed.banners
    })
    read()
    return onPrefsChange(read)
  }, [])
  useEffect(() => {
    const clearActive = () => {
      if (AppState.currentState !== 'active') return
      const active = activeChatTarget(navigation.getState(), fallbackRef.current)
      void clearChatNotifications(hostIdRef.current, active)
    }
    clearActive()
    const offNav = navigation.addListener('state', clearActive)
    const offApp = AppState.addEventListener('change', next => { if (next === 'active') clearActive() })
    return () => { offNav(); offApp.remove() }
  }, [navigation, fallbackId, computer?.hostDeviceId])
  useEffect(() => {
    if (onFeed === undefined) return
    return onFeed((event, data) => {
      if (event !== 'notice' || !ALL_NOTICE_KINDS.has(String(data?.kind ?? ''))) return
      const entry = data as NoticeEntry
      const target = noticeTarget(entry)
      if (target === null) return
      const active = activeChatTarget(navigation.getState(), fallbackRef.current)
      if (AppState.currentState !== 'active') {
        const entryBoot = typeof (entry as { boot?: unknown }).boot === 'string' && (entry as { boot: string }).boot.length > 0
          ? (entry as { boot: string }).boot
          : bootRef.current
        void deliverSystemNotice(entry, {
          hostId: hostIdRef.current,
          hostName: hostNameRef.current,
          boot: entryBoot,
          activeChat: active,
          appActive: false,
          dedupe: true,
        })
        return
      }
      if (!banners.current) return
      // The chat on screen already shows its own messages and cards.
      if (active?.kind === target.kind && active.id === target.id) return
      const mine = ++noticeSeq.current
      const next = bannerNotice(entry, mine)
      if (next === null) return
      setNotice(next)
      const timer = setTimeout(() => {
        noticeTimers.current.delete(timer)
        setNotice(current => dismissNotice(current, mine))
      }, 8000)
      noticeTimers.current.add(timer)
    })
  }, [onFeed, navigation])
  if (notice === null) return null
  const sender = noticeSender(notice, team?.bots ?? [], team?.rooms ?? [])
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={noticeAccessibilityLabel(notice.copy)} onPress={() => { openChat(navigation, notice.target); setNotice(null) }}
      style={[styles.notice, { top: insets.top + 8, backgroundColor: p.card, borderColor: p.line2 }, shadow(2)]}>
      <Image source={require('../../assets/icon.png')} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.noticeIcon} />
      <View style={styles.noticeCopy}>
        <Text style={[typeScale.rowName, { color: p.ink }]} numberOfLines={1}>{notice.copy.title}</Text>
        {notice.copy.body !== '' ? <Text style={[typeScale.small, { color: p.ink2 }]} numberOfLines={2}>{notice.copy.body}</Text> : null}
      </View>
      <View style={styles.noticeSender} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        {sender.kind === 'bot' ? <Avatar bot={sender.bot} dark={dark} size={NOTICE_AVATAR} ring={p.card} badge={false} />
          : sender.kind === 'room' ? <RoomAvatar room={sender.room} bots={team?.bots ?? []} dark={dark} size={NOTICE_AVATAR} ring={p.card} /> : null}
      </View>
    </Pressable>
  )
}

function LiveActivityHost() {
  const { team } = useTeam()
  const navigation = useNavigation<NavigationProp<ParamListBase>>()
  const fallbackId = (team?.bots?.find(b => b.id === team?.mainBotId) ?? team?.bots?.[0])?.id
  const [activeChat, setActiveChat] = useState<ChatTarget | null>(() => activeChatTarget(navigation.getState(), fallbackId) ?? null)

  useEffect(() => {
    const sync = () => setActiveChat(activeChatTarget(navigation.getState(), fallbackId) ?? null)
    sync()
    return navigation.addListener('state', sync)
  }, [navigation, fallbackId])

  useLiveActivitySync(activeChat)
  return null
}

// The chat is the base. Details of a Bot or group push in from the side, with a
// back button and the back swipe; Settings, Needs you and the two Create forms slide
// up as sheets with Done or Cancel.
const PUSH = Platform.OS === 'android' ? 'slide_from_right' as const : 'default' as const
const RISE = Platform.OS === 'android' ? 'slide_from_bottom' as const : 'default' as const
function Inner({ initial }: { initial: ChatTarget | null }) {
  const { p } = useTheme()
  return (
    <View style={{ flex: 1 }}>
    <NoticeBanner />
    <LiveActivityHost />
    <Stack.Navigator initialRouteName="Chat" screenOptions={{ headerShown: false, animation: PUSH, contentStyle: { backgroundColor: p.main } }}>
      <Stack.Screen name="Chat" component={ChatScreenB} initialParams={initial ?? undefined} />
      <Stack.Screen name="BotDetails" component={BotDetails} />
      <Stack.Screen name="BotEdit" component={BotEdit} />
      <Stack.Screen name="GroupDetails" component={GroupDetails} />
      <Stack.Screen name="GroupSettings" component={GroupSettings} />
      <Stack.Screen name="Memory" component={Memory} />
      <Stack.Screen name="Schedules" component={Schedules} />
      <Stack.Screen name="Folder" component={Folder} />
      <Stack.Screen name="Usage" component={Usage} />
      <Stack.Screen name="BotBrowser">{({ route, navigation }: any) => <BotBrowser bot={route.params.bot} navigation={navigation} />}</Stack.Screen>
      <Stack.Screen name="Side">{({ route, navigation }: any) => <Side bot={route.params.bot} sessionId={route.params.sessionId} initialChatId={route.params.chatId} navigation={navigation} />}</Stack.Screen>
      <Stack.Group screenOptions={{ presentation: 'modal', animation: RISE }}>
        <Stack.Screen name="Settings" component={SettingsSheet} />
        <Stack.Screen name="Needs" component={NeedsSheet} />
        <Stack.Screen name="NewBot" component={NewBot} />
        <Stack.Screen name="NewGroup" component={NewGroup} />
      </Stack.Group>
    </Stack.Navigator>
    </View>
  )
}

export default function ShellB({ openLink, onOpenLinkHandled }: { openLink?: OpenChatLink | null; onOpenLinkHandled?: () => void } = {}) {
  const { p } = useTheme()
  const { computer } = useTeam()
  const width = Math.min(Dimensions.get('window').width * 0.85, 340)
  // Render the navigator only once the saved chat is known, so it can start on it.
  const [saved, setSaved] = useState<ChatTarget | null | undefined>(undefined)
  useEffect(() => {
    void SecureStore.getItemAsync(LAST_KEY).then(text => {
      try { setSaved(text === null ? null : JSON.parse(text) as ChatTarget) } catch { setSaved(null) }
    })
  }, [])
  // The left edge swipe is the iOS back gesture on pushed screens, so the
  // drawer only claims it while the root Chat is on top. The shell sits
  // outside the navigator, so it tracks the top route through the container's
  // own navigation object instead of useNavigationState.
  const navigation = useNavigation<NavigationProp<ParamListBase>>()
  const [top, setTop] = useState('Chat')
  useEffect(() => {
    const update = () => {
      const state = navigation.getState()
      setTop(state?.routes?.[state.index ?? 0]?.name ?? 'Chat')
    }
    update()
    return navigation.addListener('state', update)
  }, [navigation])
  const hostMatches = !openLink?.hostId || computer?.hostDeviceId === openLink.hostId
  useEffect(() => {
    if (saved === undefined || !openLink || !hostMatches) return
    if (openLink.kind === 'needs') {
      navigation.navigate('Needs')
    } else if (openLink.id) {
      openChat(navigation, { kind: openLink.kind, id: openLink.id })
    }
    onOpenLinkHandled?.()
  }, [saved, openLink, hostMatches, navigation, onOpenLinkHandled])
  if (saved === undefined) return <View style={{ flex: 1, backgroundColor: p.main }} />
  const initialTarget = openLink && hostMatches && (openLink.kind === 'bot' || openLink.kind === 'room') && openLink.id
    ? { kind: openLink.kind, id: openLink.id }
    : saved
  return (
    <Drawer width={width} content={<DrawerContent />} edgeEnabled={top === 'Chat'} backOpens={() => canBackOpenDrawer(navigation.getState())}>
      <ErrorBoundary>
        <Inner initial={initialTarget} />
      </ErrorBoundary>
    </Drawer>
  )
}

const styles = StyleSheet.create({
  foot: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingTop: 8 },
  drawerHead: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingBottom: 10 },
  round: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth },
  inboxBadge: { position: 'absolute', top: -5, right: -5, minWidth: 16, height: 16, paddingHorizontal: 3.5, borderRadius: 8, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
  inboxBadgeText: { fontSize: 9, lineHeight: 11, fontWeight: '700', fontVariant: ['tabular-nums'], textAlign: 'center' },
  authBannerRow: { paddingHorizontal: 16, paddingBottom: 8, alignItems: 'center' },
  reconnectFloat: { position: 'absolute', left: 16, right: 16, top: '100%', alignItems: 'center', paddingTop: 2 },
  reconnectPill: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 5, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth, maxWidth: '100%' },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 14, marginBottom: 8, borderRadius: 10, paddingHorizontal: 10, height: 36 },
  you: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 4, height: 44 },
  sheetScrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.25)', justifyContent: 'flex-end' },
  newSheet: { marginHorizontal: 12, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  newRow: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 56, paddingHorizontal: 14 },
  newIcon: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  notice: { position: 'absolute', left: 12, right: 12, zIndex: 10, flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 64, borderRadius: 20, borderWidth: StyleSheet.hairlineWidth, paddingVertical: 12, paddingLeft: 14, paddingRight: 14 },
  noticeIcon: { width: NOTICE_AVATAR, height: NOTICE_AVATAR, borderRadius: 10 },
  noticeCopy: { flex: 1, minWidth: 0 },
  noticeSender: { width: NOTICE_AVATAR, height: NOTICE_AVATAR },
  pill: { flexDirection: 'row', alignItems: 'center', height: 40, borderRadius: 20, paddingHorizontal: 14, borderWidth: 0.5, maxWidth: '100%', ...shadow(1) },
  computer: { alignItems: 'center', paddingBottom: 6, paddingHorizontal: 16 },
  computerStop: { minHeight: 32, justifyContent: 'center', paddingHorizontal: 10, marginLeft: 6 },
})
