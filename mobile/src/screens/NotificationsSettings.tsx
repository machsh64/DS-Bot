import { useCallback, useEffect, useRef, useState } from 'react'
import { AppState, Linking, PermissionsAndroid, Platform, StyleSheet, Text, View } from 'react-native'
import { readPrefs, writePrefs } from '../store.ts'
import { useTeam } from '../team/context.tsx'
import { describeLiveActivityStatus, type LiveActivityStatus } from '../team/live-activity.ts'
import { clearLiveActivitySession, triggerLiveActivityPreview } from '../team/live-activity-bridge.ts'
import {
  getNativeLiveActivityStatus,
  openNativeLiveActivitySettings,
} from '../team/live-activity-native'
import {
  applyBackgroundDeliveryPrefs,
  getHostPushSyncState,
  resetHostPushSyncState,
  sendTestNotification,
  subscribeHostPushSyncState,
  unregisterHostPushEndpoint,
} from '../team/notification-bridge.ts'
import {
  androidNotificationStatus,
  iosNotificationStatus,
  readNotifyPrefsFromRecord,
  type BackgroundDeliveryMode,
} from '../team/notifications.ts'
import {
  getBackgroundStatus,
  getIosNotificationPermission,
  onUnifiedPushEvent,
  openNotificationChannelSettings,
  registerUnifiedPush,
  requestIgnoreBatteryOptimizations,
  requestIosNotificationPermission,
  unregisterUnifiedPush,
  type BackgroundStatus,
  type IosNotificationPermission,
} from '../team/notifications-native'
import { t } from '../ui/i18n.ts'
import { type as typeScale, useTheme } from '../ui/tokens.ts'
import { OptionSheet } from '../ui/bottom-sheet.tsx'
import { ChoiceRow, Page, PageScroll, Row, Section, SwitchRow } from '../ui/form.tsx'
import { TopBar } from '../ui/top-bar.tsx'

export function NotificationsSettings({ navigation }: any) {
  const { p } = useTheme()
  const { computer, call, hello, online } = useTeam()
  const [rawPrefs, setRawPrefs] = useState<Record<string, string>>({})
  const [granted, setGranted] = useState<boolean | undefined>(undefined)
  const [iosPerm, setIosPerm] = useState<IosNotificationPermission | null>(null)
  const [bgStatus, setBgStatus] = useState<BackgroundStatus | null>(null)
  const [liveStatus, setLiveStatus] = useState<LiveActivityStatus | null>(null)
  const [testSent, setTestSent] = useState<boolean | null>(null)
  const [islandSent, setIslandSent] = useState<boolean | null>(null)
  const [pickingDistributor, setPickingDistributor] = useState(false)
  const [, bumpPushSync] = useState(0)
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([])
  const androidSdk = Platform.OS === 'android' ? Number(Platform.Version) : 0
  const isAndroid = Platform.OS === 'android'
  const isIos = Platform.OS === 'ios'

  useEffect(() => () => {
    for (const id of timersRef.current) clearTimeout(id)
    timersRef.current = []
  }, [])

  const prevAllowedRef = useRef<boolean | undefined>(undefined)

  const refreshStatus = useCallback((syncIfGranted = false, freshLive = false) => {
    if (isAndroid) {
      const checkGranted = androidSdk >= 33
        ? PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS).catch(() => undefined)
        : Promise.resolve(true)
      void Promise.all([checkGranted, getBackgroundStatus(), getNativeLiveActivityStatus(freshLive)]).then(([nextGranted, nextBg, nextLive]) => {
        if (nextGranted !== undefined) setGranted(nextGranted)
        setBgStatus(nextBg)
        setLiveStatus(nextLive)
        const nowAllowed = nextGranted === true && nextBg?.notificationsEnabled !== false
        if (syncIfGranted && prevAllowedRef.current === false && nowAllowed) {
          void applyBackgroundDeliveryPrefs(computer?.name)
        }
        if (nextGranted !== undefined) prevAllowedRef.current = nowAllowed
      })
      return
    }
    if (isIos) {
      void Promise.all([getIosNotificationPermission(), getNativeLiveActivityStatus(freshLive)]).then(([nextPerm, nextLive]) => {
        setIosPerm(nextPerm)
        setLiveStatus(nextLive)
      })
    }
  }, [androidSdk, computer?.name, isAndroid, isIos])

  useEffect(() => {
    void readPrefs().then(setRawPrefs)
    refreshStatus(false, true)
    if (!isAndroid && !isIos) return
    const sub = AppState.addEventListener('change', next => {
      if (next === 'active') refreshStatus(true, true)
    })
    const offUp = isAndroid ? onUnifiedPushEvent(() => refreshStatus(false, false)) : () => {}
    const offSync = isAndroid ? subscribeHostPushSyncState(() => bumpPushSync(n => n + 1)) : () => {}
    return () => { sub.remove(); offUp(); offSync() }
  }, [refreshStatus, isAndroid, isIos])

  const prefs = readNotifyPrefsFromRecord(rawPrefs)
  const updatePref = async (patch: Record<string, string>, syncBg = false) => {
    setRawPrefs(prev => ({ ...prev, ...patch }))
    await writePrefs(patch)
    if (patch.notifyLiveActivity === 'off' || patch.notifyEnabled === 'off') {
      await clearLiveActivitySession()
    }
    if (syncBg && isAndroid) {
      await applyBackgroundDeliveryPrefs(computer?.name)
      refreshStatus(false, true)
    }
  }

  const requestOrOpenPermission = async () => {
    if (isAndroid) {
      if (androidSdk >= 33 && granted !== true) {
        const result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS).catch(() => null)
        if (result === PermissionsAndroid.RESULTS.GRANTED) {
          setGranted(true)
          await applyBackgroundDeliveryPrefs(computer?.name)
          refreshStatus(false, true)
          return
        }
        if (result === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN) {
          await openNotificationChannelSettings(null)
          return
        }
        refreshStatus(false, true)
        return
      }
      await openNotificationChannelSettings(null).catch(() => Linking.openSettings())
      return
    }
    if (isIos) {
      if (iosPerm === 'undetermined') {
        await requestIosNotificationPermission()
        refreshStatus(false, true)
        return
      }
      await Linking.openSettings().catch(() => {})
    }
  }

  const openLiveSettings = async () => {
    if (isAndroid && liveStatus?.channelBlocked === true) {
      await openNotificationChannelSettings('live').catch(() => openNativeLiveActivitySettings())
      return
    }
    const opened = await openNativeLiveActivitySettings()
    if (!opened) {
      await Linking.openSettings().catch(() => {})
    }
  }

  const pickBgMode = (mode: BackgroundDeliveryMode) => {
    void (async () => {
      if ((mode === 'periodic' || mode === 'instant') && (granted === false || bgStatus?.notificationsEnabled === false)) {
        await requestOrOpenPermission()
      }
      await updatePref({ notifyBgMode: mode }, true)
    })()
  }

  const pickDistributor = async (pkg: string) => {
    setPickingDistributor(false)
    resetHostPushSyncState()
    await registerUnifiedPush(pkg).catch(() => {})
    timersRef.current.push(setTimeout(() => refreshStatus(false, false), 400))
  }

  const disableUnifiedPush = async () => {
    setPickingDistributor(false)
    await unregisterUnifiedPush()
    if (hello?.capabilities?.includes('push-register')) {
      void unregisterHostPushEndpoint(computer?.hostDeviceId ?? '', call)
    }
    refreshStatus(false, false)
  }

  const runTest = async () => {
    const ok = await sendTestNotification(computer?.hostDeviceId ?? '')
    setTestSent(ok)
    timersRef.current.push(setTimeout(() => setTestSent(null), 2500))
  }

  const runIslandPreview = async () => {
    const ok = await triggerLiveActivityPreview()
    setIslandSent(ok)
    timersRef.current.push(setTimeout(() => setIslandSent(null), 2500))
  }

  const permLabel = isAndroid
    ? androidNotificationStatus(androidSdk, granted, bgStatus?.notificationsEnabled)
    : isIos
      ? iosNotificationStatus(iosPerm)
      : undefined
  const liveDesc = describeLiveActivityStatus(liveStatus, t)
  const liveToneColor = liveDesc.tone === 'ok' ? p.green : liveDesc.tone === 'warn' ? p.star : p.ink2
  const showLiveAction = liveStatus !== null && (liveStatus.canOpenSettings || liveStatus.channelBlocked === true) && liveDesc.actionLabel !== undefined

  const distributors = bgStatus?.unifiedPushDistributors ?? []
  const activeDist = distributors.find(d => d.packageName === bgStatus?.unifiedPushDistributor)
  const pushSupportedByHost = hello?.capabilities?.includes('push-register') === true
  const hostSyncState = getHostPushSyncState(computer?.hostDeviceId)
  const upSynced = Boolean(bgStatus?.unifiedPushEndpoint) && online && pushSupportedByHost && hostSyncState === 'synced'

  const upStatusText = bgStatus?.unifiedPushEndpoint
    ? (hostSyncState === 'failed'
        ? t('Failed')
        : upSynced
          ? (activeDist?.label ?? t('Active'))
          : t('Pending sync'))
    : bgStatus?.unifiedPushError
      ? t('Failed')
      : bgStatus?.unifiedPushDistributor
        ? t('Connecting…')
        : distributors.length === 0
          ? t('Not installed')
          : t('Off')

  return (
    <Page>
      <TopBar title={t('Notifications')} onBack={() => navigation.goBack()} />
      <PageScroll>
        {isAndroid || isIos ? (
          <Section label={t('System permission')}>
            <Row
              label={t('System notifications')}
              value={permLabel !== undefined ? t(permLabel) : undefined}
              valueColor={permLabel === 'Allowed' ? p.green : permLabel === 'Off' || permLabel === 'Allow' ? p.danger : p.ink2}
              onPress={() => void requestOrOpenPermission()}
            />
            {isAndroid ? (
              <>
                <Row label={t('Needs you channel')} onPress={() => void openNotificationChannelSettings('needs_you')} />
                <Row label={t('Replies channel')} onPress={() => void openNotificationChannelSettings('replies')} />
                <Row label={t('Live Activity channel')} onPress={() => void openNotificationChannelSettings('live')} />
              </>
            ) : null}
          </Section>
        ) : null}

        {isAndroid || isIos ? (
          <Section label={isIos ? t('Dynamic Island & Live Activities') : t('Live Updates & Island')}>
            <SwitchRow
              label={isIos ? t('Live Activities') : t('Live Updates & Island')}
              on={prefs.enabled && prefs.liveActivity}
              onChange={on => void updatePref(on ? { notifyLiveActivity: 'on', notifyEnabled: 'on' } : { notifyLiveActivity: 'off' }, on)}
              />
            <Row
              label={t('Status')}
              value={liveDesc.badge}
              valueColor={liveToneColor}
              onPress={liveStatus?.canOpenSettings || liveStatus?.channelBlocked === true ? () => void openLiveSettings() : undefined}
            />
            {showLiveAction ? (
              <Row
                label={liveDesc.actionLabel!}
                onPress={() => void openLiveSettings()}
              />
            ) : null}
            <View style={styles.noteRow}>
              <Text style={[typeScale.small, { color: liveDesc.tone === 'warn' ? p.star : p.ink2 }]}>
                {liveDesc.detail}
              </Text>
            </View>
            {prefs.liveActivity && prefs.enabled ? (
              <Row
                label={t('Preview on Island')}
                value={islandSent === true ? t('Sent') : islandSent === false ? t('Unavailable') : undefined}
                valueColor={islandSent === true ? p.green : islandSent === false ? p.danger : p.ink2}
                onPress={() => void runIslandPreview()}
              />
            ) : null}
          </Section>
        ) : null}

        <Section label={t('Alerts')}>
          {isAndroid || isIos ? (
            <>
              <SwitchRow
                label={t('Notifications')}
                on={prefs.enabled}
                onChange={on => void updatePref({ notifyEnabled: on ? 'on' : 'off' }, true)}
                />
              {prefs.enabled ? (
                <>
                  <SwitchRow
                    label={t('Needs you')}
                    on={prefs.needsYou}
                    onChange={on => void updatePref({ notifyNeedsYou: on ? 'on' : 'off' })}
                    />
                  <SwitchRow
                    label={t('Replies & completions')}
                    on={prefs.replies}
                    onChange={on => void updatePref({ notifyReplies: on ? 'on' : 'off' })}
                    />
                  <SwitchRow
                    label={t('Group messages')}
                    on={prefs.groups}
                    onChange={on => void updatePref({ notifyGroups: on ? 'on' : 'off' })}
                    />
                  <SwitchRow
                    label={t('Show message preview')}
                    on={prefs.preview}
                    onChange={on => void updatePref({ notifyPreview: on ? 'on' : 'off' })}
                    />
                </>
              ) : null}
            </>
          ) : null}
          <SwitchRow
            label={t('In-app banners')}
            on={prefs.banners}
            onChange={on => void updatePref({ banners: on ? 'on' : 'off' })}
            />
          {isIos && prefs.enabled ? (
            <Row
              label={t('Send test notification')}
              value={testSent === true ? t('Sent') : testSent === false ? t('Blocked') : undefined}
              valueColor={testSent === true ? p.green : testSent === false ? p.danger : p.ink2}
              onPress={() => void runTest()}
            />
          ) : null}
        </Section>

        {isAndroid && prefs.enabled ? (
          <Section label={t('Background delivery')}>
            <ChoiceRow<BackgroundDeliveryMode>
              label={t('Background mode')}
              value={prefs.bgMode}
              onPick={pickBgMode}
              options={[
                { id: 'off', label: t('Off') },
                { id: 'periodic', label: t('Periodic') },
                { id: 'instant', label: t('Instant') },
              ]}
            />
            <Row
              label={t('Unrestricted battery')}
              value={bgStatus?.ignoringBattery ? t('Allowed') : t('Allow')}
              valueColor={bgStatus?.ignoringBattery ? p.green : p.ink2}
              onPress={() => void requestIgnoreBatteryOptimizations()}
            />
            <Row
              label={t('Offline push (UnifiedPush)')}
              value={upStatusText}
              valueColor={upSynced ? p.green : (bgStatus?.unifiedPushError || hostSyncState === 'failed') ? p.danger : p.ink2}
              onPress={distributors.length > 0 || bgStatus?.unifiedPushDistributor ? () => setPickingDistributor(true) : undefined}
            />
            {!pushSupportedByHost && bgStatus?.unifiedPushEndpoint ? (
              <View style={styles.noteRow}>
                <Text style={[typeScale.small, { color: p.star }]}>{t('Update DS Bot on the computer to enable offline push.')}</Text>
              </View>
            ) : null}
            <Row
              label={t('Send test notification')}
              value={testSent === true ? t('Sent') : testSent === false ? t('Blocked') : undefined}
              valueColor={testSent === true ? p.green : testSent === false ? p.danger : p.ink2}
              onPress={() => void runTest()}
            />
          </Section>
        ) : null}
      </PageScroll>
      <OptionSheet repick visible={pickingDistributor} title={t('Offline push (UnifiedPush)')} value={bgStatus?.unifiedPushDistributor ?? undefined} onClose={() => setPickingDistributor(false)}
        options={[
          ...distributors.map(dist => ({ id: dist.packageName, label: dist.label })),
          ...(bgStatus?.unifiedPushDistributor ? [{ id: '', label: t('Turn off offline push'), danger: true }] : []),
        ]}
        onPick={id => void (id === '' ? disableUnifiedPush() : pickDistributor(id))} />
    </Page>
  )
}

const styles = StyleSheet.create({
  noteRow: { paddingHorizontal: 16, paddingVertical: 10 },
})
