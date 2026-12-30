import { createNativeStackNavigator } from '@react-navigation/native-stack'
import { useNavigation, type NavigationProp, type ParamListBase } from '@react-navigation/native'
import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, AppState, Image, Platform, Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native'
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
import { BottomSheet, SheetRow } from '../ui/bottom-sheet.tsx'
import { Button, ErrorNote } from '../ui/form.tsx'
import { isZh, t } from '../ui/i18n.ts'
import { roomTitle } from '../ui/phrases.ts'
import { IconButton, Press } from '../ui/press.tsx'
import { afterSheets } from '../ui/sheet-exit.ts'
import { radius, shadow, type as typeScale, typedRow, useTheme } from '../ui/tokens.ts'
import { Avatar, RoomAvatar } from '../ui/marks.tsx'
import { CloseIcon, FishLogo, GearIcon, InboxIcon, MenuIcon, PeopleIcon, PlusIcon, SearchIcon, SideIcon } from '../ui/icons.tsx'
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

// Drawer content = the desktop sidebar as a drawer: the product name with search, Inbox
// and New, the team list, and the connected computer as the way into Settings.
function DrawerContent() {
  const { p } = useTheme()
  const { team, call, refresh, hello, computer, online } = useTeam()
  const appUpdate = useAppUpdate()
  const insets = useSafeAreaInsets()
  const navigation = useNavigation<NavigationProp<ParamListBase>>()
  const drawer = useDrawer()
  const pending = pendingCountOf(team)
  const fallbackId = (team?.bots?.find(b => b.id === team?.mainBotId) ?? team?.bots?.[0])?.id
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState('')
  const [newOpen, setNewOpen] = useState(false)
  const create = (screen: 'NewBot' | 'NewGroup') => { setNewOpen(false); drawer.close(); afterSheets(() => navigation.navigate(screen)) }
  // A team holds at most one DSH Agent; the entry exists only while there is none.
  const canAddAgent = hello?.capabilities?.includes('agents') === true && (team?.agents ?? []).length === 0
  const [adding, setAdding] = useState(false)
  const addingNow = useRef(false)
  const [addError, setAddError] = useState<string | null>(null)
  const addAgent = async () => {
    if (addingNow.current) return
    addingNow.current = true
    setAdding(true)
    setAddError(null)
    try {
      const agent = await call('add-agent') as Agent
      setNewOpen(false)
      drawer.close()
      refresh?.()
      afterSheets(() => openChat(navigation, { kind: 'agent', id: agent.id }))
    } catch (failure) {
      setAddError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      addingNow.current = false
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
    // Found: the next look at the list starts whole again.
    setSearching(false)
    setQuery('')
    if (target.kind === 'needs') navigation.navigate('Needs')
    else if (target.kind === 'settings') navigation.navigate('Settings')
    else openChat(navigation, target)
  }
  const closeNew = () => { setNewOpen(false); setAddError(null) }
  const updateWaiting = Platform.OS === 'android' && (appUpdate.hasUpdate || appUpdate.phase === 'ready')
  return (
    <View style={{ flex: 1, backgroundColor: p.sidebar }}>
      <View style={[styles.drawerHead, { paddingTop: insets.top + 6 }]}>
        <Text accessibilityRole="header" style={[typeScale.pageTitle, { color: p.ink, fontWeight: '600', flex: 1 }]}>DS Bot</Text>
        <IconButton label={t('Search')} onPress={() => { setSearching(on => !on); setQuery('') }}><SearchIcon size={21} color={searching ? p.accent : p.ink} /></IconButton>
        <IconButton label={pending > 0 ? t('Inbox, {count} waiting for you', { count: pending }) : t('Inbox')} badge={pending > 0 ? formatInboxBadge(pending) : undefined} onPress={() => open({ kind: 'needs' })}>
          <InboxIcon size={21} color={p.ink} />
        </IconButton>
        <IconButton label={t('New')} onPress={() => { setAddError(null); setNewOpen(true) }}><PlusIcon size={21} color={p.ink} /></IconButton>
      </View>
      {searching ? (
        <View style={[styles.search, { backgroundColor: p.hover }]}>
          <SearchIcon size={17} color={p.ink3} />
          <TextInput value={query} onChangeText={setQuery} placeholder={t('Search the team')} placeholderTextColor={p.ink3} selectionColor={p.accent} cursorColor={p.accent} autoFocus
            style={[typedRow, styles.searchInput, { color: p.ink }]} autoCapitalize="none" autoCorrect={false} />
          {query !== '' ? <IconButton label={t('Clear')} onPress={() => setQuery('')}><CloseIcon size={16} color={p.ink3} /></IconButton> : null}
        </View>
      ) : null}
      <View style={{ flex: 1 }}>
        <TeamList onOpen={open} query={searching ? query : ''} current={current} />
      </View>
      <BottomSheet visible={newOpen} locked={adding} onClose={closeNew}>
        <SheetRow icon={<PlusIcon size={22} color={p.ink} />} label={t('Create new Bot')} disabled={adding} onPress={() => create('NewBot')} />
        <SheetRow icon={<PeopleIcon size={22} color={p.ink} />} label={t('Create group chat')} disabled={adding} onPress={() => create('NewGroup')} />
        {canAddAgent ? <SheetRow icon={<FishLogo size={22} />} label={t('Add DSH Agent')} disabled={adding} end={adding ? <ActivityIndicator size="small" color={p.ink3} /> : undefined} onPress={() => void addAgent()} /> : null}
        <ErrorNote text={addError} />
      </BottomSheet>
      <View style={{ paddingBottom: insets.bottom, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: p.line }}>
        <Press accessibilityLabel={t('Settings')} onPress={() => open({ kind: 'settings' })} style={styles.foot}>
          <View style={[styles.online, { backgroundColor: online ? p.green : p.ink3 }]} />
          <Text style={[typeScale.rowPreview, { color: p.ink2, flex: 1 }]} numberOfLines={1}>{computer?.name ?? ''}</Text>
          <View>
            <GearIcon size={21} color={p.ink2} />
            {updateWaiting ? <View style={[styles.updateDot, { backgroundColor: p.accent, borderColor: p.sidebar }]} /> : null}
          </View>
        </Press>
      </View>
    </View>
  )
}

// Who the chat is with: the mark, the name, and under it what a Bot is for or who sits
// in the group. The whole of it opens the details.
function ChatTitle({ title, bot, room, agent, bots }: { title: string; bot?: Parameters<typeof Avatar>[0]['bot']; room?: Room; agent?: Agent; bots: Bot[] }) {
  const { p, dark } = useTheme()
  const { team } = useTeam()
  const names = room === undefined ? '' : (room.members ?? []).map(id => bots.find(b => b.id === id)?.name).filter(Boolean).join(isZh() ? '、' : ', ')
  const under = bot?.role ?? names
  return (
    <View style={styles.title}>
      {bot ? <Avatar bot={bot} dark={dark} size={34} ring={p.main} state={botMarkState(team, bot)} badge={false} live /> : room ? <RoomAvatar room={room} bots={bots} dark={dark} size={34} ring={p.main} /> : agent ? <FishLogo size={26} /> : null}
      <View style={{ flexShrink: 1, minWidth: 0 }}>
        <Text style={[typeScale.settingsRow, { color: p.ink, fontWeight: '600' }]} numberOfLines={1}>{title}</Text>
        {under ? <Text style={[typeScale.caption, { color: p.ink3 }]} numberOfLines={1}>{under}</Text> : null}
      </View>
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
      <View style={[styles.computerPill, { backgroundColor: p.card, borderColor: p.line2, paddingRight: canStop ? 4 : 14 }]}>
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
            <CloseIcon size={14} color={p.ink3} />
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
    <View style={{ backgroundColor: p.main, zIndex: 5, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: p.line }}>
    <View style={[styles.header, { paddingTop: insets.top + 4 }]}>
      <IconButton label={t('Open team list')} dot={pending} onPress={onMenu}><MenuIcon size={22} color={p.ink} /></IconButton>
      <View style={styles.headerTitle}>
        {title === '' ? null
          : bot === undefined && room === undefined && agent === undefined ? <Text style={[typeScale.headerTitle, { color: p.ink }]} numberOfLines={1}>{title}</Text>
            : onPill !== undefined ? <Press clip={styles.titleShape} onPress={onPill}><ChatTitle title={title} bot={bot} room={room} bots={bots} /></Press> : <ChatTitle title={title} bot={bot} room={room} agent={agent} bots={bots} />}
      </View>
      {onSide !== undefined ? <IconButton label={t('Side chat')} onPress={onSide}><SideIcon size={22} color={p.ink} /></IconButton> : null}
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
  // A saved chat that the team no longer has is dropped and falls back to the
  // first Main Bot instead of opening an empty screen.
  const missing = team !== null && params !== undefined
    && ((params.kind === 'bot' && !team.bots?.some(b => b.id === params.id)) || (params.kind === 'room' && !team.rooms?.some(r => r.id === params.id)))
  const target = missing ? undefined : params
  const kind = target?.kind ?? 'bot'
  const id = target?.id ?? fallback?.id ?? ''
  const bot = kind === 'bot' ? team?.bots?.find(b => b.id === id) : undefined
  const room = kind === 'room' ? team?.rooms?.find(r => r.id === id) : undefined
  // A DSH Agent just added may not be in the team state yet; its chat read says
  // whether it exists.
  const agent: Agent | undefined = kind === 'agent' ? team?.agents?.find(a => a.id === id) ?? { id, name: 'DSH Agent', sessions: [] } : undefined
  useEffect(() => {
    if (!missing) return
    void SecureStore.deleteItemAsync(LAST_KEY)
    if (fallback === undefined) return
    // On the first render the navigator is still settling its own state, and would undo this.
    const late = setTimeout(() => navigation.setParams({ kind: 'bot', id: fallback.id }))
    return () => clearTimeout(late)
  }, [missing])
  const openAccount = () => navigation.navigate('Settings', { screen: 'Account', initial: false })
  const header = <Header title={bot?.name ?? (room && roomTitle(room)) ?? agent?.name ?? ''} bot={bot} room={room} agent={agent} bots={team?.bots ?? []} onMenu={() => drawer.open()} onPill={agent !== undefined ? undefined : () => { if (bot) navigation.navigate('BotDetails', { botId: bot.id }); else if (room) navigation.navigate('GroupDetails', { roomId: room.id }) }} onSide={bot !== undefined && bot.sessionId !== undefined ? () => navigation.navigate('Side', { bot, sessionId: bot.sessionId }) : undefined} onSignIn={openAccount} />
  if (team === null) return (
    <View style={{ flex: 1, backgroundColor: p.main }}>
      {header}
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 }}>
        {authError ? null : <ActivityIndicator color={p.accent} />}
        <Text style={[typeScale.caption, { color: authError ? p.danger : p.ink3, textAlign: 'center' }]}>{error ?? t('Connecting…')}</Text>
        {authError ? <Button variant="primary" label={t('Sign in')} onPress={openAccount} /> : null}
        <Button label={t('Computers')} onPress={() => navigation.navigate('Settings', { screen: 'Computers', initial: false })} />
      </View>
    </View>
  )
  const onMissing = () => { void SecureStore.deleteItemAsync(LAST_KEY); if (fallback !== undefined) navigation.setParams({ kind: 'bot', id: fallback.id }) }
  return <ChatView key={`${computer?.hostDeviceId ?? ''}:${kind}:${id}`} bot={bot} room={room} agent={agent} focus={target?.focus} focusToken={params} header={header} onMissing={onMissing} />
}

function NeedsSheet({ navigation }: any) {
  return (
    <Sheet>
      <SheetHeader title={t('Inbox')} onClose={() => navigation.goBack()} />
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

// Settings is a sheet with its own pages: they open inside it, and Close takes the
// whole sheet down to the chat underneath.
const SettingsStack = createNativeStackNavigator()
function SettingsHome({ navigation }: any) {
  return (
    <View style={{ flex: 1 }}>
      <SheetHeader title={t('Settings')} onClose={() => navigation.getParent()?.goBack()} />
      <Settings navigation={navigation} />
    </View>
  )
}
function SettingsSheet() {
  const { p, dark } = useTheme()
  return (
    <Sheet>
      <SettingsStack.Navigator screenOptions={{ headerShown: false, contentStyle: { backgroundColor: dark ? p.main : p.sidebar }, animation: Platform.OS === 'android' ? 'slide_from_right' : 'default' }}>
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
// up as sheets with a close button.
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
  const width = Math.min(useWindowDimensions().width * 0.86, 360)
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
  drawerHead: { flexDirection: 'row', alignItems: 'center', paddingLeft: 20, paddingRight: 8, paddingBottom: 6 },
  search: { flexDirection: 'row', alignItems: 'center', gap: 10, marginHorizontal: 12, marginBottom: 8, borderRadius: radius.card, paddingLeft: 14, minHeight: 44 },
  searchInput: { flex: 1, paddingVertical: 0 },
  foot: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 56, paddingLeft: 20, paddingRight: 20 },
  online: { width: 8, height: 8, borderRadius: 4 },
  updateDot: { position: 'absolute', top: -2, right: -3, width: 10, height: 10, borderRadius: 5, borderWidth: 1.5 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 2, paddingBottom: 6, paddingHorizontal: 6 },
  headerTitle: { flex: 1, minWidth: 0, alignItems: 'flex-start' },
  titleShape: { borderRadius: 14, maxWidth: '100%' },
  title: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 46, paddingLeft: 6, paddingRight: 12, paddingVertical: 3 },
  authBannerRow: { paddingHorizontal: 16, paddingBottom: 8, alignItems: 'center' },
  reconnectFloat: { position: 'absolute', left: 16, right: 16, top: '100%', alignItems: 'center', paddingTop: 8 },
  reconnectPill: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth, maxWidth: '100%' },
  notice: { position: 'absolute', left: 12, right: 12, zIndex: 10, flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 64, borderRadius: 20, borderWidth: StyleSheet.hairlineWidth, paddingVertical: 12, paddingLeft: 14, paddingRight: 14 },
  noticeIcon: { width: NOTICE_AVATAR, height: NOTICE_AVATAR, borderRadius: 10 },
  noticeCopy: { flex: 1, minWidth: 0 },
  noticeSender: { width: NOTICE_AVATAR, height: NOTICE_AVATAR },
  computer: { alignItems: 'center', paddingBottom: 6, paddingHorizontal: 16 },
  computerPill: { flexDirection: 'row', alignItems: 'center', minHeight: 40, borderRadius: 20, paddingLeft: 14, borderWidth: StyleSheet.hairlineWidth, maxWidth: '100%' },
  computerStop: { minHeight: 32, justifyContent: 'center', paddingHorizontal: 10, marginLeft: 6 },
})
