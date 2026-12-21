import { useEffect, useRef, useState } from 'react'
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useTeam } from '../team/context.tsx'
import { t } from '../ui/i18n.ts'
import { ArrowUpIcon, ChevronLeftIcon, CloseIcon } from '../ui/icons.tsx'
import { radius, shadow, type as typeScale, useTheme } from '../ui/tokens.ts'
import { Avatar } from '../ui/marks.tsx'
import type { Bot } from '../connection.ts'
import { Markdown } from './chat/markdown.tsx'
import { sideChatGone, sideChatIdOf as sideChatId, sideSendPlan } from './chat/side-send.ts'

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
  // While an answer streams or the open chat has not arrived, keep asking for fresh
  // state; `call('state', ...)` merges the returned TeamState through `link.ts`, so a
  // newly created side chat unlocks sending as soon as it arrives, while a full state
  // that still lacks the open chat proves it was closed.
  useEffect(() => {
    if (!running) return
    const askedFor = openId
    const syncFresh = () => {
      void call('state', { since: -1, avatars: 'ref' }).then(fresh => {
        if (askedFor === null || openIdRef.current !== askedFor) return
        if (sideChatGone({ openId: askedFor, chats: [], seen: new Set(), botId: bot.id, fresh })) setGoneId(askedFor)
      }).catch(() => {})
    }
    if (plan.kind === 'loading') syncFresh()
    const timer = setInterval(syncFresh, 1500)
    return () => clearInterval(timer)
  }, [running, plan.kind, call, openId, bot.id])
  const startNew = () => {
    setOpenId(null)
    setGoneId(null)
    setError(null)
  }
  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: p.main }} behavior={Platform.OS === 'ios' ? 'padding' : 'height'} keyboardVerticalOffset={insets.top}>
      <View style={{ paddingTop: insets.top }}>
        <View style={styles.head}>
          <Pressable accessibilityRole="button" accessibilityLabel={t('Back')} onPress={() => navigation.goBack()} hitSlop={8} style={styles.headBtn}><ChevronLeftIcon size={20} color={p.ink2} /></Pressable>
          <Avatar bot={bot} dark={dark} size={28} ring={p.main} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={[typeScale.rowName, { color: p.ink }]} numberOfLines={1}>{bot.name}</Text>
            <Text style={[typeScale.caption, { color: p.ink3 }]} numberOfLines={1}>{t('Side chat')}</Text>
          </View>
          {chat !== undefined ? (
            <Pressable accessibilityRole="button" accessibilityLabel={t('Close')} onPress={() => { void call('side-close', { chatId: activeChatId }).then(() => setOpenId(null)).catch(() => {}) }} style={styles.headBtn}>
              <CloseIcon size={18} color={p.ink2} />
            </Pressable>
          ) : <View style={styles.headBtn} />}
        </View>
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 14, paddingBottom: 10 }}>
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
        <Pressable accessibilityRole="button" disabled={draft.trim() === '' || busy || blocked} onPress={() => void send()}
          style={[styles.send, { backgroundColor: p.accent, opacity: draft.trim() === '' || busy || blocked ? 0.4 : 1 }]}>
          <ArrowUpIcon size={18} color={p.accentInk} />
        </Pressable>
      </View>
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  head: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 10, paddingVertical: 8 },
  headBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  card: { borderRadius: radius.card, borderWidth: 1, padding: 14, marginBottom: 10, ...shadow(1) },
  bubble: { borderRadius: radius.card, paddingHorizontal: 12, paddingVertical: 8, maxWidth: '85%' },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, paddingHorizontal: 12, paddingTop: 8, borderTopWidth: 1 },
  input: { flex: 1, borderWidth: 1, borderRadius: 20, paddingHorizontal: 14, paddingTop: 10, paddingBottom: 10, maxHeight: 120, fontSize: 15 },
  send: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
})
