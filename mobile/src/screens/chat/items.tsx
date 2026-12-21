import { createContext, memo, useContext, useEffect, useMemo, useState } from 'react'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ActivityIndicator, Dimensions, Image, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import * as Haptics from 'expo-haptics'
import { t, clockLabel, messageClock } from '../../ui/i18n.ts'
import { CheckIcon } from '../../ui/icons.tsx'
import { Avatar } from '../../ui/marks.tsx'
import type { Bot, ShownView } from '../../connection.ts'
import { imPlatform } from '../../../../ds-bot/src/shared/im-platforms.js'
import { inkColor, radius, type as typeScale, useTheme, type Palette } from '../../ui/tokens.ts'
import { DeepViewBadge, DeepViewCard } from '../../ui/DeepViewCard.tsx'
import { Markdown, hasBlockContent } from './markdown.tsx'
import { useTeam } from '../../team/context.tsx'
import { fetchChatImageEntry, originalImageCache, photoFromCachedImage, previewImageCache, retainImageEntry, type CachedImage } from '../../team/image-cache.ts'
import { formatBytes } from '../../team/upload.ts'
import { ViewBlueprintBody, ViewCard } from './view.tsx'
import { viewHasControls } from './inline-views.ts'
import { handoffTitleOf, relayReplyText, roundEventText, settledQuestionPicks, settledViewReplies, stripLongNote, type RelayReplyData, type SettledQuestionData } from './settled.ts'
import type { FileRef } from '../../team/file-preview.ts'
import { PhotoActions } from './photo-actions.tsx'

export interface ImageRef { attachmentId: string; mime?: string; name?: string }

export type { SettledQuestionData }

export interface ChatItem {
  id?: string
  kind: 'bot' | 'user' | 'event' | 'answer' | 'view' | 'divider' | 'steps' | 'closed' | 'post' | 'relay'
  text?: string
  time?: number
  seq?: number
  turn?: number
  role?: string
  // A group round's event (mobile.js replyItem): failed, missed, approval, done…
  event?: string
  code?: string
  status?: number
  name?: string
  botId?: string
  sessionId?: string
  images?: number
  // The IM platform a user message came in over (parts.js viaOf).
  via?: string
  requestId?: string
  imageRefs?: ImageRef[]
  fileRefs?: FileRef[]
  files?: FileRef[]
  file?: FileRef
  whole?: { file?: FileRef; length?: number }
  length?: number
  title?: string
  callId?: string
  pending?: boolean
  view?: unknown
  views?: { id: string; title: string; view: unknown }[]
  closed?: string
  question?: SettledQuestionData
  questions?: SettledQuestionData[]
  handoff?: { reason?: string; note?: string; outcome?: string }
  reply?: RelayReplyData
  answers?: { id?: string; action?: string; values?: { selected?: string[]; inputs?: Record<string, unknown>; fields?: Record<string, string>; confirmed?: boolean }; selected?: string[]; custom?: string }[]
  tools?: { name: string; label?: string | null; ok?: boolean }[]
  ms?: number
  live?: boolean
  texts?: string[]
  // Photos picked on this device, shown until the computer echoes them back.
  // Picked files show as inert fileRefs chips until the echo carries their attachment ids.
  localImages?: string[]
  // A message the phone sent that the computer has not shown back yet.
  local?: 'sending' | 'failed'
  localId?: string
}

// One displayItems row (parts.js). Bubbles: radius 18, padding 7×12, Bot on the
// theme's bubble color, the user on user/userInk. `prefs.width` caps the Bot
// bubble at min(width%, 100% - 40); flat layout draws Bot text full width.
export const Item = memo(function Item({ item, rowKey, p, flat, maxWidth, inRoom, sessionId, open, onToggle, onLongPress, onOpenFile, onReadLongMessage, onSaveFile, onRetry, stamp, author, admin, pendingView, onViewSettled }: { item: ChatItem; rowKey?: string; p: Palette; flat: boolean; maxWidth: number | string; inRoom: boolean; sessionId?: string; open?: boolean; onToggle?: () => void; stamp?: string; author?: Bot; admin?: boolean; pendingView?: { sessionId: string; view: ShownView }; onViewSettled?: () => void; onLongPress?: (text: string) => void; onOpenFile?: (file: FileRef) => void; onReadLongMessage?: (file: FileRef) => void; onSaveFile?: (file: FileRef) => void; onRetry?: (localId: string, discard?: boolean) => void }) {
  const { dark } = useTheme()
  const rowSessionId = item.sessionId ?? sessionId
  const authorBotId = item.botId ?? author?.id
  const wholeFile = item.file?.attachmentId !== undefined ? item.file : item.whole?.file?.attachmentId !== undefined ? item.whole.file : undefined
  const chips = [...(item.fileRefs ?? []), ...(item.files ?? [])].map((file, index) => {
    const extMeta = [(file.name.split('.').pop() ?? '').toUpperCase(), file.bytes !== undefined ? formatBytes(file.bytes) : ''].filter(Boolean).join(' · ')
    const subMeta = file.description && file.description !== '' ? file.description : extMeta
    const canAct = file.attachmentId !== undefined || file.seq !== undefined
    const target = { ...file, sessionId: file.sessionId ?? rowSessionId }
    const label = (
      <>
        <Text style={[type.small, { color: p.ink, fontWeight: '500' }]} numberOfLines={1}>{file.name}</Text>
        {subMeta !== '' ? <Text style={[type.caption, { color: p.ink3 }]} numberOfLines={1}>{subMeta}</Text> : null}
      </>
    )
    return (
      <View key={file.attachmentId ?? `${file.seq ?? 'legacy'}:${file.index ?? index}:${file.name}`}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, borderColor: p.line2, backgroundColor: p.card }}>
        {canAct ? (
          <Pressable accessibilityRole="button" onPress={() => onOpenFile?.(target)}
            style={{ flex: 1, minWidth: 0, minHeight: 44, justifyContent: 'center', paddingHorizontal: 10, paddingVertical: 8 }}>
            {label}
          </Pressable>
        ) : (
          <View style={{ flex: 1, minWidth: 0, minHeight: 44, justifyContent: 'center', paddingHorizontal: 10, paddingVertical: 8 }}>
            {label}
          </View>
        )}
        {!canAct || onSaveFile === undefined ? null : (
          <Pressable accessibilityRole="button" accessibilityLabel={t('Save {name}', { name: file.name })} onPress={() => onSaveFile(target)}
            style={({ pressed }) => ({ minHeight: 44, justifyContent: 'center', paddingHorizontal: 12, opacity: pressed ? 0.6 : 1 })}>
            <Text style={[type.small, { color: p.accent, fontWeight: '600' }]}>{t('Save')}</Text>
          </Pressable>
        )}
      </View>
    )
  })
  const fullMessageLink = wholeFile !== undefined ? (
    <Pressable accessibilityRole="button" onPress={() => onReadLongMessage?.(wholeFile)} style={{ alignSelf: 'flex-start', marginTop: 6, paddingVertical: 2 }}>
      <Text style={[type.small, { color: p.accent, fontWeight: '500' }]}>{t('Read full message')}</Text>
    </Pressable>
  ) : null
  const bodyTexts = item.texts !== undefined && item.texts.length > 0
    ? item.texts.filter(entry => entry.trim() !== '')
    : (item.text ?? '') !== '' ? [wholeFile !== undefined ? stripLongNote(item.text ?? '') : (item.text ?? '')] : []
  const bodyJoined = bodyTexts.join('\n\n')
  const source = item.answers !== undefined
    ? item.answers.map(answer => [...(answer.selected ?? []), ...(answer.custom ? [answer.custom] : [])].join(', ')).join('\n')
    : bodyJoined
  const longPress = () => { void Haptics.selectionAsync(); onLongPress?.(source) }
  if (item.kind === 'steps') return <Steps item={item} p={p} open={open === true} onToggle={onToggle ?? (() => {})} />
  if (item.kind === 'divider') {
    const label = typeof item.time === 'number' ? clockLabel(item.time) : ''
    return (
      <View style={styles.partDivider} accessibilityRole="header">
        <View style={[styles.partLine, { backgroundColor: p.line }]} />
        {label !== '' ? <Text style={[type.caption, { color: p.ink3 }]}>{label}</Text> : null}
        <View style={[styles.partLine, { backgroundColor: p.line }]} />
      </View>
    )
  }
  if (item.kind === 'relay') {
    const line = relayReplyText(item.reply)
    return line ? <Text style={[type.caption, { color: p.ink3, alignSelf: 'center', marginVertical: 4, paddingHorizontal: 12, textAlign: 'center' }]}>{line}</Text> : null
  }
  if (item.kind === 'event') {
    if (item.role === 'paused') return <Text style={[type.caption, { color: p.ink3, alignSelf: 'center', marginVertical: 4, paddingHorizontal: 12, textAlign: 'center' }]}>{t('Paused after {count} Bot relays. Waiting: {names}', { count: item.ms ?? 0, names: item.text ?? '' })}</Text>
    if (item.role === 'schedule') return <Text style={[type.caption, { color: p.ink3, alignSelf: 'center', marginVertical: 4, paddingHorizontal: 12, textAlign: 'center' }]}>{item.text ? t('Scheduled task: {text}', { text: item.text }) : t('Routine started')}</Text>
    const name = item.name ?? t('a Bot')
    const round = roundEventText(name, item.event, item.text, item.code, item.status)
    if (round !== undefined) return <Text style={[type.caption, { color: p.ink3, alignSelf: 'center', marginVertical: 4, paddingHorizontal: 12, textAlign: 'center' }]}>{round}</Text>
    const label = { request: t('asked for work'), reply: t('replied'), report: t('reported back'), stopped: t('stopped') }[item.role ?? ''] ?? item.role ?? ''
    return <Text style={[type.caption, { color: p.ink3, alignSelf: 'center', marginVertical: 4, paddingHorizontal: 12, textAlign: 'center' }]}>{t('{name} {event}', { name: item.name ?? t('a Bot'), event: label })}</Text>
  }
  if (item.kind === 'closed') {
    const badge = t(item.closed === 'replied' ? 'Answered by message' : 'Dismissed')
    const prompt = item.question?.question ?? item.title ?? ''
    return (
      <DeepViewCard variant="settled" indent={inRoom && !flat} p={p}>
        <View style={styles.settledHead}>
          <Text style={[type.small, { color: p.ink2, fontWeight: '500', flex: 1, minWidth: 0 }]}>{prompt}</Text>
          <DeepViewBadge label={badge} p={p} />
        </View>
        {item.view !== undefined ? <ViewBlueprintBody sessionId={rowSessionId ?? ''} root={item.view} p={p} readOnly /> : null}
      </DeepViewCard>
    )
  }
  if (item.kind === 'view') {
    if (pendingView !== undefined) {
      return (
        <ViewCard
          sessionId={pendingView.sessionId}
          id={pendingView.view.id}
          draftId={rowKey}
          title={pendingView.view.title ?? item.title}
          root={pendingView.view.view ?? item.view}
          p={p}
          indent={inRoom && !flat}
          onSettled={onViewSettled}
        />
      )
    }
    if (item.pending === true) return null
    if (item.view !== undefined) {
      const hasControls = viewHasControls(item.view)
      return <ViewCard sessionId={rowSessionId ?? ''} draftId={rowKey} title={item.title} root={item.view} p={p} readOnly={!hasControls} displayOnly={hasControls} unframed={!hasControls} indent={inRoom && !flat} />
    }
    return (
      <DeepViewCard variant="settled" indent={inRoom && !flat} p={p}>
        <Text style={[type.settingsRow, { color: p.ink, fontWeight: '600' }]}>{item.title ?? 'View'}</Text>
      </DeepViewCard>
    )
  }
  if (item.kind === 'answer') {
    let handoff = item.handoff
    if (handoff === undefined && (item.questions ?? []).length === 0 && (item.views ?? []).length === 0 && typeof item.text === 'string') {
      try {
        const parsed = JSON.parse(item.text) as { kind?: string; reason?: string; note?: string; outcome?: string }
        if (parsed?.kind === 'answer_to_pending_handoff' && typeof parsed.reason === 'string') {
          handoff = { reason: parsed.reason, note: parsed.note, outcome: parsed.outcome }
        }
      } catch { /* plain text fallback */ }
    }
    if (handoff !== undefined) {
      const skipped = handoff.outcome === 'skipped'
      const returned = handoff.outcome === 'returned'
      const title = handoffTitleOf(handoff.reason)
      return (
        <DeepViewCard variant="settled" indent={inRoom && !flat} p={p}>
          <View style={styles.settledHead}>
            <Text style={[type.small, { color: p.ink2, fontWeight: '500', flex: 1, minWidth: 0 }]}>{title}</Text>
            {skipped || returned ? (
              <DeepViewBadge label={t(skipped ? 'Skipped' : 'Returned')} p={p} />
            ) : <CheckIcon size={16} color={p.ink2} />}
          </View>
        </DeepViewCard>
      )
    }
    const viewReplies = settledViewReplies(item)
    if (viewReplies.length > 0) return (
      <DeepViewCard variant="settled" indent={inRoom && !flat} onLongPress={longPress} p={p}>
        {viewReplies.map((reply, i) => (
          <View key={i} style={{ gap: 4 }}>
            {reply.title ? <Text style={[type.small, { color: p.ink2, fontWeight: '500' }]}>{reply.title}</Text> : null}
            <Text style={[type.small, { color: p.ink }]}>{reply.detail !== '' ? reply.detail : source}</Text>
            {reply.view !== undefined ? <ViewBlueprintBody sessionId={rowSessionId ?? ''} root={reply.view} settledAnswer={reply.answer} p={p} readOnly /> : null}
          </View>
        ))}
      </DeepViewCard>
    )
    // An answered ask_user card folds to its result across the chat column, matching the
    // desktop's SettledQuestion: full width so multi-line picks never collapse or clip.
    if ((item.questions ?? []).length > 0) return (
      <DeepViewCard variant="settled" indent={inRoom && !flat} onLongPress={longPress} p={p}>
        {(item.questions ?? []).map((question, i) => {
          const answer = (item.answers ?? []).find(a => question.id !== undefined && a.id === question.id) ?? item.answers?.[i]
          const picks = settledQuestionPicks(question, answer)
          return (
            <View key={i} style={{ gap: 6 }}>
              <Text style={[type.small, { color: p.ink2, fontWeight: '500' }]}>{question.question}</Text>
              {picks.map((pick, j) => (
                <View key={j} style={styles.pickLine}>
                  <View style={[styles.pickBadge, { backgroundColor: p.accent }]}>
                    <Text style={{ color: p.accentInk, fontSize: 12, fontWeight: '600' }}>{pick.letter}</Text>
                  </View>
                  <Text style={[type.small, { color: p.ink, flex: 1, minWidth: 0, lineHeight: 20 }]}>{pick.label}</Text>
                </View>
              ))}
            </View>
          )
        })}
      </DeepViewCard>
    )
    return (
      <Pressable onLongPress={longPress} style={[styles.bubble, styles.userBubble, { backgroundColor: p.user, maxWidth }]}>
        <Text style={[type.bubble, { color: p.userInk }]}>{source}</Text>
      </Pressable>
    )
  }
  if (item.kind === 'user') {
    // File chips and horizontally scrolling blocks need a width to lay out their contents.
    const wide = chips.length > 0 || hasBlockContent(item.text ?? '')
    // Photos with no text show as photos, without a bubble around them.
    const photosOnly = (item.text ?? '') === '' && chips.length === 0 && ((item.imageRefs?.length ?? 0) > 0 || (item.localImages?.length ?? 0) > 0)
    const bubble = (
      <Pressable onLongPress={longPress} onPress={item.local === 'failed' && item.localId !== undefined ? () => onRetry?.(item.localId!) : undefined}
        style={[styles.bubble, styles.userBubble, { backgroundColor: p.user, maxWidth, width: wide ? maxWidth : undefined, opacity: item.local === 'sending' ? 0.7 : 1 },
          photosOnly ? { backgroundColor: 'transparent', paddingHorizontal: 0, paddingVertical: 0 } : null]}>
        {item.text ? <Markdown text={item.text} p={p} textColor={p.userInk} bg={p.user} sessionId={rowSessionId} botId={authorBotId} /> : null}
        {chips}
        {item.localImages !== undefined && item.localImages.length > 0
          ? <LocalImages uris={item.localImages} />
          : item.imageRefs !== undefined && item.imageRefs.length > 0 && rowSessionId !== undefined
            ? <ImageGrid refs={item.imageRefs} sessionId={rowSessionId} p={p} />
            : item.images ? <Text style={[type.caption, { color: p.userInk, opacity: 0.8, marginTop: 4 }]}>{t('{count} images', { count: item.images })}</Text> : null}
      </Pressable>
    )
    if (item.local === 'failed') return (
      <View style={{ alignSelf: 'flex-end', alignItems: 'flex-end', maxWidth }}>
        {bubble}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 4, marginRight: 2 }}>
          <Text accessibilityRole="button" onPress={() => onRetry?.(item.localId!)} style={[type.caption, { color: p.danger }]}>{t('Not sent. Tap to retry')}</Text>
          <Text accessibilityRole="button" onPress={() => onRetry?.(item.localId!, true)} style={[type.caption, { color: p.ink3 }]}>{t('Delete')}</Text>
        </View>
      </View>
    )
    // user-message.js: the time under the bubble, after an IM message's platform tag.
    return stamp || item.via ? (
      <View style={{ alignSelf: 'flex-end', alignItems: 'flex-end', maxWidth }}>
        {bubble}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 2, marginRight: 2 }}>
          {item.via ? <Text style={[styles.via, { backgroundColor: p.hover, color: p.ink3 }]}>{t('via {platform}', { platform: imPlatform(item.via)?.name ?? item.via })}</Text> : null}
          {stamp ? <Text style={[type.caption, { color: p.ink3 }]}>{stamp}</Text> : null}
        </View>
      </View>
    ) : bubble
  }
  const hasImages = item.imageRefs !== undefined && item.imageRefs.length > 0 && rowSessionId !== undefined
  if (bodyTexts.length === 0 && !hasImages && chips.length === 0 && fullMessageLink === null) return null
  // In a group each reply carries its member: avatar, name in the member's color, the
  // admin tag and the time, as the desktop's group rows do.
  if (inRoom && !flat) {
    const wide = bodyTexts.some(hasBlockContent) || hasImages
    return (
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8, marginTop: 6 }}>
        <View style={{ width: 22, paddingTop: 22 }}>{author ? <Avatar bot={author} dark={dark} size={22} ring={p.main} /> : null}</View>
        <Pressable onLongPress={longPress} style={{ flexShrink: 1, minWidth: 0, maxWidth, width: wide ? maxWidth : undefined }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 3, marginLeft: 2 }}>
            <Text style={[type.caption, { color: author !== undefined ? inkColor(author.color, dark) : p.ink2, fontWeight: '500', flexShrink: 1 }]} numberOfLines={1}>{item.name ?? author?.name ?? ''}</Text>
            {admin ? <Text style={[styles.via, { backgroundColor: p.hover, color: p.ink3 }]}>{t('Admin')}</Text> : null}
            {typeof item.time === 'number' ? <Text style={[type.caption, { color: p.ink3 }]}>{messageClock(item.time)}</Text> : null}
          </View>
          {bodyTexts.map((partText, bi) => {
            const last = bi === bodyTexts.length - 1
            return (
              <View key={bi} style={[styles.bubble, { backgroundColor: p.bubble, alignSelf: hasBlockContent(partText) || (last && hasImages) ? 'stretch' : 'flex-start', maxWidth: '100%' }]}>
                <Markdown text={partText} p={p} textColor={p.ink} bg={p.bubble} sessionId={rowSessionId} botId={authorBotId} />
                {last && hasImages ? <ImageGrid refs={item.imageRefs!} sessionId={rowSessionId!} p={p} /> : null}
                {last ? chips : null}
                {last ? fullMessageLink : null}
              </View>
            )
          })}
          {bodyTexts.length === 0 ? (
            <View style={[styles.bubble, { backgroundColor: p.bubble, alignSelf: 'flex-start', maxWidth: '100%' }]}>
              {hasImages ? <ImageGrid refs={item.imageRefs!} sessionId={rowSessionId!} p={p} /> : null}
              {chips}
              {fullMessageLink}
            </View>
          ) : null}
        </Pressable>
      </View>
    )
  }
  const name = inRoom && item.name ? <Text style={[type.caption, { color: p.ink3, marginBottom: 2, marginLeft: 2 }]}>{item.name}</Text> : null
  const wide = bodyTexts.some(hasBlockContent) || hasImages
  if (flat) {
    return (
      <Pressable onLongPress={longPress} style={{ alignSelf: 'stretch', marginVertical: 4 }}>
        {name}
        {bodyTexts.length > 0 ? <Markdown text={bodyJoined} p={p} textColor={p.ink} bg={p.main} sessionId={rowSessionId} botId={authorBotId} /> : null}
        {hasImages ? <ImageGrid refs={item.imageRefs!} sessionId={rowSessionId!} p={p} /> : null}
        {chips}
        {fullMessageLink}
        {stamp ? <Text style={[type.caption, { color: p.ink3, marginTop: 4 }]}>{stamp}</Text> : null}
      </Pressable>
    )
  }
  return (
    <Pressable onLongPress={longPress} style={{ alignSelf: 'flex-start', maxWidth, width: wide ? maxWidth : undefined }}>
      {name}
      <View style={[styles.bubble, { backgroundColor: p.bubble, maxWidth: '100%' }]}>
        {bodyTexts.length > 0 ? <Markdown text={bodyJoined} p={p} textColor={p.ink} bg={p.bubble} sessionId={rowSessionId} botId={authorBotId} /> : null}
        {hasImages ? <ImageGrid refs={item.imageRefs!} sessionId={rowSessionId!} p={p} /> : null}
        {chips}
        {fullMessageLink}
      </View>
      {stamp ? <Text style={[type.caption, { color: p.ink3, marginTop: 2, marginLeft: 4 }]}>{stamp}</Text> : null}
    </Pressable>
  )
})

const type = typeScale

// Photos the phone is sending, shown from the phone itself until the computer has them.
function LocalImages({ uris }: { uris: string[] }) {
  const { tile, width } = gridOf(uris.length)
  return (
    <View style={[styles.grid, { gap: GRID_GAP, marginTop: 6, width }]}>
      {uris.map(uri => <Image key={uri} source={{ uri }} style={[styles.tile, { width: tile, height: tile, borderWidth: 0 }]} resizeMode="cover" />)}
    </View>
  )
}

// One photo shows large; several sit two to a row.
const GRID_GAP = 6
const gridOf = (count: number) => {
  const tile = count === 1 ? 200 : 120
  const columns = Math.min(count, 2)
  return { tile, width: tile * columns + GRID_GAP * (columns - 1) }
}

// The photo grid inside a bubble: two columns of ~120px squares fetched once per
// attachment. A failed tile says why and points at the computer.
// Opens the chat's one photo viewer. The viewer lives outside the message list: a
// modal inside an inverted list row does not take touches.
export const PhotoViewerCtx = createContext<(open: { sessionId: string; refs: ImageRef[]; index: number }) => void>(() => {})

function ImageGrid({ refs, sessionId, p }: { refs: ImageRef[]; sessionId: string; p: Palette }) {
  const states = useImages(sessionId, refs)
  const view = useContext(PhotoViewerCtx)
  const grid = gridOf(refs.length)
  return (
    <View style={{ marginTop: 6 }}>
      <View style={[styles.grid, { gap: GRID_GAP, width: grid.width }]}>
        {refs.map((ref, index) => {
          const state = states[index]
          return (
            <Pressable key={ref.attachmentId} accessibilityRole="imagebutton" accessibilityLabel={ref.name ?? t('Image')}
              onPress={() => { if (state.uri !== undefined) view({ sessionId, refs, index }) }}
              style={[styles.tile, { width: grid.tile, height: grid.tile, backgroundColor: p.main, borderColor: p.line }]}>
              {state.uri !== undefined
                ? <Image source={{ uri: state.uri }} style={styles.tileImage} resizeMode="cover" />
                : state.error !== undefined
                  ? <View style={styles.tileBody}><Text style={[type.caption, { color: p.ink3, textAlign: 'center' }]}>{t('View it on the computer')}</Text></View>
                  : <View style={styles.tileBody}><ActivityIndicator color={p.ink3} /></View>}
            </Pressable>
          )
        })}
      </View>
    </View>
  )
}

// Full-screen photos, swiped side to side: the preview at once, the original once it arrives.
export function PhotoViewer({ open, onClose }: { open: { sessionId: string; refs: ImageRef[]; index: number } | null; onClose: () => void }) {
  const insets = useSafeAreaInsets()
  const width = Dimensions.get('window').width
  // The page comes from `open.index` in the very render that opens the viewer, and a swipe
  // moves it from there. Waiting for an effect would let the first frame act on the page the
  // previous opening left behind, so the photo shown, its name and its bytes could differ.
  const [swiped, setSwiped] = useState<{ open: typeof open; at: number } | undefined>(undefined)
  const at = open === null ? 0 : swiped?.open === open ? swiped.at : open.index
  const refs = open?.refs ?? []
  const states = useImages(open?.sessionId ?? '', refs)
  const whole = useOriginal(open?.sessionId ?? '', open !== null ? refs[at] : undefined)
  // The computer's name for the photo, which the image itself does not carry.
  const activeName = refs[at]?.name
  const photo = useMemo(() => photoFromCachedImage(whole, activeName), [whole, activeName])
  return (
    <Modal visible={open !== null} animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.viewer}>
        {open !== null ? (
          <ScrollView horizontal pagingEnabled showsHorizontalScrollIndicator={false}
            contentOffset={{ x: open.index * width, y: 0 }}
            onMomentumScrollEnd={event => setSwiped({ open, at: Math.round(event.nativeEvent.contentOffset.x / width) })}>
            {refs.map((ref, index) => {
              const uri = (index === at ? whole?.uri : undefined) ?? states[index]?.uri
              return (
                <Pressable key={ref.attachmentId} onPress={onClose} style={{ width, flex: 1, justifyContent: 'center' }}>
                  {uri !== undefined ? <Image source={{ uri }} style={{ width, height: '100%' }} resizeMode="contain" accessibilityLabel={ref.name ?? t('Image')} /> : <ActivityIndicator color="#fff" />}
                </Pressable>
              )
            })}
          </ScrollView>
        ) : null}
        <View style={[styles.viewerBar, { top: insets.top + 6 }]} pointerEvents="box-none">
          {refs.length > 1 ? <Text style={[typeScale.small, { color: 'rgba(255,255,255,0.8)' }]}>{`${at + 1} / ${refs.length}`}</Text> : <View />}
          <Pressable accessibilityRole="button" onPress={onClose} hitSlop={10} style={styles.viewerClose}>
            <Text style={[typeScale.settingsRow, { color: '#fff' }]}>{t('Done')}</Text>
          </Pressable>
        </View>
        {open === null ? null : (
          <PhotoActions
            key={`${open.sessionId}:${at}:${refs[at]?.attachmentId ?? ''}`}
            photo={photo}
            bottom={insets.bottom + 18}
          />
        )}
      </View>
    </Modal>
  )
}

interface ImageState { uri?: string; error?: string }

function useImages(sessionId: string, refs: ImageRef[]): ImageState[] {
  const { call, callBinary } = useTeam()
  const [uris, setUris] = useState<Record<string, string>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const key = `${sessionId}:${refs.map(ref => ref.attachmentId).join(',')}`
  useEffect(() => {
    let live = true
    const releases: (() => void)[] = []
    const initial: Record<string, string> = {}
    for (const ref of refs) {
      const cacheKey = `${sessionId}:${ref.attachmentId}`
      const hit = previewImageCache.get(cacheKey)
      if (hit?.uri !== undefined) {
        releases.push(retainImageEntry(hit))
        initial[cacheKey] = hit.uri
        continue
      }
      fetchChatImageEntry(call, callBinary, sessionId, ref.attachmentId, true)
        .then(entry => {
          if (!live || entry.uri === undefined) return
          releases.push(retainImageEntry(entry))
          setUris(prev => (prev[cacheKey] === entry.uri ? prev : { ...prev, [cacheKey]: entry.uri! }))
        })
        .catch(error => {
          const reason = String((error as { code?: string })?.code ?? (error as Error)?.message ?? 'Failed')
          if (live) setErrors(prev => ({ ...prev, [cacheKey]: reason }))
        })
    }
    setUris(initial)
    return () => {
      live = false
      for (const release of releases) release()
    }
  }, [key, call, callBinary])
  return refs.map(ref => {
    const cacheKey = `${sessionId}:${ref.attachmentId}`
    const uri = uris[cacheKey] ?? previewImageCache.get(cacheKey)?.uri
    return uri !== undefined ? { uri } : errors[cacheKey] !== undefined ? { error: errors[cacheKey] } : {}
  })
}

// The original of the photo open in the viewer; the preview shows until it arrives.
// The entry is kept with the key it was fetched for: after a swipe the state still holds
// the previous photo until the effect runs, and pairing it with the new ref's name would
// show, share or save the wrong image.
function useOriginal(sessionId: string, ref: ImageRef | undefined): CachedImage | undefined {
  const { call, callBinary } = useTeam()
  const key = ref === undefined ? undefined : `${sessionId}:${ref.attachmentId}`
  const [held, setHeld] = useState<{ key: string; entry: CachedImage } | undefined>(undefined)
  useEffect(() => {
    if (key === undefined || ref === undefined) { setHeld(undefined); return }
    let live = true
    let release: (() => void) | undefined
    const kept = originalImageCache.get(key)
    if (kept?.uri !== undefined) {
      release = retainImageEntry(kept)
      setHeld({ key, entry: kept })
      return () => { live = false; release?.() }
    }
    setHeld(undefined)
    fetchChatImageEntry(call, callBinary, sessionId, ref.attachmentId, false)
      .then(entry => {
        if (!live || entry.uri === undefined) return
        release = retainImageEntry(entry)
        setHeld({ key, entry })
      })
      .catch(() => {})
    return () => {
      live = false
      release?.()
    }
  }, [key, call, callBinary])
  if (key === undefined) return undefined
  const cached = originalImageCache.get(key)
  if (cached?.uri !== undefined) return cached
  return held?.key === key ? held.entry : undefined
}

// The bottom sheet a long-press opens: copy the source text or read it in a
// selectable page. ChatView mounts one of each for the whole conversation.
export function Actions({ visible, text, p, onClose, onSelect }: { visible: boolean; text: string; p: Palette; onClose: () => void; onSelect: () => void }) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.scrim} onPress={onClose}>
        <View style={[styles.sheet, { backgroundColor: p.card, borderColor: p.line }]}>
          <Pressable accessibilityRole="button" onPress={async () => { await Clipboard.setStringAsync(text); onClose() }} style={({ pressed }) => [styles.sheetRow, pressed && { backgroundColor: p.hover }]}>
            <Text style={[typeScale.settingsRow, { color: p.ink }]}>{t('Copy')}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={onSelect} style={({ pressed }) => [styles.sheetRow, pressed && { backgroundColor: p.hover }]}>
            <Text style={[typeScale.settingsRow, { color: p.ink }]}>{t('Select text')}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={onClose} style={({ pressed }) => [styles.sheetRow, pressed && { backgroundColor: p.hover }]}>
            <Text style={[typeScale.settingsRow, { color: p.ink3 }]}>{t('Cancel')}</Text>
          </Pressable>
        </View>
      </Pressable>
    </Modal>
  )
}

// One folded caption row per turn: a tap lists what the tools did.
function Steps({ item, p, open, onToggle }: { item: ChatItem; p: Palette; open: boolean; onToggle: () => void }) {
  const tools = item.tools ?? []
  const seconds = typeof item.ms === 'number' ? Math.round(item.ms / 1000) : undefined
  return (
    <View style={{ alignSelf: 'center', marginVertical: 4, maxWidth: '92%' }}>
      <Pressable accessibilityRole="button" onPress={onToggle} style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}>
        <Text style={[type.caption, { color: p.ink3, textAlign: 'center' }]}>
          {tools.length === 1 ? t('Used {count} tool', { count: tools.length }) : t('Used {count} tools', { count: tools.length })}{seconds !== undefined && seconds > 0 ? t(' · thought for {seconds}s', { seconds }) : ''}
        </Text>
      </Pressable>
      {open ? tools.map((tool, index) => (
        <Text key={`${tool.name}-${index}`} style={[type.caption, { color: p.ink2, textAlign: 'center' }]}>
          {(tool.label ? t(tool.label) : undefined) ?? tool.name}{tool.ok === false ? t(' — failed') : ''}
        </Text>
      )) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  bubble: { borderRadius: radius.bubble, paddingHorizontal: 14, paddingVertical: 9, marginVertical: 2 },
  userBubble: { alignSelf: 'flex-end' },
  partDivider: { flexDirection: 'row', alignItems: 'center', gap: 10, marginVertical: 12 },
  partLine: { flex: 1, height: StyleSheet.hairlineWidth },
  settledHead: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 },
  pickBadge: { width: 22, height: 22, borderRadius: 7, alignItems: 'center', justifyContent: 'center', marginTop: 1, flexShrink: 0 },
  pickLine: { flexDirection: 'row', alignItems: 'flex-start', gap: 10, paddingVertical: 2 },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  tile: { width: 120, height: 120, borderRadius: radius.bubble, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  tileImage: { width: '100%', height: '100%' },
  tileBody: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 8, gap: 4 },
  viewer: { flex: 1, backgroundColor: '#000', justifyContent: 'center' },
  viewerBar: { position: 'absolute', left: 16, right: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  viewerClose: { padding: 10 },
  reader: { flex: 1, paddingTop: 60 },
  via: { fontSize: 11, lineHeight: 16, paddingHorizontal: 6, borderRadius: 6, overflow: 'hidden', flexShrink: 0 },
  readerClose: { position: 'absolute', bottom: 30, alignSelf: 'center', paddingHorizontal: 24, paddingVertical: 10, borderRadius: 20, borderWidth: 1 },
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,.35)', justifyContent: 'flex-end' },
  sheet: { marginHorizontal: 12, marginBottom: 34, borderRadius: 14, borderWidth: 1, overflow: 'hidden' },
  sheetRow: { paddingVertical: 14, paddingHorizontal: 18 },
})
