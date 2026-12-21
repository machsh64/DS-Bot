import { useCallback, useEffect, useState } from 'react'
import { AppState, PermissionsAndroid, Platform, ScrollView, Switch } from 'react-native'
import { useTeam } from '../team/context.tsx'
import { useAppUpdate } from '../team/app-update-store.ts'
import { loadCloudSession, onCloudAuthChange, type StoredCloudSession } from '../team/cloud-auth.ts'
import { androidNotificationStatus, iosNotificationStatus, readNotifyPrefsFromRecord } from '../team/notifications.ts'
import {
  areSystemNotificationsEnabled,
  getIosNotificationPermission,
  type IosNotificationPermission,
} from '../team/notifications-native'
import { t, getLang, setLang } from '../ui/i18n.ts'
import { onPrefsChange, readPrefs, writePrefs } from '../store.ts'
import { enterMode } from './chat/enter-key.ts'
import { useTheme } from '../ui/tokens.ts'
import { SettingsChoice as Choice, SettingsRow as Row, SettingsSection as Section } from './settings-primitives.tsx'

export function Settings({ navigation }: { navigation?: any }) {
  const { p } = useTheme()
  const { computer, authError } = useTeam()
  const appUpdate = useAppUpdate()
  const [prefs, setPrefs] = useState<Record<string, string>>({})
  const [cloudSession, setCloudSession] = useState<StoredCloudSession | null>(null)
  const [, bump] = useState(0)
  const androidSdk = Platform.OS === 'android' ? Number(Platform.Version) : 0
  const [notifAllowed, setNotifAllowed] = useState<boolean | undefined>(undefined)
  const [systemNotifEnabled, setSystemNotifEnabled] = useState<boolean | undefined>(undefined)
  const [iosNotifPerm, setIosNotifPerm] = useState<IosNotificationPermission | null>(null)
  const refreshNotif = useCallback(() => {
    if (Platform.OS === 'android') {
      if (androidSdk >= 33) {
        void PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS).then(setNotifAllowed, () => {})
      } else {
        setNotifAllowed(true)
      }
      void areSystemNotificationsEnabled().then(setSystemNotifEnabled, () => {})
    } else if (Platform.OS === 'ios') {
      void getIosNotificationPermission().then(setIosNotifPerm, () => {})
    }
  }, [androidSdk])
  useEffect(() => {
    const load = () => void readPrefs().then(setPrefs)
    const loadAccount = () => void loadCloudSession().then(setCloudSession)
    load()
    loadAccount()
    refreshNotif()
    const offPrefs = onPrefsChange(load)
    const offAccount = onCloudAuthChange(loadAccount)
    const offFocus = typeof navigation?.addListener === 'function' ? navigation.addListener('focus', () => { refreshNotif(); loadAccount() }) : undefined
    if (Platform.OS === 'web') return () => { offPrefs(); offAccount(); offFocus?.() }
    const sub = AppState.addEventListener('change', next => { if (next === 'active') refreshNotif() })
    return () => { offPrefs(); offAccount(); offFocus?.(); sub.remove() }
  }, [navigation, refreshNotif])
  const set = (key: string, value: string) => { const next = { ...prefs, [key]: value }; setPrefs(next); void writePrefs({ [key]: value }) }
  const theme = prefs.theme ?? 'system'
  const lang = getLang()
  const notifyPrefs = readNotifyPrefsFromRecord(prefs)
  const permStatus = Platform.OS === 'android'
    ? androidNotificationStatus(androidSdk, notifAllowed, systemNotifEnabled)
    : Platform.OS === 'ios'
      ? iosNotificationStatus(iosNotifPerm)
      : undefined
  const notifSummary = (() => {
    if (!notifyPrefs.enabled) return t('Off')
    if (Platform.OS === 'android') {
      if (permStatus === 'Allow' || permStatus === 'Off') return t(permStatus)
      if (notifyPrefs.bgMode === 'instant') return t('Instant')
      if (notifyPrefs.bgMode === 'periodic') return t('Periodic')
      return t('On')
    }
    if (Platform.OS === 'ios') {
      if (permStatus === 'Allow' || permStatus === 'Off') return t(permStatus)
      return t('On')
    }
    return notifyPrefs.banners ? t('On') : t('Off')
  })()
  const updateSummary = (() => {
    if (appUpdate.phase === 'ready') return t('Ready to install')
    if (appUpdate.phase === 'downloading') {
      const pct = appUpdate.progress >= 0 ? Math.round(appUpdate.progress * 100) : null
      return pct !== null ? t('Downloading {pct}%', { pct }) : t('Downloading…')
    }
    if (appUpdate.hasUpdate && appUpdate.release) return t('{version} available', { version: appUpdate.release.version })
    return `v${appUpdate.currentVersion}`
  })()
  const accountSummary = cloudSession
    ? (cloudSession.user?.displayName || cloudSession.user?.email || t('Signed in'))
    : (authError ? t('Sign in required') : t('Sign in'))
  return (
    <ScrollView contentContainerStyle={{ paddingBottom: 40 }}>
      <Section label={t('Phone')}>
        <Row label={t('Computers')} value={computer?.name ?? ''} onPress={() => navigation?.navigate('Computers')} />
        <Row
          label={t('DS Bot')}
          value={accountSummary}
          valueColor={!cloudSession && authError ? p.danger : undefined}
          onPress={() => navigation?.navigate('Account')}
        />
        <Choice label={t('Appearance')} value={theme as 'system' | 'light' | 'dark'} onPick={next => set('theme', next)}
          options={[{ id: 'system', label: t('System') }, { id: 'light', label: t('Light') }, { id: 'dark', label: t('Dark') }]} />
        <Choice label={t('Language')} value={lang as 'system' | 'zh' | 'en'} onPick={next => { set('lang', next); setLang(next); bump(v => v + 1) }}
          options={[{ id: 'system', label: t('Follow system') }, { id: 'zh', label: '简体中文' }, { id: 'en', label: 'English' }]} />
        {Platform.OS === 'android' || Platform.OS === 'ios' ? (
          <>
            <Row
              label={t('Notifications')}
              value={notifSummary}
              valueColor={(permStatus === 'Allow' || permStatus === 'Off') && notifyPrefs.enabled ? p.danger : undefined}
              onPress={() => navigation?.navigate('NotificationsSettings')}
            />
            {Platform.OS === 'android' ? (
              <Row
                label={t('App update')}
                value={updateSummary}
                valueColor={appUpdate.hasUpdate || appUpdate.phase === 'ready' ? p.accent : undefined}
                onPress={() => navigation?.navigate('AppUpdate')}
              />
            ) : null}
          </>
        ) : (
          <Row
            label={t('In-app banners')}
            end={<Switch value={notifyPrefs.banners} onValueChange={on => set('banners', on ? 'on' : 'off')} trackColor={{ false: p.line2, true: p.accent }} thumbColor={p.knob} />}
          />
        )}
        <Choice label={t('Enter sends message')} value={enterMode(prefs, Platform.OS)} onPick={next => set('enterToSend', next)}
          options={[{ id: 'follow', label: t('Follow computer') }, { id: 'send', label: t('Always send') }, { id: 'newline', label: t('Always newline') }]} />
      </Section>
      {/* The desktop settings pages, in the desktop's order. */}
      <Section label={t('Team')}>
        <Row label={t('Models')} onPress={() => navigation?.navigate('Providers')} />
        <Row label={t('Connectors')} onPress={() => navigation?.navigate('Connectors')} />
        <Row label={t('Capabilities')} onPress={() => navigation?.navigate('Capabilities')} />
        <Row label={t('Usage')} onPress={() => navigation?.navigate('TeamUsage')} />
        <Row label={t('Secrets')} onPress={() => navigation?.navigate('Secrets')} />
        <Row label={t('Location')} onPress={() => navigation?.navigate('Location')} />
        <Row label={t('Updates & diagnostics')} onPress={() => navigation?.navigate('Updates')} />
        <Row label={t('About DS Bot')} onPress={() => navigation?.navigate('About')} />
      </Section>
    </ScrollView>
  )
}
