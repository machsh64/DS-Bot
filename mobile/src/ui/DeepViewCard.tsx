import { Platform, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native'
import { t } from './i18n.ts'
import { CloseIcon } from './icons.tsx'
import { MONO, radius, shadow, type as typeScale, type Palette } from './tokens.ts'

// The single card carrier of the phone app, the counterpart of the desktop's
// card.js/view-card.js: every request, approval, question, handoff, learning and
// settled card in the chat tail and the transcript renders inside DeepViewCard —
// nothing builds a private card shell of its own. The carrier owns the frame, the
// title row and the action buttons; the business bodies inside it render content only.

// The one height every card action button and its in-row input fields share.
export const DEEP_VIEW_ACTION_HEIGHT = 44

export interface DeepViewActionItem {
  key: string
  label: string
  variant?: 'primary' | 'secondary' | 'danger'
  disabled?: boolean
  // Default true: actions share the row evenly (minWidth 104) and wrap; a single or
  // short action can opt out and hug its label.
  flex?: boolean
  onPress: () => void
  accessibilityLabel?: string
  accessibilityHint?: string
}

export interface DeepViewCardProps {
  /** active: a pending, interactive framed card; settled: a compact framed card in the transcript; unframed: a frameless display card in the flow. */
  variant?: 'active' | 'settled' | 'unframed'
  /** Group bubble mode (inRoom && !flat): a 30px indent aligns the card's left edge with the Bot bubbles (22px avatar + 8px gap). */
  indent?: boolean
  /** 'alert' for failure cards (BlockedCard): a danger-tinted frame. */
  tone?: 'default' | 'alert'
  title?: string
  /** Secondary line under the title, e.g. the monospace secret name chip, an approval's task title. */
  detail?: React.ReactNode
  badge?: React.ReactNode
  /** Top-right close affordance (e.g. dismissing an aside), a 44×44 touch target. */
  onDismiss?: () => void
  dismissLabel?: string
  dismissDisabled?: boolean
  error?: string | null
  actions?: DeepViewActionItem[]
  /** Transcript long-press (copy/select text) hangs on the card itself, so no outer full-width wrapper can break the 92% alignment. */
  onLongPress?: () => void
  p: Palette
  children?: React.ReactNode
}

export function DeepViewButton({ label, variant = 'secondary', disabled, flex = true, fullWidth = false, onPress, accessibilityLabel, accessibilityHint, p }: {
  label: string
  variant?: 'primary' | 'secondary' | 'danger'
  disabled?: boolean
  flex?: boolean
  // A standalone control (a form's submit, a confirm) stretches the full width,
  // like the desktop card's wide answer buttons; inside a row of buttons the flex
  // sizing already fills it.
  fullWidth?: boolean
  onPress: () => void
  accessibilityLabel?: string
  accessibilityHint?: string
  p: Palette
}) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityHint={accessibilityHint} disabled={disabled} onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        flex && !fullWidth ? styles.buttonFlex : null,
        fullWidth ? { alignSelf: 'stretch' as const } : null,
        { backgroundColor: variant === 'primary' ? p.accent : p.hover, opacity: disabled ? 0.35 : pressed ? 0.7 : 1 },
      ]}>
      <Text style={[styles.buttonLabel, {
        color: variant === 'primary' ? p.accentInk : variant === 'danger' ? p.danger : p.ink,
        fontWeight: variant === 'primary' ? '600' : '400',
      }]} numberOfLines={1}>{label}</Text>
    </Pressable>
  )
}

export function DeepViewActions({ items, p }: { items: DeepViewActionItem[]; p: Palette }) {
  return (
    <View style={styles.actions}>
      {items.map(item => (
        <DeepViewButton key={item.key} label={item.label} variant={item.variant} disabled={item.disabled} flex={item.flex}
          onPress={item.onPress} accessibilityLabel={item.accessibilityLabel} accessibilityHint={item.accessibilityHint} p={p} />
      ))}
    </View>
  )
}

// The dashed capsule of a settled card (Answered by message, Dismissed, Skipped…).
export function DeepViewBadge({ label, p }: { label: string; p: Palette }) {
  return (
    <View style={[styles.badge, { borderColor: p.line2 }]}>
      <Text style={[typeScale.caption, { color: p.ink2 }]}>{label}</Text>
    </View>
  )
}

export function DeepViewCard({ variant = 'active', indent = false, tone = 'default', title, detail, badge, onDismiss, dismissLabel, dismissDisabled = false, error, actions, onLongPress, p, children }: DeepViewCardProps) {
  const unframed = variant === 'unframed'
  const framed = (
    <>
      {title !== undefined || badge !== undefined || onDismiss !== undefined ? (
        <View style={styles.head}>
          <View style={{ flex: 1, minWidth: 0 }}>
            {title !== undefined ? (
              <Text style={[variant === 'active' ? typeScale.settingsRow : typeScale.small, {
                color: variant === 'active' ? (tone === 'alert' ? p.danger : p.ink) : p.ink2,
                fontWeight: variant === 'active' ? '600' : '500',
              }]}>{title}</Text>
            ) : null}
            {detail}
          </View>
          {badge}
          {onDismiss !== undefined ? (
            <Pressable accessibilityRole="button" accessibilityLabel={dismissLabel ?? t('Dismiss')} disabled={dismissDisabled} onPress={onDismiss} hitSlop={4}
              style={({ pressed }) => [styles.dismiss, { opacity: dismissDisabled ? 0.35 : pressed ? 0.6 : 1 }]}>
              <CloseIcon size={16} color={p.ink3} />
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {children}
      {error !== undefined && error !== null && error !== '' ? <Text accessibilityRole="alert" style={[typeScale.small, { color: p.danger, marginTop: 8 }]}>{error}</Text> : null}
      {actions !== undefined && actions.length > 0 ? <DeepViewActions items={actions} p={p} /> : null}
    </>
  )
  const body = unframed ? (
    <View style={styles.unframed}>
      {title !== undefined ? <Text style={[typeScale.small, { color: p.ink2, fontWeight: '600' }]}>{title}</Text> : null}
      {detail}
      {children}
      {error !== undefined && error !== null && error !== '' ? <Text accessibilityRole="alert" style={[typeScale.small, { color: p.danger, marginTop: 4 }]}>{error}</Text> : null}
      {actions !== undefined && actions.length > 0 ? <DeepViewActions items={actions} p={p} /> : null}
    </View>
  ) : variant === 'settled' ? (
    <View style={[styles.settled, { backgroundColor: p.card, borderColor: p.line }]}>{framed}</View>
  ) : (
    <View accessibilityRole={tone === 'alert' ? 'alert' : undefined} style={[styles.card, shadow(1), { backgroundColor: p.card, borderColor: tone === 'alert' ? p.danger : p.line }]}>{framed}</View>
  )
  // Settled and unframed cards fill the chat column width (matching desktop SettledQuestion),
  // while active interactive cards stay at 92% (capped at 560px) flush with Bot bubbles.
  const fullColumn = unframed || variant === 'settled'
  const inner = onLongPress !== undefined ? (
    <Pressable onLongPress={onLongPress} style={fullColumn ? styles.unframedWidth : styles.inFlow}>{body}</Pressable>
  ) : (
    <View style={fullColumn ? styles.unframedWidth : styles.inFlow}>{body}</View>
  )
  // Group indent as outer padding, never a margin on the card: the card's own 92%
  // width then measures against the space after the indent, so the right edge keeps
  // the same gutter a direct chat does instead of overflowing it.
  return indent ? <View style={styles.indent}>{inner}</View> : inner
}

const styles = StyleSheet.create({
  // Left edge flush with a Bot bubble, never narrower than the wide tables and
  // charts can use, capped on tablets.
  inFlow: { alignSelf: 'flex-start', width: '92%', maxWidth: 560, marginVertical: 4 },
  indent: { paddingLeft: 30, width: '100%' },
  // Display-only cards flow full width like a Bot's text: a 92% squeeze would
  // cramp tables and charts for no frame they do not have.
  unframedWidth: { alignSelf: 'stretch', width: '100%', marginVertical: 6 },
  card: { borderRadius: radius.card, borderWidth: StyleSheet.hairlineWidth, padding: 14, gap: 10 },
  settled: { borderRadius: radius.dialog, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 16, paddingVertical: 12, gap: 8 },
  unframed: { gap: 10 },
  head: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 },
  dismiss: { width: 44, height: 44, marginVertical: -10, marginRight: -12, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  badge: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: radius.pill, borderWidth: 1, borderStyle: 'dashed', flexShrink: 0 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 12 },
  button: {
    minHeight: DEEP_VIEW_ACTION_HEIGHT, borderRadius: radius.pill,
    paddingHorizontal: 16, paddingVertical: 10,
    alignItems: 'center', justifyContent: 'center',
  },
  buttonFlex: { flexGrow: 1, flexBasis: 104, minWidth: 104 },
  buttonLabel: { fontSize: 14, lineHeight: 18 },
})

// The monospace chip a secret card shows its secret's name in, so the user always
// sees exactly which key a request speaks for — never an unlabeled Allow.
export function DeepViewMetaChip({ label, p }: { label: string; p: Palette }) {
  return (
    <View style={[stylesMeta.chip, { backgroundColor: p.hover }]}>
      <Text selectable style={[typeScale.small, { color: p.ink, fontFamily: Platform.OS === 'ios' ? 'Menlo' : MONO }]}>{label}</Text>
    </View>
  )
}

const stylesMeta = StyleSheet.create({
  chip: { alignSelf: 'flex-start', borderRadius: radius.tag, paddingHorizontal: 8, paddingVertical: 3, marginTop: 6 },
})

export const deepViewCardStylesForTest = styles as Record<string, StyleProp<ViewStyle>>
