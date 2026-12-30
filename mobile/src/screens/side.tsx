import { useEffect, useRef, useState } from 'react'
import { KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useTeam } from '../team/context.tsx'
import { t } from '../ui/i18n.ts'
import { ArrowUpIcon, CloseIcon } from '../ui/icons.tsx'
import { IconButton } from '../ui/press.tsx'
import { TopBar } from '../ui/top-bar.tsx'
import { radius, type as typeScale, useTheme } from '../ui/tokens.ts'
import type { Bot } from '../connection.ts'
import { Markdown } from './chat/markdown.tsx'
import { startChainedPoll, type ChainedPoller } from './chat/polling.ts'
import { sideChatGone, sideChatIdOf as sideChatId, sideSendPlan } from './chat/side-send.ts'
import { useForegroundActive } from './use-foreground-active.ts'

interface SideEntry { id: string; question?: string; answer?: string; status?: string; failure?: string }
interface SideChat { chatId?: string; id?: string; entries?: SideEntry[] }

export function Side({ bot, sessionId, initialChatId, navigation }: { bot: Bot; sessionId: string; initialChatId?: string; navigation: any }) {
  const { p, dark } = useTheme()
  const insets = useSafeAreaInsets()
  const { team, call } = useTeam()
  const [openId, setOpenId] = useState<string | null>(initialChatId ?? null)
  const [draft, setDraft] = useState('')
  const draftVersionRef = useRef(0)
  const updateDraft = (next: string) => {
    draftVersionRef.current += 1
    setDraft(next)
  }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const chats = ((team as { sideChats?: Record<string, SideChat[]> } | null)?.sideChats?.[bot.id] ?? [])
  const chat = openId === null ? undefined : chats.find(c => sideChatId(c) === openId)
  const activeChatId = chat !== undefined ? sideChatId(chat) : undefined
  const entries = chat?.entries ?? []
  // Ids this screen has seen in the list, and the open id a fresh state proved missing.
  const seenRef = useRef(new Set<string>())
  const openIdRef = useRef(openId)
  openIdRef.current = openId
  const [goneId, setGoneId] = useState<string | null>(null)
  useEffect(() => {
    for (const item of chats) seenRef.current.add(sideChatId(item))
  }, [chats])
  const gone = goneId === openId || sideChatGone({ openId, chats, seen: seenRef.current, botId: bot.id })
  const plan = sideSendPlan({ openId, chats, gone })
  const blocked = plan.kind === 'loading' || plan.kind === 'gone'
  const running = entries.some(e => e.status === 'answering') || plan.kind === 'loading'
  const send = async () => {
    const text = draft.trim()
    if (text === '' || busy || blocked) return
    const submittedVersion = draftVersionRef.current
    setBusy(true)
    try {
      if (plan.kind === 'new') {
        const created = await call('side-new', { sessionId }) as { chatId?: string }
        if (created?.chatId !== undefined) setOpenId(created.chatId)
        await call('side-ask', { sessionId, chatId: created?.chatId, recent: true, text })
      } else if (plan.kind === 'ask') {
        await call('side-ask', { sessionId, chatId: plan.chatId, recent: true, text })
      }
      if (draftVersionRef.current === submittedVersion) setDraft('')
      setError(null)
    } catch (f) { setError((f as Error)?.message ?? String(f)) } finally { setBusy(false) }
  }
  const foregroundActive = useForegroundActive()
  const wasActiveRef = useRef(foregroundActive)
  const pollActive = running && foregroundActive
  const pollerRef = useRef<ChainedPoller | null>(null)
  // Keep one chained poller per (call, openId, bot.id) so rapid background/foreground
  // toggles pause and resume without losing in-flight deduplication; switching targets
  // or unmounting stops the poller and discards stale responses. `call('state', ...)`
  // merges the returned TeamState through `link.ts`, so a newly created side chat
  // unlocks sending as soon as it arrives, while a full state that still lacks the
  // open chat proves it was closed.
  useEffect(() => {
    const askedFor = openId
    let cancelled = false
    const syncFresh = () => call('state', { since: -1, avatars: 'ref' }).then(fresh => {
      if (cancelled || askedFor === null || openIdRef.current !== askedFor) return
      if (sideChatGone({ openId: askedFor, chats: [], seen: new Set(), botId: bot.id, fresh })) setGoneId(askedFor)
    }).catch(() => {})
    const poller = startChainedPoll({
      task: syncFresh,
      intervalMs: 1500,
      active: false,
    })
    pollerRef.current = poller
    return () => {
      cancelled = true
      poller.stop()
      if (pollerRef.current === poller) pollerRef.current = null
    }
  }, [call, openId, bot.id])
  useEffect(() => {
    const resumed = foregroundActive && !wasActiveRef.current
    wasActiveRef.current = foregroundActive
    pollerRef.current?.setActive(pollActive, { immediate: plan.kind === 'loading' || resumed })
  }, [pollActive, foregroundActive, plan.kind, call, openId, bot.id])
  const startNew = () => {
    setOpenId(null)
    setGoneId(null)
    setError(null)
  }
  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: p.main }} behavior="padding" keyboardVerticalOffset={-insets.bottom}>
      <View style={{ paddingTop: insets.top }}>
        <TopBar title={t('Side chat')} onBack={() => navigation.goBack()} end={chat === undefined ? undefined : (
          <IconButton label={t('Close side chat')} onPress={() => { void call('side-close', { chatId: activeChatId }).then(() => setOpenId(null)).catch(() => {}) }}>
            <CloseIcon size={20} color={p.ink2} />
          </IconButton>
        )} />
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, paddingBottom: 10 }}>
        {chat === undefined ? (
          <>
            {chats.map(item => {
              const itemId = sideChatId(item)
              const last = (item.entries ?? []).at(-1)
              return (
                <Pressable key={itemId} accessibilityRole="button" onPress={() => setOpenId(itemId)}
                  style={[styles.card, { backgroundColor: p.card, borderColor: p.line }]}>
                  <Text style={[typeScale.settingsRow, { color: p.ink }]} numberOfLines={1}>{last?.question ?? t('New side chat')}</Text>
                  <Text style={[typeScale.small, { color: p.ink3, marginTop: 3 }]}>{t('{count} questions', { count: (item.entries ?? []).length })}</Text>
                </Pressable>
              )
            })}
            {chats.length === 0 ? <Text style={[typeScale.small, { color: p.ink3, textAlign: 'center', marginTop: 30 }]}>{t('Ask about the work so far')}</Text> : null}
          </>
        ) : (
          <>
            {entries.map(entry => (
              <View key={entry.id} style={{ marginBottom: 12 }}>
                <View style={[styles.bubble, { backgroundColor: p.hover, alignSelf: 'flex-end' }]}>
                  <Text style={[typeScale.settingsRow, { color: p.ink }]}>{entry.question}</Text>
                </View>
                {entry.status === 'answering' ? (
                  <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginTop: 6 }}>
                    <Text style={[typeScale.small, { color: p.ink3 }]}>{t('Answering…')}</Text>
                    <Pressable onPress={() => void call('side-cancel', { chatId: activeChatId, entryId: entry.id })}><Text style={{ color: p.ink2, fontSize: 13 }}>{t('Cancel this side question')}</Text></Pressable>
                  </View>
                ) : (
                  <View style={{ marginTop: 6 }}>
                    {entry.status === 'cancelled' ? <Text style={[typeScale.small, { color: p.ink3 }]}>{t('Cancelled')}</Text> : null}
                    {entry.status === 'failed' ? <Text style={[typeScale.small, { color: p.danger }]}>{entry.failure ?? t('The side answer failed.')}</Text> : null}
                    {entry.answer ? <Markdown text={entry.answer} p={p} textColor={p.ink} /> : null}
                  </View>
                )}
              </View>
            ))}
            <Text style={[typeScale.caption, { color: p.ink3, marginTop: 4 }]}>{t('Answered from progress so far; nothing was run')}</Text>
          </>
        )}
        {plan.kind === 'gone' ? (
          <View style={{ marginTop: 8, gap: 8 }}>
            <Text accessibilityRole="alert" style={[typeScale.small, { color: p.danger }]}>{t('This side chat was closed. Your draft is kept; pick another side chat or start a new one.')}</Text>
            <Pressable accessibilityRole="button" onPress={startNew} style={[styles.card, { backgroundColor: p.card, borderColor: p.line, marginBottom: 0 }]}>
              <Text style={[typeScale.settingsRow, { color: p.ink }]}>{t('New side chat')}</Text>
            </Pressable>
          </View>
        ) : null}
        {error ? <Text style={[typeScale.small, { color: p.danger, marginTop: 8 }]}>{error}</Text> : null}
      </ScrollView>
      <View style={[styles.composer, { borderTopColor: p.line, backgroundColor: p.main, paddingBottom: insets.bottom + 8 }]}>
        <TextInput style={[styles.input, { color: p.ink, borderColor: p.line }]} value={draft} onChangeText={updateDraft}
          placeholder={t('Ask about the work so far')} placeholderTextColor={p.ink3} multiline />
        <Pressable accessibilityRole="button" accessibilityLabel={t('Send')} disabled={draft.trim() === '' || busy || blocked} onPress={() => void send()}
          style={[styles.send, { backgroundColor: draft.trim() === '' || busy || blocked ? p.hover : p.accent }]}>
          <ArrowUpIcon size={18} color={draft.trim() === '' || busy || blocked ? p.ink3 : p.accentInk} />
        </Pressable>
      </View>
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  card: { borderRadius: radius.dialog, borderWidth: StyleSheet.hairlineWidth, padding: 16, marginBottom: 10 },
  bubble: { borderRadius: radius.bubble, paddingHorizontal: 14, paddingVertical: 9, maxWidth: '85%' },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, paddingHorizontal: 12, paddingTop: 8, borderTopWidth: StyleSheet.hairlineWidth },
  input: { flex: 1, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.composer, paddingHorizontal: 16, paddingTop: 10, paddingBottom: 10, minHeight: 44, maxHeight: 120, fontSize: 16 },
  send: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
})
