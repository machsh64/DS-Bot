import type { ReactNode } from 'react'
import { Platform, Pressable, StyleSheet, Text, View, type PressableProps, type StyleProp, type ViewStyle } from 'react-native'
import { useTheme } from './tokens.ts'

// One press feedback for the whole phone: the system ripple on Android, a tinted
// background everywhere else. The ripple fills the pressable, so a rounded one needs
// `clip` (or a parent that already clips, such as a form card).
export function Press({ style, clip, disabled, children, ...props }: Omit<PressableProps, 'style' | 'children'> & {
  style?: StyleProp<ViewStyle>
  /** Outer shape of a rounded pressable: radius and margins; it cuts the ripple to that shape. */
  clip?: StyleProp<ViewStyle>
  children?: ReactNode
}) {
  const { p } = useTheme()
  const android = Platform.OS === 'android'
  const body = (
    <Pressable accessibilityRole="button" {...props} disabled={disabled} android_ripple={android ? { color: p.active } : undefined}
      style={({ pressed }) => [style, pressed && !android ? { backgroundColor: p.hover } : null]}>
      {children}
    </Pressable>
  )
  return clip === undefined ? body : <View style={[clip, styles.clip]}>{body}</View>
}

export const ICON_BUTTON = 44

// A bare icon with a 44px target: no ring, no fill, a round ripple under the finger.
export function IconButton({ label, onPress, disabled, badge, dot, children, style }: {
  label: string; onPress: () => void; disabled?: boolean
  /** Count pinned to the icon's corner. */
  badge?: string
  /** A plain attention dot in place of a count. */
  dot?: boolean
  children: ReactNode; style?: StyleProp<ViewStyle>
}) {
  const { p } = useTheme()
  const android = Platform.OS === 'android'
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={disabled ? { disabled } : undefined} disabled={disabled} onPress={onPress}
      android_ripple={android ? { color: p.active, borderless: true, radius: 20 } : undefined}
      style={({ pressed }) => [styles.icon, { opacity: disabled ? 0.35 : pressed && !android ? 0.5 : 1 }, style]}>
      {children}
      {badge !== undefined ? (
        <View pointerEvents="none" style={[styles.badge, { backgroundColor: p.accent }]}>
          <Text style={[styles.badgeText, { color: p.accentInk }]}>{badge}</Text>
        </View>
      ) : dot ? <View pointerEvents="none" style={[styles.dot, { backgroundColor: p.accent }]} /> : null}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  clip: { overflow: 'hidden' },
  icon: { width: ICON_BUTTON, height: ICON_BUTTON, alignItems: 'center', justifyContent: 'center' },
  badge: { position: 'absolute', top: 5, left: 23, minWidth: 16, height: 16, borderRadius: 8, paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center' },
  badgeText: { fontSize: 10, lineHeight: 13, fontWeight: '600', fontVariant: ['tabular-nums'], includeFontPadding: false },
  dot: { position: 'absolute', top: 9, right: 9, width: 8, height: 8, borderRadius: 4 },
})
