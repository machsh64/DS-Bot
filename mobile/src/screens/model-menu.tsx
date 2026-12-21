import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type GestureResponderEvent,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import Svg, { Path } from 'react-native-svg'
import { canCallEndpoint } from '../../../ds-bot/src/shared/browser-endpoints.js'
import { INKS } from '../../../ds-bot/src/shared/inks.js'
import type { Bot } from '../connection.ts'
import { DEMO, useTeam } from '../team/context.tsx'
import {
  badgeOf,
  botEngineOf,
  currentGroupId,
  effortLabel as effortLabelCore,
  effortStops as effortStopsCore,
  engineSwitchPatch,
  filterLocalAgents,
  filterModelGroups,
  groupIdOf,
  groupModels,
  groupOpen,
  isLocalRoute,
  logoOf,
  mergeLocalAgents,
  modelNameOf,
  modelOf as modelOfCore,
  modelsFor,
  normalizeLocalAgents,
  resolveModelPick,
  routeOf,
  runModeNotes,
  toggledGroup,
  type LocalAgentEntry,
  type LocalAgentsResponse,
  type ModelItem,
  type Reasoning,
} from '../team/model-picker.ts'
import { t } from '../ui/i18n.ts'
import { CheckIcon, ChevronRightIcon, CloseIcon, SearchIcon } from '../ui/icons.tsx'
import { radius, shadow, type as typeScale, useTheme } from '../ui/tokens.ts'

// The desktop's unified model menu (ds-bot/src/client/model-menu.js + agent-cards.js)
// as a mobile bottom sheet: Models / Local agents tabs, search, collapsible groups,
// cross-engine confirmation (sending changeEngine: true), and thinking-level slider.

export { groupModels }

export function modelOf(bot: Bot, models: ModelItem[]): { ref: string; name: string; provider: string; served: boolean; local: boolean } | undefined {
  return modelOfCore(bot, models, t)
}

export function effortLabel(reasoning: Reasoning | null | undefined, effort: string | undefined): string | undefined {
  return effortLabelCore(reasoning, effort, t)
}

// The thinking levels of one model. The catalog carries them for models Bots use;
// any other ref asks the computer once.
const effortCache = new Map<string, Reasoning | null>()
export function useReasoning(ref: string | undefined, models: ModelItem[]): Reasoning | null | undefined {
  const { call } = useTeam()
  const served = models.find(model => model.ref === ref)?.reasoning
  const [fetched, setFetched] = useState<Reasoning | null | undefined>(ref === undefined ? undefined : effortCache.get(ref))
  useEffect(() => {
    if (ref === undefined || served !== undefined) { setFetched(undefined); return }
    if (effortCache.has(ref)) { setFetched(effortCache.get(ref)); return }
    let live = true
    setFetched(undefined)
    call('efforts', { ref }).then(value => {
      const reasoning = (value as Reasoning)?.efforts ? value as Reasoning : null
      effortCache.set(ref, reasoning)
      if (live) setFetched(reasoning)
    }).catch(() => {})
    return () => { live = false }
  }, [ref, served !== undefined, call])
  return served ?? fetched
}

function ChevronDownIcon({ size = 14, color }: { size?: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke={color} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M5.5 8l4.5 4.5L14.5 8" />
    </Svg>
  )
}

export function AgentMark({ route, name = '', size = 20 }: { route: string; name?: string; size?: number }) {
  const { p } = useTheme()
  const logo = logoOf(route) as { kind: 'image'; src: string } | { kind: 'path'; d: string; hex: string } | undefined
  const badge = badgeOf(route) as [string, string] | undefined
  const corner = Math.max(4, Math.round(size * 0.28))
  if (logo?.kind === 'image') {
    return (
      <Image
        source={{ uri: logo.src }}
        style={{ width: size, height: size, borderRadius: corner }}
        accessibilityElementsHidden
      />
    )
  }
  if (logo?.kind === 'path') {
    const inner = Math.round(size * 0.68)
    return (
      <View
        style={{
          width: size,
          height: size,
          borderRadius: corner,
          backgroundColor: '#ffffff',
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: p.line2,
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Svg width={inner} height={inner} viewBox="0 0 24 24">
          <Path d={logo.d} fill={`#${logo.hex}`} />
        </Svg>
      </View>
    )
  }
  const inks = INKS as Record<string, readonly string[]>
  const bg = badge && inks[badge[1]] ? inks[badge[1]][0] : p.hover
  const fg = badge && inks[badge[1]] ? '#ffffff' : p.ink2
  const glyph = badge ? badge[0] : (name.trim() || '?').slice(0, 2).toUpperCase()
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: corner,
        backgroundColor: bg,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Text style={{ color: fg, fontSize: Math.max(8, Math.round(size * 0.44)), fontWeight: '700', includeFontPadding: false }}>
        {glyph}
      </Text>
    </View>
  )
}

const KNOB = 18
const INSET = 11

export function EffortBar({
  reasoning,
  current,
  onPick,
  disabled = false,
  resetToken = 0,
}: {
  reasoning: Reasoning | null | undefined
  current?: string
  onPick: (effort: string | undefined) => void
  disabled?: boolean
  resetToken?: number
}) {
  const { p } = useTheme()
  const stops = effortStopsCore(reasoning, t)
  const [picked, setPicked] = useState(current)
  const [width, setWidth] = useState(0)
  const dragging = useRef(false)
  useEffect(() => { if (!dragging.current) setPicked(current) }, [current, resetToken])
  if (stops.length === 0) return null
  const hasDefault = (reasoning?.efforts ?? []).some(effort => effort.id === reasoning?.defaultEffort)
  const activeEffort = picked ?? (hasDefault ? reasoning?.defaultEffort : undefined)
  const activeIndex = Math.max(0, stops.findIndex(stop => (stop.effort ?? null) === (activeEffort ?? null)))
  const ratio = stops.length <= 1 ? 1 : activeIndex / (stops.length - 1)
  const span = Math.max(1, width - INSET * 2)
  const stopAt = (event: GestureResponderEvent) => {
    const r = Math.max(0, Math.min(1, (event.nativeEvent.locationX - INSET) / span))
    return stops[Math.round(r * (stops.length - 1))] ?? stops[0]
  }
  const commit = (effort: string | undefined) => {
    if (disabled) { setPicked(current); return }
    setPicked(effort)
    if ((effort ?? null) !== (current ?? null)) onPick(effort)
  }
  return (
    <View style={{ gap: 6, paddingHorizontal: 16, paddingVertical: 10, opacity: disabled ? 0.55 : 1 }} accessibilityRole="adjustable" accessibilityLabel={t('Thinking level')}
      accessibilityValue={{ text: stops[activeIndex].label }}
      accessibilityActions={disabled ? undefined : [{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={event => commit(stops[Math.max(0, Math.min(stops.length - 1, activeIndex + (event.nativeEvent.actionName === 'increment' ? 1 : -1)))].effort)}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, minHeight: 28 }}>
        <Text style={[typeScale.caption, { color: p.ink3, fontWeight: '500' }]}>{t('Thinking level')}</Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1 }}>
          {picked === undefined && hasDefault ? <Text style={[typeScale.caption, { color: p.ink3 }]}>{t('Default')}</Text> : null}
          <Text style={{ fontSize: 13, lineHeight: 18, fontWeight: '600', color: p.accent, flexShrink: 1 }} numberOfLines={1}>{stops[activeIndex].label}</Text>
          {picked !== undefined || !hasDefault ? (
            <Pressable accessibilityRole="button" accessibilityLabel={t('Default')} disabled={disabled || picked === undefined} onPress={() => commit(undefined)} hitSlop={10}
              style={{ width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center', backgroundColor: p.hover, opacity: disabled || picked === undefined ? 0.35 : 1 }}>
              <Text style={{ color: p.ink2, fontSize: 13 }}>↺</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
      <View onLayout={event => setWidth(event.nativeEvent.layout.width)} style={{ height: 32, justifyContent: 'center' }}
        onStartShouldSetResponder={() => !disabled} onMoveShouldSetResponder={() => !disabled} onResponderTerminationRequest={() => false}
        onResponderGrant={event => { if (disabled) return; dragging.current = true; setPicked(stopAt(event).effort) }}
        onResponderMove={event => { if (!disabled) setPicked(stopAt(event).effort) }}
        onResponderRelease={event => { dragging.current = false; commit(stopAt(event).effort) }}
        onResponderTerminate={() => { dragging.current = false; setPicked(current) }}>
        <View pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0, top: 6, bottom: 6, borderRadius: 999, backgroundColor: p.hover, borderWidth: StyleSheet.hairlineWidth, borderColor: p.line }} />
        <View pointerEvents="none" style={{ position: 'absolute', left: 0, top: 6, bottom: 6, width: INSET * 2 + span * ratio, borderRadius: 999, backgroundColor: p.accent }} />
        {stops.map((stop, index) => {
          const at = stops.length <= 1 ? 1 : index / (stops.length - 1)
          return <View key={stop.effort ?? 'default'} pointerEvents="none" style={{ position: 'absolute', left: INSET + span * at - 2, width: 4, height: 4, borderRadius: 2, backgroundColor: at <= ratio + 0.001 ? 'rgba(255,255,255,0.65)' : p.ink3, opacity: at <= ratio + 0.001 ? 1 : 0.45 }} />
        })}
        <View pointerEvents="none" style={{ position: 'absolute', left: INSET + span * ratio - KNOB / 2, width: KNOB, height: KNOB, borderRadius: KNOB / 2, backgroundColor: '#fff', shadowColor: '#000', shadowOpacity: 0.2, shadowRadius: 3, shadowOffset: { width: 0, height: 1 }, elevation: 2 }} />
      </View>
    </View>
  )
}

function useLocalAgents(wanted: boolean) {
  const { call, refresh: refreshTeam } = useTeam()
  const [view, setView] = useState<LocalAgentsResponse | null>(null)
  const [scanning, setScanning] = useState(false)
  const genRef = useRef(0)
  const canQuery = DEMO || canCallEndpoint('local-agents', Platform.OS)
  const load = useCallback((endpoint: 'local-agents' | 'local-agent-refresh') => {
    if (!canQuery) {
      setView(prev => prev ?? { detected: [], profiles: [], custom: [] })
      return Promise.resolve()
    }
    const mine = ++genRef.current
    setScanning(true)
    return call(endpoint)
      .then((next) => {
        if (genRef.current === mine) setView((next as LocalAgentsResponse) ?? { detected: [], profiles: [], custom: [] })
        if (endpoint === 'local-agent-refresh') refreshTeam?.()
      })
      .catch(() => {
        if (genRef.current === mine) setView(prev => prev ?? { detected: [], profiles: [], custom: [] })
      })
      .finally(() => {
        if (genRef.current === mine) setScanning(false)
      })
  }, [call, canQuery, refreshTeam])
  useEffect(() => {
    if (wanted) void load('local-agents')
    return () => { genRef.current += 1 }
  }, [wanted, load])
  const agents = useMemo(() => normalizeLocalAgents(view), [view])
  return {
    agents,
    known: !canQuery || view !== null,
    scanning,
    canQuery,
    refresh: () => load('local-agent-refresh'),
  }
}

function targetSummary(target: string, models: readonly ModelItem[], agent?: LocalAgentEntry): string {
  const served = models.find(m => m.ref === target)
  const [provider, ...rest] = target.split('/')
  const name = served !== undefined
    ? modelNameOf(served, t)
    : (rest.join('/') === 'default' && isLocalRoute(target) ? t('CLI default') : rest.join('/'))
  const providerName = agent?.name ?? served?.providerName ?? provider
  return [providerName, name].filter(Boolean).join(' · ')
}

export interface ModelSheetContentProps {
  bot?: Bot
  current?: string
  fallback?: string
  onPick?: (ref: string) => void
  onManage?: () => void
  onClose: () => void
  onSaved?: () => void
  onBusyChange?: (busy: boolean) => void
}

// The sheet body inside a <Modal>: segmented Models / Local agents tabs, search,
// collapsible provider & CLI groups, inline cross-engine confirmation, visible error
// alerts, and Thinking level footer.
export function ModelSheetContent({ bot, current, fallback, onPick, onManage, onClose, onSaved, onBusyChange }: ModelSheetContentProps) {
  const { p } = useTheme()
  const { team, call, refresh: refreshTeam } = useTeam()
  const insets = useSafeAreaInsets()
  const allModels = (team?.models ?? []) as ModelItem[]
  const effectiveCurrent = current ?? (bot ? (bot.model ?? bot.appliedModel) : undefined)
  const currentEngine = bot ? botEngineOf(bot) : (isLocalRoute(effectiveCurrent) ? routeOf(effectiveCurrent) : undefined)
  const [tab, setTab] = useState<'model' | 'local'>(() => (isLocalRoute(effectiveCurrent) ? 'local' : 'model'))
  const [query, setQuery] = useState('')
  const [manualProviders, setManualProviders] = useState<Record<string, boolean>>({})
  const [manualAgents, setManualAgents] = useState<Record<string, boolean>>({})
  const [pending, setPending] = useState<{ target: string; agent?: LocalAgentEntry } | null>(null)
  const [savingKey, setSavingKey] = useState<string | null>(null)
  const [effortReset, setEffortReset] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [readingRoute, setReadingRoute] = useState('')
  const savingLockRef = useRef(false)
  const probedRoutes = useRef(new Set<string>())
  const mounted = useRef(true)
  const onBusyChangeRef = useRef(onBusyChange)
  onBusyChangeRef.current = onBusyChange
  useEffect(() => () => {
    mounted.current = false
    onBusyChangeRef.current?.(false)
  }, [])

  // Drop any staged engine switch if the Bot or its engine changed elsewhere (desktop parity).
  useEffect(() => {
    setPending(null)
    setError(null)
  }, [bot?.id, currentEngine])

  const localAgents = useLocalAgents(tab === 'local')
  const builtInModels = useMemo(() => modelsFor(allModels) as ModelItem[], [allModels])
  const trimmed = query.trim()
  const filtering = trimmed.length > 0

  const canReadAgentModels = DEMO || canCallEndpoint('local-agent-models', Platform.OS)
  const readAgentModels = useCallback((route: string) => {
    if (!route || !canReadAgentModels || probedRoutes.current.has(route)) return
    probedRoutes.current.add(route)
    setReadingRoute(route)
    void call('local-agent-models', { route })
      .then(() => { refreshTeam?.() })
      .catch(() => {})
      .finally(() => {
        if (mounted.current) setReadingRoute(prev => (prev === route ? '' : prev))
      })
  }, [call, canReadAgentModels, refreshTeam])

  // Refresh catalog on sheet open, matching desktop's ModelMenu.opened().
  useEffect(() => {
    if (tab === 'local') {
      if (currentEngine) readAgentModels(currentEngine)
    } else if (DEMO || canCallEndpoint('models', Platform.OS)) {
      effortCache.clear()
      void call('models').then(() => { refreshTeam?.() }).catch(() => {})
    }
  }, [tab, currentEngine, call, refreshTeam, readAgentModels])

  const modelGroups = useMemo(() => filterModelGroups(builtInModels, trimmed, t), [builtInModels, trimmed])
  const activeProviderId = useMemo(() => currentGroupId(modelGroups, effectiveCurrent), [modelGroups, effectiveCurrent])

  const mergedLocal = useMemo(
    () => mergeLocalAgents(localAgents.agents, allModels, currentEngine),
    [localAgents.agents, allModels, currentEngine],
  )
  const localGroups = useMemo(
    () => filterLocalAgents(mergedLocal, allModels, trimmed, t),
    [mergedLocal, allModels, trimmed],
  )

  // Auto-probe when a single local CLI is auto-expanded.
  const autoExpandRoute = tab === 'local' && !filtering && !currentEngine && localGroups.length === 1 && manualAgents[localGroups[0].agent.route] === undefined
    ? localGroups[0].agent.route
    : undefined
  useEffect(() => {
    if (autoExpandRoute) readAgentModels(autoExpandRoute)
  }, [autoExpandRoute, readAgentModels])

  const activeModel = bot ? modelOf(bot, allModels) : undefined
  const reasoning = useReasoning(bot ? activeModel?.ref : undefined, allModels)
  const hasEfforts = bot !== undefined && activeModel !== undefined && effortStopsCore(reasoning, t).length > 0

  const persist = async (patch: Record<string, unknown>, targetKey: string, closeOnSuccess: boolean) => {
    if (bot === undefined || savingLockRef.current) {
      if (targetKey.startsWith('effort:')) setEffortReset(n => n + 1)
      return
    }
    savingLockRef.current = true
    onBusyChange?.(true)
    setSavingKey(targetKey)
    setError(null)
    try {
      await call('update-bot', { id: bot.id, ...patch })
      refreshTeam?.()
      if (!mounted.current) return
      savingLockRef.current = false
      onBusyChange?.(false)
      setSavingKey(null)
      setPending(null)
      onSaved?.()
      if (closeOnSuccess) onClose()
    } catch (failure) {
      if (!mounted.current) return
      savingLockRef.current = false
      onBusyChange?.(false)
      setSavingKey(null)
      if (targetKey.startsWith('effort:')) setEffortReset(n => n + 1)
      setError(failure instanceof Error ? failure.message : String(failure))
    }
  }

  const handlePick = (ref: string, agent?: LocalAgentEntry) => {
    if (savingLockRef.current) return
    if (onPick !== undefined || bot === undefined) {
      onPick?.(ref)
      onClose()
      return
    }
    const resolution = resolveModelPick(bot, ref, true)
    if (resolution.kind === 'noop') {
      onClose()
      return
    }
    if (resolution.kind === 'confirm') {
      setError(null)
      setPending({ target: resolution.target, agent })
      return
    }
    void persist(resolution.patch, ref, true)
  }

  const confirmSwitch = () => {
    if (bot === undefined || pending === null || savingLockRef.current) return
    const patch = engineSwitchPatch(bot, pending.target)
    void persist(patch, pending.target, true)
  }

  const switchTab = (next: 'model' | 'local') => {
    if (next === tab || savingLockRef.current) return
    setTab(next)
    setQuery('')
    setPending(null)
    setError(null)
  }

  const isAgentOpen = (route: string) => {
    if (filtering) return true
    if (manualAgents[route] !== undefined) return manualAgents[route]
    if (currentEngine) return route === currentEngine
    return localGroups.length === 1
  }

  const toggleAgent = (route: string, open: boolean) => {
    const next = !open
    setManualAgents(prev => ({ ...prev, [route]: next }))
    if (next) readAgentModels(route)
  }

  const refreshLocalAgents = () => {
    probedRoutes.current.clear()
    void localAgents.refresh().then(() => {
      if (!mounted.current) return
      const routes = new Set<string>()
      if (currentEngine) routes.add(currentEngine)
      if (autoExpandRoute) routes.add(autoExpandRoute)
      for (const [route, open] of Object.entries(manualAgents)) {
        if (open) routes.add(route)
      }
      for (const route of routes) readAgentModels(route)
    })
  }

  const openManage = () => {
    if (onManage === undefined || savingLockRef.current) return
    onClose()
    setTimeout(onManage, 0)
  }

  const showSearch = tab === 'local' ? mergedLocal.length > 0 : builtInModels.length > 0

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      style={styles.modalWrap}
    >
      <Pressable style={styles.scrim} onPress={savingKey === null ? onClose : undefined} accessibilityLabel={t('Close')} />
      <View style={[styles.sheet, { backgroundColor: p.card, paddingBottom: Math.max(insets.bottom, 8) + 6 }]}>
        <View style={[styles.grab, { backgroundColor: p.line2 }]} />

        {pending !== null && bot !== undefined ? (
          <ScrollView contentContainerStyle={styles.confirmWrap} keyboardShouldPersistTaps="handled">
            <View style={styles.confirmHead}>
              {isLocalRoute(pending.target) ? (
                <AgentMark route={routeOf(pending.target)} name={pending.agent?.name ?? ''} size={28} />
              ) : null}
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={[typeScale.headerTitle, { color: p.ink, fontSize: 16, lineHeight: 22 }]}>
                  {t('Change what {name} runs on?', { name: bot.name })}
                </Text>
                <Text style={[typeScale.small, { color: p.ink2, marginTop: 2 }]} numberOfLines={1}>
                  {targetSummary(pending.target, allModels, pending.agent)}
                </Text>
              </View>
            </View>

            <View style={styles.notesList}>
              {runModeNotes({ bot, rooms: team?.rooms, target: pending.target, agent: pending.agent, translate: t }).map(note => (
                <View key={note} style={styles.noteRow}>
                  <Text style={[typeScale.small, { color: p.ink3 }]}>•</Text>
                  <Text style={[typeScale.small, { color: p.ink2, flex: 1 }]}>{note}</Text>
                </View>
              ))}
            </View>

            {error !== null ? (
              <Text accessibilityRole="alert" style={[typeScale.small, { color: p.danger, marginTop: 8 }]}>
                {error}
              </Text>
            ) : null}

            <View style={styles.confirmActions}>
              <Pressable
                accessibilityRole="button"
                disabled={savingKey !== null}
                onPress={confirmSwitch}
                style={({ pressed }) => [
                  styles.confirmPrimary,
                  { backgroundColor: p.accent, opacity: savingKey !== null ? 0.65 : pressed ? 0.88 : 1 },
                ]}
              >
                {savingKey !== null ? <ActivityIndicator size="small" color={p.accentInk} /> : null}
                <Text style={[typeScale.settingsRow, { color: p.accentInk, fontWeight: '600', fontSize: 15 }]}>
                  {savingKey !== null ? t('Switching…') : t('Change and start a new part')}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={savingKey !== null}
                onPress={() => { setPending(null); setError(null) }}
                style={({ pressed }) => [
                  styles.confirmSecondary,
                  { backgroundColor: pressed ? p.active : p.hover, opacity: savingKey !== null ? 0.5 : 1 },
                ]}
              >
                <Text style={[typeScale.settingsRow, { color: p.ink, fontWeight: '500', fontSize: 15 }]}>
                  {t('Cancel')}
                </Text>
              </Pressable>
            </View>
          </ScrollView>
        ) : (
          <>
            <View style={styles.headerControls}>
              <View style={[styles.segmented, { backgroundColor: p.hover }]}>
                <Pressable
                  accessibilityRole="tab"
                  accessibilityState={{ selected: tab === 'model' }}
                  onPress={() => switchTab('model')}
                  style={[styles.segBtn, tab === 'model' ? [{ backgroundColor: p.card }, shadow(1)] : null]}
                >
                  <Text style={[typeScale.small, { color: tab === 'model' ? p.ink : p.ink2, fontWeight: tab === 'model' ? '600' : '500' }]}>
                    {t('Models')}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="tab"
                  accessibilityState={{ selected: tab === 'local' }}
                  onPress={() => switchTab('local')}
                  style={[styles.segBtn, tab === 'local' ? [{ backgroundColor: p.card }, shadow(1)] : null]}
                >
                  <Text style={[typeScale.small, { color: tab === 'local' ? p.ink : p.ink2, fontWeight: tab === 'local' ? '600' : '500' }]}>
                    {t('Local agents')}
                  </Text>
                </Pressable>
              </View>

              {showSearch ? (
                <View style={[styles.searchBox, { backgroundColor: p.hover }]}>
                  <SearchIcon size={15} color={p.ink3} />
                  <TextInput
                    value={query}
                    onChangeText={setQuery}
                    placeholder={tab === 'local' ? t('Search local agents') : t('Search models')}
                    placeholderTextColor={p.ink3}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[styles.searchInput, { color: p.ink }]}
                  />
                  {query.length > 0 ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t('Clear')}
                      hitSlop={8}
                      onPress={() => setQuery('')}
                      style={styles.clearBtn}
                    >
                      <CloseIcon size={14} color={p.ink3} />
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
            </View>

            {error !== null ? (
              <View style={[styles.errorBanner, { backgroundColor: p.hover, borderColor: p.danger }]}>
                <Text accessibilityRole="alert" style={[typeScale.small, { color: p.danger }]}>{error}</Text>
              </View>
            ) : null}

            <ScrollView style={styles.scroll} keyboardShouldPersistTaps="handled">
              {tab === 'model' ? (
                modelGroups.length === 0 ? (
                  <Text style={[typeScale.small, styles.emptyText, { color: p.ink3 }]}>
                    {filtering ? t('No matching models.') : t('No models are set up in DeepSeek Harness yet.')}
                  </Text>
                ) : (
                  modelGroups.map(([provider, list], index) => {
                    const id = groupIdOf(list)
                    const open = groupOpen({ id, index, currentId: activeProviderId, filtering, manual: manualProviders })
                    return (
                      <View key={`group:${id || provider}`}>
                        {filtering ? (
                          <View style={styles.groupHeadingStatic}>
                            <Text style={[typeScale.caption, { color: p.ink3, fontWeight: '600' }]}>{provider}</Text>
                          </View>
                        ) : (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityState={{ expanded: open }}
                            onPress={() => setManualProviders(prev => toggledGroup(prev, id, open))}
                            style={({ pressed }) => [styles.groupHeading, pressed && { backgroundColor: p.hover }]}
                          >
                            <View style={{ transform: [{ rotate: open ? '90deg' : '0deg' }] }}>
                              <ChevronRightIcon size={14} color={p.ink3} />
                            </View>
                            <Text style={[typeScale.caption, { color: p.ink2, fontWeight: '600', flex: 1 }]} numberOfLines={1}>
                              {provider}
                            </Text>
                            <Text style={[typeScale.caption, { color: p.ink3 }]}>{list.length}</Text>
                          </Pressable>
                        )}
                        {open ? list.map(item => {
                          const checked = item.ref === effectiveCurrent
                          const busy = savingKey === item.ref
                          return (
                            <Pressable
                              key={item.ref}
                              accessibilityRole="radio"
                              accessibilityState={{ checked, disabled: savingKey !== null }}
                              disabled={savingKey !== null}
                              onPress={() => handlePick(item.ref)}
                              style={({ pressed }) => [styles.row, styles.modelRow, pressed && { backgroundColor: p.hover }]}
                            >
                              <Text style={[typeScale.settingsRow, { color: p.ink, flex: 1, fontSize: 15 }]} numberOfLines={1}>
                                {modelNameOf(item, t)}
                              </Text>
                              {item.needsKey ? <Text style={[typeScale.caption, { color: p.ink3 }]}>{t('Needs an API key')}</Text> : null}
                              {item.ref === fallback ? <Text style={[typeScale.caption, { color: p.ink3 }]}>{t('Default')}</Text> : null}
                              {busy ? <ActivityIndicator size="small" color={p.accent} /> : checked ? <CheckIcon color={p.accent} /> : null}
                            </Pressable>
                          )
                        }) : null}
                      </View>
                    )
                  })
                )
              ) : (
                !localAgents.known && mergedLocal.length === 0 ? (
                  <View style={styles.emptyWrap}>
                    <ActivityIndicator size="small" color={p.ink3} />
                    <Text style={[typeScale.small, { color: p.ink3, marginTop: 8 }]}>{t('Looking for agent CLIs…')}</Text>
                  </View>
                ) : mergedLocal.length === 0 ? (
                  <View style={styles.emptyWrap}>
                    <Text style={[typeScale.small, { color: p.ink3 }]}>
                      {localAgents.scanning ? t('Looking for agent CLIs…') : t('No agent CLIs found')}
                    </Text>
                    {localAgents.canQuery ? (
                      <Pressable
                        accessibilityRole="button"
                        disabled={localAgents.scanning}
                        onPress={refreshLocalAgents}
                        style={({ pressed }) => [styles.refreshPill, { backgroundColor: pressed ? p.active : p.hover }]}
                      >
                        <Text style={[typeScale.small, { color: p.ink, fontWeight: '500' }]}>{t('Refresh')}</Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : localGroups.length === 0 ? (
                  <Text style={[typeScale.small, styles.emptyText, { color: p.ink3 }]}>{t('No matching local agents.')}</Text>
                ) : (
                  localGroups.map(({ agent, models }) => {
                    const open = isAgentOpen(agent.route)
                    const dotColor = agent.signedIn === true ? p.green : agent.signedIn === false ? p.warn : undefined
                    return (
                      <View key={`cli:${agent.route}`}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{ expanded: open }}
                          disabled={filtering}
                          onPress={() => toggleAgent(agent.route, open)}
                          style={({ pressed }) => [styles.groupHeading, !filtering && pressed && { backgroundColor: p.hover }]}
                        >
                          {!filtering ? (
                            <View style={{ transform: [{ rotate: open ? '90deg' : '0deg' }] }}>
                              <ChevronRightIcon size={14} color={p.ink3} />
                            </View>
                          ) : null}
                          <AgentMark route={agent.route} name={agent.name} size={18} />
                          <Text style={[typeScale.caption, { color: p.ink2, fontWeight: '600', flex: 1 }]} numberOfLines={1}>
                            {agent.name}
                          </Text>
                          {agent.signedIn === false ? (
                            <Text style={[typeScale.caption, { color: p.warn }]}>{t('Not signed in')}</Text>
                          ) : null}
                          {dotColor !== undefined ? <View style={[styles.statusDot, { backgroundColor: dotColor }]} /> : null}
                        </Pressable>
                        {open ? (
                          <>
                            {models.map(item => {
                              const checked = item.ref === effectiveCurrent
                              const busy = savingKey === item.ref
                              return (
                                <Pressable
                                  key={item.ref}
                                  accessibilityRole="radio"
                                  accessibilityState={{ checked, disabled: savingKey !== null }}
                                  disabled={savingKey !== null}
                                  onPress={() => handlePick(item.ref, agent)}
                                  style={({ pressed }) => [styles.row, styles.cliModelRow, pressed && { backgroundColor: p.hover }]}
                                >
                                  <Text style={[typeScale.settingsRow, { color: p.ink, flex: 1, fontSize: 15 }]} numberOfLines={1}>
                                    {modelNameOf(item, t)}
                                  </Text>
                                  {busy ? <ActivityIndicator size="small" color={p.accent} /> : checked ? <CheckIcon color={p.accent} /> : null}
                                </Pressable>
                              )
                            })}
                            {readingRoute === agent.route ? (
                              <Text style={[typeScale.caption, { color: p.ink3, paddingLeft: 38, paddingBottom: 8 }]}>
                                {t('Reading models…')}
                              </Text>
                            ) : null}
                          </>
                        ) : null}
                      </View>
                    )
                  })
                )
              )}
            </ScrollView>

            {hasEfforts ? (
              <View style={{ borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: p.line, marginTop: 4 }}>
                <EffortBar
                  reasoning={reasoning}
                  current={reasoning?.efforts?.some(e => e.id === bot?.effort) ? bot?.effort : undefined}
                  disabled={savingKey !== null}
                  resetToken={effortReset}
                  onPick={effort => { void persist({ effort: effort ?? null }, `effort:${effort ?? 'default'}`, false) }}
                />
              </View>
            ) : null}

            {tab === 'model' && onManage !== undefined ? (
              <Pressable
                accessibilityRole="button"
                disabled={savingKey !== null}
                onPress={openManage}
                style={({ pressed }) => [styles.row, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: p.line }, pressed && { backgroundColor: p.hover }]}
              >
                <Text style={[typeScale.settingsRow, { color: p.ink, flex: 1, fontSize: 15 }]}>{t('Models and providers…')}</Text>
                <ChevronRightIcon color={p.ink3} />
              </Pressable>
            ) : null}

            {tab === 'local' && localAgents.canQuery && mergedLocal.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                disabled={localAgents.scanning}
                onPress={refreshLocalAgents}
                style={({ pressed }) => [styles.row, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: p.line }, pressed && { backgroundColor: p.hover }]}
              >
                <Text style={[typeScale.settingsRow, { color: p.ink2, flex: 1, fontSize: 15 }]}>{t('Refresh')}</Text>
                {localAgents.scanning ? <ActivityIndicator size="small" color={p.ink3} /> : null}
              </Pressable>
            ) : null}
          </>
        )}
      </View>
    </KeyboardAvoidingView>
  )
}

// A model picker for a Bot that does not exist yet (Create new Bot): supports both
// built-in models and local agents with the same unified sheet.
export function ModelPicker({ current, onPick }: { current?: string; onPick: (ref: string) => void }) {
  const { p } = useTheme()
  const { team } = useTeam()
  const [open, setOpen] = useState(false)
  const models = (team?.models ?? []) as ModelItem[]
  const chosen = current ? modelOf({ id: '', name: '', model: current }, models) : undefined
  return (
    <>
      <Pressable accessibilityRole="button" accessibilityLabel={t('Model')} onPress={() => setOpen(true)}
        style={[styles.trigger, { backgroundColor: p.card, borderColor: p.line }]}>
        {chosen?.local ? <AgentMark route={routeOf(chosen.ref)} name={chosen.provider} size={22} /> : null}
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={[typeScale.settingsRow, { color: p.ink, fontWeight: '500' }]} numberOfLines={1}>{chosen?.name ?? t('Choose a model')}</Text>
          {chosen ? <Text style={[typeScale.caption, { color: p.ink3 }]} numberOfLines={1}>{chosen.provider}</Text> : null}
        </View>
        <ChevronDownIcon color={p.ink3} />
      </Pressable>
      <Modal visible={open} transparent animationType="slide" onRequestClose={() => setOpen(false)}>
        {open ? (
          <ModelSheetContent
            current={current}
            fallback={team?.defaultModel}
            onPick={onPick}
            onClose={() => setOpen(false)}
          />
        ) : null}
      </Modal>
    </>
  )
}

// The trigger shows the model name over its provider and thinking level, as on the desktop.
// `inlineEffort` keeps the Thinking slider right under the trigger (for BotDetails).
export function ModelMenu({ bot, onManage, inlineEffort = false }: { bot: Bot; onManage: () => void; inlineEffort?: boolean }) {
  const { p } = useTheme()
  const { team, call, refresh } = useTeam()
  const [open, setOpen] = useState(false)
  const [sheetBusy, setSheetBusy] = useState(false)
  const [effortReset, setEffortReset] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(true)
  const effortGen = useRef(0)
  useEffect(() => () => { mounted.current = false }, [])
  const models = (team?.models ?? []) as ModelItem[]
  const model = modelOf(bot, models)
  const reasoning = useReasoning(model?.ref, models)
  const level = effortLabel(reasoning, bot.effort)
  const catalogForScope = model?.local ? modelsFor(models, model.ref) : modelsFor(models)
  const missing = model !== undefined && !model.served && catalogForScope.length > 0
  const hasInlineEffort = inlineEffort && model !== undefined && effortStopsCore(reasoning, t).length > 0

  const saveEffort = (effort: string | undefined) => {
    const mine = ++effortGen.current
    setError(null)
    call('update-bot', { id: bot.id, effort: effort ?? null }).then(
      () => {
        if (!mounted.current || effortGen.current !== mine) return
        setError(null)
        refresh?.()
      },
      (failure: Error) => {
        if (!mounted.current || effortGen.current !== mine) return
        setEffortReset(n => n + 1)
        setError(failure?.message ?? String(failure))
      },
    )
  }

  return (
    <>
      <Pressable accessibilityRole="button" accessibilityLabel={t('Model')} onPress={() => { setError(null); setOpen(true) }}
        style={[styles.trigger, { backgroundColor: p.card, borderColor: missing ? p.danger : p.line }]}>
        {model?.local ? <AgentMark route={routeOf(model.ref)} name={model.provider} size={22} /> : null}
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={[typeScale.settingsRow, { color: p.ink, fontWeight: '500' }]} numberOfLines={1}>{model?.name ?? t('Choose a model')}</Text>
          {model ? (
            <Text style={[typeScale.caption, { color: missing ? p.danger : p.ink3 }]} numberOfLines={1}>
              {missing ? t('{provider} · not available', { provider: model.provider }) : [model.provider, level].filter(Boolean).join(' · ')}
            </Text>
          ) : null}
        </View>
        <ChevronDownIcon color={p.ink3} />
      </Pressable>
      {model ? null : <Text style={[typeScale.small, { color: p.ink3, marginTop: 6 }]}>{t('Pick a model and {name} can start.', { name: bot.name })}</Text>}
      {hasInlineEffort ? (
        <View style={[styles.inlineEffort, { backgroundColor: p.card, borderColor: p.line }]}>
          <EffortBar
            reasoning={reasoning}
            current={reasoning?.efforts?.some(e => e.id === bot.effort) ? bot.effort : undefined}
            resetToken={effortReset}
            onPick={saveEffort}
          />
        </View>
      ) : null}
      {error ? <Text accessibilityRole="alert" style={[typeScale.small, { color: p.danger, marginTop: 6 }]}>{error}</Text> : null}
      <Modal visible={open} transparent animationType="slide" onRequestClose={() => { if (!sheetBusy) setOpen(false) }}>
        {open ? (
          <ModelSheetContent
            bot={bot}
            current={model?.ref}
            fallback={team?.defaultModel}
            onManage={onManage}
            onBusyChange={setSheetBusy}
            onClose={() => setOpen(false)}
          />
        ) : null}
      </Modal>
    </>
  )
}

const styles = StyleSheet.create({
  modalWrap: { flex: 1, justifyContent: 'flex-end' },
  trigger: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 52, borderRadius: radius.card, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 14, paddingVertical: 8 },
  inlineEffort: { marginTop: 8, borderRadius: radius.card, borderWidth: StyleSheet.hairlineWidth },
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.32)' },
  sheet: { borderTopLeftRadius: 18, borderTopRightRadius: 18, paddingTop: 8, maxHeight: '84%' },
  grab: { alignSelf: 'center', width: 36, height: 4, borderRadius: 2, marginBottom: 8 },
  headerControls: { paddingHorizontal: 14, paddingBottom: 8, gap: 8 },
  segmented: { flexDirection: 'row', borderRadius: 10, padding: 3, gap: 3 },
  segBtn: { flex: 1, minHeight: 36, borderRadius: 8, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10 },
  searchBox: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 40, borderRadius: radius.row, paddingHorizontal: 12 },
  searchInput: { flex: 1, fontSize: 15, paddingVertical: 6 },
  clearBtn: { width: 24, height: 24, alignItems: 'center', justifyContent: 'center' },
  errorBanner: { marginHorizontal: 14, marginBottom: 8, paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.row, borderWidth: StyleSheet.hairlineWidth },
  scroll: { maxHeight: 390 },
  groupHeading: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, paddingHorizontal: 16 },
  groupHeadingStatic: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 46, paddingHorizontal: 16 },
  modelRow: { paddingLeft: 32 },
  cliModelRow: { paddingLeft: 38 },
  statusDot: { width: 7, height: 7, borderRadius: 4 },
  emptyText: { textAlign: 'center', paddingVertical: 28, paddingHorizontal: 20 },
  emptyWrap: { alignItems: 'center', paddingVertical: 28, paddingHorizontal: 20, gap: 10 },
  refreshPill: { minHeight: 40, paddingHorizontal: 16, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
  confirmWrap: { paddingHorizontal: 18, paddingTop: 8, paddingBottom: 12 },
  confirmHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  notesList: { marginTop: 14, gap: 6 },
  noteRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  confirmActions: { marginTop: 18, gap: 8 },
  confirmPrimary: { minHeight: 46, borderRadius: radius.card, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingHorizontal: 16 },
  confirmSecondary: { minHeight: 44, borderRadius: radius.card, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16 },
})
