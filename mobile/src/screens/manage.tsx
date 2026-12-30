// Bot and group management screens, mirroring the desktop details drawer and
// settings forms: Bot details, Edit Bot, Create Bot, group settings, and the
// "new" sheet. Every write goes through the same endpoints the desktop calls.
import { useCallback, useContext, useEffect, useRef, useState, type ComponentRef } from 'react'
import { Alert, Image, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { confirmDanger, Sheet, SheetHeader } from '../nav/sheet.tsx'
import { openChat } from '../nav/open-chat.ts'
import * as Crypto from 'expo-crypto'
import { listComputers, removeComputer, type StoredComputer } from '../store.ts'
import { ComputersCtx } from '../nav/computers.ts'
import * as ImagePicker from 'expo-image-picker'
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator'
import { useTeam } from '../team/context.tsx'
import { memorySummaryText } from '../team/memory.ts'
import { avatarPhoto } from '../team/avatar-photo.ts'
import { botMarkState, isTopBlockInView } from '../team/mark-state.ts'
import { MarksShown } from '../ui/avatar/LiveMark.tsx'
import { messageClock, t, timeLabel, weekdayShort } from '../ui/i18n.ts'
import { roomTitle } from '../ui/phrases.ts'
import { BottomSheet } from '../ui/bottom-sheet.tsx'
import { Button, ChoiceRow, ErrorNote, Field, InputRow, Page, PageScroll, PAGE_INSET, RadioRow, Row, Section, Segmented, SwitchRow } from '../ui/form.tsx'
import { CheckIcon, ChevronRightIcon, CloseIcon, FolderIcon, GearIcon, PauseIcon, PlayIcon, TrashIcon } from '../ui/icons.tsx'
import { IconButton, Press } from '../ui/press.tsx'
import { TopBar } from '../ui/top-bar.tsx'
import { lookOf, PICKER_SHAPES, SHAPES as CHARACTERS } from '../../../ds-bot/src/shared/characters.js'
import { Avatar, COLOR_PAINT, RoomAvatar } from '../ui/marks.tsx'
import { inkColor, radius, type as typeScale, typedRow, useTheme } from '../ui/tokens.ts'
import type { Bot, Room, TeamState } from '../connection.ts'
import { capabilityStatusText } from '../team/capabilities.ts'
import { canCallEndpoint } from '../../../ds-bot/src/shared/browser-endpoints.js'
import { ModelMenu, ModelPicker } from './model-menu.tsx'
import { startChainedPoll, type ChainedPoller } from './chat/polling.ts'
import { useForegroundActive } from './use-foreground-active.ts'
import { isLocalRoute } from '../team/model-picker.ts'

export const SHAPES = PICKER_SHAPES
export const COLORS = ['black', 'brown', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'gray', 'aurora']

export const pickPhoto = async (): Promise<string | null> => {
  const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsEditing: true, aspect: [1, 1], quality: 0.8 })
  const asset = result.canceled ? null : result.assets?.[0]
  if (!asset) return null
  return avatarPhoto(asset, (uri, actions) => manipulateAsync(uri, actions, { compress: 0.8, format: SaveFormat.JPEG, base64: true }))
}

const botOf = (team: TeamState | null, id: string) => team?.bots?.find(b => b.id === id)
export const roomOf = (team: TeamState | null, id: string) => team?.rooms?.find(r => r.id === id)
const mainsOf = (team: TeamState | null) => new Set(team?.mainBotIds ?? (team?.mainBotId ? [team.mainBotId] : []))
const isMain = (team: TeamState | null, id: string) => mainsOf(team).has(id)

// The last segment of a host path, Windows or POSIX; a root keeps its own spelling.
const folderName = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path

function useWrite(navigation: any) {
  const { call } = useTeam()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const inflight = useRef(false)
  const here = useRef(true)
  useEffect(() => { here.current = true; return () => { here.current = false } }, [])
  // Answers whether it landed. A page that is gone has nowhere to say why it did not, and
  // nothing left to close: what `done` would leave is by then another page.
  const run = async (name: string, body: Record<string, unknown>, done?: (value: unknown) => void): Promise<boolean> => {
    try { const value = await call(name, body); setError(null); if (here.current) done?.(value); return true }
    catch (failure) {
      const code = (failure as { code?: string })?.code
      if (code === 'unlock/canceled') return false
      const reason = t((failure as Error)?.message ?? String(failure))
      if (here.current) setError(reason)
      else if (Platform.OS === 'web') window.alert(`${t('Not saved')}\n\n${reason}`)
      else Alert.alert(t('Not saved'), reason)
      return false
    }
  }
  // For a write that leaves the screen when it lands: a second tap while the first is
  // in flight would write twice and go back twice. A failure frees it to be tried again.
  const once: typeof run = async (...args) => {
    if (inflight.current) return false
    inflight.current = true
    setBusy(true)
    try { return await run(...args) } finally { inflight.current = false; setBusy(false) }
  }
  const clear = () => setError(null)
  return { run, once, error, clear, busy }
}

// Like the desktop, a Bot or group the user just made (or duplicated) opens
// its chat, once the team lists it.
function useOpenWhenListed(navigation: any) {
  const { team } = useTeam()
  const [target, setTarget] = useState<{ kind: 'bot' | 'room'; id: string } | null>(null)
  useEffect(() => {
    if (target === null) return
    const listed = target.kind === 'bot' ? botOf(team, target.id) !== undefined : (team?.rooms ?? []).some(room => room.id === target.id)
    if (!listed) return
    setTarget(null)
    openChat(navigation, target)
  }, [target, team])
  // Still waiting for it, a second tap would make another.
  return [setTarget, target !== null] as const
}

// ------------------------------------------------------------ Bot details

export function BotDetails({ route, navigation }: any) {
  const { p, dark } = useTheme()
  const { team, refresh } = useTeam()
  const { run, once, error, busy } = useWrite(navigation)
  const shown = useContext(MarksShown)
  const avatarBottom = useRef(0)
  const scrollY = useRef(0)
  const [avatarInView, setAvatarInView] = useState(true)
  // A Full access confirm can stay open while the host turns read-only.
  const readOnlyNow = useRef(false)
  readOnlyNow.current = Boolean(team?.readOnly)
  const syncAvatarInView = () => setAvatarInView(isTopBlockInView(scrollY.current, avatarBottom.current))
  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollY.current = event.nativeEvent.contentOffset.y
    syncAvatarInView()
  }
  const bot = botOf(team, route.params?.botId ?? '')
  useEffect(() => {
    scrollY.current = 0
    setAvatarInView(true)
  }, [bot?.id])
  if (bot === undefined) return <Page><TopBar title="" onBack={() => navigation.goBack()} /></Page>
  const permissions = team?.permissions
  // The desktop's details pane (details-drawer.js): who it is, then model,
  // permission, folder, instructions, memory, usage and scheduled tasks. Its gear
  // opens the Bot settings.
  return (
    <Page>
      <TopBar title="" onBack={() => navigation.goBack()} end={
        <IconButton label={t('Edit Bot')} onPress={() => navigation.navigate('BotEdit', { botId: bot.id })}><GearIcon size={22} color={p.ink} /></IconButton>
      } />
      <PageScroll key={bot.id} onScroll={onScroll} scrollEventThrottle={100}>
        <View style={{ alignItems: 'center' }} onLayout={event => { avatarBottom.current = event.nativeEvent.layout.y + event.nativeEvent.layout.height; syncAvatarInView() }}>
          <MarksShown.Provider value={shown && avatarInView}>
            <Avatar bot={bot} dark={dark} size={80} ring={dark ? p.main : p.sidebar} state={botMarkState(team, bot)} badge={false} live pokeable />
          </MarksShown.Provider>
        </View>
        <Identity name={bot.name} under={bot.role} />
        <ErrorNote text={error} />
        <Section>
          <Paragraph text={bot.instructions} empty={t('Add instructions in Bot settings')} onPress={() => navigation.navigate('BotEdit', { botId: bot.id })} />
        </Section>
        <Section label={t('Model')}>
          <ModelMenu bot={bot} inlineEffort onManage={() => navigation.navigate('Settings', { screen: 'Providers', initial: false })} />
        </Section>
        <Section label={t('Work')}>
          {permissions?.options && permissions.options.length > 0 ? (
            <PermissionRow options={permissions.options} saved={bot.permission ?? permissions.defaultPreset} disabled={Boolean(team?.readOnly)}
              onPick={permission => { if (!readOnlyNow.current) pickPreset(permission, () => { if (!readOnlyNow.current) void run('update-bot', { id: bot.id, permission }) }) }} />
          ) : null}
          <Row label={t('Working folder')} value={bot.workDir ? folderName(bot.workDir) : t('Team workspace')} onPress={() => navigation.navigate('Folder', { current: bot.workDir, onPick: 'bot', botId: bot.id })} />
          <Row label={t('Browser')} onPress={() => navigation.navigate('BotBrowser', { bot })} />
          <ScheduleRow bot={bot} onOpen={() => navigation.navigate('Schedules', { botId: bot.id, name: bot.name, sessionId: bot.sessionId })} />
        </Section>
        <Duty bot={bot} disabled={busy || Boolean(team?.readOnly)} run={run} onEdit={() => navigation.navigate('BotEdit', { botId: bot.id })} />
        <Section label={t('Records')}>
          {team?.memory === false ? null : <MemoryRow bot={bot} onOpen={() => navigation.navigate('Memory', { id: bot.id, name: bot.name, group: false })} />}
          <UsageRow bot={bot} onOpen={() => navigation.navigate('Usage', { botId: bot.id, name: bot.name, sessionId: bot.sessionId })} />
        </Section>
        {canCallEndpoint('new-part', Platform.OS) ? (
          <Section>
            <Row action label={t('Start a new part')} disabled={busy}
              onPress={() => void once('new-part', { botId: bot.id, ...(bot.sessionId ? { sessionId: bot.sessionId } : {}), manual: true, clean: true }, () => navigation.goBack()).then(landed => { if (landed) refresh?.() })} />
          </Section>
        ) : null}
      </PageScroll>
    </Page>
  )
}

// Who a details page is about, under its mark.
function Identity({ name, under }: { name: string; under?: string }) {
  const { p } = useTheme()
  return (
    <View style={styles.identity}>
      <Text accessibilityRole="header" style={[typeScale.pageTitle, { color: p.ink, fontWeight: '600', textAlign: 'center' }]}>{name}</Text>
      {under ? <Text style={[typeScale.rowPreview, { color: p.ink3, textAlign: 'center', marginTop: 2 }]}>{under}</Text> : null}
    </View>
  )
}

// What a Bot is told, or a group is reminded of: the first lines, and the way to edit them.
function Paragraph({ text, empty, disabled, onPress }: { text?: string; empty: string; disabled?: boolean; onPress: () => void }) {
  const { p } = useTheme()
  return (
    <Press accessibilityRole="button" disabled={disabled} onPress={onPress} style={styles.paragraph}>
      <Text style={[typeScale.rowPreview, { color: text ? p.ink : p.ink3 }]} numberOfLines={5}>{text || empty}</Text>
    </Press>
  )
}

const PRESET_LABELS: Record<string, string> = { 'read-only': 'Read only', 'workspace-write': 'Workspace', 'danger-full-access': 'Full access', review: 'Review for me' }

const presetLabel = (value: string, options?: { value: string; name: string }[]) =>
  Object.hasOwn(PRESET_LABELS, value) ? t(PRESET_LABELS[value]) : options?.find(option => option.value === value)?.name ?? value

// The computer reads `null` and `''` as "clear" and the state omits the key, so
// only a non-empty string means the group sets one preset for every member.
const hasRoomPermission = (room: Room) => Boolean(room.permission)

// Full access asks once more before it is written (roles-and-permissions).
// Turning off a shared group override also always confirms unconditionally, because
// it restores each member's own permissions on the host (which may include Full access
// regardless of what optimistic or pre-reconnect state the phone currently shows).
function pickPreset(permission: string | null, write: () => void) {
  if (permission === 'danger-full-access') {
    confirmDanger(t('Use Full access?'), t('Full access'), write, t('Edit files and run commands without asking.'))
    return
  }
  if (permission === null) {
    confirmDanger(t('Turn off shared permissions?'), t('Turn off'), write, t('Members with Full access can edit files and run commands without asking.'))
    return
  }
  write()
}

const presetChoices = (options: { value: string; name: string }[]) =>
  options.map(option => ({ id: option.value, label: presetLabel(option.value, options), danger: option.value === 'danger-full-access' }))

// The presets DeepSeek Harness offers (permission-picker.js): the one that holds, and a sheet with the rest.
function PermissionRow({ options, saved, disabled, onPick }: { options: { value: string; name: string }[]; saved?: string; disabled?: boolean; onPick: (value: string) => void }) {
  const { p } = useTheme()
  return <ChoiceRow label={t('Permissions')} value={saved} valueColor={saved === 'danger-full-access' ? p.danger : undefined} options={presetChoices(options)} disabled={disabled} onPick={onPick} />
}

// memory-panel.js MemoryRow: how much the Bot keeps, and the way in.
function MemoryRow({ bot, onOpen }: { bot: Bot; onOpen: () => void }) {
  const { call, team } = useTeam()
  const [count, setCount] = useState<number | null>(null)
  useEffect(() => {
    let live = true
    call('memory-view', { botId: bot.id }).then(view => { if (live) setCount((view as { entries?: unknown[] })?.entries?.length ?? 0) }).catch(() => {})
    return () => { live = false }
  }, [bot.id, team?.revision])
  const label = count === null ? '' : count === 0 ? t('Nothing saved yet') : count === 1 ? t('1 entry') : t('{count} entries', { count })
  return <Row label={t('Memory')} value={label} accessibilityLabel={t("Manage {name}'s memory", { name: bot.name })} onPress={onOpen} />
}

const formatTokens = (count: number) => (count >= 1e6 ? `${(count / 1e6).toFixed(1)}M` : count >= 1e3 ? `${(count / 1e3).toFixed(1)}K` : String(count))

// bot-figures.js usageOf: every prompt-side bucket plus output, and the cache hit share.
function UsageRow({ bot, onOpen }: { bot: Bot; onOpen: () => void }) {
  const { call, team } = useTeam()
  const [text, setText] = useState('')
  useEffect(() => {
    let live = true
    call('run-stats', { botId: bot.id }).then(value => {
      const usage = (value as { tokenUsage?: { uncachedInputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; outputTokens?: number } } | null)?.tokenUsage
      if (!live || !usage) return
      const input = (usage.uncachedInputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
      const output = usage.outputTokens ?? 0
      setText(input + output === 0 ? '' : t('{tokens} tok · Cache hit {hit}%', { tokens: formatTokens(input + output), hit: input > 0 ? Math.round((usage.cacheReadTokens ?? 0) / input * 100) : 0 }))
    }).catch(() => {})
    return () => { live = false }
  }, [bot.id, team?.revision])
  return <Row label={t('Usage')} value={text} onPress={onOpen} />
}

// schedules.js ScheduleSummary: the Bot's active tasks, or the way to add one.
function ScheduleRow({ bot, onOpen }: { bot: Bot; onOpen: () => void }) {
  const { call, team } = useTeam()
  const [view, setView] = useState<{ available?: boolean; tasks?: { id: string; botId?: string; status?: string; title?: string }[] } | null>(null)
  useEffect(() => {
    let live = true
    call('schedules').then(value => { if (live) setView(value as typeof view) }).catch(() => {})
    return () => { live = false }
  }, [team?.revision])
  const tasks = view?.available ? (view.tasks ?? []).filter(task => task.botId === bot.id && task.status === 'active') : []
  return <Row label={t('Scheduled tasks')} value={tasks.length > 0 ? String(tasks.length) : undefined} onPress={onOpen}
    hint={view?.available === false ? t('Switch on Automation tasks on the Plugins page in Settings.') : tasks.slice(0, 3).map(task => task.title).filter(Boolean).join(' · ')} />
}

// The desktop's DutyRow (details-drawer.js): what the Bot takes care of by itself, when it
// looks next and what today came to, and the return it set.
function Duty({ bot, disabled, run, onEdit }: { bot: Bot; disabled: boolean; run: (endpoint: string, body: Record<string, unknown>) => Promise<boolean>; onEdit: () => void }) {
  const { p } = useTheme()
  const { duty, nextLook: look, comeBack: back, ownToday: today } = bot
  const on = duty?.on === true
  const save = (patch: Record<string, unknown>) => void run('update-bot', { id: bot.id, duty: patch })
  return (
    <Section>
      <SwitchRow label={t('Finds its own work')} on={on} disabled={disabled} onChange={next => save({ on: next })} />
      {on ? <Paragraph text={duty?.text} empty={t('What should it take care of? Leave this empty and it asks you.')} disabled={disabled} onPress={onEdit} /> : null}
      {today !== undefined ? <Row label={t('{count} done today', { count: today.done })} value={t('{tokens} tokens', { tokens: formatTokens(today.tokens) })} /> : null}
      {look?.held ? <Row label={t('You stopped it')} end={disabled ? undefined : <Button label={t('Continue')} onPress={() => save({ on: true })} />} /> : null}
      {look?.at !== undefined && look.at > Date.now() ? <Row label={look.for ?? t('Looks again')} value={messageClock(look.at)} /> : null}
      {back ? <Row label={back.for} value={messageClock(back.at)} end={disabled ? undefined : (
        <IconButton label={t('Cancel')} onPress={() => void run('come-back-cancel', { botId: bot.id, at: back.at })} style={styles.rowClose}><CloseIcon size={16} color={p.ink3} /></IconButton>
      )} /> : null}
    </Section>
  )
}

// The desktop's BotCapabilitiesCard: packs first, then by name; a switch per
// library item, with its status for this Bot while attached.
function BotCapabilities({ bot, team, run }: { bot: Bot; team: TeamState | null; run: (endpoint: string, body: Record<string, unknown>) => Promise<boolean> }) {
  const library = (team as { capabilities?: { name: string; kind?: string }[] } | null)?.capabilities ?? []
  if (library.length === 0) return null
  const items = [...library].sort((a, b) => Number(b.kind === 'pack') - Number(a.kind === 'pack') || a.name.localeCompare(b.name))
  const attached = new Set(bot.capabilities ?? [])
  const statuses = (team as { capabilityStatuses?: Record<string, Record<string, { state?: string; error?: string }>> } | null)?.capabilityStatuses?.[bot.id] ?? {}
  return (
    <Section label={t('Capabilities')}>
      {items.map(item => (
        <SwitchRow key={item.name} label={item.name} hint={attached.has(item.name) ? capabilityStatusText(statuses[item.name]) : undefined}
          on={attached.has(item.name)} disabled={Boolean(team?.readOnly)} onChange={next => void run('bot-capability', { botId: bot.id, name: item.name, attached: next })} />
      ))}
    </Section>
  )
}

// ------------------------------------------------------------ Edit Bot

export function BotEdit({ route, navigation }: any) {
  const { p, dark } = useTheme()
  const { team } = useTeam()
  const { run, once, error, busy } = useWrite(navigation)
  const [photoError, setPhotoError] = useState('')
  const [open, opening] = useOpenWhenListed(navigation)
  // What is still being typed goes with the Bot, not after it.
  const deleting = useRef(false)
  // A text sent alone switches the duty on; one still being typed when it is switched off must not.
  const dutyOn = useRef(false)
  const bot = botOf(team, route.params?.botId ?? '')
  // Deleted elsewhere, or the phone turned to another computer: the fields leave with it
  // and have nothing left to save to.
  const gone = useRef(false)
  gone.current = bot === undefined
  const readOnly = Boolean(team?.readOnly)
  const readOnlyNow = useRef(readOnly)
  readOnlyNow.current = readOnly
  if (bot === undefined) return <Page><TopBar title="" onBack={() => navigation.goBack()} /></Page>
  // The switch shows its new state at once (optimistic.ts), so this follows it with no wait for the computer.
  dutyOn.current = bot.duty?.on === true
  const save = async (patch: Record<string, unknown>) => !readOnlyNow.current && !deleting.current && !gone.current && await run('update-bot', { id: bot.id, ...patch })
  const remove = () => {
    if (readOnlyNow.current || deleting.current || gone.current) return
    deleting.current = true
    void once('delete-bot', { id: bot.id }, () => openChat(navigation)).then(done => { deleting.current = done })
  }
  const upload = async () => {
    setPhotoError('')
    try {
      const image = await pickPhoto()
      if (image !== null) save({ avatar: { ...bot.avatar, image } })
    } catch (err) { setPhotoError(err instanceof Error ? err.message : String(err)) }
  }
  const look = lookOf(bot)
  const shape = look.shape
  const color = look.color
  const main = isMain(team, bot.id)
  return (
    <Page>
      <TopBar title={t('Edit Bot')} onBack={() => navigation.goBack()} />
      <PageScroll key={bot.id}>
        <View style={{ alignItems: 'center', paddingTop: 4 }}>
          <Avatar bot={bot} dark={dark} size={72} ring={dark ? p.main : p.sidebar} live />
        </View>
        <ErrorNote text={error || photoError} />
        <Section label={t('Profile')}>
          <Field label={t('Name')} value={bot.name} placeholder="Bob" required disabled={readOnly} onSave={name => save({ name })} />
          <Field label={t('Label')} value={bot.role} placeholder={t('Research, admin…')} disabled={readOnly} onSave={role => save({ role })} />
          <Field label={t('What this Bot does')} value={bot.instructions} multiline placeholder={t('What this Bot is for…')} disabled={readOnly} onSave={instructions => save({ instructions })} />
        </Section>
        <Section label={t('Model')}>
          <ModelMenu bot={bot} onManage={() => navigation.navigate('Settings', { screen: 'Providers', initial: false })} />
        </Section>
        <Section label={t('Character shape')}>
          <PickGrid columns={5} ids={SHAPES} name={shapeName} picked={shape} disabled={readOnly} onPick={id => save({ avatar: { ...bot.avatar, shape: id } })}
            draw={(id, size) => <Avatar bot={{ ...bot, avatar: { ...bot.avatar, shape: id }, color } as Bot} dark={dark} size={size * 0.72} ring={p.card} />} />
        </Section>
        <Section label={t('Character color')}>
          <PickGrid columns={6} ids={COLORS} name={colorName} picked={color} disabled={readOnly} onPick={id => save({ color: id })}
            draw={(id, size) => <View style={{ width: size * 0.52, height: size * 0.52, borderRadius: size, backgroundColor: COLOR_PAINT[id] ?? inkColor(id, dark) }} />} />
        </Section>
        <Section label={t('Photo')}>
          <Row action label={t('Upload photo')} disabled={readOnly} onPress={() => { void upload() }} />
          {bot.avatar?.image ? <Row danger label={t('Remove photo')} disabled={readOnly} onPress={() => save({ avatar: { shape: bot.avatar?.shape } })} /> : null}
        </Section>
        <Section>
          <SwitchRow label={t('Finds its own work')} on={bot.duty?.on === true} disabled={readOnly} onChange={on => { dutyOn.current = on; void save({ duty: { on } }) }} />
          {bot.duty?.on === true ? <Field label={t('What it takes care of')} value={bot.duty.text} multiline placeholder={t('What should it take care of? Leave this empty and it asks you.')} disabled={readOnly} onSave={text => save({ duty: { text, on: dutyOn.current } })} /> : null}
        </Section>
        <Section>
          <SwitchRow label={t('Private')} hint={t('Other Bots cannot read its folder, memory or chats, and you approve what it shares with them.')}
            on={bot.private === true} disabled={readOnly} onChange={next => save({ private: next })} />
          {bot.private === true ? null : (
            <SwitchRow label={t('Main Bot')} hint={t('Can create and change Bots, and runs every group chat.')}
              on={main} disabled={readOnly} onChange={next => void run('set-main', { id: bot.id, main: next })} />
          )}
        </Section>
        <BotCapabilities bot={bot} team={team} run={run} />
        <Section>
          {bot.private === true ? null : <Row action disabled={busy || opening || readOnly} label={t('Duplicate')} hint={t('A copy with the same job and model, and fresh memory.')} onPress={() => void once('duplicate-bot', { id: bot.id }, value => open({ kind: 'bot', id: (value as Bot).id }))} />}
          <Row danger label={t('Delete Bot')} disabled={readOnly || busy} onPress={() => confirmDanger(t('Delete {name}?', { name: bot.name }), t('Delete Bot'), remove)} />
        </Section>
      </PageScroll>
    </Page>
  )
}

// ------------------------------------------------------------ Create Bot

// What the desktop calls each choice, for who cannot see it.
const shapeName = (id: string) => t((CHARACTERS as Record<string, { label: string }>)[id]?.label ?? id)
const colorName = (id: string) => t(id.charAt(0).toUpperCase() + id.slice(1))

// Square choices in even columns that fill the card's width.
function PickGrid({ columns, ids, name, picked, disabled = false, onPick, draw }: { columns: number; ids: string[]; name: (id: string) => string; picked: string; disabled?: boolean; onPick: (id: string) => void; draw: (id: string, size: number) => React.ReactNode }) {
  const { p } = useTheme()
  const [width, setWidth] = useState(0)
  const gap = 8
  const size = width === 0 ? 0 : Math.floor((width - gap * (columns - 1)) / columns)
  return (
    <View onLayout={event => setWidth(event.nativeEvent.layout.width - 24)} style={[styles.grid, { gap }, disabled ? { opacity: 0.45 } : null]}>
      {size > 0 ? ids.map(id => (
        <Pressable key={id} accessibilityRole="radio" accessibilityLabel={name(id)} accessibilityState={{ checked: picked === id, disabled }} disabled={disabled} onPress={() => onPick(id)}
          style={({ pressed }) => [styles.cell, { width: size, height: size, borderColor: picked === id ? p.accent : 'transparent', backgroundColor: pressed || picked === id ? p.hover : 'transparent' }]}>
          {draw(id, size)}
        </Pressable>
      )) : null}
    </View>
  )
}

export function NewBot({ navigation }: any) {
  const { p, dark } = useTheme()
  const { team } = useTeam()
  const { once, error, busy } = useWrite(navigation)
  const [name, setName] = useState('')
  const [shape, setShape] = useState('star')
  const [color, setColor] = useState('blue')
  const models = team?.models ?? []
  const [model, setModel] = useState<string | undefined>(() => {
    const usable = models.filter(m => !isLocalRoute(m.ref) && !m.needsKey)
    return (usable.find(m => m.ref === team?.defaultModel) ?? usable[0])?.ref
  })
  const [open, opening] = useOpenWhenListed(navigation)
  const finalName = name.trim() || t('New Bot')
  const clash = (team?.bots ?? []).some(bot => bot.name.toLowerCase() === finalName.toLowerCase())
  const create = () => {
    if (clash) return
    void once('create-bot', { name: finalName, color, avatar: { shape }, ...(model !== undefined ? { model } : {}) },
      value => open({ kind: 'bot', id: (value as Bot).id }))
  }
  return (
    <Sheet>
      <SheetHeader title={t('Create new Bot')} onClose={() => navigation.goBack()} action={{ label: t('Create'), onPress: create, disabled: busy || opening || clash }} />
      <PageScroll>
        <ErrorNote text={error} />
        {/* The Bot as it will look, over its name, as the picks change. */}
        <View style={{ alignItems: 'center', marginTop: 8 }}>
          <Avatar bot={{ id: '', name: finalName, avatar: { shape }, color } as Bot} dark={dark} size={88} ring={dark ? p.main : p.sidebar} />
        </View>
        <Section label={t('Name')}>
          <InputRow value={name} onChangeText={setName} placeholder={t('New Bot')} autoCapitalize="none" error={clash ? t('Another Bot has this name.') : undefined} />
        </Section>
        <Section label={t('Model')}>
          <ModelPicker current={model} onPick={setModel} />
        </Section>
        <Section label={t('Character shape')}>
          <PickGrid columns={5} ids={SHAPES} name={shapeName} picked={shape} onPick={setShape}
            draw={(id, size) => <Avatar bot={{ id: '', name: finalName, avatar: { shape: id }, color } as Bot} dark={dark} size={size * 0.72} ring={p.card} />} />
        </Section>
        <Section label={t('Character color')}>
          <PickGrid columns={6} ids={COLORS} name={colorName} picked={color} onPick={setColor}
            draw={(id, size) => <View style={{ width: size * 0.52, height: size * 0.52, borderRadius: size, backgroundColor: COLOR_PAINT[id] ?? inkColor(id, dark) }} />} />
        </Section>
      </PageScroll>
    </Sheet>
  )
}

// ------------------------------------------------------------ Group settings

function AdminTag() {
  const { p } = useTheme()
  return <Text style={[typeScale.caption, styles.adminTag, { color: p.accent, backgroundColor: p.hover }]}>{t('Admin')}</Text>
}

const ROOM_MODES: [string, string][] = [['admin', 'Admin leads'], ['everyone', 'Everyone']]

// The desktop's group overview (details-drawer.js GroupOverview): members with the
// admin marked, the goal, who answers, memory and usage. Its gear opens the group settings.
export function GroupDetails({ route, navigation }: any) {
  const { p, dark } = useTheme()
  const { team } = useTeam()
  const room = roomOf(team, route.params?.roomId ?? '')
  if (room === undefined) return <Page><TopBar title="" onBack={() => navigation.goBack()} /></Page>
  const bots = team?.bots ?? []
  const members = (room.members ?? []).map(id => botOf(team, id)).filter((bot): bot is Bot => bot !== undefined)
  const admin = botOf(team, room.admin ?? '')
  const mode = admin !== undefined ? (room.mode ?? 'admin') : 'everyone'
  const notice = (room as { notice?: string }).notice
  const title = roomTitle(room)
  return (
    <Page>
      <TopBar title="" onBack={() => navigation.goBack()} end={
        <IconButton label={t('Group settings')} onPress={() => navigation.navigate('GroupSettings', { roomId: room.id })}><GearIcon size={22} color={p.ink} /></IconButton>
      } />
      <PageScroll>
        <View style={{ alignItems: 'center' }}>
          <RoomAvatar room={room} bots={bots} dark={dark} size={80} ring={dark ? p.main : p.sidebar} />
        </View>
        <Identity name={title} under={[t('{count} members', { count: members.length }), admin ? t('Admin {name}', { name: admin.name }) : t('No admin')].join(' · ')} />
        <Section>
          <Paragraph text={notice} empty={t('Add a notice in group settings')} onPress={() => navigation.navigate('GroupSettings', { roomId: room.id })} />
        </Section>
        <Section label={t('Members')} inset={68}>
          {members.map(member => (
            <Press key={member.id} onPress={() => navigation.navigate('BotDetails', { botId: member.id })} style={styles.member}>
              <Avatar bot={member} dark={dark} size={40} ring={p.card} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={[typeScale.settingsRow, { color: p.ink }]} numberOfLines={1}>{member.name}</Text>
                {member.role ? <Text style={[typeScale.small, { color: p.ink3 }]} numberOfLines={1}>{member.role}</Text> : null}
              </View>
              {member.id === room.admin ? <AdminTag /> : null}
              <ChevronRightIcon size={16} color={p.ink3} />
            </Press>
          ))}
        </Section>
        <Section>
          <Row label={t('Who answers')} value={mode === 'admin' ? t('Admin leads') : t('Everyone')} />
          {hasRoomPermission(room) ? <Row label={t('Permissions')} value={presetLabel(room.permission ?? '', team?.permissions?.options)} valueColor={room.permission === 'danger-full-access' ? p.danger : undefined} /> : null}
          {team?.memory === false ? null : <Row label={t('Memory')} onPress={() => navigation.navigate('Memory', { id: room.id, name: title, group: true })} />}
        </Section>
      </PageScroll>
    </Page>
  )
}

export function GroupSettings({ route, navigation }: any) {
  const { p, dark } = useTheme()
  const { team, hello } = useTeam()
  const { run, once, error, busy } = useWrite(navigation)
  const [photoError, setPhotoError] = useState('')
  // The host can turn read-only while a photo picker or a delete confirm is open:
  // those check the latest state when they finish, not the one they opened with.
  const readOnlyNow = useRef(false)
  readOnlyNow.current = Boolean(team?.readOnly)
  const deleting = useRef(false)
  const room = roomOf(team, route.params?.roomId ?? '')
  const gone = useRef(false)
  gone.current = room === undefined
  if (room === undefined) return <Page><TopBar title="" onBack={() => navigation.goBack()} /></Page>
  const bots = team?.bots ?? []
  const permissions = team?.permissions
  const permissionOptions = permissions?.options
  const hasPermissionOptions = Boolean(permissionOptions && permissionOptions.length > 0)
  const sharedPermission = hasRoomPermission(room)
  const readOnly = Boolean(team?.readOnly)
  const canSetAvatar = hello?.capabilities?.includes('room-avatars') === true
  const members = new Set(room.members ?? [])
  // The catalog passes its default preset through unchanged, so it can name one a
  // group cannot keep ('auto'); fall back to the first choice the group may take.
  const defaultPreset = permissionOptions?.some(option => option.value === permissions?.defaultPreset) ? permissions?.defaultPreset : undefined
  // A read-only host keeps every edit off, as the desktop group settings do.
  const update = async (patch: Record<string, unknown>) => !readOnlyNow.current && !deleting.current && !gone.current && await run('update-room', { id: room.id, ...patch })
  const remove = () => {
    if (readOnlyNow.current || deleting.current || gone.current) return
    deleting.current = true
    void once('delete-room', { id: room.id }, () => openChat(navigation)).then(done => { deleting.current = done })
  }
  const setPermission = (permission: string | null) => {
    if (!readOnlyNow.current) pickPreset(permission, () => update({ permission }))
  }
  const upload = async () => {
    if (!canSetAvatar) return
    setPhotoError('')
    try {
      const image = await pickPhoto()
      if (image !== null) update({ avatar: { image } })
    } catch (failure) {
      setPhotoError(failure instanceof Error ? failure.message : String(failure))
    }
  }
  const mode = room.admin !== undefined && bots.some(b => b.id === room.admin) ? (room.mode ?? 'admin') : 'everyone'
  const title = roomTitle(room)
  return (
    <Page>
      <TopBar title={t('Group settings')} onBack={() => navigation.goBack()} />
      <PageScroll key={room.id}>
        <ErrorNote text={error || photoError} />
        <View style={{ alignItems: 'center', paddingVertical: 16 }}>
          <Pressable accessibilityRole="button" accessibilityLabel={t('Edit group avatar')} disabled={!canSetAvatar || readOnly} accessibilityState={{ disabled: !canSetAvatar || readOnly }} onPress={() => { void upload() }}>
            <RoomAvatar room={room} bots={bots} dark={dark} size={72} ring={dark ? p.main : p.sidebar} />
          </Pressable>
        </View>
        <Section label={t('Profile')}>
          <Field label={t('Name')} value={room.named === true ? room.name : ''} placeholder={t('Name after members')} disabled={readOnly} onSave={name => update({ name })} />
          {canSetAvatar ? <Row action label={t('Upload photo')} disabled={readOnly} onPress={() => { void upload() }} /> : null}
          {canSetAvatar && (room.avatar?.image || room.avatar?.imageRef) ? <Row danger label={t('Remove photo')} disabled={readOnly} onPress={() => update({ avatar: null })} /> : null}
          <Field label={t('Notice')} value={room.notice} multiline placeholder={t('Shared instructions every member reads before speaking…')} disabled={readOnly} onSave={notice => update({ notice })} />
        </Section>
        <Section label={t('Who answers')}>
          <View style={{ paddingHorizontal: 16, paddingVertical: 12 }}>
            <Segmented value={mode} disabled={readOnly} onPick={id => update({ mode: id })}
              options={ROOM_MODES.map(([id, label]) => ({ id, label: t(label) }))} />
          </View>
        </Section>
        {hasPermissionOptions || sharedPermission ? (
          <Section label={t('Permissions')}>
            <SwitchRow label={t('Same for every member')} hint={t("Replaces each member's own permissions in this group.")}
              on={sharedPermission} disabled={readOnly || (!sharedPermission && !hasPermissionOptions)}
              onChange={on => {
                if (!on) { setPermission(null); return }
                const next = defaultPreset ?? permissionOptions?.[0]?.value
                if (next !== undefined) setPermission(next)
              }} />
            {sharedPermission && hasPermissionOptions ? (
              <>
                {permissionOptions!.map(option => (
                  <RadioRow key={option.value} label={presetLabel(option.value, permissionOptions)} danger={option.value === 'danger-full-access'} checked={option.value === room.permission} disabled={readOnly}
                    onPress={() => { if (option.value !== room.permission) setPermission(option.value) }} />
                ))}
              </>
            ) : null}
          </Section>
        ) : null}
        <Section label={t('Working folder')}>
          <Row label={t('Folder')} value={room.workDir ? folderName(room.workDir) : t("Each Bot's own folder")} disabled={readOnly}
            onPress={() => navigation.navigate('Folder', { current: room.workDir, onPick: 'room', roomId: room.id })} />
        </Section>
        {/* Tick to add or remove a member; among members, the admin is marked and
            another member can take the role. */}
        <Section label={t('Members · {count}', { count: members.size })} inset={64}>
          {bots.map(bot => {
            const inRoom = members.has(bot.id)
            const leads = room.admin === bot.id
            const toggleMember = () => update({ members: inRoom ? [...members].filter(id => id !== bot.id) : [...members, bot.id] })
            return (
              <View key={bot.id} style={[styles.row, readOnly ? { opacity: 0.45 } : null]}>
                <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: inRoom, disabled: readOnly }} disabled={readOnly} onPress={toggleMember}
                  style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center' }}>
                  <Avatar bot={bot} dark={dark} size={36} ring={p.card} />
                  <Text style={[typeScale.settingsRow, { color: p.ink, flex: 1, minWidth: 0, marginLeft: 12 }]} numberOfLines={1}>{bot.name}</Text>
                </Pressable>
                {leads ? (
                  <Pressable accessibilityRole="button" accessibilityState={{ disabled: readOnly }} disabled={readOnly} onPress={() => update({ admin: null })} hitSlop={6}>
                    <AdminTag />
                  </Pressable>
                ) : inRoom ? (
                  <Pressable accessibilityRole="button" accessibilityState={{ disabled: readOnly }} disabled={readOnly} onPress={() => update({ admin: bot.id })} hitSlop={6}>
                    <Text style={[typeScale.small, { color: p.ink3, paddingHorizontal: 6, paddingVertical: 8 }]}>{t('Make admin')}</Text>
                  </Pressable>
                ) : null}
                <Pressable accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" disabled={readOnly} onPress={toggleMember} hitSlop={8}
                  style={[styles.check, { marginLeft: 4, flexShrink: 0, borderColor: inRoom ? p.accent : p.line2, backgroundColor: inRoom ? p.accent : 'transparent' }]}>
                  {inRoom ? <CheckIcon size={14} color={p.accentInk} /> : null}
                </Pressable>
              </View>
            )
          })}
        </Section>
        <Section>
          <Row danger label={t('Delete group')} disabled={readOnly || busy} onPress={() => confirmDanger(t('Delete {name}?', { name: title }), t('Delete group'), remove)} />
        </Section>
      </PageScroll>
    </Page>
  )
}

export function NewGroup({ navigation }: any) {
  const { p, dark } = useTheme()
  const { team } = useTeam()
  const { once, error, busy } = useWrite(navigation)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [admin, setAdmin] = useState<string | null>(null)
  const bots = team?.bots ?? []
  const [open, opening] = useOpenWhenListed(navigation)
  // As on the desktop: an admin and at least one more Bot, and the admin opens
  // by asking what the group is for. The first Bot picked leads until another is chosen.
  const lead = admin !== null && picked.has(admin) ? admin : [...picked][0] ?? null
  const ready = lead !== null && picked.size >= 2
  const create = () => {
    if (!ready) return
    const members = [lead, ...[...picked].filter(id => id !== lead)]
    void once('create-room', { members, admin: lead, greet: true }, value => open({ kind: 'room', id: (value as Room).id }))
  }
  return (
    <Sheet>
      <SheetHeader title={t('Create group chat')} onClose={() => navigation.goBack()} action={{ label: t('Create'), onPress: create, disabled: !ready || busy || opening }} />
      <PageScroll>
        <ErrorNote text={error} />
        {/* One list: tick the members; among them, the admin is marked and another
            member can take the role. */}
        <Section label={t('Members')} footer={t('Pick at least two Bots. The admin leads the group.')} inset={64}>
          {bots.map(bot => {
            const on = picked.has(bot.id)
            const leads = on && lead === bot.id
            const togglePick = () => setPicked(prev => { const next = new Set(prev); if (next.has(bot.id)) next.delete(bot.id); else next.add(bot.id); return next })
            return (
              <View key={bot.id} style={styles.row}>
                <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: on }} onPress={togglePick}
                  style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center' }}>
                  <Avatar bot={bot} dark={dark} size={36} ring={p.card} />
                  <Text style={[typeScale.settingsRow, { color: p.ink, flex: 1, minWidth: 0, marginLeft: 12 }]} numberOfLines={1}>{bot.name}</Text>
                </Pressable>
                {leads ? <AdminTag />
                  : on && picked.size > 1 ? (
                    <Pressable accessibilityRole="button" onPress={() => setAdmin(bot.id)} hitSlop={6}>
                      <Text style={[typeScale.small, { color: p.ink3, paddingHorizontal: 6, paddingVertical: 8 }]}>{t('Make admin')}</Text>
                    </Pressable>
                  ) : null}
                <Pressable accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" onPress={togglePick} hitSlop={8}
                  style={[styles.check, { marginLeft: 4, flexShrink: 0, borderColor: on ? p.accent : p.line2, backgroundColor: on ? p.accent : 'transparent' }]}>
                  {on ? <CheckIcon size={14} color={p.accentInk} /> : null}
                </Pressable>
              </View>
            )
          })}
        </Section>
      </PageScroll>
    </Sheet>
  )
}


// ------------------------------------------------------------ Memory

export function Memory({ route, navigation }: any) {
  const { p } = useTheme()
  const { call } = useTeam()
  const id = String(route.params?.id ?? '')
  const name = String(route.params?.name ?? '')
  const isGroup = route.params?.group === true
  const [view, setView] = useState<{ summary?: { text?: string; at?: number } | string | null; entries?: { scope: string; topic: string | null; text: string; added?: string | null; by?: string | null; source?: string | null }[]; error?: string | null } | null>(null)
  const [asking, setAsking] = useState(false)
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState<string | null>(null)
  const { run, once, error, clear, busy } = useWrite(navigation)
  // `was` is the entry's text as it was opened, which names it to the computer with its topic; none for a new one.
  const [editor, setEditor] = useState<{ was: string | null; scope: string; topic: string; text: string } | null>(null)
  const words = useRef<ComponentRef<typeof TextInput>>(null)
  const owner = isGroup ? { roomId: id } : { botId: id }
  const load = useCallback(() => {
    void call('memory-view', isGroup ? { roomId: id } : { botId: id }).then(v => setView(v as typeof view)).catch(() => {})
  }, [call, id, isGroup])
  useEffect(() => { load() }, [load])
  const forget = (entry: { scope: string; topic: string | null; text: string }) =>
    confirmDanger(t('Remove from memory'), t('Remove'), () => void run('memory-forget', { ...owner, scope: entry.scope, topic: entry.topic, text: entry.text }).then(load), entry.text)
  const edit = (entry: NonNullable<typeof editor>) => { clear(); setEditor(entry) }
  const saveEditor = () => {
    if (editor === null || !editor.text.trim()) return
    const entry = { ...owner, scope: editor.scope, topic: editor.topic.trim() || null }
    const text = editor.text.trim()
    const saved = () => setEditor(null)
    void (editor.was === null ? once('memory-add', { ...entry, text }, saved) : once('memory-edit', { ...entry, text: editor.was, next: text }, saved)).then(load)
  }
  const ask = () => { if (!question.trim()) return; setAsking(true); void call('memory-ask', { ...owner, text: question.trim() }).then(v => { const r = v as { reply?: string; view?: typeof view }; setAnswer(typeof r.reply === 'string' ? r.reply : null); if (r.view !== undefined) setView(r.view) }).catch(() => {}).finally(() => setAsking(false)) }
  const summary = memorySummaryText(view?.summary)
  return (
    <Page>
      <TopBar title={t('Memory')} onBack={() => navigation.goBack()} />
      <PageScroll>
        <ErrorNote text={editor === null ? error : null} />
        <Section>
          <InputRow value={question} onChangeText={setQuestion} placeholder={t('Ask memory')} returnKeyType="search" onSubmitEditing={ask}
            end={<Button label={t('Ask')} busy={asking} disabled={!question.trim()} onPress={ask} />} />
          {answer !== null ? <Text selectable style={[typeScale.rowPreview, { color: p.ink, padding: 16 }]}>{answer}</Text> : null}
        </Section>
        {summary !== null ? <Section label={t('Summary')}><Text selectable style={[typeScale.rowPreview, { color: p.ink2, padding: 16 }]}>{summary}</Text></Section> : null}
        <Section label={t('{count} entries', { count: view?.entries?.length ?? 0 })}>
          {(view?.entries ?? []).map((entry, i) => {
            const by = entry.source === 'memory panel' ? t('by you') : entry.by ? t('by {name}', { name: entry.by }) : null
            const meta = [entry.added, by].filter(Boolean).join(' · ')
            return (
              <View key={i} style={styles.split}>
                <Press onPress={() => edit({ was: entry.text, scope: entry.scope, topic: entry.topic ?? '', text: entry.text })} style={styles.splitMain}>
                  {entry.topic ? <Text style={[typeScale.small, { color: p.ink3 }]}>{entry.topic}</Text> : null}
                  <Text style={[typeScale.settingsRow, { color: p.ink }]}>{entry.text}</Text>
                  {meta !== '' ? <Text style={[typeScale.small, { color: p.ink3, marginTop: 2 }]}>{meta}</Text> : null}
                </Press>
                <IconButton label={t('Remove from memory')} onPress={() => forget(entry)} style={styles.splitEnd}><TrashIcon /></IconButton>
              </View>
            )
          })}
          {view !== null && (view.entries ?? []).length === 0 ? <Row label={t('Nothing saved yet')} disabled /> : null}
          <Row action label={t('Add')} onPress={() => edit({ was: null, scope: 'own', topic: '', text: '' })} />
        </Section>
      </PageScroll>
      <BottomSheet visible={editor !== null} title={editor?.was === null ? t('Add to memory') : t('Edit memory')} locked={busy}
        onWindow={() => words.current?.focus()} onClose={() => { clear(); setEditor(null) }}>
        <ScrollView style={styles.sheetForm} bounces={false} keyboardShouldPersistTaps="handled">
          {/* The computer keeps an entry in the topic it was saved under. */}
          {editor?.was === null ? <InputRow label={t('Topic')} value={editor.topic} onChangeText={topic => setEditor(prev => prev === null ? null : { ...prev, topic })} /> : null}
          <InputRow label={t('Text')} value={editor?.text ?? ''} onChangeText={text => setEditor(prev => prev === null ? null : { ...prev, text })} multiline ref={words} autoFocus={Platform.OS !== 'android'} style={{ maxHeight: 180 }} />
        </ScrollView>
        <ErrorNote text={error} />
        <View style={styles.sheetCta}><Button wide variant="primary" label={t('Save')} busy={busy} disabled={!editor?.text.trim()} onPress={saveEditor} /></View>
      </BottomSheet>
    </Page>
  )
}

// ------------------------------------------------------------ Schedules

const KINDS: [string, string][] = [['at', 'Once'], ['daily', 'Every day'], ['weekly', 'Every week'], ['every', 'Repeat']]
const UNITS: [string, number, string][] = [['minutes', 1, 'minutes'], ['hours', 60, 'hours'], ['days', 1440, 'days']]

const todayString = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }

const whenText = (task: { kind: string; time?: string; everySeconds?: number; minutes?: number; weekdays?: number[]; expression?: string; scheduledAt?: string }) => {
  switch (task.kind) {
    case 'at': return t('Once, {time}', { time: timeLabel(Date.parse(task.scheduledAt ?? '')) })
    case 'every': { const s = task.everySeconds ?? (task.minutes ?? 0) * 60; if (s % 86400 === 0) return s === 86400 ? t('Every day') : t('Every {count} days', { count: s / 86400 }); if (s % 3600 === 0) return s === 3600 ? t('Every hour') : t('Every {count} hours', { count: s / 3600 }); return t('Every {count} minutes', { count: Math.round(s / 60) }) }
    case 'daily': return t('Every day at {time}', { time: task.time ?? '' })
    case 'weekly': {
      const d = (task.weekdays ?? []).join()
      if (d === '1,2,3,4,5') return t('Every weekday at {time}', { time: task.time ?? '' })
      if (d === '6,7') return t('Every weekend at {time}', { time: task.time ?? '' })
      if (d === '1,2,3,4,5,6,7') return t('Every day at {time}', { time: task.time ?? '' })
      const labels = (task.weekdays ?? []).map(day => {
        const short = weekdayShort(day)
        return /^[\u4e00-\u9fff]$/.test(short) ? `周${short}` : short
      })
      return t('Every {days} at {time}', { days: labels.join(labels[0]?.startsWith('周') ? '、' : ', '), time: task.time ?? '' })
    }
    case 'cron': return t('On the schedule {expression}', { expression: task.expression ?? '' })
    default: return ''
  }
}

export function Schedules({ route, navigation }: any) {
  const { p } = useTheme()
  const { call } = useTeam()
  const { run, once, error, busy: adding } = useWrite(navigation)
  const botId = String(route.params?.botId ?? '')
  const sessionId = String(route.params?.sessionId ?? '')
  const [tasks, setTasks] = useState<{ id: string; botId?: string; sessionId: string; title: string; prompt?: string; kind: string; status: string; time?: string; everySeconds?: number; weekdays?: number[]; expression?: string; scheduledAt?: string }[]>([])
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [kind, setKind] = useState('daily')
  const [time, setTime] = useState('09:00')
  const [atDate, setAtDate] = useState(todayString)
  const [atTime, setAtTime] = useState('09:00')
  const [weekdays, setWeekdays] = useState<number[]>([1, 2, 3, 4, 5])
  const [count, setCount] = useState('1')
  const [unit, setUnit] = useState('hours')
  const [canPause, setCanPause] = useState(false)
  const load = () => void call('schedules').then((v) => {
    const view = v as { tasks?: typeof tasks, canPause?: boolean }
    setCanPause(view?.canPause === true)
    setTasks((view?.tasks ?? []).filter(t2 => t2.botId === undefined || t2.botId === botId))
  }).catch(() => {})
  // As on the desktop: a one-time task whose time has passed is neither paused nor resumed.
  const pausable = (task: typeof tasks[number]) => canPause && (task.status === 'active' || task.status === 'paused')
    && !((task.kind === 'at' || task.kind === 'after') && Date.parse(task.scheduledAt ?? '') <= Date.now())
  useEffect(() => { load() }, [botId])
  const when = () => {
    if (kind === 'at') { const at = new Date(`${atDate}T${atTime}`); return Number.isNaN(at.getTime()) ? null : { kind, at: at.toISOString() } }
    if (kind === 'every') { const minutes = Math.round(Number(count) * (UNITS.find(([id]) => id === unit)?.[1] ?? 60)); return minutes > 0 ? { kind, minutes } : null }
    return { kind, time, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...(kind === 'weekly' ? { weekdays } : {}) }
  }
  const create = () => {
    const timing = when()
    if (!title.trim() || !prompt.trim() || timing === null) return
    void once('schedule-create', { target: botId, title: title.trim(), prompt: prompt.trim(), when: timing }, () => { setTitle(''); setPrompt(''); load() })
  }
  return (
    <Page>
      <TopBar title={t('Scheduled tasks')} onBack={() => navigation.goBack()} />
      <PageScroll>
        <Section>
          {tasks.map(task => (
            <View key={task.id} style={styles.row}>
              <View style={{ flex: 1 }}>
                <Text style={[typeScale.settingsRow, { color: p.ink }]}>{task.title}</Text>
                <Text style={[typeScale.small, { color: p.ink3, marginTop: 2 }]}>{task.status === 'paused' ? `${whenText(task)} · ${t('Paused')}` : whenText(task)}</Text>
              </View>
              {pausable(task) ? (
                <IconButton label={task.status === 'active' ? t('Pause task') : t('Resume task')} onPress={() => void run('schedule-pause', { sessionId: task.sessionId ?? sessionId, id: task.id, active: task.status !== 'active' }).then(load)}>
                  {task.status === 'active' ? <PauseIcon /> : <PlayIcon />}
                </IconButton>
              ) : null}
              <IconButton label={t('Delete task')} onPress={() => confirmDanger(t('Delete {name}?', { name: task.title }), t('Delete'), () => void run('schedule-delete', { sessionId: task.sessionId ?? sessionId, id: task.id }, load))} style={styles.rowEnd}><TrashIcon /></IconButton>
            </View>
          ))}
          {tasks.length === 0 ? <Row label={t('No scheduled tasks yet.')} disabled /> : null}
        </Section>
        <Section label={t('New task')}>
          <InputRow label={t('Title')} value={title} onChangeText={setTitle} placeholder={t('Morning briefing')} />
          <InputRow label={t('What to do')} value={prompt} onChangeText={setPrompt} placeholder={t('Sum up what changed since yesterday and what needs me today.')} multiline />
          <View style={styles.control}>
            <Text style={[typeScale.small, { color: p.ink3, marginBottom: 8 }]}>{t('When')}</Text>
            <Segmented value={kind} onPick={id => setKind(id)} options={KINDS.map(([id, label]) => ({ id, label: t(label) }))} />
          </View>
          {kind === 'at' ? (
            <View style={styles.row}>
              <TextInput style={[typedRow, styles.bareInput, { color: p.ink, flex: 1 }]} value={atDate} onChangeText={setAtDate} placeholder="YYYY-MM-DD" placeholderTextColor={p.ink3} autoCapitalize="none" />
              <TextInput style={[typedRow, styles.bareInput, { color: p.ink, width: 70, textAlign: 'right' }]} value={atTime} onChangeText={setAtTime} placeholder="09:00" placeholderTextColor={p.ink3} autoCapitalize="none" />
            </View>
          ) : null}
          {kind === 'weekly' ? (
            <View style={[styles.row, { justifyContent: 'space-between', gap: 4 }]}>
              {[1, 2, 3, 4, 5, 6, 7].map(day => (
                <Pressable key={day} accessibilityRole="button" accessibilityState={{ selected: weekdays.includes(day) }} onPress={() => setWeekdays(days => days.includes(day) ? days.filter(d => d !== day) : [...days, day].sort())}
                  style={[styles.dayBtn, { backgroundColor: weekdays.includes(day) ? p.accent : p.hover }]}>
                  <Text style={[typeScale.small, { color: weekdays.includes(day) ? p.accentInk : p.ink2 }]}>{weekdayShort(day)}</Text>
                </Pressable>
              ))}
            </View>
          ) : null}
          {kind === 'daily' || kind === 'weekly' ? (
            <View style={styles.row}><Text style={[typeScale.settingsRow, { color: p.ink, flex: 1 }]}>{t('Time')}</Text>
              <TextInput style={[typedRow, styles.bareInput, { color: p.ink2, minWidth: 70, textAlign: 'right' }]} value={time} onChangeText={setTime} placeholder="09:00" placeholderTextColor={p.ink3} autoCapitalize="none" /></View>
          ) : null}
          {kind === 'every' ? (
            <View style={[styles.control, { gap: 10 }]}>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                <Text style={[typeScale.settingsRow, { color: p.ink }]}>{t('Every')}</Text>
                <TextInput style={[typedRow, styles.count, { color: p.ink, backgroundColor: p.hover }]} value={count} onChangeText={setCount} placeholder="1" placeholderTextColor={p.ink3} keyboardType="number-pad" />
              </View>
              <Segmented value={unit} onPick={setUnit} options={UNITS.map(([id, , label]) => ({ id, label: t(label) }))} />
            </View>
          ) : null}
        </Section>
        <ErrorNote text={error} />
        <View style={styles.cta}><Button wide variant="primary" label={t('Create task')} disabled={!title.trim() || !prompt.trim()} busy={adding} onPress={create} /></View>
      </PageScroll>
    </Page>
  )
}

// ------------------------------------------------------------ Folder browser

export function Folder({ route, navigation }: any) {
  const { p } = useTheme()
  const insets = useSafeAreaInsets()
  const { call, team } = useTeam()
  const { once, error, busy } = useWrite(navigation)
  // Read live: the computer can turn read-only while this page is open.
  const readOnly = Boolean(team?.readOnly)
  const [path, setPath] = useState(String(route.params?.current ?? ''))
  const [listing, setListing] = useState<{ path: string; crumbs?: { path: string }[]; entries: { name: string; path: string }[]; truncated?: boolean } | null>(null)
  const [recent, setRecent] = useState<{ path: string; title: string }[]>([])
  // Whether the computer lists folders; unknown until `folders` answers. A computer whose
  // folders are chosen in its own window (or that has no chooser) lists nothing, so there
  // a path is typed or taken from the folders already known.
  const [browsable, setBrowsable] = useState<boolean | null>(null)
  const request = useRef(0)
  const [listingError, setListingError] = useState<string | null>(null)
  const load = (next: string) => {
    const id = ++request.current
    setPath(next)
    setListing(null)
    setListingError(null)
    void call('folder-list', { path: next }).then(v => {
      if (id !== request.current) return
      const nextListing = v as NonNullable<typeof listing>
      setListing(nextListing)
      setPath(nextListing.path)
    }).catch(failure => {
      if (id === request.current) setListingError((failure as Error)?.message ?? String(failure))
    })
  }
  useEffect(() => {
    void call('folders').then(v => {
      const info = v as { picker?: string | null; folders?: { path: string; title: string }[] } | null
      setRecent(info?.folders ?? [])
      // A host that does not say is asked to list, as before.
      const browse = info?.picker === undefined || info?.picker === 'browse'
      setBrowsable(browse)
      if (browse) load(path)
    }).catch(() => { setBrowsable(true); load(path) })
  }, [])
  const choose = (picked: string) => {
    if (readOnly) return
    const target = route.params?.onPick === 'room' ? ['update-room', { id: route.params?.roomId, workDir: picked }]
      : route.params?.onPick === 'team' ? ['team-workspace', { path: picked }]
      : ['update-bot', { id: route.params?.botId, workDir: picked }]
    void once(target[0] as string, target[1] as Record<string, unknown>, () => navigation.goBack())
  }
  const parent = listing?.crumbs && listing.crumbs.length > 1 ? listing.crumbs.at(-2) : undefined
  const typed = path.trim()
  return (
    <Page>
      <TopBar title={t('Working folder')} onBack={() => navigation.goBack()} />
      <PageScroll>
        <ErrorNote text={error} />
        {listingError ? <View style={{ marginHorizontal: 32, marginTop: 12 }}>
          <Text style={[typeScale.small, { color: p.danger }]}>{listingError}</Text>
          {recent.length > 0 ? <Text style={[typeScale.small, { color: p.ink }]}>{t('Pick a folder from Folders.')}</Text> : null}
        </View> : null}
        {route.params?.onPick === 'room' ? (
          <Section label={t('Folder')}>
            <Row action label={t("Each Bot's own folder")} disabled={busy || readOnly} onPress={() => choose('')} />
          </Section>
        ) : null}
        {recent.length > 0 ? (
          <Section label={t('Folders')}>
            {recent.map(folder => <Row key={folder.path} icon={<FolderIcon size={22} />} label={folder.title} hint={folder.path} onPress={() => browsable === false ? setPath(folder.path) : load(folder.path)} />)}
          </Section>
        ) : null}
        {browsable === false ? (
          <Section label={t('Folder path')}>
            <InputRow value={path} onChangeText={setPath} placeholder={t('Full path of a folder')} autoCapitalize="none" autoCorrect={false} />
          </Section>
        ) : (
          <Section label={path || '/'}>
            {parent ? <Row action label={t('Up one level')} onPress={() => load(parent.path)} /> : null}
            {(listing?.entries ?? []).map(entry => <Row key={entry.path} icon={<FolderIcon size={22} />} label={entry.name} onPress={() => load(entry.path)} />)}
            {listing !== null && listing.entries.length === 0 ? <Row label={t('No folders inside.')} disabled /> : null}
            {listing?.truncated ? <Row label={t('Some folders are not shown.')} disabled /> : null}
          </Section>
        )}
      </PageScroll>
      <View style={[styles.footBar, { borderTopColor: p.line, paddingBottom: insets.bottom + 12 }]}>
        <Button wide variant="primary" label={t('Use this folder')} disabled={typed === '' || busy || readOnly} onPress={() => { if (typed !== '') choose(typed) }} />
      </View>
    </Page>
  )
}

// ------------------------------------------------------------ Usage

export function Usage({ route, navigation }: any) {
  const { p } = useTheme()
  const { call } = useTeam()
  const botId = String(route.params?.botId ?? '')
  type Totals = { input: number; cacheRead?: number; cacheWrite?: number; output: number }
  const [summary, setSummary] = useState<{ day?: Totals; week?: Totals; month?: Totals; models?: ({ key?: string; name: string } & Totals)[] } | null>(null)
  // The Bot's chat Session projections (channel.js RUN_STATS).
  const [stats, setStats] = useState<{ sessionStats?: { turns?: number; steps?: number }; contextPressure?: { pressureTokens?: number; contextWindow?: number } } | null>(null)
  useEffect(() => {
    void call('usage-summary', { botId }).then(v => setSummary(v as typeof summary)).catch(() => {})
    void call('run-stats', { botId }).then(v => setStats(v as typeof stats)).catch(() => {})
  }, [botId])
  const sum = (t2: Totals) => t2.input + (t2.cacheRead ?? 0) + (t2.cacheWrite ?? 0) + t2.output
  const total = (t2?: Totals) => t2 === undefined ? '—' : sum(t2).toLocaleString()
  const pressure = stats?.contextPressure
  const context = pressure?.pressureTokens !== undefined && pressure.contextWindow ? `${Math.round(pressure.pressureTokens / pressure.contextWindow * 100)}%` : '—'
  return (
    <Page>
      <TopBar title={t('Usage')} onBack={() => navigation.goBack()} />
      <PageScroll>
        <Section label={t('Usage')}>
          <Row label={t('Day')} value={total(summary?.day)} />
          <Row label={t('Week')} value={total(summary?.week)} />
          <Row label={t('Month')} value={total(summary?.month)} />
        </Section>
        <Section label={t('Model')}>
          {(summary?.models ?? []).map(m => <Row key={m.key ?? m.name} label={m.name} value={sum(m).toLocaleString()} />)}
        </Section>
        <Section label={t('Runs')}>
          <Row label={t('Turns')} value={String(stats?.sessionStats?.turns ?? '—')} />
          <Row label={t('Steps')} value={String(stats?.sessionStats?.steps ?? '—')} />
          <Row label={t('Context used')} value={context} />
        </Section>
      </PageScroll>
    </Page>
  )
}

// ------------------------------------------------------------ Computers

const fingerprint = async (key: string): Promise<string> => {
  const hex = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, key)
  return hex.slice(0, 16).toUpperCase().match(/.{4}/g)?.join(' ') ?? hex.slice(0, 16).toUpperCase()
}

export function Computers({ navigation }: any) {
  const { p } = useTheme()
  const { online, computer } = useTeam()
  const [list, setList] = useState<StoredComputer[]>([])
  const [prints, setPrints] = useState<Record<string, string>>({})
  useEffect(() => {
    void listComputers().then(({ computers }) => {
      setList(computers)
      computers.forEach(item => void fingerprint(item.hostKey).then(text => setPrints(prev => ({ ...prev, [item.hostDeviceId]: text }))).catch(() => {}))
    })
  }, [])
  const actions = useContext(ComputersCtx)
  const forget = (id: string, name: string) => confirmDanger(t('Forget {name}?', { name }), t('Forget'), () => { void removeComputer(id).then(next => { setList(next); if (computer?.hostDeviceId === id) actions.reload() }) })
  return (
    <Page>
      <TopBar title={t('Computers')} onBack={() => navigation.goBack()} />
      <PageScroll>
        <Section>
          {list.map(item => {
            const active = item.hostDeviceId === computer?.hostDeviceId
            return (
              <View key={item.hostDeviceId} style={styles.split}>
                <Press accessibilityLabel={active ? undefined : `${t('Switch')} ${item.name || item.server}`} disabled={active} onPress={() => actions.switchTo(item.hostDeviceId)} style={styles.splitMain}>
                  <Text style={[typeScale.settingsRow, { color: p.ink, fontWeight: active ? '500' : '400' }]}>{item.name || item.server}</Text>
                  <Text style={[typeScale.small, { color: p.ink3, marginTop: 2 }]}><Text style={active && online ? { color: p.green } : undefined}>{active ? (online ? t('Connected') : t('Connecting…')) : t('Not connected')}</Text> · {prints[item.hostDeviceId] ?? '…'}</Text>
                </Press>
                {active ? <CheckIcon size={20} color={p.accent} /> : null}
                <IconButton label={t('Forget {name}?', { name: item.name || item.server })} onPress={() => forget(item.hostDeviceId, item.name || item.server)} style={styles.splitEnd}><TrashIcon /></IconButton>
              </View>
            )
          })}
          <Row action label={t('Add a computer')} onPress={actions.add} />
        </Section>
      </PageScroll>
    </Page>
  )
}

// ------------------------------------------------------------ Secrets

export function Secrets({ navigation }: any) {
  const { p } = useTheme()
  const { team } = useTeam()
  const { run, error } = useWrite(navigation)
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const secrets = (team as { secrets?: { name: string; description?: string; scope?: string | string[] }[] } | null)?.secrets ?? []
  const save = () => { if (!name.trim() || !value) return; const next = value; setValue(''); void run('secret-set', { name: name.trim(), value: next }, () => setName('')) }
  return (
    <Page>
      <TopBar title={t('Secrets')} onBack={() => navigation.goBack()} />
      <PageScroll>
        <ErrorNote text={error} />
        <Section>
          {secrets.map(secret => (
            <View key={secret.name} style={styles.row}>
              <View style={{ flex: 1 }}>
                <Text style={[typeScale.settingsRow, { color: p.ink }]}>{secret.name}</Text>
                {secret.scope !== undefined ? <Text style={[typeScale.small, { color: p.ink3, marginTop: 2 }]}>{secret.scope === 'all' ? t('All Bots') : (Array.isArray(secret.scope) ? secret.scope : [secret.scope]).map(id => botOf(team, id)?.name ?? id).join(', ')}</Text> : null}
              </View>
              <IconButton label={t('Delete {name}?', { name: secret.name })} onPress={() => confirmDanger(t('Delete {name}?', { name: secret.name }), t('Delete'), () => void run('secret-delete', { name: secret.name }))} style={styles.rowEnd}><TrashIcon /></IconButton>
            </View>
          ))}
          {secrets.length === 0 ? <Row label={t('Nothing saved yet')} disabled /> : null}
        </Section>
        <Section label={t('Add')}>
          <InputRow label={t('Name')} value={name} onChangeText={setName} placeholder="GITHUB_TOKEN" autoCapitalize="characters" autoCorrect={false} />
          <InputRow label={t('Value')} value={value} onChangeText={setValue} placeholder={t('Paste or type the key')} autoCapitalize="none" autoCorrect={false} secureTextEntry />
        </Section>
        <View style={styles.cta}><Button wide variant="primary" label={t('Save')} disabled={!name.trim() || !value} onPress={save} /></View>
      </PageScroll>
    </Page>
  )
}

const styles = StyleSheet.create({
  // Its 44px target reaches past the row's padding, so the icon lines up with the chevrons.
  rowClose: { marginRight: -14, marginVertical: -8 },
  identity: { alignItems: 'center', paddingHorizontal: 32, paddingTop: 14 },
  paragraph: { paddingHorizontal: 16, paddingVertical: 14 },
  member: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 64, paddingHorizontal: 16, paddingVertical: 10 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 60, paddingHorizontal: 16, paddingVertical: 10 },
  // A row with a second action at its end: two targets side by side, never one inside the
  // other, so a screen reader reaches both.
  split: { flexDirection: 'row', alignItems: 'center' },
  splitMain: { flex: 1, minHeight: 60, paddingLeft: 16, paddingRight: 8, paddingVertical: 10, justifyContent: 'center' },
  splitEnd: { marginRight: 4 },
  // An icon button at a row's end keeps its 44px target but lines its glyph up with the row's edge.
  rowEnd: { marginRight: -12 },
  control: { paddingHorizontal: 16, paddingVertical: 14 },
  bareInput: { padding: 0, minHeight: 24 },
  count: { minWidth: 72, minHeight: 40, borderRadius: radius.row, paddingHorizontal: 12, paddingVertical: 0, textAlign: 'center' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', padding: 12 },
  cell: { borderRadius: radius.dialog, borderCurve: 'continuous', borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  check: { width: 24, height: 24, borderRadius: 12, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
  adminTag: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: radius.item, overflow: 'hidden', flexShrink: 0 },
  dayBtn: { flex: 1, maxWidth: 44, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  cta: { marginHorizontal: PAGE_INSET, marginTop: 24 },
  sheetForm: { flexGrow: 0, flexShrink: 1, marginHorizontal: 4 },
  sheetCta: { paddingHorizontal: 20, paddingTop: 8 },
  footBar: { paddingHorizontal: PAGE_INSET, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth },
})

interface BrowserFrame { mime: string; data: string; url?: string; title?: string }

export function BotBrowser({ bot, navigation }: { bot: Bot; navigation: { goBack: () => void } }) {
  const { p, dark } = useTheme()
  const { team, call } = useTeam()
  const active = useForegroundActive()
  const [frame, setFrame] = useState<BrowserFrame | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pollerRef = useRef<ChainedPoller | null>(null)
  const mountedRef = useRef(true)
  const fetchSeqRef = useRef(0)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const hold = (team as { browserHolds?: Record<string, { by?: string; reason?: string; note?: string; callId?: string }> } | null)?.browserHolds?.[bot.id]
  useEffect(() => {
    let cancelled = false
    const poller = startChainedPoll({
      task: async () => {
        const seq = ++fetchSeqRef.current
        try {
          const v = await call('browser-frame', { botId: bot.id })
          if (cancelled || !mountedRef.current || fetchSeqRef.current !== seq) return
          setFrame(v as BrowserFrame)
          setError(null)
        } catch (f) {
          if (cancelled || !mountedRef.current || fetchSeqRef.current !== seq) return
          const failure = f as { code?: string; message?: string }
          setError(failure?.code === 'bot/not-found' ? t('This Bot has no open browser') : failure?.message ?? String(f))
        }
      },
      intervalMs: 2000,
      active: false,
    })
    pollerRef.current = poller
    return () => {
      cancelled = true
      fetchSeqRef.current += 1
      poller.stop()
      if (pollerRef.current === poller) pollerRef.current = null
    }
  }, [call, bot.id])
  useEffect(() => {
    pollerRef.current?.setActive(active, { immediate: true })
  }, [active, call, bot.id])
  const act = (endpoint: string, payload: Record<string, unknown>) =>
    void call(endpoint, payload).catch(() => {}).then(() => {
      pollerRef.current?.trigger()
    })
  return (
    <Page>
      <TopBar title={t('Browser')} onBack={() => navigation.goBack()} />
      <ScrollView contentContainerStyle={{ padding: PAGE_INSET }}>
        {frame?.data ? (
          <Image source={{ uri: `data:${frame.mime};base64,${frame.data}` }} style={{ width: '100%', aspectRatio: 0.62, borderRadius: radius.card, backgroundColor: p.hover }} resizeMode="contain" />
        ) : null}
        {frame?.title ? <Text style={[typeScale.settingsRow, { color: p.ink, marginTop: 10 }]}>{frame.title}</Text> : null}
        {frame?.url ? <Text style={[typeScale.small, { color: p.ink3, marginTop: 2 }]} numberOfLines={1}>{frame.url}</Text> : null}
        {error ? <Text style={[typeScale.small, { color: p.danger, marginTop: 12 }]}>{error}</Text> : null}
        {hold?.note ? <Text style={[typeScale.small, { color: p.ink2, marginTop: 12 }]}>{hold.note}</Text> : null}
        {/* A host with Bot browsers off has nothing to take over or stop. */}
        {(team as { browser?: unknown } | null)?.browser === false ? null : <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 16 }}>
          {hold?.callId !== undefined ? (
            <>
              <Button variant="primary" label={t('Done')} onPress={() => act('browser-give-back', { botId: bot.id, outcome: 'done', callId: hold.callId })} />
              <Button label={t('Skip')} onPress={() => act('browser-give-back', { botId: bot.id, outcome: 'skip', callId: hold.callId })} />
            </>
          ) : hold?.by === 'user' ? (
            <Button variant="primary" label={t('Give back')} onPress={() => act('browser-give-back', { botId: bot.id })} />
          ) : (
            <Button label={t('Take over')} onPress={() => act('browser-takeover', { botId: bot.id })} />
          )}
          <Button variant="danger" label={t('Stop')} onPress={() => act('browser-stop', { botId: bot.id })} />
        </View>}
      </ScrollView>
    </Page>
  )
}
