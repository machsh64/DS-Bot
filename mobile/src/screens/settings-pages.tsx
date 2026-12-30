import { Fragment, useEffect, useRef, useState } from 'react'
import { useIsFocused } from '@react-navigation/native'
import { ActivityIndicator, Linking, Platform, ScrollView, StyleSheet, Text, View } from 'react-native'
import { confirmDanger } from '../nav/sheet.tsx'
import * as Clipboard from 'expo-clipboard'
import { connectorActionOf, connectorRows, isAllowlistBlocked, type ConnectorPending, type ConnectorRow } from '../team/connectors.ts'
import { capabilityStatusFor, capabilityStatusText, unapprovedCapabilitiesFor } from '../team/capabilities.ts'
import { useTeam } from '../team/context.tsx'
import { useAppUpdate } from '../team/app-update-store.ts'
import { currentAppVersion } from '../team/app-version.ts'
import { openMobileReleaseNotes } from '../team/release-notes.ts'
import { openMobileAnnouncements, setMobileAnnouncementsEnabled, useMobileAnnouncements } from '../team/announcements.ts'
import { AnnouncementModal } from '../ui/AnnouncementModal.tsx'
import { ReleaseNotesModal } from '../ui/ReleaseNotesModal.tsx'
import { t } from '../ui/i18n.ts'
import { Button, ButtonRow, ChoiceRow, ErrorNote, InputRow, Page, PageScroll, Row, Section, Segmented, SwitchRow } from '../ui/form.tsx'
import { CheckIcon, ChevronRightIcon } from '../ui/icons.tsx'
import { Press } from '../ui/press.tsx'
import { TopBar } from '../ui/top-bar.tsx'
import { MONO, type as typeScale, useTheme } from '../ui/tokens.ts'

// ------------------------------------------------------------ Providers

interface ProviderItem { id: string; name: string; key?: { configured?: boolean; writable?: boolean }; models: { name?: string; id?: string }[]; removable?: boolean; error?: string }
interface ProvidersView { available?: boolean; providers: ProviderItem[]; addable?: { id: string; name: string }[]; protocols?: string[] }

const keyLabel = (key?: { configured?: boolean; writable?: boolean }) =>
  key?.configured !== true ? t('Needs an API key') : key.writable === true ? t('Key set') : t('Key set outside DS Bot')

// A line of one of these lists that opens in place, with a chevron that says which way.
function Disclosure({ open, onPress, children }: { open: boolean; onPress: () => void; children: React.ReactNode }) {
  const { p } = useTheme()
  return (
    <Press accessibilityState={{ expanded: open }} onPress={onPress} style={styles.row}>
      {children}
      <View style={{ transform: [{ rotate: open ? '-90deg' : '90deg' }] }}><ChevronRightIcon size={16} color={p.ink3} /></View>
    </Press>
  )
}

export function Providers({ navigation }: any) {
  const { p } = useTheme()
  const { call, online } = useTeam()
  const [view, setView] = useState<ProvidersView | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [mode, setMode] = useState<'known' | 'custom'>('known')
  const [key, setKey] = useState('')
  const [draft, setDraft] = useState({ provider: '', name: '', baseURL: '', api: '', key: '', typed: '' })
  const [found, setFound] = useState<{ id: string; name?: string }[] | null>(null)
  const [picked, setPicked] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<string | null>(null)
  const load = () => {
    setLoading(true)
    setLoadError(null)
    void call('providers').then(
      v => { setView(v as ProvidersView); setLoadError(null) },
      (f: { message?: string }) => { setLoadError(f?.message ?? String(f)) },
    ).finally(() => setLoading(false))
  }
  useEffect(() => { if (view === null) load() }, [online])
  const apply = (task: Promise<unknown>, after?: () => void) => task.then(() => { setError(null); after?.() }, (f: { code?: string; message?: string }) => { if (f?.code !== 'unlock/canceled') setError(f?.message ?? String(f)) })
  const saveKey = (id: string) => { if (key === '') return; const next = key; setKey(''); void apply(call('provider-key', { provider: id, value: next }), () => { setSaved(id); load() }) }
  const typed = draft.typed.split(/[\s,]+/).map(s => s.trim()).filter(Boolean)
  const models = [...(found ?? []).filter(m => picked.includes(m.id)), ...typed.filter(id => !picked.includes(id)).map(id => ({ id }))]
  const ready = draft.provider.trim() !== '' && draft.baseURL.trim() !== '' && models.length > 0
  const discover = () => {
    if (draft.baseURL.trim() === '') return
    void call('provider-models', { baseURL: draft.baseURL, api: draft.api || (view?.protocols ?? [])[0], key: draft.key })
      .then(value => {
        setError(null)
        const raw = Array.isArray(value) ? value : Array.isArray((value as { models?: unknown })?.models) ? (value as { models: unknown[] }).models : []
        const list = raw
          .map((entry: unknown) => (typeof entry === 'string' ? { id: entry } : entry as { id?: string; name?: string }))
          .filter((entry): entry is { id: string; name?: string } => typeof entry?.id === 'string' && entry.id !== '')
        setFound(list)
        setPicked(list.map(m => m.id))
      }, (f: { code?: string; message?: string }) => {
        if (f?.code !== 'unlock/canceled') setError(f?.message ?? String(f))
      })
  }
  const addKnown = () => { if (draft.provider === '') return; void apply(call('provider-add', { provider: draft.provider, key: draft.key }), () => { setAdding(false); setDraft(d => ({ ...d, provider: '', key: '' })); load() }) }
  const addCustom = () => { if (!ready) return; void apply(call('provider-add', { custom: true, provider: draft.provider.trim(), name: draft.name, baseURL: draft.baseURL, api: draft.api || (view?.protocols ?? [])[0], key: draft.key, models }), () => { setAdding(false); setFound(null); setPicked([]); setDraft({ provider: '', name: '', baseURL: '', api: '', key: '', typed: '' }); load() }) }
  return (
    <Page>
      <TopBar title={t('Model providers')} onBack={() => navigation.goBack()} />
      <PageScroll>
        {view?.available === false ? <Text style={[typeScale.small, { color: p.ink3, marginHorizontal: 32, marginTop: 12 }]}>{t('This DSH cannot set up model providers.')}</Text> : null}
        <ErrorNote text={error} />
        {view === null && loadError !== null ? (
          <Section>
            <View style={styles.unfold}>
              <Text accessibilityRole="alert" style={[typeScale.rowPreview, { color: p.danger, paddingHorizontal: 16, paddingTop: 16 }]}>{loadError}</Text>
              <ButtonRow><Button variant="primary" label={t('Try again')} onPress={load} /></ButtonRow>
            </View>
          </Section>
        ) : view === null && loading ? (
          <ActivityIndicator style={{ marginTop: 48 }} color={p.accent} />
        ) : (
        <Fragment>
        <Section>
          {(view?.providers ?? []).map(provider => (
            <View key={provider.id}>
              <Disclosure open={open === provider.id} onPress={() => { setKey(''); setOpen(open === provider.id ? null : provider.id) }}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={[typeScale.settingsRow, { color: p.ink }]}>{provider.name}</Text>
                  <Text style={[typeScale.small, { color: provider.key?.configured !== true ? p.danger : p.ink3, marginTop: 2 }]}>
                    {[keyLabel(provider.key), provider.models.length === 0 ? t('No models') : t('{count} models', { count: provider.models.length })].join(' · ')}
                  </Text>
                  {provider.error ? <Text style={[typeScale.small, { color: p.danger, marginTop: 2 }]}>{provider.error}</Text> : null}
                </View>
              </Disclosure>
              {open === provider.id ? (
                <View style={[styles.unfold, { backgroundColor: p.hover }]}>
                  {provider.key?.writable === true ? (
                    <View>
                      <InputRow label={provider.key.configured ? t('Replace the API key') : t('API key')} value={key} onChangeText={setKey} placeholder={t('{provider} API key', { provider: provider.name })} autoCapitalize="none" autoCorrect={false} secureTextEntry />
                      <ButtonRow>
                        {saved === provider.id ? <Text style={[typeScale.small, { color: p.ink2, marginRight: 'auto' }]}>{t('Saved.')}</Text> : null}
                        {provider.key.configured ? <Button variant="danger" label={t('Remove key')} onPress={() => void apply(call('provider-key', { provider: provider.id, value: null }), load)} /> : null}
                        <Button variant="primary" label={t('Save')} disabled={key === ''} onPress={() => saveKey(provider.id)} />
                      </ButtonRow>
                    </View>
                  ) : provider.key !== undefined ? <Text style={[typeScale.small, { color: p.ink3, paddingHorizontal: 16, paddingVertical: 12 }]}>{t('This key comes from outside DS Bot, such as an environment variable, and cannot be changed here.')}</Text> : null}
                  {provider.models.length > 0 ? (
                    <View style={{ paddingHorizontal: 16, paddingBottom: 14 }}>
                      <Text style={[typeScale.small, { color: p.ink3, marginBottom: 4 }]}>{t('Models')}</Text>
                      <Text style={[typeScale.small, { color: p.ink2 }]}>{provider.models.slice(0, 4).map(m => m.name ?? m.id).join(' · ')}{provider.models.length > 4 ? t(' and {count} more', { count: provider.models.length - 4 }) : ''}</Text>
                    </View>
                  ) : null}
                  {provider.removable === true ? (
                    <Row danger label={t('Remove provider')} onPress={() => confirmDanger(t('Remove provider'), t('Remove'), () => void apply(call('provider-remove', { provider: provider.id }), load), t('Remove {name}? Bots on its models need another model.', { name: provider.name }))} />
                  ) : null}
                </View>
              ) : null}
            </View>
          ))}
        </Section>
        {adding ? (
          <Section label={t('Add a provider')}>
            <View style={styles.control}>
              <Segmented value={mode} onPick={next => { if (next === mode) return; setMode(next); setDraft(d => ({ ...d, provider: '' })) }} options={[{ id: 'known', label: t('Known provider') }, { id: 'custom', label: t('Custom API') }]} />
            </View>
            {mode === 'known' ? (
              <Fragment key="known">
                <ChoiceRow label={t('Provider')} value={draft.provider === '' ? undefined : draft.provider} onPick={provider => setDraft(d => ({ ...d, provider }))}
                  options={(view?.addable ?? []).map(option => ({ id: option.id, label: option.name }))} />
                <InputRow label={t('API key')} value={draft.key} onChangeText={v => setDraft(d => ({ ...d, key: v }))} autoCapitalize="none" autoCorrect={false} secureTextEntry />
                <ButtonRow>
                  <Button label={t('Cancel')} onPress={() => setAdding(false)} />
                  <Button variant="primary" label={t('Add')} disabled={draft.provider === ''} onPress={addKnown} />
                </ButtonRow>
              </Fragment>
            ) : (
              <Fragment key="custom">
                <InputRow label={t('Provider name')} value={draft.name} onChangeText={v => setDraft(d => ({ ...d, name: v }))} autoCapitalize="none" />
                <InputRow label={t('API base URL')} value={draft.baseURL} onChangeText={v => setDraft(d => ({ ...d, baseURL: v }))} placeholder="https://" autoCapitalize="none" autoCorrect={false} keyboardType="url" />
                {(view?.protocols ?? []).length > 1 ? (
                  <ChoiceRow label={t('Protocol')} value={draft.api || view!.protocols![0]} options={view!.protocols!.map(id => ({ id, label: id }))} onPick={api => { setDraft(d => ({ ...d, api })); setFound(null); setPicked([]) }} />
                ) : null}
                <InputRow label={t('Provider id')} value={draft.provider} onChangeText={v => setDraft(d => ({ ...d, provider: v }))} autoCapitalize="none" autoCorrect={false} />
                <InputRow label={t('API key')} value={draft.key} onChangeText={v => setDraft(d => ({ ...d, key: v }))} autoCapitalize="none" autoCorrect={false} secureTextEntry
                  end={<Button label={t('Find models')} disabled={draft.baseURL.trim() === ''} onPress={discover} />} />
                {(found ?? []).map(model => {
                  const on = picked.includes(model.id)
                  return (
                    <Press key={model.id} accessibilityRole="checkbox" accessibilityState={{ checked: on }} onPress={() => setPicked(list => on ? list.filter(i => i !== model.id) : [...list, model.id])} style={styles.row}>
                      <Text style={[typeScale.settingsRow, { color: p.ink, flex: 1 }]} numberOfLines={1}>{model.name ?? model.id}</Text>
                      {on ? <CheckIcon size={20} color={p.accent} /> : null}
                    </Press>
                  )
                })}
                <InputRow label={t('Or type model ids, comma separated')} value={draft.typed} onChangeText={v => setDraft(d => ({ ...d, typed: v }))} autoCapitalize="none" autoCorrect={false} />
                <ButtonRow>
                  <Button label={t('Cancel')} onPress={() => setAdding(false)} />
                  <Button variant="primary" label={t('Add')} disabled={!ready} onPress={addCustom} />
                </ButtonRow>
              </Fragment>
            )}
          </Section>
        ) : (
          <Section><Row action label={t('Add a provider')} onPress={() => setAdding(true)} /></Section>
        )}
        </Fragment>
        )}
      </PageScroll>
    </Page>
  )
}

// ------------------------------------------------------------ Connectors / Capabilities / Usage / Location / Updates / About

const CONNECTOR_ABOUT: Record<string, string> = { github: 'Repositories, issues, and pull requests' }
const TOKEN_URLS: Record<string, string> = { github: 'https://github.com/settings/personal-access-tokens/new' }

const connectorStatus = (item: ConnectorRow) => {
  if (item.state === 'connecting') return item.pending ? t('Waiting for sign-in…') : t('Connecting…')
  if (isAllowlistBlocked(item)) return t('Remote MCP unavailable')
  if (item.state === 'needs-sign-in') return t('Sign in again')
  if (item.state === 'needs-client') return t('This service needs an app client ID')
  if (item.state === 'error') return t('Could not connect: {error}', { error: item.error ?? '' })
  if (item.state === 'ready') {
    const who = item.account ? t('Connected as {account}', { account: item.account }) : t('Connected')
    return item.tools && item.tools > 0 ? `${who} · ${t('{count} tools', { count: item.tools })}` : who
  }
  const about = item.about ?? CONNECTOR_ABOUT[item.id]
  return about !== undefined ? t(about) : ''
}

export function Connectors({ navigation, route }: any) {
  const { p } = useTheme()
  const { team, call } = useTeam()
  const focusId = typeof route?.params?.focusId === 'string' ? route.params.focusId : null
  const focusedRef = useRef<string | null>(null)
  const [form, setForm] = useState<{ id: string; mode: 'key' | 'token' } | null>(null)
  const [token, setToken] = useState('')
  const [pastingId, setPastingId] = useState<string | null>(null)
  const [callbackInput, setCallbackInput] = useState('')
  const [clientDrafts, setClientDrafts] = useState<Record<string, { id: string; secret: string }>>({})
  const [copiedCode, setCopiedCode] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const rawConnectors = connectorRows(team?.connectors)
  const focused = focusId !== null ? rawConnectors.find(r => r.id === focusId) : undefined
  const connectors = focused !== undefined ? [focused, ...rawConnectors.filter(r => r.id !== focusId)] : rawConnectors

  useEffect(() => {
    if (focusId === null || focusedRef.current === focusId || focused === undefined) return
    focusedRef.current = focusId
    if ((focused.state === 'off' || focused.state === 'needs-sign-in') && !isAllowlistBlocked(focused)) {
      const action = connectorActionOf(focused)
      if (action === 'key-form' || action === 'token-form') {
        setToken('')
        setForm({ id: focused.id, mode: action === 'key-form' ? 'key' : 'token' })
      }
    }
  }, [focusId, focused])

  const openPending = (pending?: ConnectorPending) => {
    if (pending?.kind === 'browser' && pending.url) {
      void Linking.openURL(pending.url)
    } else if (pending?.kind === 'device' && pending.verificationUri) {
      if (pending.userCode) void Clipboard.setStringAsync(pending.userCode).then(() => setCopiedCode(pending.userCode!))
      void Linking.openURL(pending.verificationUri)
    }
  }
  const pendingFromView = (view: unknown, id: string) => connectorRows(view).find(row => row.id === id)?.pending
  const run = (id: string, task: Promise<unknown>, after?: (value: unknown) => void) => {
    setBusy(id)
    return task.then(value => { setError(null); after?.(value) }, (f: { code?: string; message?: string }) => { if (f?.code !== 'unlock/canceled') setError(f?.message ?? String(f)) }).finally(() => setBusy(null))
  }
  const connect = (item: ConnectorRow) => {
    const action = connectorActionOf(item)
    if (action === 'connect-now') {
      void run(item.id, call('connector-connect', { id: item.id }))
    } else if (action === 'oauth-signin') {
      void run(item.id, call('connector-connect', { id: item.id }), view => { setForm(null); openPending(pendingFromView(view, item.id)) })
    } else {
      setToken('')
      setForm({ id: item.id, mode: action === 'key-form' ? 'key' : 'token' })
    }
  }

  return (
    <Page><TopBar title={t('Connectors')} onBack={() => navigation.goBack()} />
      <PageScroll>
        <ErrorNote text={error} />
        <Section>
          {connectors.map(item => {
            const on = item.state !== 'off' && item.state !== 'needs-client'
            const allowlistBlocked = isAllowlistBlocked(item)
            const pending = item.pending
            const hasPending = pending?.kind === 'browser' || pending?.kind === 'device'
            const showingForm = form?.id === item.id
            const disabled = busy === item.id
            const draft = clientDrafts[item.id] ?? { id: '', secret: '' }
            const setDraft = (patch: Partial<{ id: string; secret: string }>) =>
              setClientDrafts(prev => ({ ...prev, [item.id]: { ...(prev[item.id] ?? { id: '', secret: '' }), ...patch } }))
            const disconnect = <Button label={item.custom !== undefined ? t('Remove') : t('Disconnect')} disabled={disabled} onPress={() => void run(item.id, call('connector-disconnect', { id: item.id }))} />
            return (
              <View key={item.id} style={item.id === focusId ? { backgroundColor: p.hover } : undefined}>
                <View style={styles.row}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={[typeScale.settingsRow, { color: p.ink }]}>{item.name}</Text>
                    <Text style={[typeScale.small, { color: item.state === 'error' ? p.danger : p.ink3, marginTop: 2 }]}>{connectorStatus(item)}</Text>
                  </View>
                  {hasPending || showingForm ? null
                    : allowlistBlocked ? (item.state === 'needs-sign-in' ? disconnect : null)
                    : item.state === 'needs-sign-in' || item.state === 'error' ? null
                    : on ? disconnect
                    : <Button label={disabled ? t('Connecting…') : t('Connect')} busy={disabled} onPress={() => connect(item)} />}
                </View>
                {!hasPending && !showingForm && !allowlistBlocked && (item.state === 'needs-sign-in' || item.state === 'error') ? (
                  <ButtonRow>
                    {disconnect}
                    {item.state === 'needs-sign-in'
                      ? <Button variant="primary" label={t('Sign in again')} busy={disabled} onPress={() => connect(item)} />
                      : <Button variant="primary" label={t('Try again')} busy={disabled} onPress={() => void run(item.id, call('connector-retry', { id: item.id }))} />}
                  </ButtonRow>
                )
                  : !hasPending && !showingForm && !on && item.auth?.kind === 'oauth' && item.auth.token === true && item.auth.client?.id ? (
                    <ButtonRow><Button label={t('Use a token instead')} disabled={disabled} onPress={() => { setToken(''); setForm({ id: item.id, mode: 'token' }) }} /></ButtonRow>
                  ) : null}

                {pending?.kind === 'browser' ? (
                  <View>
                    <Text style={[typeScale.small, styles.say, { color: p.ink2 }]}>{t('Finish signing in in your browser.')}</Text>
                    {pastingId === item.id ? (
                      <InputRow value={callbackInput} onChangeText={setCallbackInput} placeholder={t('Paste the address you land on')} autoCapitalize="none" autoCorrect={false} />
                    ) : null}
                    <ButtonRow>
                      <Button label={t('Cancel')} disabled={disabled} onPress={() => void run(item.id, call('connector-cancel', { id: item.id }), () => setPastingId(null))} />
                      {pastingId === item.id && pending.url ? <Button label={t('Open again')} onPress={() => void Linking.openURL(pending.url!)} /> : null}
                      {pastingId === item.id ? (
                        <Button variant="primary" label={t('Finish sign-in')} disabled={disabled || callbackInput.trim() === ''} onPress={() => { const next = callbackInput.trim(); void run(item.id, call('connector-sign-in-code', { id: item.id, input: next }), () => { setCallbackInput(''); setPastingId(null) }) }} />
                      ) : (
                        <>
                          <Button label={t('Did not come back here?')} onPress={() => { setPastingId(item.id); setCallbackInput('') }} />
                          {pending.url ? <Button variant="primary" label={t('Open again')} onPress={() => void Linking.openURL(pending.url!)} /> : null}
                        </>
                      )}
                    </ButtonRow>
                  </View>
                ) : null}

                {pending?.kind === 'device' ? (
                  <View>
                    <View style={[styles.row, { paddingVertical: 0 }]}>
                      <Text selectable style={[typeScale.pageTitle, { color: p.ink, fontFamily: MONO, flex: 1 }]}>{pending.userCode}</Text>
                      {pending.userCode ? <Button label={copiedCode === pending.userCode ? t('Copied') : t('Copy')} onPress={() => void Clipboard.setStringAsync(pending.userCode!).then(() => setCopiedCode(pending.userCode!))} /> : null}
                    </View>
                    {pending.verificationUri ? (
                      <Text style={[typeScale.small, styles.say, { color: p.ink2 }]}>{t('Paste the code on {host} and authorize.', { host: pending.verificationUri.replace(/^https?:\/\//, '') })}</Text>
                    ) : null}
                    <ButtonRow>
                      <Button label={t('Cancel')} disabled={disabled} onPress={() => void run(item.id, call('connector-cancel', { id: item.id }))} />
                      {item.auth?.token === true ? <Button label={t('Use a token instead')} disabled={disabled} onPress={() => void run(item.id, call('connector-cancel', { id: item.id }), () => { setToken(''); setForm({ id: item.id, mode: 'token' }) })} /> : null}
                      {pending.verificationUri ? <Button variant="primary" label={t('Open again')} onPress={() => void Linking.openURL(pending.verificationUri!)} /> : null}
                    </ButtonRow>
                  </View>
                ) : null}

                {item.state === 'needs-client' && !hasPending ? (
                  <View>
                    <InputRow label={t('Client ID')} value={draft.id} onChangeText={v => setDraft({ id: v })} autoCapitalize="none" autoCorrect={false} />
                    <InputRow label={t('Client secret')} value={draft.secret} onChangeText={v => setDraft({ secret: v })} placeholder={t('Optional')} autoCapitalize="none" autoCorrect={false} secureTextEntry />
                    <ButtonRow>
                      <Button label={t('Cancel')} disabled={disabled} onPress={() => void run(item.id, call('connector-cancel', { id: item.id }))} />
                      <Button variant="primary" label={t('Continue')} disabled={disabled || draft.id.trim() === ''} onPress={() => void run(item.id, call('connector-client', { id: item.id, clientId: draft.id.trim(), clientSecret: draft.secret.trim() || undefined }), view => openPending(pendingFromView(view, item.id)))} />
                    </ButtonRow>
                  </View>
                ) : null}

                {showingForm ? (
                  <View>
                    <InputRow label={form.mode === 'key' ? t('{name} key', { name: item.name }) : t('{name} token', { name: item.name })}
                      value={token} onChangeText={setToken} autoCapitalize="none" autoCorrect={false} secureTextEntry />
                    <ButtonRow>
                      {item.id === 'github' ? <Button label={t('Create a token on GitHub')} onPress={() => void Linking.openURL(TOKEN_URLS.github)} />
                        : item.auth?.keyUrl ? <Button label={t('Get a key')} onPress={() => void Linking.openURL(item.auth!.keyUrl!)} /> : null}
                      <Button label={t('Cancel')} onPress={() => { setForm(null); setToken('') }} />
                      <Button variant="primary" label={t('Connect')} busy={disabled} disabled={token.trim() === ''} onPress={() => {
                        const next = token.trim()
                        setToken('')
                        const body = form.mode === 'key' ? { id: item.id, key: next } : { id: item.id, token: next }
                        void run(item.id, call('connector-connect', body), () => setForm(null))
                      }} />
                    </ButtonRow>
                  </View>
                ) : null}
              </View>
            )
          })}
          {connectors.length === 0 ? <Row label={t('No connectors')} /> : null}
        </Section>
      </PageScroll>
    </Page>
  )
}

export function Capabilities({ navigation }: any) {
  const { p } = useTheme()
  const { team, call } = useTeam()
  const [open, setOpen] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ name: string; kind: string; description: string; transport: string; command: string; argsText: string; envText: string; url: string; headersText: string; content: string; items: string[]; originalName?: string } | null>(null)
  const items = team?.capabilities ?? []
  const library = items.map(i => i.name)
  const parseMap = (text: string, label: string) => {
    try { const v = JSON.parse(text || '{}'); if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(); return v } catch { throw new Error(t('{label} must be a JSON object.', { label })) }
  }
  const setField = (field: string, value: string | string[]) => setEditing(d => d === null ? null : { ...d, [field]: value })
  const saveCapability = () => {
    if (editing === null || editing.name.trim() === '') return
    let payload: Record<string, unknown>
    try {
      payload = { name: editing.name.trim(), kind: editing.kind, description: editing.description, originalName: editing.originalName }
      if (editing.kind === 'mcp' && editing.transport === 'stdio') { payload.transport = 'stdio'; payload.command = editing.command; payload.args = editing.argsText.split('\n').filter(l => l !== ''); payload.env = parseMap(editing.envText, t('Environment')) }
      else if (editing.kind === 'mcp') { payload.transport = 'streamable-http'; payload.url = editing.url; payload.headers = parseMap(editing.headersText, t('Headers')) }
      else if (editing.kind === 'skill') payload.content = editing.content
      else payload.items = editing.items
    } catch (f) { setError((f as Error).message); return }
    setError(null)
    void call('capability-save', payload).then(() => setEditing(null), (f: { code?: string; message?: string }) => { if (f?.code !== 'unlock/canceled') setError(f?.message ?? String(f)) })
  }
  const statuses = team?.capabilityStatuses
  const statusText = capabilityStatusText
  const detail = (item: { kind?: string; transport?: string; items?: string[] }) =>
    item.kind === 'pack' ? `${t('Pack')}: ${(item.items ?? []).join(', ') || t('No items')}`
    : item.kind === 'mcp' ? (item.transport === 'stdio' ? t('Local command') : t('HTTP server'))
    : item.kind === 'skill' ? t('Skill')
    : ''
  const act = (endpoint: string, payload: Record<string, unknown>) =>
    call(endpoint, payload).catch((f: { code?: string; message?: string }) => { if (f?.code !== 'unlock/canceled') setError(f?.message ?? String(f)) })
  const mapText = (map?: Record<string, string>) => (map && Object.keys(map).length > 0 ? JSON.stringify(map, null, 2) : '')
  return (
    <Page><TopBar title={t('Capabilities')} onBack={() => navigation.goBack()} />
      <PageScroll>
        <ErrorNote text={error} />
        <Section>
          {items.map(item => {
            const status = capabilityStatusFor(statuses, item.name, { bots: team?.bots, item })
            const approvable = unapprovedCapabilitiesFor(items, statuses, item, team?.bots)
            const text = statusText(status)
            const approveAll = () => {
              void (async () => {
                setError(null)
                for (const name of approvable) {
                  await call('capability-approve', { name })
                }
              })().catch((f: { code?: string; message?: string }) => {
                if (f?.code !== 'unlock/canceled') setError(f?.message ?? String(f))
              })
            }
            return (
              <View key={item.name}>
                <Disclosure open={open === item.name} onPress={() => setOpen(open === item.name ? null : item.name)}>
                  <View style={{ flex: 1 }}>
                    <Text style={[typeScale.settingsRow, { color: p.ink }]}>{item.name}</Text>
                    {item.description ? <Text style={[typeScale.small, { color: p.ink3, marginTop: 2 }]} numberOfLines={2}>{item.description}</Text> : null}
                    <Text style={[typeScale.small, { color: status?.state === 'needs-approval' ? p.accent : status?.state === 'error' ? p.danger : p.ink3, marginTop: 2 }]}>{[detail(item), text].filter(Boolean).join(' · ')}</Text>
                  </View>
                </Disclosure>
                {open === item.name ? (
                  <View style={[styles.unfold, { backgroundColor: p.hover }]}>
                    <ScrollView nestedScrollEnabled style={styles.source} contentContainerStyle={{ padding: 16, paddingBottom: 4 }}><Text selectable style={[typeScale.small, { color: p.ink2 }]}>{item.content ?? item.description ?? ''}</Text></ScrollView>
                    <ButtonRow>
                      <Button variant="danger" label={t('Delete')} onPress={() => confirmDanger(t('Delete {name}?', { name: item.name }), t('Delete'), () => void act('capability-delete', { name: item.name }))} />
                      <Button label={t('Edit')} onPress={() => setEditing({ name: item.name, kind: item.kind ?? 'mcp', description: item.description ?? '', transport: item.transport ?? 'stdio', command: item.command ?? '', argsText: (item.args ?? []).join('\n'), envText: mapText(item.env), url: item.url ?? '', headersText: mapText(item.headers), content: item.content ?? '', items: item.items ?? [], originalName: item.name })} />
                      {approvable.length > 0 ? <Button variant="primary" label={t('Approve')} onPress={approveAll} /> : null}
                    </ButtonRow>
                  </View>
                ) : null}
              </View>
            )
          })}
          {items.length === 0 && editing === null ? <Row label={t('Nothing saved yet')} disabled /> : null}
        </Section>
        {editing === null ? (
          <Section><Row action label={t('Add capability')} onPress={() => setEditing({ name: '', kind: 'mcp', description: '', transport: 'stdio', command: '', argsText: '', envText: '', url: '', headersText: '', content: '', items: [] })} /></Section>
        ) : (
          <Section label={editing.originalName !== undefined ? t('Edit capability') : t('Add capability')}>
            {editing.originalName === undefined ? (
              <View style={styles.control}>
                <Segmented value={editing.kind} onPick={id => setField('kind', id)} options={[{ id: 'mcp', label: t('MCP') }, { id: 'skill', label: t('Skill') }, { id: 'pack', label: t('Pack') }]} />
              </View>
            ) : null}
            <InputRow label={t('Name')} value={editing.name} disabled={editing.originalName !== undefined} onChangeText={v => setField('name', v)} autoCapitalize="none" />
            <InputRow label={t('Description')} value={editing.description} onChangeText={v => setField('description', v)} />
            {editing.kind === 'mcp' ? (
              <View style={styles.control}>
                <Segmented value={editing.transport} onPick={id => setField('transport', id)} options={[{ id: 'stdio', label: t('Local command') }, { id: 'streamable-http', label: t('HTTP server') }]} />
              </View>
            ) : null}
            {editing.kind === 'mcp' && editing.transport === 'stdio' ? (
              <>
                <InputRow label={t('Command')} value={editing.command} onChangeText={v => setField('command', v)} autoCapitalize="none" autoCorrect={false} style={styles.code} />
                <InputRow label={t('Arguments (one per line)')} value={editing.argsText} onChangeText={v => setField('argsText', v)} multiline autoCapitalize="none" autoCorrect={false} style={styles.code} />
                <InputRow label={t('Environment')} value={editing.envText} onChangeText={v => setField('envText', v)} placeholder='{"API_KEY": "$DSH_SECRET_MY_KEY"}' multiline autoCapitalize="none" autoCorrect={false} style={styles.code} />
              </>
            ) : editing.kind === 'mcp' ? (
              <>
                <InputRow label={t('URL')} value={editing.url} onChangeText={v => setField('url', v)} autoCapitalize="none" autoCorrect={false} keyboardType="url" style={styles.code} />
                <InputRow label={t('Headers')} value={editing.headersText} onChangeText={v => setField('headersText', v)} placeholder='{"API_KEY": "$DSH_SECRET_MY_KEY"}' multiline autoCapitalize="none" autoCorrect={false} style={styles.code} />
              </>
            ) : editing.kind === 'skill' ? (
              <InputRow label={t('Skill instructions')} value={editing.content} onChangeText={v => setField('content', v)} multiline style={styles.code} />
            ) : library.length === 0 ? <Row label={t('Save an MCP server or skill first.')} disabled /> : library.map(name => {
              const on = editing.items.includes(name)
              return (
                <Press key={name} accessibilityRole="checkbox" accessibilityState={{ checked: on }} onPress={() => setField('items', on ? editing.items.filter(i => i !== name) : [...editing.items, name])} style={styles.row}>
                  <Text style={[typeScale.settingsRow, { color: p.ink, flex: 1 }]} numberOfLines={1}>{name}</Text>
                  {on ? <CheckIcon size={20} color={p.accent} /> : null}
                </Press>
              )
            })}
            <ButtonRow>
              <Button label={t('Cancel')} onPress={() => setEditing(null)} />
              <Button variant="primary" label={editing.originalName !== undefined ? t('Save changes') : t('Add capability')} disabled={editing.name.trim() === ''} onPress={saveCapability} />
            </ButtonRow>
          </Section>
        )}
      </PageScroll>
    </Page>
  )
}

export { TeamUsage } from './usage.tsx'

export function Location({ navigation }: any) {
  const { call, team } = useTeam()
  // As on the desktop, the team workspace comes from `folders`; it is read again on
  // focus so a change made in the folder picker shows on return.
  const [workspace, setWorkspace] = useState('')
  const focused = useIsFocused()
  useEffect(() => { if (focused) void call('folders').then(v => setWorkspace((v as { team?: string })?.team ?? '')).catch(() => {}) }, [focused, team?.revision])
  const dataPath = (team as { dataPath?: string } | null)?.dataPath
  return (
    <Page><TopBar title={t('Location')} onBack={() => navigation.goBack()} />
      <PageScroll>
        <Section>
          <Row label={t('Team workspace')} hint={workspace} onPress={() => navigation.navigate('Folder', { current: workspace, onPick: 'team' })} />
          {dataPath !== undefined ? <Row label={t('Data location')} hint={dataPath} /> : null}
        </Section>
      </PageScroll>
    </Page>
  )
}

export function Updates({ navigation }: any) {
  const { p } = useTheme()
  const { call } = useTeam()
  const [update, setUpdate] = useState<{ current?: string; phase?: string; latest?: string; installed?: string; verified?: string; available?: boolean; checkedAt?: number; source?: string; enabled?: boolean; error?: string; notes?: string } | null>(null)
  const [dsh, setDsh] = useState<{ current?: string; phase?: string; latest?: string; installed?: string; verified?: string; available?: boolean; blockedBy?: string; error?: string } | null>(null)
  // diagnostics.report: { facts, entries: [{ time, level, source, text }], total }
  const [diag, setDiag] = useState<{ total?: number; entries?: { text?: string }[] } | null>(null)
  const [log, setLog] = useState<string[] | null>(null)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const check = () => { setBusy(true); void call('update-check').then(v => { const r = v as { update?: typeof update; dsh?: typeof dsh } | typeof update; setUpdate((r as { update?: typeof update }).update ?? (r as typeof update)); setDsh((r as { dsh?: typeof dsh }).dsh ?? null) }).catch(() => {}).finally(() => setBusy(false)) }
  useEffect(() => {
    check()
    void call('diagnostics').then(v => setDiag(v as typeof diag)).catch(() => {})
  }, [])
  const updateText = (u: typeof update) => {
    if (u === null) return '—'
    if (u.phase === 'installing') return t('Updating DS Bot…')
    if (u.phase === 'installed') return t('Restart DSH to start using DS Bot {version}.', { version: u.installed ?? u.latest ?? '' })
    if (u.phase === 'updated') return t('DS Bot {version} is installed.', { version: u.installed ?? u.latest ?? '' })
    if (u.phase === 'failed') return t('The update did not finish: {reason}', { reason: u.error ?? '' })
    if (u.available) return t('DS Bot {version} is available', { version: u.latest ?? '' })
    if (u.source === 'app') return t('Updates come with the DS Bot app.')
    if (u.enabled === false) return t('Update checks are off.')
    if (u.source === 'path') return t('Installed from a local folder; update it there.')
    if (u.latest === undefined || u.latest === null) return t('Could not check for updates.')
    return t('Up to date')
  }
  const dshText = (d: typeof dsh) => {
    if (d === null) return '—'
    if (d.phase === 'installing') return t('Updating DSH…')
    if (d.phase === 'installed') return t('Restart DSH to start using DSH {version}.', { version: d.installed ?? d.verified ?? '' })
    if (d.phase === 'failed') return t('The update did not finish: {reason}', { reason: d.error ?? '' })
    if (d.available === false && d.blockedBy) return t('Update DS Bot {version} first.', { version: d.blockedBy })
    if (d.available) return t('DSH {version} is available', { version: d.verified ?? d.latest ?? '' })
    return t('Up to date')
  }
  const loadLog = () => { if (log !== null) { setLog(null); return } void call('diagnostics-log').then(v => setLog(typeof v === 'string' ? v.split('\n') : [])).catch(() => {}) }
  const clearDiag = () => { void call('diagnostics-clear').catch(() => {}) }
  return (
    <Page><TopBar title={t('Updates & diagnostics')} onBack={() => navigation.goBack()} />
      <PageScroll>
        <Section>
          <Row label={update?.current ? `DS Bot ${update.current}` : t('DS Bot')} hint={updateText(update)} />
          {update?.notes ? <Row label={t('What is new')} hint={update.notes} /> : null}
          {update?.available === true ? <Row action label={t('Install update')} onPress={() => void call('update-install')} /> : null}
          <Row action={!busy} disabled={busy} label={busy ? t('Checking for updates…') : t('Check for updates')} onPress={busy ? undefined : check} />
        </Section>
        <Section>
          <Row label={dsh?.current ? `DSH ${dsh.current}` : t('DSH')} hint={dshText(dsh)} />
          {dsh?.available === true ? <Row action label={t('Install DSH update')} onPress={() => void call('dsh-update-install')} /> : null}
        </Section>
        <Section label={t('Diagnostics')}>
          <Row label={t('Log entries')} value={diag !== null ? String(diag.total ?? diag.entries?.length ?? 0) : '—'} />
          {diag?.entries?.length ? <Row label={t('Last entry')} hint={diag.entries[diag.entries.length - 1]?.text ?? ''} /> : null}
          <Row label={log === null ? t('Diagnostics log') : t('Hide log')} onPress={loadLog} />
          {log !== null ? (
            <View style={[styles.unfold, { backgroundColor: p.hover }]}>
              <ScrollView nestedScrollEnabled style={styles.source} contentContainerStyle={{ padding: 16, paddingBottom: 4 }}>
                {log.map((line, i) => <Text key={i} style={[typeScale.caption, { color: p.ink2, fontFamily: MONO }]}>{line}</Text>)}
              </ScrollView>
              <ButtonRow><Button label={copied ? t('Copied') : t('Copy all')} onPress={() => { void Clipboard.setStringAsync(log.join('\n')); setCopied(true); setTimeout(() => setCopied(false), 1500) }} /></ButtonRow>
            </View>
          ) : null}
          <Row danger label={t('Clear diagnostics')} onPress={() => confirmDanger(t('Clear diagnostics?'), t('Clear'), clearDiag)} />
        </Section>
      </PageScroll>
    </Page>
  )
}

export function About({ navigation }: any) {
  const { p } = useTheme()
  const { call, computer } = useTeam()
  const appUpdate = useAppUpdate()
  const anState = useMobileAnnouncements()
  // The state carries no versions; the update check knows both.
  const [versions, setVersions] = useState<{ update?: { current?: string }; current?: string; dsh?: { current?: string } | null } | null>(null)
  useEffect(() => {
    void call('update-check').then(v => setVersions(v as typeof versions)).catch(() => {})
  }, [])
  const version = versions?.update?.current ?? versions?.current ?? '—'
  const dsh = versions?.dsh?.current
  const appVersion = currentAppVersion()
  const appLabel = Platform.OS === 'android' && appUpdate.hasUpdate && appUpdate.release
    ? `${appVersion} → ${appUpdate.release.version}`
    : appVersion
  const anDisabledByEnv = anState.disabledByEnv
  return (
    <Page><TopBar title={t('About')} onBack={() => navigation.goBack()} />
      <PageScroll>
        <Section>
          <Row label={t('DS Bot')} value={version} />
          {dsh !== undefined ? <Row label={t('DSH')} value={dsh} /> : null}
          <Row
            label={t('Phone app')}
            value={appLabel}
            onPress={Platform.OS === 'android' ? () => navigation.navigate('AppUpdate') : undefined}
          />
          <Row label={t('Release notes')} onPress={() => openMobileReleaseNotes({ current: appVersion })} />
          <Row
            label={t('Announcements')}
            value={anState.pending.length > 0 ? String(anState.pending.length) : undefined}
            onPress={() => openMobileAnnouncements()}
          />
          <SwitchRow
            label={t('Official notices')}
            hint={anDisabledByEnv ? t('Turned off by {env}.', { env: anDisabledByEnv }) : undefined}
            on={anState.effectiveEnabled}
            disabled={Boolean(anDisabledByEnv)}
            onChange={next => { void setMobileAnnouncementsEnabled(next) }}
          />
          <Row label={t('Computer')} value={computer?.name ?? '—'} />
        </Section>
        <Section label={t('Licenses')}>
          <Row label={t('DS Bot')} hint={t('Apache License 2.0')} onPress={() => void Linking.openURL('https://github.com/Fei-Craft/DS-Bot/blob/main/LICENSE')} />
          <Row label={t('Repository')} hint="github.com/Fei-Craft/DS-Bot" onPress={() => void Linking.openURL('https://github.com/Fei-Craft/DS-Bot')} />
        </Section>
      </PageScroll>
      <ReleaseNotesModal host="manual" />
      <AnnouncementModal host="manual" />
    </Page>
  )
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 60, paddingHorizontal: 16, paddingVertical: 10 },
  // What a row opens in place sits one tone down from the card.
  unfold: { overflow: 'hidden' },
  control: { paddingHorizontal: 16, paddingVertical: 12 },
  say: { paddingHorizontal: 16, paddingTop: 2 },
  source: { maxHeight: 220 },
  code: { fontFamily: MONO, fontSize: 14 },
})
