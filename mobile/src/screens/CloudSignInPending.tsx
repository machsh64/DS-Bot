import { useCallback, useEffect, useRef, useState } from 'react'
import { Linking, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import {
  cancelCloudSignIn,
  clearCloudAuthError,
  completeCloudSignInFromUrl,
  parseMobileAuthCallbackUrl,
  type CloudAuthProviderId,
  type PendingCloudSignIn,
} from '../team/cloud-auth.ts'
import { errorText } from '../team/link.ts'
import { t } from '../ui/i18n.ts'
import { radius, type as typeScale, useTheme } from '../ui/tokens.ts'

const PROVIDER_LABELS: Record<CloudAuthProviderId, string> = {
  google: 'Google',
  github: 'GitHub',
  zhihu: 'Zhihu',
}

export function CloudSignInPending({
  pending,
  compact = false,
  onError,
  onCompleted,
}: {
  pending: PendingCloudSignIn
  compact?: boolean
  onError?: (message: string | null) => void
  onCompleted?: (result: { pendingOffer: string | null }) => void
}) {
  const { p } = useTheme()
  const [callbackInput, setCallbackInput] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [copied, setCopied] = useState(false)
  const submittingRef = useRef(false)

  useEffect(() => {
    setCallbackInput('')
    setCopied(false)
  }, [pending.authUrl, pending.createdAt, pending.provider])

  const submitUrl = useCallback(async (raw: string) => {
    const trimmed = raw.trim()
    if (submittingRef.current || trimmed === '') return
    submittingRef.current = true
    setSubmitting(true)
    clearCloudAuthError()
    onError?.(null)
    try {
      const result = await completeCloudSignInFromUrl(trimmed, { isWeb: false })
      if (result.ok) {
        setCallbackInput('')
        onCompleted?.({ pendingOffer: result.pendingOffer })
      } else {
        onError?.(t(result.error))
      }
    } catch (failure) {
      onError?.(errorText(failure))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }, [onCompleted, onError])

  const handleOpenAgain = useCallback(async () => {
    if (!pending.authUrl) return
    clearCloudAuthError()
    onError?.(null)
    try {
      await Linking.openURL(pending.authUrl)
    } catch {
      onError?.(t('Could not open the browser automatically. Copy the sign-in link and open it in your browser.'))
    }
  }, [onError, pending.authUrl])

  const handleCopyAuthUrl = useCallback(async () => {
    if (!pending.authUrl) return
    try {
      await Clipboard.setStringAsync(pending.authUrl)
      setCopied(true)
    } catch (failure) {
      onError?.(errorText(failure))
    }
  }, [onError, pending.authUrl])

  const handlePaste = useCallback(async () => {
    if (submittingRef.current) return
    submittingRef.current = true
    setSubmitting(true)
    clearCloudAuthError()
    onError?.(null)
    let autoSubmitText: string | null = null
    try {
      const text = (await Clipboard.getStringAsync()).trim()
      if (text === '') {
        onError?.(t('Clipboard is empty. Copy the callback link from your browser first.'))
        return
      }
      setCallbackInput(text)
      if (parseMobileAuthCallbackUrl(text) !== null) {
        autoSubmitText = text
      }
    } catch (failure) {
      onError?.(errorText(failure))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
    if (autoSubmitText !== null) {
      await submitUrl(autoSubmitText)
    }
  }, [onError, submitUrl])

  const handleCancel = useCallback(async () => {
    if (submittingRef.current) return
    onError?.(null)
    await cancelCloudSignIn(false)
  }, [onError])

  const providerName = t(PROVIDER_LABELS[pending.provider] ?? pending.provider)
  const inputBg = compact ? p.main : p.hover

  return (
    <View style={[styles.wrap, compact ? styles.wrapCompact : styles.wrapSection, { borderTopColor: p.line }]}>
      <View style={styles.headerRow}>
        <Text style={[typeScale.small, { color: p.ink, fontWeight: '500', flex: 1 }]}>
          {t('Waiting for {provider} sign-in…', { provider: providerName })}
        </Text>
        <Pressable
          accessibilityRole="button"
          disabled={submitting}
          onPress={() => void handleCancel()}
          hitSlop={8}
          style={({ pressed }) => [pressed ? { opacity: 0.6 } : null]}
        >
          <Text style={[typeScale.small, { color: p.ink3 }]}>{t('Cancel')}</Text>
        </Pressable>
      </View>
      <View style={styles.actionsRow}>
        {pending.authUrl ? (
          <Pressable
            accessibilityRole="button"
            disabled={submitting}
            onPress={() => void handleOpenAgain()}
            style={({ pressed }) => [
              styles.chipBtn,
              { backgroundColor: pressed ? p.active : inputBg, opacity: submitting ? 0.5 : 1 },
            ]}
          >
            <Text style={[typeScale.small, { color: p.accent, fontWeight: '500' }]}>{t('Open again')}</Text>
          </Pressable>
        ) : null}
        {pending.authUrl ? (
          <Pressable
            accessibilityRole="button"
            disabled={submitting}
            onPress={() => void handleCopyAuthUrl()}
            style={({ pressed }) => [
              styles.chipBtn,
              { backgroundColor: pressed ? p.active : inputBg, opacity: submitting ? 0.5 : 1 },
            ]}
          >
            <Text style={[typeScale.small, { color: p.ink, fontWeight: '500' }]}>
              {copied ? t('Copied to clipboard') : t('Copy link')}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View style={[styles.fallbackBox, { borderTopColor: p.line }]}>
        <Text style={[typeScale.caption, { color: p.ink2 }]}>
          {t('Did not come back here? Paste the callback link from your browser.')}
        </Text>
        <View style={styles.inputRow}>
          <TextInput
            value={callbackInput}
            onChangeText={setCallbackInput}
            placeholder="dsbot://auth/callback?…"
            placeholderTextColor={p.ink3}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!submitting}
            returnKeyType="go"
            onSubmitEditing={() => void submitUrl(callbackInput)}
            accessibilityLabel={t('Callback link')}
            style={[styles.input, { color: p.ink, backgroundColor: inputBg, borderColor: p.line }]}
          />
          <Pressable
            accessibilityRole="button"
            disabled={submitting}
            onPress={() => void handlePaste()}
            style={({ pressed }) => [
              styles.secondaryBtn,
              { backgroundColor: pressed ? p.active : inputBg, borderColor: p.line, opacity: submitting ? 0.5 : 1 },
            ]}
          >
            <Text style={[typeScale.small, { color: p.ink, fontWeight: '500' }]}>{t('Paste')}</Text>
          </Pressable>
        </View>
        {callbackInput.trim() !== '' ? (
          <View style={styles.submitRow}>
            <Pressable
              accessibilityRole="button"
              disabled={submitting}
              onPress={() => void submitUrl(callbackInput)}
              style={({ pressed }) => [
                styles.primaryBtn,
                { backgroundColor: p.accent, opacity: submitting || pressed ? 0.7 : 1 },
              ]}
            >
              <Text style={[typeScale.small, { color: p.accentInk, fontWeight: '600' }]}>{t('Finish sign-in')}</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { gap: 10 },
  wrapSection: { borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 16, paddingVertical: 14 },
  wrapCompact: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 12 },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  actionsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
  chipBtn: { minHeight: 32, borderRadius: radius.pill, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center' },
  fallbackBox: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 10, gap: 8 },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  input: {
    flex: 1,
    minHeight: 38,
    borderRadius: radius.input,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 13,
  },
  secondaryBtn: {
    minHeight: 38,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  submitRow: { flexDirection: 'row', justifyContent: 'flex-end' },
  primaryBtn: {
    minHeight: 36,
    borderRadius: radius.pill,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
