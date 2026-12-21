import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Image, Linking, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { GestureHandlerRootView, ScrollView as GHScrollView } from 'react-native-gesture-handler'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Clipboard from 'expo-clipboard'
import Svg, { Defs, LinearGradient, Rect, Stop, SvgXml } from 'react-native-svg'
import { lexer, type Token, type Tokens } from 'marked'
import { checkShownView, compileDeepUiLang } from '../../../../ds-bot/src/deep-view/core-lite.js'
import { isDeepViewFenceLanguage, isDeepViewHtmlFenceLanguage } from '../../../../ds-bot/src/deep-view/fence-languages.js'
import { useTeam } from '../../team/context.tsx'
import { fetchMarkdownImage, markdownImageCache, photoFromCachedImage, retainImageEntry, type CachedImage } from '../../team/image-cache.ts'
import { t } from '../../ui/i18n.ts'
import { MONO, radius, type as typeScale, type Palette } from '../../ui/tokens.ts'
import { photoFromDataUri, photoUri, type PhotoUnavailable } from '../../team/photo-bytes.ts'
import { PhotoActions } from './photo-actions.tsx'
import {
  computeTableWidths,
  listItemInfo,
  normalizeSoftBreaks,
  splitParagraphImages,
  tableToTsv,
} from './markdown-model.ts'

// Registered by `view.tsx` at load time so Markdown fences render through the canonical
// `ViewCard` (`DeepViewCard`) without a circular import between `markdown.tsx` and `view.tsx`.
type DeepViewFenceRenderProps = { title?: string; root: unknown; p: Palette; sessionId?: string }
let renderDeepViewFenceCard: ((props: DeepViewFenceRenderProps) => React.ReactNode) | null = null
export function registerDeepViewFenceRenderer(renderer: ((props: DeepViewFenceRenderProps) => React.ReactNode) | null) {
  renderDeepViewFenceCard = renderer
}

function compileMobileDeepViewFence(raw: string): { title: string; view: unknown } | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (trimmed.startsWith('{')) {
    try {
      const payload = JSON.parse(trimmed) as Record<string, unknown> | null
      const hasView = payload !== null && typeof payload === 'object' && !Array.isArray(payload) && Object.hasOwn(payload, 'view')
      const checked = checkShownView(hasView ? payload.title : undefined, hasView ? payload.view : payload)
      return 'error' in checked ? null : { title: checked.title, view: checked.view }
    } catch {
      return null
    }
  }
  const compiled = compileDeepUiLang(raw, true)
  return compiled.state === 'complete' ? compiled.shown : null
}

// Markdown in Bot text: the marked lexer walks the block tokens; each block maps
// to RN views. Tables and fenced code scroll horizontally via RNGH so pan gestures
// do not conflict with Android text selection or outer lists.

const lexed = new Map<string, Token[]>()
const LEXED_KEPT = 400
function tokensOf(text: string): Token[] {
  const kept = lexed.get(text)
  if (kept !== undefined) return kept
  const tokens = lexer(text)
  lexed.set(text, tokens)
  if (lexed.size > LEXED_KEPT) lexed.delete(lexed.keys().next().value as string)
  return tokens
}

// A message that has any block that lays out wider than its text (list, code,
// table, heading, rule, quote, image) needs the bubble's full width to wrap inside it.
export function hasBlockContent(text: string): boolean {
  return text !== '' && tokensOf(text).some(token => {
    if (token.type === 'space') return false
    if (token.type !== 'paragraph' && token.type !== 'text') return true
    const inlines = (token as { tokens?: Token[] }).tokens ?? []
    return splitParagraphImages(inlines).some(seg => seg.kind === 'image')
  })
}

export function tint(color: string, alpha: number): string {
  const hex = /^#([0-9a-f]{6})$/i.exec(color)?.[1]
  if (hex !== undefined) return `rgba(${[0, 2, 4].map(index => parseInt(hex.slice(index, index + 2), 16)).join(',')},${alpha})`
  const rgb = /^rgba?\(([^)]+)\)$/i.exec(color)?.[1]?.split(',').slice(0, 3).join(',')
  return rgb !== undefined ? `rgba(${rgb},${alpha})` : color
}

interface Ink { text: string; muted: string; line: string; fill: string; bg: string }

export function Markdown({ text, p, textColor, bg, fontSize = 16, lineHeight = 25, sessionId, botId }: {
  text: string; p: Palette; textColor: string; bg?: string; fontSize?: number; lineHeight?: number; sessionId?: string; botId?: string
}) {
  const blocks = tokensOf(text).filter(token => token.type !== 'space')
  const ink: Ink = { text: textColor, muted: tint(textColor, 0.48), line: tint(textColor, 0.14), fill: tint(textColor, 0.07), bg: bg ?? p.bubble }
  return (
    <View>
      {blocks.map((token, index) => (
        <Block key={index} token={token} p={p} ink={ink} textColor={textColor} fs={fontSize} lh={lineHeight}
          sessionId={sessionId} botId={botId} listDepth={0} first={index === 0} last={index === blocks.length - 1} />
      ))}
    </View>
  )
}

function tokenPlainText(tokens?: Token[]): string {
  if (!Array.isArray(tokens)) return ''
  let out = ''
  for (const token of tokens) {
    if (token.type === 'br') out += '\n'
    else if ('tokens' in token && Array.isArray((token as { tokens?: Token[] }).tokens)) out += tokenPlainText((token as { tokens: Token[] }).tokens)
    else if ('text' in token) out += String(token.text ?? '')
    else if ('raw' in token) out += String(token.raw ?? '')
  }
  return out
}

function Block({ token, p, ink, textColor, fs, lh, sessionId, botId, listDepth = 0, first = false, last = false }: {
  token: Token; p: Palette; ink: Ink; textColor: string; fs: number; lh: number
  sessionId?: string; botId?: string; listDepth?: number; first?: boolean; last?: boolean
}) {
  const base = { color: textColor, fontSize: fs, lineHeight: lh }
  const top = (gap: number) => (first ? 0 : gap)
  const bottom = (gap: number) => (last ? 0 : gap)
  switch (token.type) {
    case 'heading': {
      const depth = (token as Tokens.Heading).depth
      const size = depth === 1 ? fs + 4 : depth === 2 ? fs + 2 : fs + 1
      const headingLh = Math.round(size * 1.4)
      return (
        <Text selectable style={[base, { fontSize: size, lineHeight: headingLh, fontWeight: '600', marginTop: top(12), marginBottom: bottom(4) }]}>
          <Inlines tokens={(token as Tokens.Heading).tokens ?? []} p={p} color={textColor} fs={size} />
        </Text>
      )
    }
    case 'paragraph': {
      const segments = splitParagraphImages((token as Tokens.Paragraph).tokens ?? [])
      return (
        <View style={{ marginTop: top(8), marginBottom: bottom(2), gap: 6 }}>
          {segments.map((seg, si) => seg.kind === 'inlines' ? (
            <Text key={si} selectable style={base}>
              <Inlines tokens={seg.tokens} p={p} color={textColor} fs={fs} />
            </Text>
          ) : (
            <MarkdownImage key={si} href={seg.href} alt={seg.alt} linkHref={seg.linkHref} p={p} ink={ink} sessionId={sessionId} botId={botId} />
          ))}
        </View>
      )
    }
    case 'code': {
      const code = (token as Tokens.Code)
      const lang = typeof code.lang === 'string' ? code.lang.trim() : ''
      if (isDeepViewHtmlFenceLanguage(lang)) {
        return (
          <View style={{ marginTop: top(6), marginBottom: bottom(6) }}>
            <Text style={[typeScale.caption, { color: p.ink3 }]}>{t('Open it on the computer')}</Text>
          </View>
        )
      }
      if (isDeepViewFenceLanguage(lang) && renderDeepViewFenceCard !== null) {
        const shown = compileMobileDeepViewFence(code.text)
        if (shown !== null) {
          return (
            <View style={{ marginTop: top(6), marginBottom: bottom(6) }}>
              {renderDeepViewFenceCard({ title: shown.title || undefined, root: shown.view, p, sessionId })}
            </View>
          )
        }
      }
      return (
        <View style={{ backgroundColor: ink.fill, borderRadius: radius.input, marginTop: top(6), marginBottom: bottom(6), borderWidth: 1, borderColor: ink.line, overflow: 'hidden' }}>
          <HScroll fade={ink.bg}>
            {/* selectable on Android TextView intercepts horizontal drag gestures */}
            <Text selectable={Platform.OS !== 'android'} style={{ fontFamily: Platform.OS === 'ios' ? 'Menlo' : MONO, fontSize: 13, lineHeight: 19, color: textColor, paddingHorizontal: 12, paddingVertical: 9 }}>{code.text}</Text>
          </HScroll>
        </View>
      )
    }
    case 'list': {
      const list = token as Tokens.List
      return (
        <View style={{ marginTop: top(6), marginBottom: bottom(4), marginLeft: listDepth > 0 ? 12 : 0, gap: 6 }}>
          {list.items.map((item, index) => {
            const info = listItemInfo(list, item, index, listDepth)
            return (
              <View key={index} style={{ flexDirection: 'row', alignItems: 'flex-start' }}>
                <Text style={[base, { color: info.checked ? p.accent : ink.muted, minWidth: list.ordered ? 26 : 18, paddingRight: list.ordered ? 6 : 4, fontVariant: ['tabular-nums'] }]}>
                  {info.marker}
                </Text>
                <View style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
                  {info.tokens.map((inner, bi) => (
                    <Block key={bi} token={inner} p={p} ink={ink} textColor={textColor} fs={fs} lh={lh}
                      sessionId={sessionId} botId={botId} listDepth={listDepth + 1} first={bi === 0} last={bi === info.tokens.length - 1} />
                  ))}
                </View>
              </View>
            )
          })}
        </View>
      )
    }
    case 'blockquote': {
      const innerTokens = ((token as Tokens.Blockquote).tokens ?? []).filter(inner => inner.type !== 'space')
      return (
        <View style={{ borderLeftWidth: 3, borderLeftColor: ink.line, paddingLeft: 10, marginTop: top(6), marginBottom: bottom(6) }}>
          {innerTokens.map((inner, index) => (
            <Block key={index} token={inner} p={p} ink={ink} textColor={textColor} fs={fs} lh={lh}
              sessionId={sessionId} botId={botId} listDepth={listDepth} first={index === 0} last={index === innerTokens.length - 1} />
          ))}
        </View>
      )
    }
    case 'table':
      return <MarkdownTable table={token as Tokens.Table} p={p} ink={ink} textColor={textColor} fs={fs} lh={lh} top={top(6)} bottom={bottom(6)} />
    case 'hr':
      return <View style={{ height: 1, backgroundColor: ink.line, marginTop: top(10), marginBottom: bottom(10) }} />
    case 'space':
      return null
    case 'text': {
      const textToken = token as Tokens.Text
      if (Array.isArray(textToken.tokens) && textToken.tokens.length > 0) {
        const segments = splitParagraphImages(textToken.tokens)
        return (
          <View style={{ gap: 4 }}>
            {segments.map((seg, si) => seg.kind === 'inlines' ? (
              <Text key={si} selectable style={base}>
                <Inlines tokens={seg.tokens} p={p} color={textColor} fs={fs} />
              </Text>
            ) : (
              <MarkdownImage key={si} href={seg.href} alt={seg.alt} linkHref={seg.linkHref} p={p} ink={ink} sessionId={sessionId} botId={botId} />
            ))}
          </View>
        )
      }
      return <Text selectable style={base}>{normalizeSoftBreaks(textToken.text)}</Text>
    }
    default:
      return 'raw' in token && typeof token.raw === 'string' && token.raw.trim() !== ''
        ? <Text selectable style={base}>{normalizeSoftBreaks(token.raw)}</Text> : null
  }
}

function MarkdownTable({ table, p, ink, textColor, fs, lh, top, bottom }: {
  table: Tokens.Table; p: Palette; ink: Ink; textColor: string; fs: number; lh: number; top: number; bottom: number
}) {
  const [boxWidth, setBoxWidth] = useState(0)
  const [copied, setCopied] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const insets = useSafeAreaInsets()

  const headerTexts = useMemo(() => table.header.map(c => tokenPlainText(c.tokens)), [table.header])
  const rowTexts = useMemo(() => table.rows.map(r => r.map(c => tokenPlainText(c.tokens))), [table.rows])
  const colWidths = useMemo(() => computeTableWidths(headerTexts, rowTexts, { containerWidth: Math.max(0, boxWidth - 2) }), [headerTexts, rowTexts, boxWidth])

  const renderGrid = (selectableText: boolean) => (
    <View style={{ borderWidth: 1, borderColor: ink.line, borderRadius: radius.input, overflow: 'hidden' }}>
      <View style={{ flexDirection: 'row', backgroundColor: ink.fill }}>
        {table.header.map((cell, ci) => (
          <View key={ci} style={{ width: colWidths[ci] ?? 100, paddingHorizontal: 10, paddingVertical: 8, borderLeftWidth: ci > 0 ? StyleSheet.hairlineWidth : 0, borderLeftColor: ink.line }}>
            <Text selectable={selectableText} style={{ color: textColor, fontSize: fs - 1, lineHeight: lh - 4, fontWeight: '600' }}>
              <Inlines tokens={cell.tokens ?? []} p={p} color={textColor} fs={fs - 1} />
            </Text>
          </View>
        ))}
      </View>
      {table.rows.map((row, ri) => (
        <View key={ri} style={{ flexDirection: 'row', borderTopWidth: 1, borderTopColor: ink.line }}>
          {table.header.map((_, ci) => {
            const cell = row[ci]
            return (
              <View key={ci} style={{ width: colWidths[ci] ?? 100, paddingHorizontal: 10, paddingVertical: 7, borderLeftWidth: ci > 0 ? StyleSheet.hairlineWidth : 0, borderLeftColor: ink.line }}>
                <Text selectable={selectableText} style={{ color: textColor, fontSize: fs - 1, lineHeight: lh - 4 }}>
                  <Inlines tokens={cell?.tokens ?? []} p={p} color={textColor} fs={fs - 1} />
                </Text>
              </View>
            )
          })}
        </View>
      ))}
    </View>
  )

  const copyTable = () => {
    void Clipboard.setStringAsync(tableToTsv(headerTexts, rowTexts)).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }).catch(() => {})
  }

  return (
    <View style={{ marginTop: top, marginBottom: bottom }} onLayout={e => setBoxWidth(e.nativeEvent.layout.width)}>
      <HScroll fade={ink.bg} showIndicator>
        {renderGrid(Platform.OS !== 'android')}
      </HScroll>
      <View style={styles.tableBar}>
        <Pressable accessibilityRole="button" onPress={copyTable} hitSlop={6} style={[styles.tableBtn, { backgroundColor: ink.fill, borderColor: ink.line }]}>
          <Text style={[typeScale.caption, { color: copied ? p.accent : ink.muted }]}>{copied ? t('Copied') : t('Copy')}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" onPress={() => setExpanded(true)} hitSlop={6} style={[styles.tableBtn, { backgroundColor: ink.fill, borderColor: ink.line }]}>
          <Text style={[typeScale.caption, { color: ink.muted }]}>{t('Expand')}</Text>
        </Pressable>
      </View>
      <Modal visible={expanded} animationType="slide" onRequestClose={() => setExpanded(false)} statusBarTranslucent>
        <GestureHandlerRootView style={{ flex: 1, backgroundColor: p.main, paddingTop: insets.top + 8, paddingBottom: insets.bottom + 12 }}>
          <View style={styles.modalHead}>
            <Text style={[typeScale.headerTitle, { color: p.ink }]}>{t('Table')}</Text>
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Pressable accessibilityRole="button" onPress={copyTable} style={[styles.tableBtn, { backgroundColor: p.hover, borderColor: p.line }]}>
                <Text style={[typeScale.small, { color: copied ? p.accent : p.ink2 }]}>{copied ? t('Copied') : t('Copy')}</Text>
              </Pressable>
              <Pressable accessibilityRole="button" onPress={() => setExpanded(false)} style={[styles.tableBtn, { backgroundColor: p.accent, borderColor: p.accent }]}>
                <Text style={[typeScale.small, { color: p.accentInk, fontWeight: '600' }]}>{t('Done')}</Text>
              </Pressable>
            </View>
          </View>
          <ScrollView contentContainerStyle={{ padding: 14 }}>
            <GHScrollView horizontal nestedScrollEnabled directionalLockEnabled showsHorizontalScrollIndicator>
              <View style={{ borderWidth: 1, borderColor: p.line2, borderRadius: radius.input, overflow: 'hidden', backgroundColor: p.card }}>
                <View style={{ flexDirection: 'row', backgroundColor: p.hover }}>
                  {table.header.map((cell, ci) => (
                    <View key={ci} style={{ width: colWidths[ci] ?? 110, paddingHorizontal: 10, paddingVertical: 8, borderLeftWidth: ci > 0 ? StyleSheet.hairlineWidth : 0, borderLeftColor: p.line2 }}>
                      <Text selectable style={{ color: p.ink, fontSize: fs - 1, lineHeight: lh - 4, fontWeight: '600' }}>
                        <Inlines tokens={cell.tokens ?? []} p={p} color={p.ink} fs={fs - 1} />
                      </Text>
                    </View>
                  ))}
                </View>
                {table.rows.map((row, ri) => (
                  <View key={ri} style={{ flexDirection: 'row', borderTopWidth: 1, borderTopColor: p.line }}>
                    {table.header.map((_, ci) => (
                      <View key={ci} style={{ width: colWidths[ci] ?? 110, paddingHorizontal: 10, paddingVertical: 8, borderLeftWidth: ci > 0 ? StyleSheet.hairlineWidth : 0, borderLeftColor: p.line2 }}>
                        <Text selectable style={{ color: p.ink, fontSize: fs - 1, lineHeight: lh - 4 }}>
                          <Inlines tokens={row[ci]?.tokens ?? []} p={p} color={p.ink} fs={fs - 1} />
                        </Text>
                      </View>
                    ))}
                  </View>
                ))}
              </View>
            </GHScrollView>
          </ScrollView>
        </GestureHandlerRootView>
      </Modal>
    </View>
  )
}

const MD_IMAGE_TTL_MS = 15_000
let mdImageEpoch = 0
const mdImageListeners = new Set<(epoch: number) => void>()

export function bumpMarkdownImageCache(): void {
  mdImageEpoch += 1
  for (const entry of markdownImageCache.values()) entry.at = 0
  for (const listener of mdImageListeners) listener(mdImageEpoch)
}

// A link names the file it points at; a `data:` image has no name of its own, and the gallery makes one from its type.
const mdFileName = (href: string): string | undefined =>
  (/^data:/i.test(href) ? undefined : href.split(/[?#]/)[0].split('/').filter(Boolean).pop())

const unavailableText = (reason: PhotoUnavailable) =>
  reason === 'too-large' ? t('This image is too large to keep')
    : reason === 'not-an-image' ? t('The link is not an image')
      : reason === 'external' ? t('An image from a link cannot be saved or shared')
        : t('This image cannot be saved or shared')

function MarkdownImage({ href, alt, linkHref, p, ink, sessionId, botId }: {
  href: string; alt: string; linkHref?: string; p: Palette; ink: Ink; sessionId?: string; botId?: string
}) {
  const { call, callBinary } = useTeam()
  const dataUri = /^data:image\//i.test(href)
  const remote = /^https?:\/\//i.test(href) || dataUri
  const blockedCleartext = Platform.OS === 'android' && /^http:\/\//i.test(href)
  const cacheKey = remote ? href : `${sessionId ?? ''}:${botId ?? ''}:${href}`
  // Inline `data:` images decode locally without writing into global `markdownImageCache`,
  // so large inline payloads never evict workspace image entries.
  const dataRead = useMemo(() => (dataUri ? photoFromDataUri(href) : null), [dataUri, href])
  const remoteEntry = useMemo<CachedImage | null>(() => {
    if (!remote || blockedCleartext) return null
    if (!dataUri) return { uri: href, bytes: 0, objectUrl: false, at: 0 }
    const uri = dataRead?.photo === undefined ? href : photoUri(dataRead.photo)
    return { uri, mime: dataRead?.photo?.mime, bytes: 0, objectUrl: false, at: 0 }
  }, [remote, blockedCleartext, dataUri, href, dataRead])
  const [loaded, setLoaded] = useState<CachedImage | null>(() => (remote ? remoteEntry : markdownImageCache.get(cacheKey) ?? null))
  const [fullLoaded, setFullLoaded] = useState<CachedImage | null>(null)
  const [failed, setFailed] = useState(false)
  const [aspect, setAspect] = useState<number>(16 / 9)
  const [open, setOpen] = useState(false)
  const [epoch, setEpoch] = useState(mdImageEpoch)
  const lastKeyRef = useRef(cacheKey)
  const insets = useSafeAreaInsets()

  // Hold Web Blob URLs alive while this image is mounted, even if LRU evicts them.
  useEffect(() => retainImageEntry(loaded), [loaded])
  useEffect(() => retainImageEntry(fullLoaded), [fullLoaded])
  // Drop stale lightbox full-res URI whenever the underlying file rev updates.
  useEffect(() => { setFullLoaded(null) }, [loaded?.rev, cacheKey])

  useEffect(() => {
    const sync = (next: number) => setEpoch(next)
    mdImageListeners.add(sync)
    if (mdImageEpoch !== epoch) setEpoch(mdImageEpoch)
    return () => { mdImageListeners.delete(sync) }
  }, [])

  useEffect(() => {
    setFailed(false)
    if (remote) {
      setLoaded(remoteEntry)
      return
    }
    const cached = markdownImageCache.get(cacheKey)
    if (lastKeyRef.current !== cacheKey) {
      lastKeyRef.current = cacheKey
      setLoaded(cached ?? null)
      setFullLoaded(null)
    } else if (cached !== undefined) {
      setLoaded(cached)
    }
    if (cached !== undefined && Date.now() - cached.at < MD_IMAGE_TTL_MS) return
    if (!sessionId || !href) { setFailed(true); return }
    let active = true
    void fetchMarkdownImage(call, callBinary, { sessionId, path: href, botId, preview: true, knownRev: cached?.rev }, cacheKey)
      .then(entry => {
        if (!active) return
        if (entry === null) { setFailed(true); return }
        setLoaded(prev => (prev?.rev !== undefined && prev.rev === entry.rev && prev.uri === entry.uri && prev.svg === entry.svg ? prev : entry))
      })
      .catch((err: unknown) => {
        if (!active) return
        const code = (err as { code?: string })?.code
        if (code === 'bot/not-found' || code === 'bot/forbidden' || code === 'bot/invalid' || code === 'bot/refused') {
          setLoaded(null)
          setFailed(true)
          return
        }
        if (markdownImageCache.get(cacheKey) === undefined) setFailed(true)
      })
    return () => { active = false }
  }, [call, callBinary, cacheKey, href, remote, remoteEntry, sessionId, botId, epoch])

  // Load full-resolution image lazily only when the user opens the lightbox.
  useEffect(() => {
    if (!open || remote || !sessionId || !href || loaded?.isPreview !== true) return
    let active = true
    void fetchMarkdownImage(call, callBinary, { sessionId, path: href, botId, preview: false }, `${cacheKey}:full`)
      .then(entry => {
        if (active && entry?.uri !== undefined) setFullLoaded(entry)
      })
      .catch(() => {})
    return () => { active = false }
  }, [open, remote, sessionId, href, botId, loaded?.isPreview, loaded?.rev, call, callBinary, cacheKey])

  const shownEntry = remote ? remoteEntry : loaded
  const hasLink = linkHref !== undefined && /^https?:\/\//i.test(linkHref)
  const onPress = useCallback(() => {
    if (hasLink) void Linking.openURL(linkHref).catch(() => {})
    else if (shownEntry?.uri) setOpen(true)
  }, [hasLink, linkHref, shownEntry?.uri])

  const unavailable: PhotoUnavailable | undefined = dataUri ? dataRead?.unavailable : remote ? 'external' : undefined
  const photoEntry = remote ? null : (loaded?.isPreview === true ? fullLoaded : loaded)
  const photo = useMemo(() => {
    if (dataUri) return dataRead?.photo
    if (remote) return undefined
    return photoFromCachedImage(photoEntry, mdFileName(href))
  }, [dataUri, dataRead, remote, photoEntry, href])

  if (failed || !href || blockedCleartext) {
    const style = [styles.imgFallback, { borderColor: ink.line, backgroundColor: ink.fill }]
    const label = <Text style={[typeScale.caption, { color: ink.muted }]}>{alt || t('Image')}</Text>
    if (blockedCleartext && hasLink) {
      return <Pressable accessibilityRole="link" onPress={onPress} style={style}>{label}</Pressable>
    }
    return (
      <View style={style}>{label}</View>
    )
  }

  const viewerUri = (remote ? remoteEntry?.uri : fullLoaded?.uri ?? loaded?.uri)

  return (
    <View style={{ marginVertical: 4 }}>
      <Pressable accessibilityRole="imagebutton" accessibilityLabel={alt || t('Image')} onPress={onPress}
        style={[styles.imgFrame, { borderColor: ink.line, backgroundColor: ink.fill }]}>
        {shownEntry?.svg ? (
          <SvgXml xml={shownEntry.svg} width="100%" height={180} />
        ) : shownEntry?.uri ? (
          <Image
            source={{ uri: shownEntry.uri }}
            style={{ width: '100%', aspectRatio: aspect, maxHeight: 280, minHeight: 72 }}
            resizeMode="contain"
            onLoad={e => {
              const { width, height } = e.nativeEvent.source ?? {}
              if (width > 0 && height > 0) setAspect(Math.min(2.5, Math.max(0.5, width / height)))
            }}
            onError={() => setFailed(true)}
          />
        ) : (
          <View style={styles.imgFallback}><Text style={[typeScale.caption, { color: ink.muted }]}>{alt || t('Image')}</Text></View>
        )}
      </Pressable>
      <Modal visible={open && viewerUri !== undefined} animationType="fade" transparent onRequestClose={() => setOpen(false)} statusBarTranslucent>
        <View style={styles.imgViewer}>
          <Pressable onPress={() => setOpen(false)} style={styles.imgBackdrop}>
            {viewerUri ? <Image source={{ uri: viewerUri }} style={{ width: '100%', height: '82%' }} resizeMode="contain" /> : null}
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => setOpen(false)} style={[styles.imgClose, { top: insets.top + 10 }]}>
            <Text style={[typeScale.settingsRow, { color: '#fff' }]}>{t('Done')}</Text>
          </Pressable>
          {open ? (
            <PhotoActions
              key={cacheKey}
              photo={photo}
              note={unavailable === undefined ? undefined : unavailableText(unavailable)}
              bottom={insets.bottom + 18}
            />
          ) : null}
        </View>
      </Modal>
    </View>
  )
}

function HScroll({ children, fade: background, showIndicator = false }: {
  children: React.ReactNode; fade: string; showIndicator?: boolean
}) {
  const gradId = useId().replace(/[^a-zA-Z0-9_-]/g, '_')
  const [fade, setFade] = useState(false)
  const layout = useRef({ width: 0, content: 0, x: 0 })
  const check = () => setFade(layout.current.content > layout.current.width + 1 && layout.current.x < layout.current.content - layout.current.width - 8)
  return (
    <View>
      <GHScrollView
        horizontal
        disallowInterruption
        nestedScrollEnabled
        directionalLockEnabled
        showsHorizontalScrollIndicator={showIndicator}
        style={{ flexGrow: 0 }}
        onLayout={e => { layout.current.width = e.nativeEvent.layout.width; check() }}
        onContentSizeChange={w => { layout.current.content = w; check() }}
        onScroll={e => { layout.current.x = e.nativeEvent.contentOffset.x; check() }}
        scrollEventThrottle={32}>
        {children}
      </GHScrollView>
      {fade ? (
        <View style={{ position: 'absolute', top: 1, bottom: 1, right: 1, width: 28 }} pointerEvents="none">
          <Svg width={28} height="100%" preserveAspectRatio="none" viewBox="0 0 28 10">
            <Defs>
              <LinearGradient id={`fade_${gradId}`} x1="0" y1="0" x2="1" y2="0">
                <Stop offset="0" stopColor={background} stopOpacity="0" />
                <Stop offset="1" stopColor={background} stopOpacity="1" />
              </LinearGradient>
            </Defs>
            <Rect x="0" y="0" width="28" height="10" fill={`url(#fade_${gradId})`} />
          </Svg>
        </View>
      ) : null}
    </View>
  )
}

const endsHan = (token?: Token) => token !== undefined && 'text' in token && /[\u4e00-\u9fff]$/.test(String(token.text))
const startsHan = (token?: Token) => token !== undefined && 'text' in token && /^[\u4e00-\u9fff]/.test(String(token.text))

function Inlines({ tokens, p, color, fs = 16 }: { tokens: Token[]; p: Palette; color: string; fs?: number }) {
  return (
    <>
      {tokens.map((token, index) => {
        const node = <Inline key={index} token={token} p={p} color={color} fs={fs} />
        if (token.type !== 'codespan') return node
        const lead = endsHan(tokens[index - 1]) ? '\u2006' : ''
        const trail = startsHan(tokens[index + 1]) ? '\u2006' : ''
        return lead || trail ? <Text key={index}>{lead}{node}{trail}</Text> : node
      })}
    </>
  )
}

function Inline({ token, p, color, fs }: { token: Token; p: Palette; color: string; fs: number }): React.ReactNode {
  switch (token.type) {
    case 'strong':
      return <Text style={{ fontWeight: '600' }}><Inlines tokens={(token as Tokens.Strong).tokens ?? []} p={p} color={color} fs={fs} /></Text>
    case 'em':
      return <Text style={{ fontStyle: 'italic' }}><Inlines tokens={(token as Tokens.Em).tokens ?? []} p={p} color={color} fs={fs} /></Text>
    case 'codespan':
      return (
        <Text style={{ fontFamily: Platform.OS === 'ios' ? 'Menlo' : MONO, fontSize: Math.max(12.5, fs - 2.5), backgroundColor: tint(color, 0.05) }}>
          {(token as Tokens.Codespan).text}
        </Text>
      )
    case 'link': {
      const link = token as Tokens.Link
      // Bot text is untrusted: only web and mail links open; other schemes drop
      // to plain text so a crafted intent:/file: URL can never fire.
      const safe = /^https?:/i.test(link.href) || /^mailto:/i.test(link.href)
      if (!safe) return <Inlines tokens={link.tokens ?? []} p={p} color={color} fs={fs} />
      return (
        <Text style={{ color: p.accent, textDecorationLine: 'underline' }}
          onPress={() => void Linking.openURL(link.href).catch(() => {})}
          suppressHighlighting>
          <Inlines tokens={link.tokens ?? []} p={p} color={color} fs={fs} />
        </Text>
      )
    }
    case 'del':
      return <Text style={{ textDecorationLine: 'line-through' }}><Inlines tokens={(token as Tokens.Del).tokens ?? []} p={p} color={color} fs={fs} /></Text>
    case 'br':
      return '\n'
    case 'text': {
      const tk = token as Tokens.Text
      return Array.isArray(tk.tokens) && tk.tokens.length > 0
        ? <Inlines tokens={tk.tokens} p={p} color={color} fs={fs} />
        : normalizeSoftBreaks(String(tk.text ?? ''))
    }
    case 'image':
      return <Text style={{ color: tint(color, 0.45) }}>{(token as Tokens.Image).text || t('Image')}</Text>
    default:
      if ('tokens' in token && Array.isArray((token as { tokens?: Token[] }).tokens)) {
        return <Inlines tokens={(token as { tokens: Token[] }).tokens} p={p} color={color} fs={fs} />
      }
      return 'text' in token ? normalizeSoftBreaks(String(token.text)) : ('raw' in token ? normalizeSoftBreaks(String(token.raw)) : null)
  }
}

const styles = StyleSheet.create({
  tableBar: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8, marginTop: 6 },
  tableBtn: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: radius.item, borderWidth: StyleSheet.hairlineWidth },
  modalHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingBottom: 10 },
  imgFrame: { borderRadius: radius.input, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  imgFallback: { borderRadius: radius.input, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 10, paddingVertical: 8 },
  imgViewer: { flex: 1, backgroundColor: '#000', justifyContent: 'center', alignItems: 'center' },
  imgBackdrop: { width: '100%', height: '100%', justifyContent: 'center', alignItems: 'center' },
  imgClose: { position: 'absolute', right: 16, paddingHorizontal: 12, paddingVertical: 6 },
})
