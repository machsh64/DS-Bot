import { createContext, useContext } from 'react'
import { Platform, type TextStyle, type ViewStyle } from 'react-native'
import type { Palette } from './tokens-core.ts'

// The pure half — palette, inks, springs, type scale, radii — lives in tokens-core.ts
// with zero react/react-native imports, so the contract tests run it under plain Node.
export * from './tokens-core.ts'
import { palette, type as typeScale } from './tokens-core.ts'

// A row's text when it is typed on one line. iOS sets such text on the floor of its line
// box, below the label beside it; without the box it stands in the middle of the field.
const { lineHeight: _box, ...unboxed } = typeScale.settingsRow
export const typedRow: TextStyle = Platform.OS === 'ios' ? unboxed : typeScale.settingsRow

// Shadow levels 0-4 from the standard. Android's `elevation` lights a view from above and
// draws a hard grey rim under it, which doubles the hairline a card already has, so a
// level-1 surface there is its hairline alone and a floating one takes the same soft
// `boxShadow` the desktop draws (Android 9 and up; older versions keep the elevation).
const SOFT_SHADOW = Platform.OS === 'android' && Number(Platform.Version) >= 28
export const shadow = (level: 0 | 1 | 2 | 3 | 4, color = '#000'): ViewStyle => {
  if (Platform.OS === 'android') {
    if (level < 2) return {}
    if (!SOFT_SHADOW) return { elevation: [0, 0, 4, 8, 14][level] }
    return { boxShadow: ['', '', '0px 6px 20px rgba(0,0,0,0.10)', '0px 8px 28px rgba(0,0,0,0.14)', '0px 16px 48px rgba(0,0,0,0.22)'][level] }
  }
  return ([
    {},
    { shadowColor: color, shadowOffset: { width: 0, height: 2 }, shadowRadius: 8, shadowOpacity: 0.06 },
    { shadowColor: color, shadowOffset: { width: 0, height: 10 }, shadowRadius: 20, shadowOpacity: 0.1 },
    { shadowColor: color, shadowOffset: { width: 0, height: 8 }, shadowRadius: 28, shadowOpacity: 0.14 },
    { shadowColor: color, shadowOffset: { width: 0, height: 24 }, shadowRadius: 80, shadowOpacity: 0.24 },
  ] as const)[level]
}

export interface Theme { dark: boolean; p: Palette }
export const ThemeContext = createContext<Theme>({ dark: false, p: paletteOf() })
function paletteOf(): Palette { return palette(false) }
export const useTheme = () => useContext(ThemeContext)

// The room below what sits on the bottom edge. A swipe handle is thin enough to share its
// room; Android's three buttons fill theirs, so what is above keeps clear of them.
export const floorOf = (inset: number) => (inset > 40 ? inset + 8 : inset)
