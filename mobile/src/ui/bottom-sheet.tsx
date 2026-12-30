import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AppState, Keyboard, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native'
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler'
import Animated, { interpolate, runOnJS, useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming } from 'react-native-reanimated'
import { initialWindowMetrics, useSafeAreaInsets } from 'react-native-safe-area-context'
import { t } from './i18n.ts'
import { CheckIcon } from './icons.tsx'
import { Press } from './press.tsx'
import { sheetUp } from './sheet-exit.ts'
import { SPRING_SHAPE, floorOf, radius, type as typeScale, useTheme } from './tokens.ts'

const GLIDE = { ...SPRING_SHAPE, overshootClamping: true }

// The one panel that rises from the bottom edge: menus, pickers, short forms and
// confirmations. The scrim fades while the panel slides, so the dark never moves with it.
// A drag on the head, a tap outside or the back button puts it away; `locked` holds it
// while a write is in flight. `onWindow` (Android) comes once its window has
// taken the focus from the page: only from then on can a field in it open the keyboard.
export function BottomSheet({ visible, onClose, onWindow, title, locked = false, children }: {
  visible: boolean; onClose: () => void; onWindow?: () => void; title?: string; locked?: boolean; children: ReactNode
}) {
  const { p, dark } = useTheme()
  const insets = useSafeAreaInsets()
  // Its window covers the screen, also over an iOS page sheet, where the insets around it start lower.
  const top = Math.max(insets.top, initialWindowMetrics?.insets.top ?? 0)
  const { height: screen } = useWindowDimensions()
  const reduced = useReducedMotion()
  // Stays mounted until the panel has left the screen, still showing what it showed.
  const [mounted, setMounted] = useState(visible)
  const shown = useRef<{ title?: string; children: ReactNode }>({ title, children })
  // Each opening starts its contents afresh, also one that catches the sheet on its way out.
  const opening = useRef({ visible, count: 0 })
  if (visible && !opening.current.visible) opening.current.count += 1
  opening.current.visible = visible
  if (visible) shown.current = { title, children }
  const height = useSharedValue(0)
  const y = useSharedValue(screen)
  const settled = useRef(false)

  const wanted = useRef(visible)
  wanted.current = visible

  // Asked for again while it was leaving: it stays, and only its latest exit takes it down.
  const exit = useRef(0)
  const away = useCallback((turn: number) => { if (wanted.current || turn !== exit.current) return; settled.current = false; y.value = screen; height.value = 0; setMounted(false) }, [screen])
  // iOS tells when the window has really gone; elsewhere it goes with the render.
  const release = useRef<(() => void) | null>(null)
  const gone = useCallback(() => { release.current?.(); release.current = null }, [])
  useEffect(() => {
    if (mounted) { release.current ??= sheetUp(); return }
    if (Platform.OS !== 'ios') { gone(); return }
    const late = setTimeout(gone, 600)
    return () => clearTimeout(late)
  }, [mounted, gone])
  // Taken off the page while open: on iOS its window is still on its way out then.
  useEffect(() => () => {
    const up = release.current
    release.current = null
    if (up === null) return
    if (Platform.OS === 'ios') setTimeout(up, 600)
    else up()
  }, [])
  // Over a keyboard the panel no longer reaches the home indicator, and keeps no room for it.
  const [typing, setTyping] = useState(false)
  useEffect(() => {
    // Android tells only once the keyboard is there, when the panel would jump.
    if (Platform.OS !== 'ios' || !mounted) return
    const subs = [Keyboard.addListener('keyboardWillShow', () => setTyping(true)), Keyboard.addListener('keyboardWillHide', () => setTyping(false))]
    return () => { for (const sub of subs) sub.remove(); setTyping(false) }
  }, [mounted])
  const entered = useRef(onWindow)
  entered.current = onWindow
  useEffect(() => {
    if (Platform.OS !== 'android' || !mounted) return
    let turn: ReturnType<typeof setTimeout> | undefined
    const sub = AppState.addEventListener('blur', () => {
      sub.remove()
      // The change of window puts the keyboard away itself, just after it is told of.
      turn = setTimeout(() => { if (wanted.current && AppState.currentState === 'active') entered.current?.() }, 150)
    })
    return () => { sub.remove(); clearTimeout(turn) }
  }, [mounted])
  const windowed = useRef(mounted)
  windowed.current = mounted
  const open = useSharedValue(visible)
  useEffect(() => {
    open.value = visible
    if (visible) {
      setMounted(true)
      if (settled.current) {
        y.value = reduced ? 0 : withSpring(0, GLIDE)
        // Caught on its way out, its window has the focus already.
        if (Platform.OS === 'android') entered.current?.()
      }
      return
    }
    exit.current += 1
    const turn = exit.current
    if (!settled.current) { away(turn); return }
    const to = height.value > 0 ? height.value : screen
    y.value = withTiming(to, { duration: reduced ? 0 : 180 }, () => {
      'worklet'
      runOnJS(away)(turn)
    })
  }, [visible])

  const onLayout = (next: number) => {
    const first = !settled.current
    height.value = next
    if (!first || !visible) return
    settled.current = true
    y.value = next
    y.value = reduced ? 0 : withSpring(0, GLIDE)
  }

  // One gesture for as long as the sheet is up: news that redraws the page must not let go of a drag.
  const closing = useRef(onClose)
  closing.current = onClose
  const leave = useCallback(() => closing.current(), [])
  const drag = useMemo(() => Gesture.Pan()
    .enabled(visible && !locked)
    .activeOffsetY(6)
    .onUpdate(e => { y.value = Math.max(0, e.translationY) })
    .onEnd((e, success) => {
      if (!success) return
      if ((height.value > 0 && e.translationY > height.value / 3) || e.velocityY > 700) runOnJS(leave)()
      else y.value = reduced ? 0 : withSpring(0, GLIDE)
    })
    // A second finger or a system gesture can cut the drag short of an end; closing does too, and slides on out.
    .onFinalize((_e, finished) => { if (!finished && open.value && y.value > 0) y.value = reduced ? 0 : withSpring(0, GLIDE) }),
  [visible, locked, reduced, leave, y, height, open])

  const scrim = useAnimatedStyle(() => ({ opacity: height.value > 0 ? interpolate(y.value, [0, height.value], [1, 0], 'clamp') : 0 }))
  const panel = useAnimatedStyle(() => ({ transform: [{ translateY: y.value }] }))
  // iOS keeps the Modal for its onDismiss; React Native's own renders nothing, children included, while it is not visible.
  if (!mounted && Platform.OS !== 'ios') return null
  const view = shown.current
  // On its way out it takes no more touches: a second tap must not repeat what the first did.
  return (
    <Modal visible={mounted} onDismiss={() => { if (!windowed.current) gone() }} transparent animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={() => { if (visible && !locked) onClose() }}>
      <GestureHandlerRootView style={{ flex: 1 }} pointerEvents={visible ? 'auto' : 'none'}>
        <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: dark ? 'rgba(0,0,0,0.56)' : 'rgba(0,0,0,0.36)' }, scrim]} />
        <KeyboardAvoidingView behavior="padding" style={[styles.fill, { paddingTop: top + 8 }]} pointerEvents="box-none">
          <Pressable style={StyleSheet.absoluteFill} disabled={locked} onPress={onClose} accessibilityRole="button" accessibilityLabel={t('Close')} />
          <Animated.View accessibilityViewIsModal onLayout={event => onLayout(event.nativeEvent.layout.height)} style={[styles.hold, { maxHeight: screen * 0.86 }, panel]}>
            {/* Runs on behind the keyboard, whose glass and round corners show what is under them. */}
            <View pointerEvents="none" style={[styles.under, { height: screen, backgroundColor: p.card }]} />
            <View style={[styles.panel, { backgroundColor: p.card, borderColor: p.line, paddingBottom: Math.max(typing ? 0 : floorOf(insets.bottom), 12) + 4 }]}>
              <GestureDetector gesture={drag}>
                <View collapsable={false} style={styles.head}>
                  <View style={[styles.grip, { backgroundColor: p.line2 }]} />
                  {view.title !== undefined ? <Text accessibilityRole="header" style={[typeScale.headerTitle, styles.title, { color: p.ink }]}>{view.title}</Text> : null}
                </View>
              </GestureDetector>
              <Fragment key={opening.current.count}>{view.children}</Fragment>
            </View>
          </Animated.View>
        </KeyboardAvoidingView>
      </GestureHandlerRootView>
    </Modal>
  )
}

// One line of a sheet's menu.
export function SheetRow({ icon, label, hint, checked, danger, disabled, end, onPress, role = 'button' }: {
  icon?: ReactNode; label: string; hint?: string; checked?: boolean; danger?: boolean; disabled?: boolean; end?: ReactNode; onPress: () => void; role?: 'button' | 'radio'
}) {
  const { p } = useTheme()
  return (
    <Press accessibilityRole={role} accessibilityState={{ disabled, ...(role === 'radio' ? { checked: checked === true } : {}) }} disabled={disabled} onPress={onPress} style={[styles.row, disabled ? styles.off : null]}>
      {icon !== undefined ? <View style={styles.rowIcon}>{icon}</View> : null}
      <View style={styles.rowText}>
        <Text style={[typeScale.settingsRow, { color: danger ? p.danger : p.ink, fontWeight: checked ? '500' : '400' }]}>{label}</Text>
        {hint ? <Text style={[typeScale.small, { color: p.ink3, marginTop: 1 }]}>{hint}</Text> : null}
      </View>
      {end}
      {checked ? <CheckIcon size={20} color={p.accent} /> : null}
    </Press>
  )
}

export interface SheetOption<T extends string> { id: T; label: string; hint?: string; danger?: boolean }

// A choice among a few values: the sheet closes on a pick, and says which one holds.
// `repick` also reports a pick of the value that holds, where that tries it again.
export function OptionSheet<T extends string>({ visible, title, options, value, repick = false, onPick, onClose }: {
  visible: boolean; title: string; options: SheetOption<T>[]; value?: T; repick?: boolean; onPick: (id: T) => void; onClose: () => void
}) {
  return (
    <BottomSheet visible={visible} title={title} onClose={onClose}>
      <ScrollView accessibilityRole="radiogroup" style={styles.shrink} bounces={false}>
        {options.map(option => (
          <SheetRow key={option.id} role="radio" label={option.label} hint={option.hint} danger={option.danger} checked={option.id === value}
            onPress={() => { onClose(); if (repick || option.id !== value) onPick(option.id) }} />
        ))}
      </ScrollView>
    </BottomSheet>
  )
}

const styles = StyleSheet.create({
  fill: { flex: 1, justifyContent: 'flex-end' },
  // Shrinks to what the keyboard leaves, so its head never goes off the top.
  hold: { flexShrink: 1, alignSelf: 'center', width: '100%', maxWidth: 560 },
  under: { position: 'absolute', top: '100%', left: 0, right: 0, marginTop: -1 },
  panel: {
    flexShrink: 1, overflow: 'hidden',
    borderTopLeftRadius: radius.sheet, borderTopRightRadius: radius.sheet, borderCurve: 'continuous',
    borderTopWidth: Platform.OS === 'android' ? 0 : StyleSheet.hairlineWidth,
  },
  head: { paddingTop: 10, paddingBottom: 6, minHeight: 28 },
  grip: { alignSelf: 'center', width: 32, height: 4, borderRadius: 2 },
  title: { paddingHorizontal: 20, paddingTop: 14, paddingBottom: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 16, minHeight: 56, paddingHorizontal: 20, paddingVertical: 10 },
  rowIcon: { width: 24, alignItems: 'center' },
  rowText: { flex: 1, minWidth: 0 },
  off: { opacity: 0.4 },
  shrink: { flexGrow: 0, flexShrink: 1 },
})
