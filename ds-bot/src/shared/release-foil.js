// Shared print inks for the SVG artwork and its foil edge.
export const FOIL = {
  gold: ['#b7762a', '#fff4ab', '#da9d45', '#fffbd5', '#e0a750'],
  spectrum: ['#85fcff', '#ffedb7', '#ffbeda', '#ad8fff', '#a7fcff', '#fff4b1'],
  glint: '#fff2bb',
  sun: '#fffef0',
}

// Curves of the foil print, in a 400 × 248 view box. Keep the same engraving
// on the web and the phone without bundling raster artwork or remote assets.
export function releaseFoil(preview) {
  const colors = preview === 'extensions-hub' ? ['#124943', '#25afa6', '#c4ffe4', '#8c9dfa']
    : preview === 'alpha-channel' ? ['#341961', '#9153c9', '#ffc3a4', '#fc78ab']
      : ['#0b286d', '#3878da', '#93efff', '#cc95fb']
  return { colors, waves: WAVES, stars: STARS }
}

const WAVES = Array.from({ length: 34 }, (_, i) => {
  const t = i / 33
  const y = Math.round(128 + 91 * t)
  const a = Math.round(205 - 74 * Math.sin(t * Math.PI))
  const b = Math.round(190 + 58 * Math.sin(t * Math.PI * 1.3))
  return `M-8 ${y} C96 ${a} 132 ${b} 218 ${202 - i} S350 ${113 + i * 4} 408 ${96 + i * 4}`
})

const STARS = [[65, 79, 4], [304, 61, 5], [123, 42, 2], [344, 113, 3], [96, 128, 2], [239, 28, 3]]
  .map(([x, y, r]) => `M${x} ${y - 1.5 * r}q0 ${1.5 * r} ${r} ${1.5 * r}q-${r} 0 -${r} ${1.5 * r}q0 -${1.5 * r} -${r} -${1.5 * r}q${r} 0 ${r} -${1.5 * r}Z`).join('')
