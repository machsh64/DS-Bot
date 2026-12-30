import type { ReactNode } from 'react'
import { Platform, StyleSheet, Text, View } from 'react-native'
import { t } from './i18n.ts'
import { ArrowBackIcon, ChevronLeftIcon, CloseIcon } from './icons.tsx'
import { IconButton } from './press.tsx'
import { type as typeScale, useTheme } from './tokens.ts'

const ANDROID = Platform.OS === 'android'

// The bar over every page that is not the chat. Android puts the way out and the title
// on the leading edge; iOS and the web keep the title centered between two equal sides.
// `close` is for a page that rose over the chat, `back` for one pushed from the side.
export function TopBar({ title, onBack, leave = 'back', end }: { title: string; onBack: () => void; leave?: 'back' | 'close'; end?: ReactNode }) {
  const { p } = useTheme()
  const out = (
    <IconButton label={leave === 'close' ? t('Close') : t('Back')} onPress={onBack}>
      {leave === 'close' ? <CloseIcon size={22} color={p.ink} /> : ANDROID ? <ArrowBackIcon size={22} color={p.ink} /> : <ChevronLeftIcon size={22} color={p.ink} />}
    </IconButton>
  )
  if (ANDROID) {
    return (
      <View style={styles.bar}>
        {out}
        <Text accessibilityRole={title === '' ? undefined : 'header'} style={[typeScale.pageTitle, styles.title, { color: p.ink }]} numberOfLines={1}>{title}</Text>
        {end}
      </View>
    )
  }
  return (
    <View style={styles.bar}>
      <View style={styles.side}>{out}</View>
      <Text accessibilityRole={title === '' ? undefined : 'header'} style={[typeScale.headerTitle, styles.centered, { color: p.ink }]} numberOfLines={1}>{title}</Text>
      <View style={[styles.side, styles.trailing]}>{end}</View>
    </View>
  )
}

const styles = StyleSheet.create({
  bar: { flexDirection: 'row', alignItems: 'center', minHeight: 56, paddingHorizontal: 6 },
  title: { flex: 1, marginLeft: 6 },
  centered: { flex: 1, textAlign: 'center' },
  side: { minWidth: 72, flexDirection: 'row' },
  trailing: { justifyContent: 'flex-end' },
})
