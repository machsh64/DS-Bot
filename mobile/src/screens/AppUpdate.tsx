import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Linking, StyleSheet, Text, View } from 'react-native'
import { readPrefs, writePrefs } from '../store.ts'
import { formatMegabytes, LATEST_RELEASE_URL, type UpdateChannel } from '../team/app-update.ts'
import { saveUpdateChannel, saveUpdateMirror, useAppUpdate } from '../team/app-update-store.ts'
import { t } from '../ui/i18n.ts'
import { type as typeScale, useTheme } from '../ui/tokens.ts'
import { Button, ButtonRow, ChoiceRow, InputRow, Page, PageScroll, Row, Section, SwitchRow } from '../ui/form.tsx'
import { TopBar } from '../ui/top-bar.tsx'

export function AppUpdate({ navigation }: any) {
  const { p } = useTheme()
  const update = useAppUpdate()
  const [autoCheck, setAutoCheck] = useState(true)
  const channel = update.channel
  const [savingChannel, setSavingChannel] = useState(false)
  const saving = useRef(false)
  const [channelError, setChannelError] = useState('')
  const [mirror, setMirror] = useState('')
  const [editingMirror, setEditingMirror] = useState(false)
  const [mirrorDraft, setMirrorDraft] = useState('')
  const [mirrorError, setMirrorError] = useState<string | null>(null)

  useEffect(() => {
    void readPrefs().then(prefs => {
      setAutoCheck(prefs.autoUpdate !== 'off')
      const saved = prefs.updateMirror ?? ''
      setMirror(saved)
      setMirrorDraft(saved)
    })
  }, [update.currentVersion])

  const toggleAutoCheck = (on: boolean) => {
    setAutoCheck(on)
    void writePrefs({ autoUpdate: on ? 'on' : 'off' })
  }

  const pickChannel = async (next: UpdateChannel) => {
    if (saving.current || next === channel) return
    saving.current = true
    setSavingChannel(true)
    setChannelError('')
    try {
      const res = await saveUpdateChannel(next)
      if (res.ok) void update.check()
      else setChannelError(t('Could not save. Try again.'))
    } catch {
      setChannelError(t('Could not save. Try again.'))
    } finally {
      saving.current = false
      setSavingChannel(false)
    }
  }

  const commitMirror = async () => {
    setMirrorError(null)
    const res = await saveUpdateMirror(mirrorDraft)
    if (!res.ok) {
      setMirrorError(t('Mirror address must start with https://'))
      return
    }
    setMirror(res.value ?? '')
    setMirrorDraft(res.value ?? '')
    setEditingMirror(false)
    void update.check()
  }

  const clearMirror = async () => {
    setMirrorError(null)
    await saveUpdateMirror('')
    setMirror('')
    setMirrorDraft('')
    setEditingMirror(false)
    void update.check()
  }

  const pct = update.progress >= 0 ? Math.round(update.progress * 100) : null
  const statusLabel = (() => {
    switch (update.phase) {
      case 'checking': return t('Checking for updates…')
      case 'up-to-date': return t('Up to date')
      case 'available': return t('{version} available', { version: update.release?.version ?? '' })
      case 'downloading': return pct !== null ? t('Downloading {pct}%', { pct }) : t('Downloading…')
      case 'ready': return t('Ready to install')
      case 'installing': return t('Opening installer…')
      case 'error': return t('Update failed')
      default: return t('Not checked yet')
    }
  })()

  const statusColor = update.phase === 'error'
    ? p.danger
    : update.phase === 'available' || update.phase === 'ready'
      ? p.accent
      : p.ink2

  const releaseSize = update.release?.size ? formatMegabytes(update.release.size) : ''
  const writtenLabel = update.bytesWritten > 0 ? formatMegabytes(update.bytesWritten) : ''
  const totalLabel = update.totalBytes > 0 ? formatMegabytes(update.totalBytes) : releaseSize
  const shortSha = update.cached?.sha256 ? `${update.cached.sha256.slice(0, 12)}…` : update.release?.sha256 ? `${update.release.sha256.slice(0, 12)}…` : undefined

  const primaryAction = (() => {
    if (update.phase === 'checking') {
      return { label: t('Checking for updates…'), disabled: true, onPress: () => {} }
    }
    if (update.phase === 'downloading') {
      return { label: t('Cancel download'), secondary: true, disabled: false, onPress: () => void update.cancel() }
    }
    if (update.phase === 'ready' && update.release !== null) {
      return {
        label: update.canInstall
          ? t('Install {version}', { version: update.release.version })
          : t('Allow installing updates'),
        disabled: false,
        onPress: () => void update.install(),
      }
    }
    if (update.phase === 'installing') {
      return { label: t('Opening installer…'), disabled: true, onPress: () => {} }
    }
    if (update.hasUpdate && update.release !== null) {
      const label = releaseSize
        ? t('Download {version} ({size})', { version: update.release.version, size: releaseSize })
        : t('Download {version}', { version: update.release.version })
      return { label, disabled: false, onPress: () => void update.download() }
    }
    return { label: t('Check for updates'), disabled: false, onPress: () => void update.check() }
  })()

  const openReleasePage = () => {
    void Linking.openURL(update.release?.releasePageUrl ?? LATEST_RELEASE_URL)
  }

  return (
    <Page>
      <TopBar title={t('App update')} onBack={() => navigation.goBack()} />
      <PageScroll>
        <Section label={t('Phone app')}>
          <Row label={t('Current version')} value={`v${update.currentVersion}`} />
          <Row
            label={t('Status')}
            value={statusLabel}
            valueColor={statusColor}
            end={update.phase === 'checking' || update.phase === 'installing' ? <ActivityIndicator size="small" color={p.accent} /> : undefined}
          />
          {update.phase === 'downloading' ? (
            <View style={styles.progressWrap}>
              {pct !== null ? (
                <>
                  <View style={[styles.track, { backgroundColor: p.hover }]}>
                    <View style={[styles.fill, { backgroundColor: p.accent, width: `${Math.max(4, pct)}%` }]} />
                  </View>
                  <Text style={[typeScale.small, { color: p.ink2, marginTop: 6 }]}>
                    {writtenLabel && totalLabel ? `${writtenLabel} / ${totalLabel}` : t('Downloading…')}
                  </Text>
                </>
              ) : (
                <View style={styles.indeterminateRow}>
                  <ActivityIndicator size="small" color={p.accent} />
                  <Text style={[typeScale.small, { color: p.ink2 }]}>
                    {writtenLabel ? `${writtenLabel}` : t('Downloading…')}
                  </Text>
                </View>
              )}
            </View>
          ) : null}
          {shortSha !== undefined && (update.hasUpdate || update.phase === 'ready') ? (
            <Row label="SHA-256" value={update.cached !== null ? `${t('Verified')} · ${shortSha}` : shortSha} valueColor={update.cached !== null ? p.green : p.ink2} />
          ) : null}
          {update.error !== null ? (
            <View style={styles.errorBox}>
              <Text style={[typeScale.small, { color: p.danger }]} accessibilityRole="alert">{t(update.error)}</Text>
            </View>
          ) : null}
        </Section>

        <View style={styles.ctaWrap}>
          <Button wide variant={primaryAction.secondary ? 'secondary' : 'primary'} label={primaryAction.label} disabled={primaryAction.disabled} onPress={primaryAction.onPress} />
        </View>

        {update.hasUpdate && update.release?.notes ? (
          <Section label={t('What is new')}>
            <View style={styles.notesWrap}>
              <Text style={[typeScale.small, { color: p.ink2, lineHeight: 20 }]}>
                {update.release.notes.replace(/^#{1,6}\s+/gm, '')}
              </Text>
            </View>
          </Section>
        ) : null}

        <Section label={t('Preferences')}>
          <SwitchRow label={t('Auto-check for updates')} on={autoCheck} onChange={toggleAutoCheck} />
          <ChoiceRow label={t('Update channel')} value={channel} disabled={savingChannel} onPick={id => void pickChannel(id)}
            options={[{ id: 'stable', label: t('Stable') }, { id: 'alpha', label: t('Alpha') }]} />
          {channelError ? <Text accessibilityRole="alert" style={[typeScale.caption, { color: p.danger }]}>{channelError}</Text> : null}
          <Row
            label={t('Download mirror')}
            value={mirror || t('Default')}
            onPress={() => { setEditingMirror(open => !open); setMirrorError(null) }}
          />
          {editingMirror ? (
            <View>
              <InputRow value={mirrorDraft} onChangeText={setMirrorDraft} placeholder="https://mirror.example.com/ds-bot" error={mirrorError ?? undefined}
                autoCapitalize="none" autoCorrect={false} keyboardType="url" />
              <ButtonRow>
                {mirror !== '' ? <Button label={t('Reset')} onPress={() => void clearMirror()} /> : null}
                <Button variant="primary" label={t('Save')} onPress={() => void commitMirror()} />
              </ButtonRow>
            </View>
          ) : null}
          {update.phase !== 'checking' && update.hasUpdate ? (
            <Row label={t('Check again')} onPress={() => void update.check()} />
          ) : null}
          <Row label={t('Open release page')} onPress={openReleasePage} />
        </Section>
      </PageScroll>
    </Page>
  )
}

const styles = StyleSheet.create({
  progressWrap: { paddingHorizontal: 16, paddingVertical: 12 },
  indeterminateRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  track: { height: 6, borderRadius: 3, overflow: 'hidden' },
  fill: { height: 6, borderRadius: 3 },
  errorBox: { paddingHorizontal: 16, paddingVertical: 10 },
  ctaWrap: { marginHorizontal: 16, marginTop: 16 },
  notesWrap: { paddingHorizontal: 16, paddingVertical: 12 },
})
