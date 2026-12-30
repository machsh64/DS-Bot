import { accentIn, accentInk, bubbleTint, DANGER_DARK, derivePaletteTokens, resolveInkColor, resolveThemes, rgba } from '../../../ds-bot/src/shared/theme-palette.js'
import { springOf, SPRINGS } from '../../../ds-bot/src/shared/motion-springs.js'

// The phone palette derives from the same eight theme colors as the desktop team
// UI, through shared/theme-palette.js, so built-in, plugin-like and the team's own
// `my-*` themes (prefs.themes) all resolve with the desktop's rules.

export interface ThemeMode {
  bg: string; sidebar: string; bubble: string; card: string
  text: string; user: string; userText: string; accent: string
}

interface ThemeEntry { label: string; light: ThemeMode; dark: ThemeMode }

export interface ThemePrefs {
  theme?: string
  accent?: string
  themes?: Record<string, unknown>
}

export interface Palette {
  ink: string; ink2: string; ink3: string
  bubble: string; sidebar: string; main: string; card: string
  line: string; line2: string; lineWeak: string
  hover: string; active: string
  accent: string; accentInk: string
  user: string; userInk: string; userFollows: boolean; userOnDark: boolean
  tagBg: string; tagInk: string
  warn: string
  knob: string
  danger: string; dangerInk: string; green: string; star: string
}

// The working and done green (light, dark), the desktop's --bt-green.
export const GREEN = ['#158d57', '#57cb8d'] as const

export function palette(dark: boolean, prefs?: ThemePrefs): Palette {
  const themes = resolveThemes(prefs) as Record<string, ThemeEntry>
  const theme = themes[prefs?.theme ?? ''] ?? themes.deepseek
  const mode = dark ? theme.dark : theme.light
  const use = accentIn(theme, dark ? 'dark' : 'light', prefs?.accent)
  const tokens = derivePaletteTokens(mode, dark, use)
  const danger = dark ? DANGER_DARK : '#e02135'
  return {
    ink: tokens.ink, ink2: tokens.ink2, ink3: tokens.ink3,
    bubble: tokens.bubble, sidebar: tokens.sidebar, main: tokens.main, card: tokens.card,
    line: tokens.line, line2: tokens.line2, lineWeak: rgba(mode.text, 0.1),
    hover: tokens.hover, active: tokens.active,
    accent: tokens.accent, accentInk: tokens.accentInk,
    user: tokens.user, userInk: tokens.userInk, userFollows: tokens.userFollows, userOnDark: tokens.userOnDark,
    tagBg: tokens.tagBg, tagInk: tokens.tagInk,
    warn: tokens.warn,
    knob: '#ffffff',
    danger, dangerInk: accentInk(danger),
    green: GREEN[dark ? 1 : 0],
    star: dark ? '#f1b047' : '#f29d1f',
  }
}

// In a chat with one Bot your bubble takes that Bot's color, when the theme's bubble follows
// (shared/theme-palette.js bubbleFollows), as on the desktop.
export function botPalette(p: Palette, color: string | undefined, dark: boolean): Palette {
  return p.userFollows ? { ...p, user: bubbleTint(resolveInkColor(color, dark), p.userOnDark) } : p
}

// Inside your bubble links and marks take the text color, as on the desktop: the accent
// does not read on every Bot's tint.
export const inBubble = (p: Palette): Palette => ({ ...p, accent: p.userInk, accentInk: p.user })

// A Bot's color, resolved the way names and marks do on the desktop (shared/inks.js
// inkName): a named ink has a light and a dark value, a renamed legacy id (kimi,
// zai…) resolves to its new name, a #rrggbb color is used as is, the unknown are gray.
export function inkColor(color: string | undefined, dark: boolean, fallback = 'gray'): string {
  return resolveInkColor(color, dark, fallback)
}

// The named springs are the shared table verbatim — no recomputation, so the phone
// can never drift from the desktop the way the old springOf(18, 0.56)/(22, 0.49)
// approximations did (320/20 and 500/22 are the shipped physics).
export { springOf }
export const SPRING_SHAPE = { mass: 1, ...SPRINGS.shape }
export const SPRING_TAP = { mass: 1, ...SPRINGS.tap }
export const SPRING_LIST = { mass: 1, ...SPRINGS.list }
export const SPRING_STRETCH = { mass: 1, ...SPRINGS.stretch }
export const SPRING_POP = { mass: 1, ...SPRINGS.pop }
// The raw shared table, for tests that pin the two sides to the same numbers.
export const SHARED_SPRINGS = SPRINGS

// Phone type scale: settled sizes for touch, weights only 400/500/600.
export const type = {
  rowName: { fontSize: 16, lineHeight: 22, fontWeight: '400' as const },
  rowPreview: { fontSize: 14, lineHeight: 20, fontWeight: '400' as const },
  bubble: { fontSize: 16, lineHeight: 24, fontWeight: '400' as const },
  headerTitle: { fontSize: 17, lineHeight: 24, fontWeight: '600' as const },
  pageTitle: { fontSize: 20, lineHeight: 26, fontWeight: '500' as const },
  largeTitle: { fontSize: 28, lineHeight: 34, fontWeight: '600' as const },
  settingsRow: { fontSize: 16, lineHeight: 22, fontWeight: '400' as const },
  small: { fontSize: 13, lineHeight: 18, fontWeight: '400' as const },
  caption: { fontSize: 12, lineHeight: 16, fontWeight: '400' as const },
}

// The solid color a see-through tint makes over a surface, for what must hide what is behind it.
export function over(tint: string, surface: string): string {
  const [r, g, b, a] = (/^rgba\(([^)]+)\)$/.exec(tint)?.[1] ?? '').split(',').map(Number)
  const base = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(surface)?.slice(1).map(part => parseInt(part, 16))
  if (base === undefined || a === undefined || ![r, g, b, a].every(Number.isFinite)) return surface
  return `rgb(${[r, g, b].map((part, i) => Math.round(part! * a + base[i]! * (1 - a))).join(',')})`
}

export const radius = { tag: 4, item: 6, input: 8, row: 10, card: 12, option: 12, dialog: 16, sheet: 20, bubble: 18, composer: 22, composerLong: 18, pill: 999 }

export const MONO = 'monospace'
