// Inks (light, dark) for characters, names, and mentions.
export const INKS = {
  deepseek: ['#4D6BFE', '#6A84FF'], charcoal: ['#141416', '#F1F2F4'], graphite: ['#2D2D2D', '#D6D6DA'],
  rose: ['#EC2F6B', '#FF5A7A'], sky: ['#0AA8D6', '#2EE6E0'], tangerine: ['#FF6900', '#FF8A2E'],
  cobalt: ['#082DFF', '#5C78FF'],
  black: ['#000000', '#FFFFFF'], brown: ['#9A6B44', '#7C5332'], red: ['#FF3E51', '#E02135'],
  orange: ['#FF6B1A', '#FF5E00'], yellow: ['#FFB020', '#F59E0B'], green: ['#10B981', '#059669'],
  cyan: ['#06B6D4', '#0891B2'], blue: ['#2563EB', '#3B82F6'], violet: ['#8B5CF6', '#7C3AED'],
  magenta: ['#F43F85', '#E11D74'], gray: ['#8A8F98', '#6E737B'], aurora: ['#00B8D4', '#2EE6E0'],
}
// Gradient colors paint a character from its top left to its bottom right; their ink
// above is the text color. Aurora is the first star mascot's gradient.
export const GRADIENTS = { aurora: [[0, '#A4FFB0'], [0.42, '#00F0E4'], [1, '#2E9EF7']] }
export const ACCENT_INKS = ['deepseek', 'charcoal', 'graphite', 'rose', 'sky', 'tangerine', 'cobalt']
// The accent presets (light, dark). A Bot's character can be loud; an accent is on every
// screen, so past the brand blue the hues share one lightness and chroma per mode, and
// white text reads on each light value.
export const ACCENTS = {
  deepseek: INKS.deepseek, charcoal: ['#202225', '#E7E8EB'], graphite: ['#5B6678', '#A9B2C3'],
  rose: ['#E11D62', '#FF7D97'], sky: ['#0A7FBF', '#45C1F0'], tangerine: ['#D04500', '#FF9A57'],
  cobalt: ['#1D4ED8', '#5FA0FF'],
}
// The preset a saved accent names. A preset is saved as its id; before that, Settings
// saved the ink's exact uppercase light value (LEGACY: INKS light values), which still
// names its preset. A lower-case hex was a custom pick and stays literal.
export const accentPreset = accent => (typeof accent !== 'string' ? undefined
  : ACCENT_INKS.includes(accent) ? accent
  : ACCENT_INKS.find(id => INKS[id][0] === accent))
// Phone apps from before preset ids take a saved accent as a color. The preset's old
// saved value is one, and accentPreset reads it back as the preset.
export const legacyAccent = accent => (ACCENT_INKS.includes(accent) ? INKS[accent][0] : accent)
// Renamed ink ids still found in saved Bots and Bot-to-Bot replies (LEGACY: old id → new id).
const LEGACY_INKS = { kimi: 'charcoal', zai: 'graphite', minimax: 'rose', stepfun: 'sky', mimo: 'tangerine', qwen: 'cobalt' }
export const isHex = color => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)
// A saved accent is a preset id or a literal #rrggbb color.
export const isAccent = accent => ACCENT_INKS.includes(accent) || isHex(accent)
export const luminance = hex => [1, 3, 5]
  .map(index => parseInt(hex.slice(index, index + 2), 16) / 255)
  .map(channel => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
  .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0)
// The ink a color name stands for: itself, the new name of a renamed ink, else gray.
export const inkName = color => (INKS[color] ? color : INKS[LEGACY_INKS[color]] ? LEGACY_INKS[color] : 'gray')
export const inkFill = color => (isHex(color) ? color : `var(--bt-ink-${inkName(color)})`)
// Text in a Bot's color; pure black reads as a heading, so it falls back to gray.
export const inkText = color => (color === 'black' ? 'var(--bt-ink-gray)' : inkFill(color))
// A color as a CSS background, for swatches and masked marks.
export const paintCss = color => (GRADIENTS[color] ? `linear-gradient(135deg,${GRADIENTS[color].map(([offset, value]) => `${value} ${offset * 100}%`).join(',')})` : inkFill(color))
