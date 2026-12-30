import { Children, Fragment, isValidElement, useCallback, useEffect, useRef, useState, type ReactNode, type ComponentProps } from 'react'
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type ScrollViewProps, type TextInputProps } from 'react-native'
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring } from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useInSheet } from '../nav/in-sheet.ts'
import { OptionSheet, type SheetOption } from './bottom-sheet.tsx'
import { CheckIcon, ChevronRightIcon } from './icons.tsx'
import { Press } from './press.tsx'
import { radius, shadow, SPRING_SHAPE, SPRING_TAP, type as typeScale, typedRow, useTheme } from './tokens.ts'

// The pages behind the chat — settings, details, forms — are built from the pieces in
// this file and nothing else: a page, grouped cards of rows, and the few controls a row
// can hold. A page draws no card, row, switch or button of its own.

// A page. `plain` keeps the chat's own background, for a page that is content rather
// than a list of cards.
export function Page({ children, plain = false }: { children: ReactNode; plain?: boolean }) {
  const { p, dark } = useTheme()
  const insets = useSafeAreaInsets()
  const inSheet = useInSheet()
  const style = { flex: 1, backgroundColor: plain || dark ? p.main : p.sidebar, paddingTop: inSheet ? 0 : insets.top }
  // Drawn edge to edge, an Android window keeps its size under the keyboard: the page makes
  // room itself, or a field near the bottom would be typed into unseen. In a sheet, the
  // sheet does it for every page it holds.
  return Platform.OS === 'android' && !inSheet
    ? <KeyboardAvoidingView behavior="padding" style={style}>{children}</KeyboardAvoidingView>
    : <View style={style}>{children}</View>
}

// What a page holds. On iOS the keyboard slides over the page, so the scroll itself makes
// room and brings the field being typed in above it; a drag down puts the keyboard away.
export function PageScroll({ contentContainerStyle, ...rest }: ScrollViewProps) {
  // Android's three navigation buttons are as tall as the room left below the last card.
  const { bottom } = useSafeAreaInsets()
  return <ScrollView automaticallyAdjustKeyboardInsets keyboardDismissMode="interactive" keyboardShouldPersistTaps="handled" contentContainerStyle={[{ paddingBottom: Math.max(48, bottom + 24) }, contentContainerStyle]} {...rest} />
}

// Rows given through fragments and conditions still count one by one, so every pair of
// neighbours gets its divider. Each keeps its own key: a row that comes or goes must not
// remount the ones after it, with what is being typed in them.
function rowsOf(children: ReactNode, path = ''): { key: string; row: ReactNode }[] {
  return Children.toArray(children).filter(Boolean).flatMap((child, i) => {
    const key = `${path}/${isValidElement(child) && child.key !== null ? child.key : i}`
    return isValidElement<{ children?: ReactNode }>(child) && child.type === Fragment ? rowsOf(child.props.children, key) : [{ key, row: child }]
  })
}

export function Section({ label, footer, inset = 16, children }: {
  label?: string; footer?: string
  /** Where the dividers start; rows that lead with an avatar pass its text edge. */
  inset?: number
  children: ReactNode
}) {
  const { p } = useTheme()
  const items = rowsOf(children)
  if (items.length === 0) return null
  return (
    <View style={styles.section}>
      {label !== undefined && label !== '' ? <Text accessibilityRole="header" style={[typeScale.small, styles.label, { color: p.ink2 }]} numberOfLines={2}>{label}</Text> : null}
      <View style={[styles.card, { backgroundColor: p.card, borderColor: p.line }]}>
        {items.map(({ key, row }, i) => (
          <Fragment key={key}>
            {i > 0 ? <View style={[styles.divider, { backgroundColor: p.line, marginLeft: inset }]} /> : null}
            {row}
          </Fragment>
        ))}
      </View>
      {footer !== undefined ? <Text style={[typeScale.small, styles.footer, { color: p.ink3 }]}>{footer}</Text> : null}
    </View>
  )
}

export interface RowProps {
  label: string; hint?: string; value?: string; valueColor?: string
  icon?: ReactNode; end?: ReactNode; onPress?: () => void; disabled?: boolean; danger?: boolean
  /** A row that acts where it stands rather than opening a page: no chevron. */
  action?: boolean
  accessibilityLabel?: string
}
export function Row({ label, hint, value, valueColor, icon, end, onPress, disabled, danger, action = false, accessibilityLabel }: RowProps) {
  const { p } = useTheme()
  const body = (
    <>
      {icon !== undefined ? <View style={styles.rowIcon}>{icon}</View> : null}
      <View style={value !== undefined ? styles.rowTextBeside : styles.rowText}>
        <Text style={[typeScale.settingsRow, { color: danger ? p.danger : action ? p.accent : p.ink }]}>{label}</Text>
        {hint ? <Text style={[typeScale.small, { color: p.ink3, marginTop: 2 }]}>{hint}</Text> : null}
      </View>
      {value !== undefined ? <Text style={[typeScale.rowPreview, styles.value, { color: valueColor ?? p.ink2 }]} numberOfLines={1}>{value}</Text> : null}
      {end}
      {onPress && !action && !danger ? <ChevronRightIcon size={16} color={p.ink3} /> : null}
    </>
  )
  if (!onPress) return <View style={[styles.row, disabled ? styles.off : null]}>{body}</View>
  return <Press accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={[styles.row, disabled ? styles.off : null]}>{body}</Press>
}

export function Toggle({ on, disabled }: { on: boolean; disabled?: boolean }) {
  const { p } = useTheme()
  const reduced = useReducedMotion()
  const at = useSharedValue(on ? 1 : 0)
  useEffect(() => { at.value = reduced ? (on ? 1 : 0) : withSpring(on ? 1 : 0, SPRING_TAP) }, [on])
  const fill = useAnimatedStyle(() => ({ opacity: Math.min(1, Math.max(0, at.value)) }))
  const knob = useAnimatedStyle(() => ({ transform: [{ translateX: at.value * 20 }] }))
  return (
    <View pointerEvents="none" style={[styles.switch, { backgroundColor: p.active }, disabled ? styles.off : null]}>
      <Animated.View style={[StyleSheet.absoluteFill, styles.switchFill, { backgroundColor: p.accent }, fill]} />
      <Animated.View style={[styles.knob, { backgroundColor: p.knob }, knob]} />
    </View>
  )
}

// The whole line is the switch: the target is as wide as the row.
export function SwitchRow({ label, hint, on, disabled, onChange }: { label: string; hint?: string; on: boolean; disabled?: boolean; onChange: (next: boolean) => void }) {
  const { p } = useTheme()
  return (
    <Press accessibilityRole="switch" accessibilityLabel={label} accessibilityState={{ checked: on, disabled }} disabled={disabled} onPress={() => onChange(!on)} style={[styles.row, disabled ? styles.off : null]}>
      <View style={styles.rowText}>
        <Text style={[typeScale.settingsRow, { color: p.ink }]}>{label}</Text>
        {hint ? <Text style={[typeScale.small, { color: p.ink3, marginTop: 2 }]}>{hint}</Text> : null}
      </View>
      <Toggle on={on} />
    </Press>
  )
}

// One value out of a list kept in view, a line each.
export function RadioRow({ label, checked, danger, disabled, onPress }: { label: string; checked: boolean; danger?: boolean; disabled?: boolean; onPress: () => void }) {
  const { p } = useTheme()
  return (
    <Press accessibilityRole="radio" accessibilityState={{ checked, disabled }} disabled={disabled} onPress={onPress} style={[styles.row, disabled ? styles.off : null]}>
      <Text style={[typeScale.settingsRow, styles.rowText, { color: danger ? p.danger : p.ink, fontWeight: checked ? '500' : '400' }]}>{label}</Text>
      {checked ? <CheckIcon size={20} color={p.accent} /> : null}
    </Press>
  )
}

// A value picked from a short list: the row says what holds, a sheet offers the rest.
export function ChoiceRow<T extends string>({ label, value, valueColor, options, disabled, onPick }: { label: string; value?: T; valueColor?: string; options: SheetOption<T>[]; disabled?: boolean; onPick: (id: T) => void }) {
  const [open, setOpen] = useState(false)
  useEffect(() => { if (disabled) setOpen(false) }, [disabled])
  return (
    <>
      <Row label={label} value={options.find(option => option.id === value)?.label ?? value ?? ''} valueColor={valueColor} disabled={disabled} onPress={() => setOpen(true)} />
      <OptionSheet visible={open && !disabled} title={label} options={options} value={value} onPick={onPick} onClose={() => setOpen(false)} />
    </>
  )
}

// Two to four short words side by side, with one thumb that slides between them.
export function Segmented<T extends string>({ options, value, disabled, onPick }: { options: { id: T; label: string }[]; value: T; disabled?: boolean; onPick: (id: T) => void }) {
  const { p, dark } = useTheme()
  const reduced = useReducedMotion()
  const [width, setWidth] = useState(0)
  const index = options.findIndex(option => option.id === value)
  const step = width > 0 ? (width - 6) / options.length : 0
  const x = useSharedValue(0)
  const placed = useSharedValue(false)
  useEffect(() => {
    if (step === 0) return
    const to = Math.max(0, index) * step
    x.value = placed.value && !reduced ? withSpring(to, { ...SPRING_SHAPE, overshootClamping: true }) : to
    placed.value = true
  }, [index, step])
  const thumb = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }))
  return (
    <View accessibilityRole="radiogroup" onLayout={event => setWidth(event.nativeEvent.layout.width)} style={[styles.segments, { backgroundColor: p.hover }, disabled ? styles.off : null]}>
      {step > 0 && index >= 0 ? <Animated.View pointerEvents="none" style={[styles.thumb, shadow(1), { width: step, backgroundColor: dark ? p.active : p.card, borderColor: p.line }, thumb]} /> : null}
      {options.map(option => {
        const on = option.id === value
        return (
          <Pressable key={option.id} accessibilityRole="radio" accessibilityState={{ checked: on, disabled }} disabled={disabled} onPress={() => { if (!on) onPick(option.id) }} hitSlop={REACH_SEGMENT} style={styles.segment}>
            <Text style={[options.length > 3 ? typeScale.small : typeScale.rowPreview, { color: on ? p.ink : p.ink2, fontWeight: on ? '500' : '400' }]} numberOfLines={1}>{option.label}</Text>
          </Pressable>
        )
      })}
    </View>
  )
}

// A line of a form that takes text. The label stays above what is typed.
export function InputRow({ label, error, end, multiline, disabled, style, ...input }: TextInputProps & { ref?: ComponentProps<typeof TextInput>['ref']; label?: string; error?: string; end?: ReactNode; disabled?: boolean }) {
  const { p } = useTheme()
  return (
    <View style={[styles.row, disabled ? styles.off : null]}>
      <View style={styles.rowText}>
        {label !== undefined ? <Text style={[typeScale.small, { color: p.ink3, marginBottom: 2 }]}>{label}</Text> : null}
        <TextInput {...input} multiline={multiline} editable={!disabled && input.editable !== false} placeholderTextColor={p.ink3} selectionColor={p.accent} cursorColor={p.accent}
          style={[multiline ? typeScale.settingsRow : typedRow, styles.input, { color: p.ink }, multiline ? styles.inputMulti : null, style]} />
        {error !== undefined && error !== '' ? <Text accessibilityRole="alert" style={[typeScale.small, { color: p.danger, marginTop: 4 }]}>{error}</Text> : null}
      </View>
      {end}
    </View>
  )
}

// A saved value edited in place: written when the field, or the page under it, is left.
// `onSave` answers whether it landed; until it has, the field keeps what was typed.
// Edits go out as they are made: the team link shows a write at once and sends those to
// one Bot or group in order, so the last thing typed is what stays.
export function Field({ label, value, placeholder, multiline, disabled, required = false, onSave }: { label: string; value?: string; placeholder?: string; multiline?: boolean; disabled?: boolean; required?: boolean; onSave: (next: string) => Promise<boolean> }) {
  const [draft, setDraft] = useState<string | null>(null)
  const latest = useRef({ draft, value, disabled, required, onSave })
  latest.current = { draft, value, disabled, required, onSave }
  const sending = useRef<{ text: string } | null>(null)
  const refused = useRef<string | null>(null)
  const commit = useCallback((leaving: boolean) => {
    const { draft: typed, value: saved, disabled: off, required: needed, onSave: save } = latest.current
    if (typed === null) return
    const next = typed.trim()
    if (off === true || (needed && next === '')) { setDraft(null); return }
    if (next === sending.current?.text) return
    if (sending.current === null && next === (saved ?? '')) { refused.current = null; setDraft(null); return }
    // Its failure was shown on the page: leaving gives it up.
    if (leaving && next === refused.current) return
    const write = { text: next }
    sending.current = write
    refused.current = null
    void save(next).catch(() => false).then(landed => {
      // A later edit is on its way, and has the last word.
      if (sending.current !== write) return
      sending.current = null
      if (!landed) { refused.current = next; return }
      // What was typed since stays.
      setDraft(now => now !== null && now.trim() === next ? null : now)
    })
  }, [])
  useEffect(() => () => commit(true), [commit])
  return (
    <InputRow label={label} value={draft ?? value ?? ''} placeholder={placeholder} multiline={multiline} disabled={disabled} onChangeText={setDraft}
      onBlur={() => commit(false)} />
  )
}

export function Button({ label, variant = 'secondary', disabled, busy, wide = false, onPress }: { label: string; variant?: 'primary' | 'secondary' | 'danger'; disabled?: boolean; busy?: boolean; wide?: boolean; onPress: () => void }) {
  const { p } = useTheme()
  const filled = variant === 'primary' || (variant === 'danger' && wide)
  const ink = filled ? (variant === 'danger' ? p.dangerInk : p.accentInk) : variant === 'danger' ? p.danger : p.ink
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled: disabled || busy, busy }} disabled={disabled || busy} onPress={onPress} hitSlop={wide ? undefined : REACH_BUTTON}
      style={({ pressed }) => [styles.button, wide ? styles.buttonWide : null, { backgroundColor: !filled ? p.hover : variant === 'danger' ? p.danger : p.accent, opacity: disabled ? 0.4 : pressed ? 0.75 : 1 }]}>
      {busy ? <ActivityIndicator size="small" color={ink} /> : null}
      <Text style={[wide ? typeScale.settingsRow : typeScale.rowPreview, { color: ink, fontWeight: filled ? '600' : '500' }]} numberOfLines={1}>{label}</Text>
    </Pressable>
  )
}

// Buttons that finish a form or act on what a row unfolded, on its trailing edge.
export function ButtonRow({ children }: { children: ReactNode }) {
  return <View style={styles.buttons}>{children}</View>
}

export function ErrorNote({ text }: { text?: string | null }) {
  const { p } = useTheme()
  if (!text) return null
  return <Text accessibilityRole="alert" style={[typeScale.small, styles.note, { color: p.danger }]}>{text}</Text>
}

export const PAGE_INSET = 16

// Drawn lower than the 44px a finger needs, and reaching that far.
const REACH_SEGMENT = { top: 3, bottom: 3 }
const REACH_BUTTON = { top: 2, bottom: 2 }

const styles = StyleSheet.create({
  section: { marginTop: 24 },
  label: { marginHorizontal: PAGE_INSET + 16, marginBottom: 8, fontWeight: '500' },
  footer: { marginHorizontal: PAGE_INSET + 16, marginTop: 8 },
  card: { marginHorizontal: PAGE_INSET, borderRadius: radius.dialog, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  divider: { height: StyleSheet.hairlineWidth },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 56, paddingHorizontal: 16, paddingVertical: 12 },
  rowIcon: { width: 24, alignItems: 'center' },
  rowText: { flex: 1, minWidth: 0 },
  rowTextBeside: { flexShrink: 0, maxWidth: '62%' },
  value: { flex: 1, minWidth: 0, textAlign: 'right' },
  off: { opacity: 0.45 },
  switch: { width: 48, height: 28, borderRadius: 14, padding: 3, overflow: 'hidden' },
  switchFill: { borderRadius: 14 },
  knob: { width: 22, height: 22, borderRadius: 11 },
  segments: { flexDirection: 'row', borderRadius: radius.card, padding: 3 },
  thumb: { position: 'absolute', top: 3, bottom: 3, left: 3, borderRadius: radius.card - 3, borderWidth: StyleSheet.hairlineWidth },
  segment: { flex: 1, minHeight: 38, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 2 },
  input: { padding: 0, margin: 0, minHeight: 24, textAlignVertical: 'center', ...(Platform.OS === 'web' ? { outlineStyle: 'none' as never } : null) },
  inputMulti: { minHeight: 72, textAlignVertical: 'top' },
  button: { flexDirection: 'row', gap: 8, minHeight: 40, borderRadius: radius.pill, paddingHorizontal: 18, paddingVertical: 8, alignItems: 'center', justifyContent: 'center' },
  buttonWide: { minHeight: 50, alignSelf: 'stretch' },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingVertical: 12 },
  note: { marginHorizontal: PAGE_INSET + 16, marginTop: 12 },
})
