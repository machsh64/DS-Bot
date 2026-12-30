// Cross-platform theme colors and token derivation, shared by the desktop team UI
// (ds-bot/src/client/themes.js) and the phone app (mobile/src/ui/tokens.ts). Pure
// data and color math only: no DOM, no Node APIs, no React, so Metro, React Native,
// react-native-web and Node all import it as is.
import { ACCENTS, accentPreset, INKS, inkName, isHex, luminance } from './inks.js'
import { cleanTheme, contrast, USER_THEME } from './appearance.js'

// The five built-in themes: eight colors per mode. Desktop-only extras (the serif
// reply stylesheet of the Fei theme) are layered on in client/themes.js, so this
// module stays free of web font plumbing.
export const BUILT_IN_THEMES = {
  deepseek: {
    label: 'DeepSeek',
    light: { bg: '#fcfcfc', sidebar: '#f7f7f7', bubble: '#f1f1f3', card: '#ffffff', text: '#141414', user: '#ccdbff', userText: '#141414', accent: '#4d6bfe' },
    dark: { bg: '#141414', sidebar: '#1b1b1b', bubble: '#262626', card: '#1f1f1f', text: '#f2f2f2', user: '#334272', userText: '#f2f2f2', accent: '#4d6bfe' },
  },
  mono: {
    label: 'Mono',
    light: { bg: '#ffffff', sidebar: '#f9f9f9', bubble: '#f0f0f0', card: '#ffffff', text: '#0d0d0d', user: '#0d0d0d', userText: '#ffffff', accent: '#0d0d0d' },
    dark: { bg: '#0f0f0f', sidebar: '#171717', bubble: '#242424', card: '#1c1c1c', text: '#f4f4f4', user: '#f4f4f4', userText: '#0f0f0f', accent: '#f4f4f4' },
  },
  paper: {
    label: 'Paper',
    light: { bg: '#faf9f5', sidebar: '#f3f0e8', bubble: '#ebe7dc', card: '#ffffff', text: '#1f1e1b', user: '#2b2a26', userText: '#faf9f5', accent: '#d97757' },
    dark: { bg: '#1f1e1b', sidebar: '#262521', bubble: '#34322d', card: '#2a2925', text: '#f3f0e8', user: '#f3f0e8', userText: '#1f1e1b', accent: '#e08a6d' },
  },
  moonlight: {
    label: 'Moonlight',
    light: { bg: '#f7f9fc', sidebar: '#eef2f8', bubble: '#e5ebf5', card: '#ffffff', text: '#121826', user: '#1e3a8a', userText: '#ffffff', accent: '#1e86ff' },
    dark: { bg: '#0b1020', sidebar: '#10172a', bubble: '#1a2340', card: '#141c33', text: '#e8edf7', user: '#3b6fd8', userText: '#ffffff', accent: '#4f9dff' },
  },
  fei: {
    label: 'Fei',
    light: { bg: '#faf6ee', sidebar: '#f3ede2', bubble: '#efe8db', card: '#fdfbf7', text: '#211f1b', user: '#e2eeec', userText: '#163f46', accent: '#1e8294' },
    dark: { bg: '#1d1c19', sidebar: '#23221e', bubble: '#2d2b26', card: '#27251f', text: '#f2ede3', user: '#1f4a51', userText: '#e6f1f0', accent: '#3fa9ba' },
  },
}

// Text on the accent: prefer crisp white whenever it reads cleanly (>= 4.2:1, e.g.
// DeepSeek blue); fall back to near-black only on genuinely bright accents (such as
// Mono dark #f4f4f4). One rule for desktop and phone alike.
export const DARK_INK = '#141414'
export const DANGER_DARK = '#ff6b72'
export const accentInk = accent => (contrast('#ffffff', accent) >= 4.2
  ? '#ffffff'
  : (luminance(accent) + 0.05) ** 2 > 1.05 * (luminance(DARK_INK) + 0.05) ? DARK_INK : '#ffffff')

export const rgba = (hex, alpha) => `rgba(${[1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16)).join(',')},${alpha})`

// A preset accent is saved by its id and takes its palette value in each mode, as Bot
// names do; a legacy saved ink light value names the same preset. A custom accent is
// literal and the same in both modes.
const presetAccent = (accent, at) => {
  const preset = accentPreset(accent)
  if (preset !== undefined) return ACCENTS[preset][at]
  return isHex(accent) ? accent : undefined
}
export const lightAccent = accent => presetAccent(accent, 0)
export const darkAccent = accent => presetAccent(accent, 1)

/** The accent a mode shows: the team's accent when one is picked, else the theme's. */
export const accentIn = (theme, modeName, accent) => (modeName === 'dark' ? darkAccent(accent) : lightAccent(accent)) ?? theme[modeName].accent

// A Bot's color as names and marks draw it, the desktop's rule (shared/inks.js): a
// named ink has a light and a dark value, a renamed legacy id (kimi, zai, …) resolves
// to its new name first, a #rrggbb color is used as is, and anything unknown is gray.
/**
 * @param {string | undefined} color
 * @param {boolean} dark
 * @param {string} [fallback] - the ink for an unset color
 * @returns {string}
 */
export function resolveInkColor(color, dark, fallback = 'gray') {
  if (color === undefined) return INKS[inkName(fallback)][dark ? 1 : 0]
  if (isHex(color)) return color
  return INKS[inkName(color)][dark ? 1 : 0]
}

// Your bubble in a color's own tint: every color at one lightness and a small chroma (OKLCH),
// so no Bot's color weighs more than another's. `onDark` is the tint light text reads on.
const linear = value => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
const gamma = value => (value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055)
export function bubbleTint(color, onDark) {
  const [r, g, b] = [1, 3, 5].map(at => linear(parseInt(color.slice(at, at + 2), 16) / 255))
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  const from = [1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s]
  const chroma = Math.hypot(...from)
  const [L, most] = onDark ? [0.39, 0.085] : [0.895, 0.062]
  const scale = chroma < 0.002 ? 0 : Math.min(most, chroma * 0.45) / chroma
  const [A, B] = from.map(value => value * scale)
  const [l3, m3, s3] = [
    (L + 0.3963377774 * A + 0.2158037573 * B) ** 3,
    (L - 0.1055613458 * A - 0.0638541728 * B) ** 3,
    (L - 0.0894841775 * A - 1.291485548 * B) ** 3,
  ]
  return `#${[
    4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
    -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
    -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3,
  ].map(value => Math.round(Math.min(1, Math.max(0, gamma(Math.max(0, value)))) * 255).toString(16).padStart(2, '0')).join('')}`
}
const lightText = mode => luminance(mode.userText) > 0.4
/** Whether a mode's bubble is the tint of its own accent (DeepSeek): such a bubble takes the
 * color of the Bot you talk to, else of the picked accent. Any other keeps its own color. */
export const bubbleFollows = mode => mode.user.toLowerCase() === bubbleTint(mode.accent, lightText(mode))

/** The tints of a Bot's color: its light and dark ink, each for dark and for light text.
 * One object per color, so a chat's style prop keeps its identity between renders. */
const tints = new Map()
export function botTintStyle(color) {
  if (!tints.has(color)) {
    const [light, dark] = [resolveInkColor(color, false), resolveInkColor(color, true)]
    tints.set(color, {
      '--bt-bot-light-pale': bubbleTint(light, false), '--bt-bot-light-deep': bubbleTint(light, true),
      '--bt-bot-dark-pale': bubbleTint(dark, false), '--bt-bot-dark-deep': bubbleTint(dark, true),
    })
  }
  return tints.get(color)
}

/**
 * The logical palette tokens of one mode, before a platform renders them: the desktop
 * wraps them in `--bt-*` CSS variables (themes.js themeVars), the phone reads them as
 * its `Palette` (mobile tokens.ts). Values match themeVars one to one, minus the
 * var(--bt-skin-…) fallbacks the desktop adds for window backgrounds.
 * @param {object} mode - a theme's eight colors for one mode
 * @param {boolean} dark
 * @param {string} [accent] - the accent override; the mode's own accent by default
 */
export function derivePaletteTokens(mode, dark, accent = mode.accent) {
  return {
    ink: mode.text, ink2: rgba(mode.text, 0.6), ink3: rgba(mode.text, 0.36),
    bubble: mode.bubble, sidebar: mode.sidebar, main: mode.bg, card: mode.card,
    line: rgba(mode.text, 0.08), line2: rgba(mode.text, 0.15),
    hover: dark ? 'rgba(160,160,160,.12)' : 'rgba(119,119,119,.09)',
    active: dark ? 'rgba(160,160,160,.2)' : 'rgba(119,119,119,.17)',
    accent, accentInk: accentInk(accent),
    user: bubbleFollows(mode) ? bubbleTint(accent, lightText(mode)) : mode.user, userInk: mode.userText,
    userFollows: bubbleFollows(mode), userOnDark: lightText(mode),
    tagBg: rgba(mode.text, dark ? 0.09 : 0.06), tagInk: rgba(mode.text, 0.58),
    // Warning text and icon: readable on the card in both modes (ui-standard 2.3).
    warn: dark ? '#f0b84a' : '#8a5a00',
    // Text and icons on a --bt-danger fill, computed for contrast in both modes.
    dangerInk: accentInk(dark ? DANGER_DARK : INKS.red[1]),
  }
}

/**
 * The themes a team's prefs resolve to: the built-ins, plugin themes registered on
 * the client (`custom`, absent on the phone), then the team's own themes
 * (`prefs.themes`, ids `my-…`). A saved theme that no longer passes the rules is left
 * out, so it falls back to the default.
 * @param {object | undefined} prefs
 * @param {Record<string, object>} [custom]
 */
export function resolveThemes(prefs, custom = {}) {
  const own = {}
  for (const [id, theme] of Object.entries(prefs?.themes ?? {})) {
    if (!USER_THEME.test(id)) continue
    try { own[id] = { ...cleanTheme(theme), own: true } } catch { /* unusable: left out */ }
  }
  return { ...BUILT_IN_THEMES, ...custom, ...own }
}
