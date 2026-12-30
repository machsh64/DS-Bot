import type { ReactNode } from 'react'
import { KeyboardAvoidingView, Platform, StyleSheet, Text, View } from 'react-native'
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context'
import { Press } from '../ui/press.tsx'
import { TopBar } from '../ui/top-bar.tsx'
import { type as typeScale, useTheme } from '../ui/tokens.ts'
import { InSheet } from './in-sheet.ts'
export { confirmDanger } from './confirm-danger'
export { useInSheet } from './in-sheet.ts'

// A page that slides up over the chat (Settings, Needs you, Create new Bot, Create
// group chat). Its own safe-area provider measures the sheet: on iOS a page sheet
// starts below the status bar, on Android it covers the screen.
export function Sheet({ children }: { children: ReactNode }) {
  return <SafeAreaProvider><InSheet.Provider value={true}><SheetBody>{children}</SheetBody></InSheet.Provider></SafeAreaProvider>
}
function SheetBody({ children }: { children: ReactNode }) {
  const { p, dark } = useTheme()
  const insets = useSafeAreaInsets()
  const style = { flex: 1, backgroundColor: dark ? p.main : p.sidebar, paddingTop: Platform.OS === 'ios' ? 0 : insets.top }
  return Platform.OS === 'android'
    ? <KeyboardAvoidingView behavior="padding" style={style}>{children}</KeyboardAvoidingView>
    : (
        <View style={style}>
          {/* The sheet's own, so it stays put while pages slide inside it. */}
          {Platform.OS === 'ios' ? <View style={[styles.grab, { backgroundColor: p.line2 }]} /> : null}
          {children}
        </View>
      )
}

// The sheet's bar: what it is, a close button to leave and, for a form, the action that
// finishes it at the far end.
export function SheetHeader({ title, onClose, action }: { title: string; onClose: () => void; action?: { label: string; onPress: () => void; disabled?: boolean } }) {
  const { p } = useTheme()
  return (
    <TopBar title={title} leave="close" onBack={onClose} end={action === undefined ? undefined : (
      <Press clip={styles.actionShape} accessibilityState={{ disabled: action.disabled }} disabled={action.disabled} onPress={action.onPress} style={styles.action}>
        <Text style={[typeScale.settingsRow, { color: action.disabled ? p.ink3 : p.accent, fontWeight: '600' }]}>{action.label}</Text>
      </Press>
    )} />
  )
}

const styles = StyleSheet.create({
  grab: { alignSelf: 'center', width: 36, height: 5, borderRadius: 3, marginTop: 6 },
  actionShape: { borderRadius: 22 },
  action: { minHeight: 44, paddingHorizontal: 14, justifyContent: 'center' },
})
