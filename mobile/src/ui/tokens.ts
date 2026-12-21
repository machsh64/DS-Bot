import { createContext, useContext } from 'react'
import { Platform } from 'react-native'
import type { Palette } from './tokens-core.ts'

// The pure half — palette, inks, springs, type scale, radii — lives in tokens-core.ts
// with zero react/react-native imports, so the contract tests run it under plain Node.
export * from './tokens-core.ts'
import { palette } from './tokens-core.ts'

// Shadow levels 0-4 from the standard, mapped to iOS shadow + subtle Android elevation.
export const shadow = (level: 0 | 1 | 2 | 3 | 4, color = '#000') => {
  const android = Platform.OS === 'android'
  return [
    {},
    { shadowColor: android ? 'rgba(0,0,0,0.28)' : color, shadowOffset: { width: 0, height: 2 }, shadowRadius: 8, shadowOpacity: 0.06, elevation: 1 },
    { shadowColor: android ? 'rgba(0,0,0,0.35)' : color, shadowOffset: { width: 0, height: 10 }, shadowRadius: 20, shadowOpacity: 0.1, elevation: 4 },
    { shadowColor: android ? 'rgba(0,0,0,0.4)' : color, shadowOffset: { width: 0, height: 8 }, shadowRadius: 28, shadowOpacity: 0.14, elevation: 8 },
    { shadowColor: android ? 'rgba(0,0,0,0.5)' : color, shadowOffset: { width: 0, height: 24 }, shadowRadius: 80, shadowOpacity: 0.24, elevation: 14 },
  ][level]
}

export interface Theme { dark: boolean; p: Palette }
export const ThemeContext = createContext<Theme>({ dark: false, p: paletteOf() })
function paletteOf(): Palette { return palette(false) }
export const useTheme = () => useContext(ThemeContext)
