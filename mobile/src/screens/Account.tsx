import { useCallback, useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import { useTeam } from '../team/context.tsx'
import {
  beginCloudSignIn,
  DEFAULT_CLOUD_AUTH_ISSUER,
  fetchCloudAuthProviders,
  fetchRelayAuthInfo,
  getLastCloudAuthError,
  loadCloudSession,
  loadPendingCloudSignIn,
  onCloudAuthUiChange,
  signOutCloudAuth,
  type CloudAuthProviderId,
  type PendingCloudSignIn,
  type StoredCloudSession,
} from '../team/cloud-auth.ts'
import {
  beginDshSignIn,
  cancelDshSignIn,
  DEFAULT_DSH_SERVER,
  getLastDshAuthError,
  isDshComputer,
  loadDshSession,
  loadPendingDshSignIn,
  onDshAuthUiChange,
  signOutDshAuth,
  type PendingDshSignIn,
  type StoredDshSession,
} from '../team/dsh-auth.ts'
import { phoneName } from '../phone-name.ts'
import { loadIdentity } from '../store.ts'
import { errorText } from '../team/link.ts'
import { t } from '../ui/i18n.ts'
import { CloudProviderIcon } from '../ui/icons.tsx'
import { radius, type as typeScale, useTheme } from '../ui/tokens.ts'
import { CloudSignInPending } from './CloudSignInPending.tsx'
import { Page, PageScroll, Row, Section } from '../ui/form.tsx'
import { TopBar } from '../ui/top-bar.tsx'

const PROVIDER_LABELS: Record<CloudAuthProviderId, string> = {
  google: 'Google',
  github: 'GitHub',
  zhihu: 'Zhihu',
}

export function Account({ navigation }: { navigation?: any }) {
  const { p } = useTheme()
  const { computer, authError, error: linkError } = useTeam()
  const [session, setSession] = useState<StoredCloudSession | null>(null)
  const [pending, setPending] = useState<PendingCloudSignIn | null>(null)
  const [dshSession, setDshSession] = useState<StoredDshSession | null>(null)
  const [dshPending, setDshPending] = useState<PendingDshSignIn | null>(null)
  const [dshCopied, setDshCopied] = useState(false)
  const dshCopiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (dshCopiedTimer.current !== null) clearTimeout(dshCopiedTimer.current) }, [])
  const [issuer, setIssuer] = useState<string>(DEFAULT_CLOUD_AUTH_ISSUER)
  const [providers, setProviders] = useState<{ id: CloudAuthProviderId; label: string }[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reloadSeqRef = useRef(0)
  const isWeb = Platform.OS === 'web'
  const useDshMode = !isWeb && (!computer || computer.server === 'demo' || isDshComputer(computer))
  const dshServer = computer && isDshComputer(computer) ? computer.server : DEFAULT_DSH_SERVER

  useEffect(() => {
    let active = true
    const reload = () => {
      const seq = ++reloadSeqRef.current
      void Promise.all([
        loadCloudSession(),
        loadPendingCloudSignIn(isWeb),
        loadDshSession(dshServer),
      ]).then(([nextSession, nextPending, nextDsh]) => {
        if (!active || seq !== reloadSeqRef.current) return
        setSession(nextSession)
        setPending(nextSession ? null : nextPending)
        setDshSession(nextDsh)
        setDshPending(nextDsh ? null : loadPendingDshSignIn(dshServer))
        const authErr = useDshMode ? getLastDshAuthError() : getLastCloudAuthError()
        if (authErr) setError(t(authErr))
        else if (useDshMode ? nextDsh : nextSession) setError(null)
      })
    }
    reload()
    const offCloud = onCloudAuthUiChange(reload)
    const offDsh = onDshAuthUiChange(reload)
    return () => { active = false; offCloud(); offDsh() }
  }, [isWeb, dshServer, useDshMode])

  useEffect(() => {
    if (useDshMode) return
    let active = true
    const discover = async () => {
      let targetIssuer = DEFAULT_CLOUD_AUTH_ISSUER
      if (computer?.server && computer.server !== 'demo') {
        const info = await fetchRelayAuthInfo(computer.server)
        if (info.authIssuer) targetIssuer = info.authIssuer
      }
      if (!active) return
      setIssuer(targetIssuer)
      const discovered = await fetchCloudAuthProviders(targetIssuer)
      if (!active) return
      setProviders(discovered.providers)
    }
    void discover()
    return () => { active = false }
  }, [computer?.server, useDshMode])

  const startDshSignIn = useCallback(async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const identity = await loadIdentity()
      const next = await beginDshSignIn({
        serverUrl: dshServer,
        identity,
        deviceName: phoneName(Platform.OS, Platform.constants as Parameters<typeof phoneName>[1]),
        platform: Platform.OS,
      })
      try {
        await Linking.openURL(next.scanUrl)
      } catch {
        setError(t('Could not open the browser automatically. Copy the sign-in link and open it in your browser.'))
      }
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }, [busy, dshServer])

  const handleDshSignOut = useCallback(async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await signOutDshAuth(dshServer)
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }, [busy, dshServer])

  const startSignIn = useCallback(async (provider: CloudAuthProviderId) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const webRedirectUri = isWeb && typeof window !== 'undefined'
        ? `${window.location.origin}${window.location.pathname}`
        : undefined
      const url = await beginCloudSignIn({
        provider,
        issuer,
        isWeb,
        webRedirectUri,
      })
      if (isWeb && typeof window !== 'undefined') {
        window.location.assign(url)
      } else {
        try {
          await Linking.openURL(url)
        } catch {
          setError(t('Could not open the browser automatically. Copy the sign-in link and open it in your browser.'))
        }
      }
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }, [busy, isWeb, issuer])

  const handleSignOut = useCallback(async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await signOutCloudAuth()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }, [busy])

  const providerSummary = Array.isArray(session?.user?.providers) && session.user.providers.length > 0
    ? session.user.providers
      .map(id => t(PROVIDER_LABELS[id as CloudAuthProviderId] ?? id))
      .join(', ')
    : undefined

  return (
    <Page>
      <TopBar title={t('DS Bot account')} onBack={() => navigation?.goBack()} />
      <PageScroll>
        {useDshMode ? (
          dshSession ? (
            <Section label={t('Account')}>
              <Row label={dshSession.account} value={t('Official relay')} />
              <Row danger label={t('Sign out')} disabled={busy} onPress={() => void handleDshSignOut()} />
            </Section>
          ) : dshPending ? (
            <Section label={t('Sign in')}>
              <View style={styles.loadingRow}>
                <ActivityIndicator size="small" color={p.ink3} />
                <Text style={[typeScale.small, { color: p.ink2 }]}>{t('Complete sign-in in your browser')}</Text>
              </View>
              <View style={styles.providersWrap}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => { void Linking.openURL(dshPending.scanUrl).catch(() => {}) }}
                  style={({ pressed }) => [styles.providerBtn, { backgroundColor: pressed ? p.line : p.accent }]}
                >
                  <Text style={[typeScale.settingsRow, { color: p.accentInk, fontWeight: '600' }]}>{t('Open browser')}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    void Clipboard.setStringAsync(dshPending.scanUrl).then(() => {
                      setDshCopied(true)
                      if (dshCopiedTimer.current !== null) clearTimeout(dshCopiedTimer.current)
                      dshCopiedTimer.current = setTimeout(() => { dshCopiedTimer.current = null; setDshCopied(false) }, 2_000)
                    }).catch(() => {})
                  }}
                  style={({ pressed }) => [styles.providerBtn, { backgroundColor: pressed ? p.line : p.hover }]}
                >
                  <Text style={[typeScale.settingsRow, { color: p.ink }]}>{dshCopied ? t('Copied to clipboard') : t('Copy link')}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => cancelDshSignIn()}
                  style={({ pressed }) => [styles.providerBtn, { backgroundColor: pressed ? p.line : p.hover }]}
                >
                  <Text style={[typeScale.settingsRow, { color: p.ink }]}>{t('Cancel')}</Text>
                </Pressable>
              </View>
            </Section>
          ) : (
            <Section label={t('Sign in')}>
              <View style={styles.providersWrap}>
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => void startDshSignIn()}
                  style={({ pressed }) => [
                    styles.providerBtn,
                    { backgroundColor: pressed ? p.line : p.accent, opacity: busy ? 0.5 : 1 },
                  ]}
                >
                  <Text style={[typeScale.settingsRow, { color: p.accentInk, fontWeight: '600' }]}>{t('Sign in with DS Bot')}</Text>
                </Pressable>
              </View>
            </Section>
          )
        ) : session ? (
          <Section label={t('Account')}>
            <Row
              label={session.user?.displayName || session.user?.email || t('Signed in')}
              value={session.user?.displayName && session.user?.email ? session.user.email : providerSummary}
            />
            {session.user?.displayName && session.user?.email && providerSummary ? (
              <Row label={t('Signed in')} value={providerSummary} />
            ) : null}
            <Row danger label={t('Sign out')} disabled={busy} onPress={() => void handleSignOut()} />
          </Section>
        ) : (
          <Section label={t('Sign in')}>
            {providers === null ? (
              <View style={styles.loadingRow}>
                <ActivityIndicator size="small" color={p.ink3} />
                <Text style={[typeScale.small, { color: p.ink3 }]}>{t('Loading…')}</Text>
              </View>
            ) : providers.length === 0 ? (
              <View style={styles.loadingRow}>
                <Text style={[typeScale.small, { color: p.ink2 }]}>{t('No sign-in methods are configured on this server.')}</Text>
              </View>
            ) : (
              <View style={styles.providersWrap}>
                {providers.map(entry => (
                  <Pressable
                    key={entry.id}
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => void startSignIn(entry.id)}
                    style={({ pressed }) => [
                      styles.providerBtn,
                      { backgroundColor: pressed ? p.line : p.hover, opacity: busy ? 0.5 : 1 },
                    ]}
                  >
                    <CloudProviderIcon provider={entry.id} size={16} />
                    <Text style={[typeScale.settingsRow, { color: p.ink, fontWeight: '500' }]}>
                      {t(PROVIDER_LABELS[entry.id] ?? entry.label)}
                    </Text>
                  </Pressable>
                ))}
              </View>
            )}
            {!isWeb && pending ? (
              <CloudSignInPending pending={pending} onError={setError} />
            ) : null}
          </Section>
        )}
        {(error || (authError && linkError)) ? (
          <Text style={[typeScale.small, { color: p.danger, paddingHorizontal: 32, marginTop: 12 }]} accessibilityRole="alert">
            {error ?? linkError}
          </Text>
        ) : null}
      </PageScroll>
    </Page>
  )
}

const styles = StyleSheet.create({
  loadingRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingVertical: 14 },
  providersWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, padding: 14 },
  providerBtn: { minHeight: 40, borderRadius: radius.pill, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
})
