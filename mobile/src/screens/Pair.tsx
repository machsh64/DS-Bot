import { PairCamera } from './PairCamera'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ActivityIndicator, KeyboardAvoidingView, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { parsePhonePairingInput, parseWebPairingInput, resolvePairSignInCard } from '../team/pair-input.ts'
import {
  beginCloudSignIn,
  CLOUD_AUTH_PROVIDERS,
  DEFAULT_CLOUD_AUTH_ISSUER,
  fetchCloudAuthProviders,
  fetchRelayAuthInfo,
  getLastCloudAuthError,
  isAccountAuthError,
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
import { openLink } from '../connection.ts'
import { phoneName } from '../phone-name.ts'
import { addComputer, type PhoneIdentity, type SavedComputer } from '../store.ts'
import { errorText } from '../team/link.ts'
import { t } from '../ui/i18n.ts'
import { CloudProviderIcon } from '../ui/icons.tsx'
import { radius, type as typeScale, useTheme } from '../ui/tokens.ts'
import { CloudSignInPending } from './CloudSignInPending.tsx'

const PROVIDER_LABELS: Record<CloudAuthProviderId, string> = {
  google: 'Google',
  github: 'GitHub',
  zhihu: 'Zhihu',
}

export function Pair({ identity, offer, onPaired, onCancel }: { identity: PhoneIdentity; offer?: string | null; onPaired: (computer: SavedComputer) => void; onCancel?: () => void }) {
  const { p } = useTheme()
  const insets = useSafeAreaInsets()
  const [link, setLink] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [needsSignIn, setNeedsSignIn] = useState(false)
  const [dshNeedsSignIn, setDshNeedsSignIn] = useState(false)
  const [dshServer, setDshServer] = useState<string>(DEFAULT_DSH_SERVER)
  const [dshSession, setDshSession] = useState<StoredDshSession | null>(null)
  const [dshPending, setDshPending] = useState<PendingDshSignIn | null>(null)
  const [dshCopied, setDshCopied] = useState(false)
  const dshCopiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (dshCopiedTimer.current !== null) clearTimeout(dshCopiedTimer.current) }, [])
  const [authIssuer, setAuthIssuer] = useState<string>(DEFAULT_CLOUD_AUTH_ISSUER)
  const [providers, setProviders] = useState<{ id: CloudAuthProviderId; label: string }[]>(
    () => CLOUD_AUTH_PROVIDERS.map(id => ({ id, label: PROVIDER_LABELS[id] })),
  )
  const [cloudSession, setCloudSession] = useState<StoredCloudSession | null>(null)
  const [pendingSignIn, setPendingSignIn] = useState<PendingCloudSignIn | null>(null)
  const [startingSignIn, setStartingSignIn] = useState(false)
  const busyRef = useRef(false)
  const startingRef = useRef(false)
  const needsSignInRef = useRef(false)
  const dshNeedsSignInRef = useRef(false)
  const dshServerRef = useRef(dshServer)
  const reloadSeqRef = useRef(0)
  const linkRef = useRef(link)
  const lastOfferRef = useRef<string | null>(null)
  const isWeb = Platform.OS === 'web'
  needsSignInRef.current = needsSignIn
  dshNeedsSignInRef.current = dshNeedsSignIn
  dshServerRef.current = dshServer
  linkRef.current = link

  const pair = useCallback(async (uri: string) => {
    if (busyRef.current) return
    busyRef.current = true; setBusy(true); setError(null)
    let parsedServer: string | undefined
    let parsedIsDsh = false
    try {
      const parsedOffer = Platform.OS === 'web' ? parseWebPairingInput(uri) : parsePhonePairingInput(uri)
      parsedServer = parsedOffer.server
      parsedIsDsh = isDshComputer(parsedOffer)
      lastOfferRef.current = uri
      if (parsedIsDsh) setDshServer(parsedOffer.server)
      const client = await openLink(parsedOffer, identity, parsedOffer.code)
      await client.close()
      needsSignInRef.current = false
      dshNeedsSignInRef.current = false
      setNeedsSignIn(false)
      setDshNeedsSignIn(false)
      onPaired(await addComputer(parsedOffer))
    } catch (failure) {
      if (isAccountAuthError(failure)) {
        lastOfferRef.current = uri
        if (linkRef.current.trim() === '') setLink(uri)
        const failureDshServer = typeof (failure as { dshServer?: unknown })?.dshServer === 'string'
          ? (failure as { dshServer: string }).dshServer
          : (parsedIsDsh ? parsedServer : undefined)
        if (failureDshServer) {
          setDshServer(failureDshServer)
          dshServerRef.current = failureDshServer
          dshNeedsSignInRef.current = true
          setDshNeedsSignIn(true)
          needsSignInRef.current = false
          setNeedsSignIn(false)
        } else {
          dshNeedsSignInRef.current = false
          setDshNeedsSignIn(false)
          needsSignInRef.current = true
          setNeedsSignIn(true)
          if (parsedServer) {
            void fetchRelayAuthInfo(parsedServer).then(info => {
              if (info.authIssuer) setAuthIssuer(info.authIssuer)
            })
          }
        }
      }
      setError(errorText(failure))
    }
    finally { busyRef.current = false; setBusy(false) }
  }, [identity, onPaired])

  useEffect(() => {
    let active = true
    const reload = () => {
      const seq = ++reloadSeqRef.current
      void Promise.all([
        loadCloudSession(),
        loadPendingCloudSignIn(isWeb),
      ]).then(([nextSession, nextPending]) => {
        if (!active || seq !== reloadSeqRef.current) return
        setCloudSession(nextSession)
        setPendingSignIn(nextSession ? null : nextPending)
        if (!nextSession && nextPending) {
          setAuthIssuer(nextPending.issuer)
          if (nextPending.pendingOffer && lastOfferRef.current === null) {
            lastOfferRef.current = nextPending.pendingOffer
          }
        }
        const authErr = getLastCloudAuthError()
        if (authErr) {
          setError(t(authErr))
        } else if (nextSession && needsSignInRef.current) {
          needsSignInRef.current = false
          setNeedsSignIn(false)
          setError(null)
          const pendingUri = linkRef.current.trim() || lastOfferRef.current || ''
          if (pendingUri !== '') void pair(pendingUri)
        }
      })
    }
    reload()
    const off = onCloudAuthUiChange(reload)
    return () => { active = false; off() }
  }, [isWeb, pair])

  useEffect(() => {
    let active = true
    const reloadDsh = () => {
      void loadDshSession(dshServerRef.current).then(nextSession => {
        if (!active) return
        const nextPending = loadPendingDshSignIn(dshServerRef.current)
        setDshSession(nextSession)
        setDshPending(nextSession ? null : nextPending)
        const dshErr = getLastDshAuthError()
        if (dshErr) {
          setError(t(dshErr))
        } else if (nextSession && dshNeedsSignInRef.current) {
          dshNeedsSignInRef.current = false
          setDshNeedsSignIn(false)
          setError(null)
          const pendingUri = linkRef.current.trim() || lastOfferRef.current || nextPending?.pendingOffer || ''
          if (pendingUri !== '') void pair(pendingUri)
        }
      })
    }
    reloadDsh()
    const off = onDshAuthUiChange(reloadDsh)
    return () => { active = false; off() }
  }, [dshServer, pair])

  const startDshSignIn = useCallback(async () => {
    if (startingRef.current) return
    startingRef.current = true
    setStartingSignIn(true)
    setError(null)
    try {
      const resolvedOffer = link.trim() || lastOfferRef.current || offer || null
      const pending = await beginDshSignIn({
        serverUrl: dshServerRef.current,
        identity,
        deviceName: phoneName(Platform.OS, Platform.constants as Parameters<typeof phoneName>[1]),
        platform: Platform.OS,
        pendingOffer: resolvedOffer,
      })
      try {
        await Linking.openURL(pending.scanUrl)
      } catch {
        setError(t('Could not open the browser automatically. Copy the sign-in link and open it in your browser.'))
      }
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      startingRef.current = false
      setStartingSignIn(false)
    }
  }, [identity, link, offer])

  useEffect(() => {
    if (!needsSignIn && pendingSignIn === null) return
    let active = true
    void fetchCloudAuthProviders(authIssuer).then(discovered => {
      if (active) setProviders(discovered.providers)
    })
    return () => { active = false }
  }, [needsSignIn, pendingSignIn, authIssuer])

  const startSignIn = useCallback(async (provider: CloudAuthProviderId) => {
    if (startingRef.current) return
    startingRef.current = true
    setStartingSignIn(true)
    setError(null)
    try {
      const webRedirectUri = isWeb && typeof window !== 'undefined' ? `${window.location.origin}${window.location.pathname}` : undefined
      const resolvedOffer = link.trim() || lastOfferRef.current || pendingSignIn?.pendingOffer || offer || null
      const url = await beginCloudSignIn({
        provider,
        issuer: authIssuer,
        isWeb,
        webRedirectUri,
        pendingOffer: resolvedOffer,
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
      startingRef.current = false
      setStartingSignIn(false)
    }
  }, [authIssuer, isWeb, link, offer, pendingSignIn?.pendingOffer])

  const handlePendingCompleted = useCallback(({ pendingOffer }: { pendingOffer: string | null }) => {
    needsSignInRef.current = false
    setNeedsSignIn(false)
    const target = pendingOffer || linkRef.current.trim() || lastOfferRef.current || ''
    if (target) {
      setLink(target)
      void pair(target)
    }
  }, [pair])

  useEffect(() => {
    if (offer === null || offer === undefined) return
    needsSignInRef.current = false
    setNeedsSignIn(false)
    dshNeedsSignInRef.current = false
    setDshNeedsSignIn(false)
    lastOfferRef.current = offer
    setLink(offer)
    void pair(offer)
  }, [offer, pair])

  const signInCard = resolvePairSignInCard({
    isWeb,
    dshNeedsSignIn,
    hasDshPending: dshPending !== null,
    needsSignIn,
    hasCloudSession: cloudSession !== null,
    hasCloudPending: pendingSignIn !== null,
  })

  return (
    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={{ flex: 1, backgroundColor: p.main }}>
      <ScrollView contentContainerStyle={[styles.center, { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24 }]} keyboardShouldPersistTaps="handled">
        <Text style={[typeScale.largeTitle, { color: p.ink, textAlign: 'center' }]}>{t('Pair with your computer')}</Text>
        <Text style={[typeScale.settingsRow, { color: p.ink2, marginTop: 12, textAlign: 'center' }]}>{Platform.OS === 'web' ? t('On the computer, open DS Bot, go to Settings → Phone and copy the pairing link. Paste it here.') : t('On the computer, open DS Bot, go to Settings → Phone and show a QR code. Then scan it here.')}</Text>
        <PairCamera busy={busy} onScan={uri => void pair(uri)} />
        {Platform.OS !== 'web' ? <Text style={[typeScale.settingsRow, { color: p.ink2, marginTop: 16, textAlign: 'center' }]}>{t('No camera? Paste the pairing link.')}</Text> : null}
        <View style={styles.pairRow}>
          <TextInput value={link} onChangeText={setLink} placeholder="dsbot://pair?…" placeholderTextColor={p.ink3} autoCapitalize="none" autoCorrect={false}
            returnKeyType="go" onSubmitEditing={() => { if (link.trim() !== '') void pair(link) }}
            style={[styles.input, { color: p.ink, backgroundColor: p.hover }]} accessibilityLabel={t('Pairing link')} />
          <Pressable accessibilityRole="button" disabled={busy || link.trim() === ''} onPress={() => void pair(link)}
            style={[styles.button, { backgroundColor: p.accent, opacity: busy || link.trim() === '' ? 0.35 : 1 }]}>
            <Text style={[typeScale.settingsRow, { color: p.accentInk, fontWeight: '600' }]}>{t('Pair')}</Text>
          </Pressable>
        </View>
        {busy ? <ActivityIndicator style={{ marginTop: 20 }} color={p.accent} /> : null}
        {error ? <Text style={[typeScale.settingsRow, { color: p.danger, marginTop: 12, textAlign: 'center' }]} accessibilityRole="alert">{error}</Text> : null}
        {signInCard === 'dsh' ? (
          <View style={[styles.cloudCard, { backgroundColor: p.hover }]}>
            <Text style={[typeScale.small, { color: p.ink2, fontWeight: '600' }]}>{t('DS Bot')}</Text>
            {dshSession ? (
              <View style={styles.cloudRow}>
                <Text style={[typeScale.settingsRow, { color: p.ink, flex: 1 }]} numberOfLines={1}>
                  {dshSession.account}
                </Text>
                <Pressable accessibilityRole="button" onPress={() => void signOutDshAuth(dshServer)} style={[styles.cloudBtn, { backgroundColor: p.main }]}>
                  <Text style={[typeScale.small, { color: p.ink }]}>{t('Sign out')}</Text>
                </Pressable>
              </View>
            ) : dshPending ? (
              <>
                <Text style={[typeScale.small, { color: p.ink2 }]}>{t('Complete sign-in in your browser')}</Text>
                <View style={styles.cloudProviders}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => { void Linking.openURL(dshPending.scanUrl).catch(() => {}) }}
                    style={[styles.cloudBtn, { backgroundColor: p.accent }]}
                  >
                    <Text style={[typeScale.small, { color: p.accentInk, fontWeight: '600' }]}>{t('Open browser')}</Text>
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
                    style={[styles.cloudBtn, { backgroundColor: p.main }]}
                  >
                    <Text style={[typeScale.small, { color: p.ink }]}>{dshCopied ? t('Copied to clipboard') : t('Copy link')}</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => cancelDshSignIn()}
                    style={[styles.cloudBtn, { backgroundColor: p.main }]}
                  >
                    <Text style={[typeScale.small, { color: p.ink }]}>{t('Cancel')}</Text>
                  </Pressable>
                </View>
              </>
            ) : (
              <View style={styles.cloudProviders}>
                <Pressable
                  accessibilityRole="button"
                  disabled={startingSignIn}
                  onPress={() => void startDshSignIn()}
                  style={[styles.cloudBtn, { backgroundColor: p.accent, opacity: startingSignIn ? 0.5 : 1 }]}
                >
                  <Text style={[typeScale.small, { color: p.accentInk, fontWeight: '600' }]}>{t('Sign in with DS Bot')}</Text>
                </Pressable>
              </View>
            )}
          </View>
        ) : null}
        {signInCard === 'cloud' ? (
          <View style={[styles.cloudCard, { backgroundColor: p.hover }]}>
            <Text style={[typeScale.small, { color: p.ink2, fontWeight: '600' }]}>{t('DS Bot')}</Text>
            {cloudSession ? (
              <View style={styles.cloudRow}>
                <Text style={[typeScale.settingsRow, { color: p.ink, flex: 1 }]} numberOfLines={1}>
                  {cloudSession.user?.displayName || cloudSession.user?.email || t('Signed in')}
                </Text>
                <Pressable accessibilityRole="button" onPress={() => void signOutCloudAuth()} style={[styles.cloudBtn, { backgroundColor: p.main }]}>
                  <Text style={[typeScale.small, { color: p.ink }]}>{t('Sign out')}</Text>
                </Pressable>
              </View>
            ) : (
              <>
                <View style={styles.cloudProviders}>
                  {providers.map(entry => (
                    <Pressable
                      key={entry.id}
                      accessibilityRole="button"
                      disabled={startingSignIn}
                      onPress={() => void startSignIn(entry.id)}
                      style={[styles.cloudBtn, { backgroundColor: p.main, opacity: startingSignIn ? 0.5 : 1 }]}
                    >
                      <CloudProviderIcon provider={entry.id} size={15} />
                      <Text style={[typeScale.small, { color: p.ink, fontWeight: '500' }]}>{t(PROVIDER_LABELS[entry.id] ?? entry.label)}</Text>
                    </Pressable>
                  ))}
                </View>
                {!isWeb && pendingSignIn ? (
                  <CloudSignInPending
                    pending={pendingSignIn}
                    compact
                    onError={setError}
                    onCompleted={handlePendingCompleted}
                  />
                ) : null}
              </>
            )}
          </View>
        ) : null}
        {onCancel !== undefined ? (
          <Pressable accessibilityRole="button" onPress={onCancel} hitSlop={8} style={{ marginTop: 20, minHeight: 44, justifyContent: 'center' }}>
            <Text style={[typeScale.settingsRow, { color: p.ink2 }]}>{t('Cancel')}</Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  center: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  pairRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 12, alignSelf: 'stretch' },
  input: { flex: 1, minHeight: 44, borderRadius: radius.input, paddingHorizontal: 12, paddingVertical: 8, fontSize: 16 },
  button: { minHeight: 44, borderRadius: radius.pill, paddingHorizontal: 18, paddingVertical: 8, alignItems: 'center', justifyContent: 'center' },
  cloudCard: { alignSelf: 'stretch', marginTop: 16, borderRadius: radius.card, padding: 12, gap: 10 },
  cloudRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  cloudProviders: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  cloudBtn: { minHeight: 36, borderRadius: radius.pill, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 },
})
