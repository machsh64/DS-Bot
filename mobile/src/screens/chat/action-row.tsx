import { useEffect, useRef } from 'react'
import { Animated, Platform, StyleSheet, View } from 'react-native'
import { useReducedMotion } from 'react-native-reanimated'
import type { Bot } from '../../connection.ts'
import { Avatar } from '../../ui/marks.tsx'
import { type, type Palette } from '../../ui/tokens.ts'
import { initialShimmerOpacity, startShimmerLoop } from './shimmer.ts'

// "X is doing…" while a Bot works: 28px avatar + shimmering text (off under reduced
// motion). A status line, not a card — it is the one element allowed between the
// message list and the composer besides the queued-messages row.
export function ActionRow({ bot, doing, state = 'thinking', p, dark, active = true, opacity: containerOpacity }: {
  bot: Bot
  doing: string
  state?: string
  p: Palette
  dark: boolean
  active?: boolean
  opacity?: Animated.Value
}) {
  const reduced = useReducedMotion()
  const opacityRef = useRef<Animated.Value | null>(null)
  if (opacityRef.current === null) {
    opacityRef.current = new Animated.Value(initialShimmerOpacity(reduced, active))
  }
  const opacity = opacityRef.current
  useEffect(() => startShimmerLoop(opacity, {
    reduced,
    active,
    useNativeDriver: Platform.OS !== 'web',
    animated: Animated,
  }), [opacity, reduced, active])
  if (containerOpacity !== undefined) {
    return (
      <Animated.View pointerEvents={active ? 'box-none' : 'none'} style={[styles.action, { opacity: containerOpacity }]}>
        <Avatar bot={bot} dark={dark} size={28} ring={p.main} badge={false} state={state} live pokeable />
        <Animated.Text style={[type.rowPreview, { color: p.ink2, marginLeft: 8, flex: 1, opacity }]} numberOfLines={1}>{doing}…</Animated.Text>
      </Animated.View>
    )
  }
  return (
    <View style={styles.action}>
      <Avatar bot={bot} dark={dark} size={28} ring={p.main} badge={false} state={state} live pokeable />
      <Animated.Text style={[type.rowPreview, { color: p.ink2, marginLeft: 8, flex: 1, opacity }]} numberOfLines={1}>{doing}…</Animated.Text>
    </View>
  )
}

const styles = StyleSheet.create({
  action: { flexDirection: 'row', alignItems: 'center', height: 36, marginHorizontal: 12 },
})
