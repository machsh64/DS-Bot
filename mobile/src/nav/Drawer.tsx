import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { BackHandler, Keyboard, Pressable, StyleSheet, View, useWindowDimensions } from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import Animated, { runOnJS, useAnimatedStyle, useReducedMotion, useSharedValue, withSpring } from 'react-native-reanimated'
import { ErrorBoundary } from '../ui/error-boundary.tsx'
import { MarksShown } from '../ui/avatar/LiveMark.tsx'
import { radius, SPRING_SHAPE } from '../ui/tokens.ts'
import { t } from '../ui/i18n.ts'
import { handleDrawerBack } from './drawer-back.ts'

const DrawerCtx = createContext({ open: () => {}, close: () => {} })
export const useDrawer = () => useContext(DrawerCtx)

// The desktop sidebar as a left drawer: a right swipe, which it follows under the finger, or the header button opens it,
// a pan on the panel or a tap on the scrim closes it, and on Chat a single
// hardware back press opens it while a second press lets the system leave.
export function Drawer({ width, edgeEnabled = true, backOpens = true, content, children }: { width: number; edgeEnabled?: boolean; backOpens?: boolean | (() => boolean); content: ReactNode; children: ReactNode }) {
  const { width: screenWidth } = useWindowDimensions()
  const reduced = useReducedMotion()
  const x = useSharedValue(-width)
  const [shown, setShown] = useState(false)
  // Touches belong to the page again the moment the drawer starts to leave, not once its
  // spring has come to rest: a tap right after picking a chat must land in that chat.
  const [holdsTouch, setHoldsTouch] = useState(false)
  const isOpenRef = useRef(false)
  const dragged = useSharedValue(false)
  const backOpensRef = useRef(backOpens)
  backOpensRef.current = backOpens

  useEffect(() => {
    if (!shown) x.value = -width
  }, [width, shown, x])

  // Opened again just as it came to rest: it stays.
  const rest = useCallback(() => { if (!isOpenRef.current) setShown(false) }, [])
  const snapTo = useCallback((to: number) => {
    // The keyboard belongs to the side it was opened on: the chat's would cover the list,
    // and the search field's the chat.
    if ((to === 0) !== isOpenRef.current) Keyboard.dismiss()
    const opening = to === 0
    isOpenRef.current = opening
    setHoldsTouch(opening)
    if (opening) setShown(true)
    if (reduced) {
      x.value = to
      if (!opening) setShown(false)
    } else {
      x.value = withSpring(to, opening ? SPRING_SHAPE : { ...SPRING_SHAPE, overshootClamping: true }, finished => {
        'worklet'
        if (finished && !opening) runOnJS(rest)()
      })
    }
  }, [reduced, x, rest])

  const open = useCallback(() => snapTo(0), [snapTo])
  const close = useCallback(() => snapTo(-width), [snapTo, width])
  // A drag cut short falls back, unless a button has opened or closed the list meanwhile.
  const cutShort = useCallback((wasOpen: boolean, to: number) => { if (isOpenRef.current === wasOpen) snapTo(to) }, [snapTo])

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      const canOpen = typeof backOpensRef.current === 'function' ? backOpensRef.current() : backOpensRef.current
      return handleDrawerBack({ isOpen: isOpenRef.current, backOpens: canOpen, open })
    })
    return () => sub.remove()
  }, [open])

  const edgePan = useMemo(() => Gesture.Pan()
    .enabled(!shown && edgeEnabled)
    .activeOffsetX(24)
    .failOffsetX(-8)
    .failOffsetY([-12, 12])
    .onTouchesDown((e, manager) => {
      // Leave the system back edge alone; never claim starts in the right half.
      const start = e.allTouches[0]
      if (e.numberOfTouches !== 1 || !start || start.absoluteX < 20 || start.absoluteX > screenWidth / 2) manager.fail()
    })
    .onStart(() => { dragged.value = true })
    .onUpdate(e => { x.value = Math.min(0, Math.max(-width, e.translationX - 24 - width)) })
    .onEnd((e, success) => { if (!success) return; if (e.translationX >= 60 || e.velocityX > 350) runOnJS(open)(); else runOnJS(close)() })
    // A second finger or a system gesture can cut the swipe short of an end; a mere tap also
    // ends here, on the button that opens the list among others.
    .onFinalize((_e, finished) => {
      if (!finished && dragged.value) runOnJS(cutShort)(false, -width)
      dragged.value = false
    }),
  [shown, edgeEnabled, screenWidth, width, open, close, cutShort, x, dragged])

  const drawerPan = useMemo(() => Gesture.Pan()
    .enabled(shown)
    .activeOffsetX(-8)
    .failOffsetY([-12, 12])
    .onStart(() => { dragged.value = true })
    .onUpdate(e => { x.value = Math.min(0, Math.max(-width, e.translationX)) })
    .onEnd((e, success) => { if (success) runOnJS(snapTo)(e.velocityX < -350 || x.value < -width / 2 ? -width : 0) })
    // Cut short like the swipe above.
    .onFinalize((_e, finished) => {
      if (!finished && dragged.value) runOnJS(cutShort)(true, x.value < -width / 2 ? -width : 0)
      dragged.value = false
    }),
  [shown, width, snapTo, cutShort, x, dragged])

  const scrimStyle = useAnimatedStyle(() => ({ opacity: (x.value + width) / width }))
  const panelStyle = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }))
  const ctxValue = useMemo(() => ({ open, close }), [open, close])

  return (
    <DrawerCtx.Provider value={ctxValue}>
      <View style={{ flex: 1 }}>
        <GestureDetector gesture={edgePan}>
          <View style={{ flex: 1 }} collapsable={false}>{children}</View>
        </GestureDetector>
        <View pointerEvents={holdsTouch ? 'auto' : 'none'} style={StyleSheet.absoluteFill}>
          <Animated.View style={[styles.scrim, scrimStyle]}>
            <Pressable style={{ flex: 1 }} onPress={close} accessibilityLabel={t('Close team list')} />
          </Animated.View>
          <GestureDetector gesture={drawerPan}>
            <Animated.View style={[styles.panel, { width }, panelStyle]}>
              <ErrorBoundary><MarksShown.Provider value={shown}>{content}</MarksShown.Provider></ErrorBoundary>
            </Animated.View>
          </GestureDetector>
        </View>
      </View>
    </DrawerCtx.Provider>
  )
}

const styles = StyleSheet.create({
  scrim: { position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.32)' },
  panel: { position: 'absolute', left: 0, top: 0, bottom: 0, overflow: 'hidden', borderTopRightRadius: radius.sheet, borderBottomRightRadius: radius.sheet, borderCurve: 'continuous' },
})
