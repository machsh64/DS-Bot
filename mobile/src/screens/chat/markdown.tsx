import { createContext, memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Image, Linking, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { GestureHandlerRootView, ScrollView as GHScrollView } from 'react-native-gesture-handler'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Clipboard from 'expo-clipboard'
import Svg, { Defs, LinearGradient, Rect, Stop, SvgXml } from 'react-native-svg'
import type { Token, Tokens } from 'marked'
import { checkShownView, compileDeepUiLang } from '../../../../ds-bot/src/deep-view/core-lite.js'
import { isDeepViewFenceLanguage, isDeepViewHtmlFenceLanguage } from '../../../../ds-bot/src/deep-view/fence-languages.js'
import { useTeam } from '../../team/context.tsx'
import {
  fetchMarkdownImage,
  getImageCacheGeneration,
  isImageCacheInvalidatedError,
  markdownImageCache,
  photoFromCachedImage,
  retainImageEntry,
  subscribeImageCacheGeneration,
  type CachedImage,
} from '../../team/image-cache.ts'
import { t } from '../../ui/i18n.ts'
import { MONO, radius, type as typeScale, useTheme, type Palette } from '../../ui/tokens.ts'
import { photoFromDataUri, photoUri, type PhotoUnavailable } from '../../team/photo-bytes.ts'
import { PhotoActions } from './photo-actions.tsx'
import {
  computeTableWidths,
  listItemInfo,
  normalizeSoftBreaks,
  splitParagraphImages,
  tableToTsv,
} from './markdown-model.ts'
import { blockTokensOf, hasBlockContent } from './markdown-blocks.ts'

export { hasBlockContent }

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

export function tint(color: string, alpha: number): string {
  const hex = /^#([0-9a-f]{6})$/i.exec(color)?.[1]
  if (hex !== undefined) return `rgba(${[0, 2, 4].map(index => parseInt(hex.slice(index, index + 2), 16)).join(',')},${alpha})`
  const rgb = /^rgba?\(([^)]+)\)$/i.exec(color)?.[1]?.split(',').slice(0, 3).join(',')
  return rgb !== undefined ? `rgba(${rgb},${alpha})` : color
}

// Off where the whole message answers a long press: iOS would open its own copy bubble over that menu.
export const Selecting = createContext(true)

interface Ink { text: string; muted: string; line: string; fill: string; bg: string }

export function Markdown({ text, p, textColor, bg, fontSize = 16, lineHeight = 25, sessionId, botId, streaming = false, selectable }: {
  text: string; p: Palette; textColor: string; bg?: string; fontSize?: number; lineHeight?: number; sessionId?: string; botId?: string; streaming?: boolean; selectable?: boolean
}) {
  const blocks = useMemo(() => blockTokensOf(text, streaming), [text, streaming])
  const around = useContext(Selecting)
  const resolvedBg = bg ?? p.bubble
  const ink = useMemo<Ink>(
    () => ({ text: textColor, muted: tint(textColor, 0.48), line: tint(textColor, 0.14), fill: tint(textColor, 0.07), bg: resolvedBg }),
    [textColor, resolvedBg],
  )
  return (
    <Selecting.Provider value={selectable ?? around}>
      <View>
        {blocks.map((token, index) => (
          <Block key={index} token={token} p={p} ink={ink} textColor={textColor} fs={fontSize} lh={lineHeight}
            sessionId={sessionId} botId={botId} listDepth={0} first={index === 0} last={index === blocks.length - 1} />
        ))}
      </View>
    </Selecting.Provider>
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

const Block = memo(function Block({ token, p, ink, textColor, fs, lh, sessionId, botId, listDepth = 0, first = false, last = false }: {
  token: Token; p: Palette; ink: Ink; textColor: string; fs: number; lh: number
  sessionId?: string; botId?: string; listDepth?: number; first?: boolean; last?: boolean
}) {
  const base = { color: textColor, fontSize: fs, lineHeight: lh }
  const selecting = useContext(Selecting)
  const top = (gap: number) => (first ? 0 : gap)
  const bottom = (gap: number) => (last ? 0 : gap)
  switch (token.type) {
    case 'heading': {
      const depth = (token as Tokens.Heading).depth
      const size = depth === 1 ? fs + 4 : depth === 2 ? fs + 2 : fs + 1
      const headingLh = Math.round(size * 1.4)
      return (
        <Text selectable={selecting} style={[base, { fontSize: size, lineHeight: headingLh, fontWeight: '600', marginTop: top(12), marginBottom: bottom(4) }]}>
          <Inlines tokens={(token as Tokens.Heading).tokens ?? []} p={p} color={textColor} fs={size} />
        </Text>
      )
    }
    case 'paragraph': {
      const segments = splitParagraphImages((token as Tokens.Paragraph).tokens ?? [])
      return (
        <View style={{ marginTop: top(8), marginBottom: bottom(2), gap: 6 }}>
          {segments.map((seg, si) => seg.kind === 'inlines' ? (
            <Text key={si} selectable={selecting} style={base}>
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
            <Text selectable={selecting && Platform.OS !== 'android'} style={{ fontFamily: Platform.OS === 'ios' ? 'Menlo' : MONO, fontSize: 13, lineHeight: 19, color: textColor, paddingHorizontal: 12, paddingVertical: 9 }}>{code.text}</Text>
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
              <Text key={si} selectable={selecting} style={base}>
                <Inlines tokens={seg.tokens} p={p} color={textColor} fs={fs} />
              </Text>
            ) : (
              <MarkdownImage key={si} href={seg.href} alt={seg.alt} linkHref={seg.linkHref} p={p} ink={ink} sessionId={sessionId} botId={botId} />
            ))}
          </View>
        )
      }
      return <Text selectable={selecting} style={base}>{normalizeSoftBreaks(textToken.text)}</Text>
    }
    default:
      return 'raw' in token && typeof token.raw === 'string' && token.raw.trim() !== ''
        ? <Text selectable={selecting} style={base}>{normalizeSoftBreaks(token.raw)}</Text> : null
  }
})

function MarkdownTable({ table, p, ink, textColor, fs, lh, top, bottom }: {
  table: Tokens.Table; p: Palette; ink: Ink; textColor: string; fs: number; lh: number; top: number; bottom: number
}) {
  const selecting = useContext(Selecting)
  const [boxWidth, setBoxWidth] = useState(0)
  const [copied, setCopied] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const insets = useSafeAreaInsets()
  // The expanded table is a page of its own, so it takes the app's colors, not the bubble's.
  const { p: page } = useTheme()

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
        {renderGrid(selecting && Platform.OS !== 'android')}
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
        <GestureHandlerRootView style={{ flex: 1, backgroundColor: page.main, paddingTop: insets.top + 8, paddingBottom: insets.bottom + 12 }}>
          <View style={styles.modalHead}>
            <Text style={[typeScale.headerTitle, { color: page.ink }]}>{t('Table')}</Text>
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Pressable accessibilityRole="button" onPress={copyTable} style={[styles.tableBtn, { backgroundColor: page.hover, borderColor: page.line }]}>
                <Text style={[typeScale.small, { color: copied ? page.accent : page.ink2 }]}>{copied ? t('Copied') : t('Copy')}</Text>
              </Pressable>
              <Pressable accessibilityRole="button" onPress={() => setExpanded(false)} style={[styles.tableBtn, { backgroundColor: page.accent, borderColor: page.accent }]}>
                <Text style={[typeScale.small, { color: page.accentInk, fontWeight: '600' }]}>{t('Done')}</Text>
              </Pressable>
            </View>
          </View>
          <ScrollView contentContainerStyle={{ padding: 14 }}>
            <GHScrollView horizontal nestedScrollEnabled directionalLockEnabled showsHorizontalScrollIndicator>
              <View style={{ borderWidth: 1, borderColor: page.line2, borderRadius: radius.input, overflow: 'hidden', backgroundColor: page.card }}>
                <View style={{ flexDirection: 'row', backgroundColor: page.hover }}>
                  {table.header.map((cell, ci) => (
                    <View key={ci} style={{ width: colWidths[ci] ?? 110, paddingHorizontal: 10, paddingVertical: 8, borderLeftWidth: ci > 0 ? StyleSheet.hairlineWidth : 0, borderLeftColor: page.line2 }}>
                      <Text selectable style={{ color: page.ink, fontSize: fs - 1, lineHeight: lh - 4, fontWeight: '600' }}>
                        <Inlines tokens={cell.tokens ?? []} p={page} color={page.ink} fs={fs - 1} />
                      </Text>
                    </View>
                  ))}
                </View>
                {table.rows.map((row, ri) => (
                  <View key={ri} style={{ flexDirection: 'row', borderTopWidth: 1, borderTopColor: page.line }}>
                    {table.header.map((_, ci) => (
                      <View key={ci} style={{ width: colWidths[ci] ?? 110, paddingHorizontal: 10, paddingVertical: 8, borderLeftWidth: ci > 0 ? StyleSheet.hairlineWidth : 0, borderLeftColor: page.line2 }}>
                        <Text selectable style={{ color: page.ink, fontSize: fs - 1, lineHeight: lh - 4 }}>
                          <Inlines tokens={row[ci]?.tokens ?? []} p={page} color={page.ink} fs={fs - 1} />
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
  const [loaded, setLoaded] = useState<CachedImage | null>(() => {
    if (remote) return remoteEntry
    const hit = markdownImageCache.get(cacheKey)
    // Avoid binding an unretained Web Blob URL in initial render state before useEffect retains it.
    return hit !== undefined && !hit.objectUrl ? hit : null
  })
  const [fullLoaded, setFullLoaded] = useState<CachedImage | null>(null)
  const [failed, setFailed] = useState(false)
  const [aspect, setAspect] = useState<number>(16 / 9)
  const [open, setOpen] = useState(false)
  const [epoch, setEpoch] = useState(mdImageEpoch)
  const [cacheGen, setCacheGen] = useState(getImageCacheGeneration)
  const lastKeyRef = useRef(cacheKey)
  const lastGenRef = useRef(cacheGen)
  const loadedHoldRef = useRef<{ entry: CachedImage; release: () => void } | null>(null)
  const fullHoldRef = useRef<{ entry: CachedImage; release: () => void } | null>(null)
  const insets = useSafeAreaInsets()

  // Synchronously retain/release Web Blob URLs so handoff refs never drop before React
  // commits `useEffect` (preventing concurrent LRU eviction from revoking in-flight entries).
  const holdEntry = (ref: { current: { entry: CachedImage; release: () => void } | null }, next: CachedImage | null) => {
    if (ref.current?.entry === next) return
    const prev = ref.current
    ref.current = next !== null ? { entry: next, release: retainImageEntry(next) } : null
    prev?.release()
  }

  useEffect(() => () => {
    holdEntry(loadedHoldRef, null)
    holdEntry(fullHoldRef, null)
  }, [])
  useEffect(() => {
    setCacheGen(getImageCacheGeneration())
    return subscribeImageCacheGeneration(setCacheGen)
  }, [])
  // Drop stale lightbox full-res URI whenever the underlying file rev or cache generation updates.
  useEffect(() => {
    holdEntry(fullHoldRef, null)
    setFullLoaded(null)
  }, [loaded?.rev, cacheKey, cacheGen])

  useEffect(() => {
    const sync = (next: number) => setEpoch(next)
    mdImageListeners.add(sync)
    if (mdImageEpoch !== epoch) setEpoch(mdImageEpoch)
    return () => { mdImageListeners.delete(sync) }
  }, [])

  useEffect(() => {
    setFailed(false)
    if (remote) {
      holdEntry(loadedHoldRef, null)
      holdEntry(fullHoldRef, null)
      setLoaded(remoteEntry)
      return
    }
    const cached = markdownImageCache.get(cacheKey)
    const genChanged = lastGenRef.current !== cacheGen
    lastGenRef.current = cacheGen
    if (lastKeyRef.current !== cacheKey) {
      lastKeyRef.current = cacheKey
      holdEntry(loadedHoldRef, cached ?? null)
      holdEntry(fullHoldRef, null)
      setLoaded(cached ?? null)
      setFullLoaded(null)
    } else if (cached !== undefined) {
      holdEntry(loadedHoldRef, cached)
      setLoaded(cached)
    } else if (genChanged) {
      holdEntry(loadedHoldRef, null)
      setLoaded(null)
    }
    if (cached !== undefined && Date.now() - cached.at < MD_IMAGE_TTL_MS) return
    if (!sessionId || !href) {
      holdEntry(loadedHoldRef, null)
      setLoaded(null)
      setFailed(true)
      return
    }
    let active = true
    void fetchMarkdownImage(call, callBinary, { sessionId, path: href, botId, preview: true, knownRev: cached?.rev }, cacheKey)
      .then(entry => {
        if (!active) return
        if (entry === null || (entry.uri === undefined && entry.svg === undefined)) {
          holdEntry(loadedHoldRef, null)
          setLoaded(null)
          setFailed(true)
          return
        }
        holdEntry(loadedHoldRef, entry)
        setFailed(false)
        setLoaded(prev => (prev === entry ? prev : entry))
      })
      .catch((err: unknown) => {
        if (!active || isImageCacheInvalidatedError(err)) return
        const code = (err as { code?: string })?.code
        if (code === 'bot/not-found' || code === 'bot/forbidden' || code === 'bot/invalid' || code === 'bot/refused') {
          holdEntry(loadedHoldRef, null)
          setLoaded(null)
          setFailed(true)
          return
        }
        if (markdownImageCache.get(cacheKey) === undefined && loadedHoldRef.current === null) {
          setLoaded(null)
          setFailed(true)
        }
      })
    return () => { active = false }
  }, [call, callBinary, cacheKey, href, remote, remoteEntry, sessionId, botId, epoch, cacheGen])

  // Load full-resolution image lazily only when the user opens the lightbox.
  useEffect(() => {
    if (!open || remote || !sessionId || !href || loaded?.isPreview !== true) return
    let active = true
    const fullCacheKey = `${cacheKey}:full`
    const knownRev = markdownImageCache.get(fullCacheKey)?.rev
    void fetchMarkdownImage(call, callBinary, { sessionId, path: href, botId, preview: false, knownRev }, fullCacheKey)
      .then(entry => {
        if (!active || entry === null || entry.uri === undefined) return
        holdEntry(fullHoldRef, entry)
        setFullLoaded(entry)
      })
      .catch(() => {})
    return () => { active = false }
  }, [open, remote, sessionId, href, botId, loaded?.isPreview, loaded?.rev, call, callBinary, cacheKey, cacheGen])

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
