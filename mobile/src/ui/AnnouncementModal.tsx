import { useEffect, useMemo, useRef, useState } from 'react'
import { Linking, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { safeHttpsUrl } from '../../../ds-bot/src/shared/release-notes.js'
import {
  selectAnnouncementLocale,
  splitAnnouncementParagraphs,
} from '../../../ds-bot/src/shared/announcements.js'
import {
  closeMobileAnnouncements,
  dismissMobileAnnouncement,
  refreshMobileAnnouncements,
  registerManualAnnouncementHost,
  useMobileAnnouncements,
} from '../team/announcements.ts'
import { useMobileReleaseNotes } from '../team/release-notes.ts'
import { getLang, t } from './i18n.ts'
import { radius, shadow, type, useTheme } from './tokens.ts'

function activeLocale(): string {
  const pref = getLang()
  if (pref === 'zh' || pref === 'en') return pref
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || 'en'
  } catch {
    return 'en'
  }
}

export function AnnouncementModal({
  host = 'all',
  ready = true,
}: {
  host?: 'auto' | 'manual' | 'all'
  ready?: boolean
} = {}) {
  const { p } = useTheme()
  const state = useMobileAnnouncements()
  const releaseNotesModal = useMobileReleaseNotes()
  const locale = activeLocale()
  const { modal } = state
  const ownsModal = host === 'all' || modal.mode === host
  // Never stack an auto announcement over onboarding or an active/pending release-notes modal.
  const blockedByReleaseNotes = modal.mode === 'auto' && (!ready || releaseNotesModal.open)
  const visible = modal.open && ownsModal && !blockedByReleaseNotes

  const manualDisabled = modal.mode === 'manual' && (Boolean(state.disabledByEnv) || !state.enabled)
  const items = manualDisabled ? [] : modal.items
  const [currentId, setCurrentId] = useState<string | null>(null)
  const lastIndexRef = useRef(0)
  const [linkError, setLinkError] = useState('')
  const visitedIdsRef = useRef<Set<string>>(new Set())
  const dismissedIdsRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    setCurrentId(null)
    lastIndexRef.current = 0
    setLinkError('')
    visitedIdsRef.current = new Set()
    dismissedIdsRef.current = new Set()
  }, [visible, modal.mode])

  useEffect(() => (host === 'manual' ? registerManualAnnouncementHost() : undefined), [host])

  const resolvedIndex = currentId !== null ? items.findIndex(item => item?.id === currentId) : -1
  const clampedIndex = items.length === 0
    ? 0
    : (resolvedIndex >= 0 ? resolvedIndex : Math.min(lastIndexRef.current, items.length - 1))
  const entry = items[clampedIndex] ?? null

  const selectIndex = (nextIndex: number) => {
    const safe = items.length === 0 ? 0 : Math.max(0, Math.min(nextIndex, items.length - 1))
    lastIndexRef.current = safe
    setCurrentId(items[safe]?.id ?? null)
  }

  useEffect(() => {
    if (visible && modal.mode === 'auto' && entry?.id) {
      visitedIdsRef.current.add(entry.id)
    }
  }, [visible, modal.mode, entry?.id])
  const block = useMemo(
    () => (entry ? selectAnnouncementLocale(entry, locale) : null),
    [entry, locale],
  )
  const paragraphs = useMemo(
    () => splitAnnouncementParagraphs(block?.body),
    [block?.body],
  )

  if (!visible) return null

  const hasMore = clampedIndex < items.length - 1
  const actionHref = block?.action ? safeHttpsUrl(block.action.url) : undefined
  const titleText = block?.title || (modal.mode === 'manual' ? t('Announcements') : t('Official announcement'))
  const subtitle = entry?.publishedAt || ''
  const sevLabel = entry?.severity === 'critical' ? t('Urgent') : entry?.severity === 'warning' ? t('Important') : null
  const dotColor = entry?.severity === 'critical' ? p.danger : entry?.severity === 'warning' ? p.warn : p.accent
  const badgeColor = entry?.severity === 'critical' ? p.danger : p.warn

  const emptyMessage = state.disabledByEnv
    ? t('Turned off by {env}.', { env: state.disabledByEnv })
    : !state.enabled
      ? t('Official notices are turned off.')
      : t('No active announcements right now.')

  const openExternal = (url: string) => {
    setLinkError('')
    try {
      void Promise.resolve(Linking.openURL(url)).catch(() => {
        setLinkError(t('Could not open this link.'))
      })
    } catch {
      setLinkError(t('Could not open this link.'))
    }
  }

  const dismissSingle = (id: string) => {
    if (modal.mode !== 'auto' || !id || dismissedIdsRef.current.has(id)) return
    visitedIdsRef.current.add(id)
    dismissedIdsRef.current.add(id)
    void dismissMobileAnnouncement(id)
  }

  const flushDismissed = (extraId?: string) => {
    if (modal.mode !== 'auto') return
    if (extraId) visitedIdsRef.current.add(extraId)
    const pending = [...visitedIdsRef.current].filter(id => !dismissedIdsRef.current.has(id))
    if (pending.length === 0) return
    for (const id of pending) dismissedIdsRef.current.add(id)
    void dismissMobileAnnouncement(pending.length === 1 ? pending[0] : pending)
  }

  const handleClose = () => {
    flushDismissed(entry?.id)
    closeMobileAnnouncements()
  }

  const handlePrimary = () => {
    if (modal.mode === 'auto' && entry) {
      if (hasMore) {
        dismissSingle(entry.id)
        selectIndex(clampedIndex + 1)
        return
      }
      flushDismissed(entry.id)
      closeMobileAnnouncements()
      return
    }
    closeMobileAnnouncements()
  }

  const showPager = items.length > 1
  const canRefresh = modal.mode === 'manual' && state.effectiveEnabled

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={handleClose}
    >
      <View style={styles.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} onPress={handleClose} />
        <View style={[styles.card, { backgroundColor: p.main, borderColor: p.line2 }, shadow(4)]}>
          <View style={styles.header}>
            <View style={{ flex: 1 }}>
              <View style={styles.titleRow}>
                <Text style={[type.headerTitle, { color: p.ink, flexShrink: 1 }]}>{titleText}</Text>
                {sevLabel ? (
                  <View style={[styles.badge, { borderColor: badgeColor }]}>
                    <Text style={[styles.badgeText, { color: badgeColor }]}>{sevLabel}</Text>
                  </View>
                ) : null}
              </View>
              {subtitle ? <Text style={[type.caption, { color: p.ink3, marginTop: 2 }]}>{subtitle}</Text> : null}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('Close')}
              onPress={handleClose}
              style={({ pressed }) => [styles.closeBtn, pressed && { backgroundColor: p.hover }]}
            >
              <Text style={{ fontSize: 18, color: p.ink2 }}>×</Text>
            </Pressable>
          </View>

          <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
            {entry && block ? (
              <View style={styles.section}>
                {paragraphs.map((text, idx) => (
                  <Text key={`${entry.id}-p-${idx}`} style={[styles.paragraph, { color: p.ink }]}>{text}</Text>
                ))}
                {Array.isArray(block.items) && block.items.length > 0 ? (
                  <View style={styles.list}>
                    {block.items.map((item: string, idx: number) => (
                      <View key={`${entry.id}-i-${idx}`} style={styles.item}>
                        <View style={[styles.dot, { backgroundColor: dotColor }]} />
                        <Text style={[styles.itemText, { color: p.ink }]}>{item}</Text>
                      </View>
                    ))}
                  </View>
                ) : null}
                {block.footer ? <Text style={[type.caption, { color: p.ink3 }]}>{block.footer}</Text> : null}
              </View>
            ) : (
              <Text style={[type.small, { color: p.ink2 }]}>{emptyMessage}</Text>
            )}
            {linkError ? <Text style={[type.caption, { color: p.danger }]}>{linkError}</Text> : null}
          </ScrollView>

          <View style={[styles.footer, { borderTopColor: p.line }]}>
            <View style={styles.footerLeft}>
              {showPager ? (
                <View style={styles.pager}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('Previous announcement')}
                    disabled={clampedIndex === 0}
                    onPress={() => {
                      if (modal.mode === 'auto' && entry?.id) visitedIdsRef.current.add(entry.id)
                      selectIndex(clampedIndex - 1)
                    }}
                    style={({ pressed }) => [styles.pagerBtn, pressed && { backgroundColor: p.hover }, clampedIndex === 0 && { opacity: 0.35 }]}
                  >
                    <Text style={{ color: p.ink2, fontSize: 15 }}>‹</Text>
                  </Pressable>
                  <Text style={[type.caption, { color: p.ink2 }]}>{`${clampedIndex + 1} / ${items.length}`}</Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('Next announcement')}
                    disabled={clampedIndex >= items.length - 1}
                    onPress={() => {
                      if (modal.mode === 'auto' && entry?.id) visitedIdsRef.current.add(entry.id)
                      selectIndex(clampedIndex + 1)
                    }}
                    style={({ pressed }) => [styles.pagerBtn, pressed && { backgroundColor: p.hover }, clampedIndex >= items.length - 1 && { opacity: 0.35 }]}
                  >
                    <Text style={{ color: p.ink2, fontSize: 15 }}>›</Text>
                  </Pressable>
                </View>
              ) : null}
              {canRefresh ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={state.checking}
                  onPress={() => { void refreshMobileAnnouncements(true) }}
                  style={({ pressed }) => [styles.linkBtn, pressed && { opacity: 0.7 }]}
                >
                  <Text style={[type.caption, { color: p.ink2 }]}>{state.checking ? t('Checking…') : t('Check now')}</Text>
                </Pressable>
              ) : null}
              {!showPager && !canRefresh && actionHref ? (
                <Pressable accessibilityRole="link" onPress={() => openExternal(actionHref)} style={styles.linkBtn}>
                  <Text style={[styles.actionText, { color: p.accent }]}>{`${block!.action!.label} ↗`}</Text>
                </Pressable>
              ) : null}
            </View>

            <View style={styles.footerRight}>
              {actionHref && (showPager || canRefresh) ? (
                <Pressable accessibilityRole="link" onPress={() => openExternal(actionHref)} style={styles.linkBtn}>
                  <Text style={[styles.actionText, { color: p.accent }]}>{`${block!.action!.label} ↗`}</Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                onPress={handlePrimary}
                style={({ pressed }) => [styles.primaryBtn, { backgroundColor: p.accent, opacity: pressed ? 0.85 : 1 }]}
              >
                <Text style={{ color: p.accentInk, fontSize: 14, fontWeight: '600' }}>
                  {modal.mode === 'auto' && hasMore ? t('Next') : t('Got it')}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.4)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 16,
  },
  card: {
    width: '100%',
    maxWidth: 440,
    maxHeight: '82%',
    borderRadius: radius.dialog,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 18,
    paddingTop: 18,
    paddingBottom: 12,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  badge: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  badgeText: {
    fontSize: 11,
    lineHeight: 15,
    fontWeight: '600',
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: {
    flexGrow: 0,
  },
  bodyContent: {
    paddingHorizontal: 18,
    paddingBottom: 18,
    gap: 12,
  },
  section: {
    gap: 10,
  },
  paragraph: {
    fontSize: 14,
    lineHeight: 22,
  },
  list: {
    gap: 9,
  },
  item: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    marginTop: 8,
  },
  itemText: {
    flex: 1,
    fontSize: 14,
    lineHeight: 22,
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 10,
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  footerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
    flexShrink: 1,
  },
  footerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  pager: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  pagerBtn: {
    width: 28,
    height: 28,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  linkBtn: {
    paddingVertical: 6,
    paddingHorizontal: 2,
  },
  actionText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '500',
  },
  primaryBtn: {
    borderRadius: radius.pill,
    paddingHorizontal: 18,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
