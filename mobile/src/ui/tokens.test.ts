import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inkColor, palette, springOf, SPRING_LIST, SPRING_POP, SPRING_SHAPE, SPRING_STRETCH, SPRING_TAP, SHARED_SPRINGS } from './tokens-core.ts'
import { accentIn, accentInk, BUILT_IN_THEMES, DARK_INK, darkAccent, resolveThemes } from '../../../ds-bot/src/shared/theme-palette.js'
import { SPRINGS } from '../../../ds-bot/src/shared/motion-springs.js'

const deepseekTheme = { light: { accent: '#4d6bfe' }, dark: { accent: '#4d6bfe' } }

test('accentInk keeps 4.2 white contrast or falls back to dark ink, like the desktop', () => {
  // Claude orange: white on it does not reach 4.2 and the orange is bright, so the ink flips dark.
  assert.equal(accentInk('#d97757'), DARK_INK)
  // DeepSeek blue: white carries the contrast and stays.
  assert.equal(accentInk('#4d6bfe'), '#ffffff')
})

test('darkAccent lifts only preset accents to their dark value, as on the desktop', () => {
  // The deepseek preset is saved as its light value and lifts in dark mode.
  assert.equal(darkAccent('#4D6BFE'), '#6A84FF')
  // The preset is stored as its exact light value; a lowercase variant is a custom color.
  assert.equal(darkAccent('#4d6bfe'), '#4d6bfe')
  // A custom accent is the same in both modes.
  assert.equal(darkAccent('#123456'), '#123456')
  // accentIn composes: dark mode with the preset picks the lifted value.
  assert.equal(accentIn(deepseekTheme, 'dark', '#4D6BFE'), '#6A84FF')
  assert.equal(accentIn(deepseekTheme, 'light', '#4D6BFE'), '#4D6BFE')
  // No accent picked: the theme's own wins.
  assert.equal(accentIn(deepseekTheme, 'light', undefined), '#4d6bfe')
})

const userThemeFixture = {
  label: 'Brand',
  light: { bg: '#ffffff', sidebar: '#f5f5f5', bubble: '#eeeeee', card: '#ffffff', text: '#111111', user: '#111111', userText: '#ffffff', accent: '#123456' },
  dark: { bg: '#101010', sidebar: '#181818', bubble: '#222222', card: '#1a1a1a', text: '#eeeeee', user: '#eeeeee', userText: '#111111', accent: '#abcdef' },
}

test('user themes resolve on the phone exactly as on the desktop', () => {
  const themes = resolveThemes({ themes: { 'my-brand': userThemeFixture } })
  assert.ok('my-brand' in themes, 'a my-* user theme must resolve')
  assert.ok('deepseek' in themes, 'built-ins survive alongside user themes')
  const p = palette(false, { theme: 'my-brand', themes: { 'my-brand': userThemeFixture } })
  assert.equal(p.accent, '#123456')
  // A theme id that does not pass USER_THEME is refused and falls back.
  assert.equal('evil' in resolveThemes({ themes: { evil: userThemeFixture } }), false)
  const unknown = palette(false, { theme: 'does-not-exist' })
  assert.equal(unknown.accent, BUILT_IN_THEMES.deepseek.light.accent)
})

test('legacy ink names map the way shared/inks.js inkName does', () => {
  for (const dark of [false, true]) {
    assert.equal(inkColor('kimi', dark), inkColor('charcoal', dark))
    assert.equal(inkColor('zai', dark), inkColor('graphite', dark))
    assert.notEqual(inkColor('kimi', dark), inkColor('gray', dark))
  }
  // A hex passes through, the unknown fall back to gray.
  assert.equal(inkColor('#ff0000', false), '#ff0000')
  assert.equal(inkColor('no-such-color', false), inkColor('gray', false))
  assert.equal(inkColor(undefined, false), inkColor('gray', false))
})

test('the mobile springs are the shared table exactly, no drift', () => {
  assert.deepEqual(SHARED_SPRINGS, SPRINGS)
  const withMass = (entry: { stiffness: number; damping: number }) => ({ mass: 1, ...entry })
  assert.deepEqual(SPRING_SHAPE, withMass(SPRINGS.shape))
  assert.deepEqual(SPRING_TAP, withMass(SPRINGS.tap))
  assert.deepEqual(SPRING_LIST, withMass(SPRINGS.list))
  assert.deepEqual(SPRING_STRETCH, withMass(SPRINGS.stretch))
  assert.deepEqual(SPRING_POP, withMass(SPRINGS.pop))
  // The desktop physics: stretch 320/20 and pop 500/22, the values the old phone
  // recomputation drifted away from.
  assert.equal(SPRING_POP.stiffness, 500)
  assert.equal(SPRING_POP.damping, 22)
  assert.equal(SPRING_STRETCH.stiffness, 320)
  assert.equal(SPRING_STRETCH.damping, 20)
  // springOf still matches w²/2ζw for the clean parameters (micro-rounded exact).
  assert.equal(springOf(20, 0.78).stiffness, 400)
  assert.equal(springOf(20, 0.78).damping, 31.2)
})

test('the palette carries every token the carrier and cards read', () => {
  for (const dark of [false, true]) {
    const p = palette(dark)
    for (const key of ['ink', 'ink2', 'ink3', 'bubble', 'main', 'card', 'line', 'line2', 'lineWeak', 'hover', 'accent', 'accentInk', 'user', 'userInk', 'tagBg', 'tagInk', 'warn', 'danger', 'green', 'star', 'knob'] as const) {
      assert.equal(typeof p[key], 'string', `${key} missing in ${dark ? 'dark' : 'light'}`)
      assert.notEqual(p[key], '', `${key} empty`)
    }
    // Text on the main surface and ink on a card never coincide — readability smoke check.
    assert.notEqual(p.ink, p.main)
    assert.notEqual(p.card, p.main)
  }
})

test('the phone no longer reads the desktop client theme module', async () => {
  const { readFileSync } = await import('node:fs')
  const core = readFileSync(new URL('./tokens-core.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(core, /client\/themes/)
  assert.match(core, /shared\/theme-palette\.js/)
  assert.match(core, /shared\/motion-springs\.js/)
  // The pure core carries no react or react-native, so plain Node can run it.
  assert.doesNotMatch(core, /from 'react'/)
  assert.doesNotMatch(core, /from 'react-native'/)
  const shell = readFileSync(new URL('./tokens.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(shell, /client\/themes/)
  assert.match(shell, /export \* from '\.\/tokens-core\.ts'/)
})
