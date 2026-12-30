import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { accentInk, accentIn, botTintStyle, bubbleFollows, bubbleTint, BUILT_IN_THEMES, darkAccent, derivePaletteTokens, DARK_INK, lightAccent, resolveInkColor, resolveThemes, rgba } from '../src/shared/theme-palette.js'
import { ACCENT_INKS, accentPreset, ACCENTS, INKS, isAccent } from '../src/shared/inks.js'
import { acceptValue } from '../src/shared/settings-intent.js'
import { SPRINGS, springOf } from '../src/shared/motion-springs.js'
import { canCallEndpoint } from '../src/shared/browser-endpoints.js'
import { contrast } from '../src/shared/appearance.js'
import { moveAccent, moveBasics, themeCss, themesOf, themeVars } from '../src/client/themes.js'
import { remoteState } from '../src/host/phone.js'

// The shared/ modules the phone imports must stay platform-pure: Metro and React
// Native have no Node builtins, and Node tests have no DOM. A leak either way breaks
// one side's bundle or test run.
const SHARED = ['theme-palette.js', 'motion-springs.js', 'browser-endpoints.js', 'learning-card-model.js', 'learning-answer.js', 'inks.js', 'appearance.js', 'presented-files.js', 'live-voice-header.js']
for (const name of SHARED) {
  test(`shared/${name} stays free of Node, React and DOM`, () => {
    // Comments may name what a module avoids; the code itself may not use it.
    const source = readFileSync(new URL(`../src/shared/${name}`, import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    assert.doesNotMatch(source, /from\s+['"]node:/, 'no node builtins')
    assert.doesNotMatch(source, /from\s+['"]react['"]/, 'no react')
    assert.doesNotMatch(source, /\bwindow\b|\bdocument\b|\bCSS\b/, 'no DOM globals')
    assert.doesNotMatch(source, /require\s*\(/, 'pure ESM')
  })
}

test('the built-in themes in shared/ are exactly the themes the desktop serves', () => {
  const desktop = themesOf({})
  for (const [id, theme] of Object.entries(BUILT_IN_THEMES)) {
    assert.ok(desktop[id] !== undefined, `desktop has ${id}`)
    assert.equal(desktop[id].label, theme.label)
    for (const mode of ['light', 'dark']) {
      assert.deepEqual(
        Object.fromEntries(Object.entries(desktop[id][mode]).filter(([key]) => key !== 'base')),
        theme[mode],
        `${id}.${mode} colors`,
      )
    }
  }
})

test('derivePaletteTokens and the desktop themeVars carry the same colors for every built-in theme', () => {
  for (const [id, theme] of Object.entries(BUILT_IN_THEMES)) {
    for (const [modeName, dark] of [['light', false], ['dark', true]]) {
      const tokens = derivePaletteTokens(theme[modeName], dark)
      const vars = themeVars(theme[modeName], dark)
      assert.equal(vars['--bt-ink'], tokens.ink, `${id}.${modeName} ink`)
      assert.equal(vars['--bt-ink-2'], tokens.ink2)
      assert.equal(vars['--bt-ink-3'], tokens.ink3)
      assert.equal(vars['--bt-bubble'], tokens.bubble)
      assert.equal(vars['--bt-line'], tokens.line)
      assert.equal(vars['--bt-line-2'], tokens.line2)
      assert.equal(vars['--bt-hover'], tokens.hover)
      assert.equal(vars['--bt-active'], tokens.active)
      assert.equal(vars['--bt-accent'], tokens.accent)
      assert.equal(vars['--bt-accent-ink'], tokens.accentInk)
      assert.equal(vars['--bt-user'], tokens.user)
      assert.equal(vars['--bt-user-ink'], tokens.userInk)
      assert.equal(vars['--bt-tag-bg'], tokens.tagBg)
      assert.equal(vars['--bt-tag-ink'], tokens.tagInk)
      assert.equal(vars['--bt-warn'], tokens.warn, `${id}.${modeName} warn`)
      // The desktop wraps its surfaces in skin fallbacks; the colors inside them are the tokens'.
      assert.ok(vars['--bt-sidebar'].includes(tokens.sidebar))
      assert.ok(vars['--bt-main'].includes(tokens.main))
      assert.ok(vars['--bt-card'].includes(tokens.card))
    }
  }
})

test('accentInk keeps white text on readable accents and goes dark only on bright ones', () => {
  // DeepSeek blue: white passes 4.2:1, so it stays white even though the luminance
  // heuristic alone would pick the dark ink.
  assert.equal(accentInk('#4d6bfe'), '#ffffff')
  assert.ok(contrast('#ffffff', '#4d6bfe') >= 4.2)
  // Mono dark accent is genuinely bright: dark ink.
  assert.equal(accentInk('#f4f4f4'), DARK_INK)
  assert.equal(accentInk('#ff8a2e'), DARK_INK)
  // Paper's orange reads better with dark ink than with white: dark ink wins.
  assert.equal(accentInk('#d97757'), DARK_INK)
  assert.equal(accentInk('#141414'), '#ffffff')
})

test('accentIn resolves preset identities and legacy preset values without touching custom colors', () => {
  const theme = BUILT_IN_THEMES.deepseek
  // A preset accent saved by its id takes its palette value in each mode.
  for (const ink of ['charcoal', 'graphite', 'deepseek']) {
    assert.equal(lightAccent(ink), ACCENTS[ink][0], ink)
    assert.equal(darkAccent(ink), ACCENTS[ink][1], ink)
    assert.equal(accentIn(theme, 'dark', ink), ACCENTS[ink][1], ink)
  }
  // Teams that saved a preset before preset identities hold the ink's uppercase light value.
  for (const ink of ['charcoal', 'graphite', 'deepseek']) {
    assert.equal(lightAccent(INKS[ink][0]), ACCENTS[ink][0], ink)
    assert.equal(darkAccent(INKS[ink][0]), ACCENTS[ink][1], ink)
  }
  assert.equal(darkAccent('#4D6BFE'), '#6A84FF')
  assert.equal(accentIn(theme, 'dark', '#4D6BFE'), '#6A84FF')
  assert.equal(accentIn(theme, 'light', '#4D6BFE'), '#4D6BFE')
  // A custom accent is literal in both modes, including all-digit preset values and
  // lower-case spellings of the old uppercase ink values.
  for (const custom of ['#123456', '#202225', '#586478', '#4d6bfe', '#ec2f6b']) {
    assert.equal(lightAccent(custom), custom, custom)
    assert.equal(darkAccent(custom), custom, custom)
    assert.equal(accentIn(theme, 'dark', custom), custom, custom)
  }
  // Unknown, empty or future-version preset names fall back to the theme's own accent.
  for (const invalid of ['', 'kimi', 'constructor']) assert.equal(accentIn(theme, 'dark', invalid), theme.dark.accent, invalid)
  // Settings Intent takes a preset by its id and keeps any color as a lower-case literal.
  const accentSpec = { kind: 'color', presets: ['deepseek', 'charcoal'] }
  assert.deepEqual(acceptValue(accentSpec, 'deepseek'), { value: 'deepseek' })
  // A hex a plan names is the color itself, also when it spells an old saved preset value.
  assert.deepEqual(acceptValue(accentSpec, '#FF6900'), { value: '#ff6900' })
  // Digits have no case: this one is still how the old charcoal preset was saved.
  assert.deepEqual(acceptValue(accentSpec, '#141416'), { value: 'charcoal' })
  assert.deepEqual(acceptValue(accentSpec, '#AABBCC'), { value: '#aabbcc' })
  // Only preset ids and #rrggbb colors pass the accent validation used by set-prefs.
  for (const valid of ['charcoal', 'graphite', '#202225', '#586478', '#4D6BFE']) assert.equal(isAccent(valid), true, valid)
  for (const invalid of ['', 'kimi', '#12345', 'constructor']) assert.equal(isAccent(invalid), false, invalid)
  assert.equal(accentIn(theme, 'dark', undefined), theme.dark.accent)
})

test('resolveInkColor maps renamed legacy ink ids through inkName instead of falling back to gray', () => {
  assert.equal(resolveInkColor('kimi', false), '#141416', 'legacy kimi resolves to charcoal light')
  assert.equal(resolveInkColor('kimi', true), '#F1F2F4', 'legacy kimi resolves to charcoal dark')
  assert.equal(resolveInkColor('zai', true), '#D6D6DA', 'legacy zai resolves to graphite dark')
  assert.equal(resolveInkColor('deepseek', false), '#4D6BFE')
  assert.equal(resolveInkColor('#123abc', true), '#123abc', 'hex colors pass through')
  assert.equal(resolveInkColor('nonsense', false), '#8A8F98', 'unknown names are gray light')
  assert.equal(resolveInkColor(undefined, false), '#8A8F98', 'unset colors use the fallback ink')
  assert.equal(resolveInkColor(undefined, false, 'rose'), '#EC2F6B', 'the fallback names another ink')
})

test('rgba and resolveThemes match the desktop behavior, including user themes', () => {
  assert.equal(rgba('#4d6bfe', 0.5), 'rgba(77,107,254,0.5)')
  const own = {
    label: 'Mine',
    light: { bg: '#ffffff', sidebar: '#f0f0f0', bubble: '#eeeeee', card: '#ffffff', text: '#111111', user: '#222222', userText: '#ffffff', accent: '#4d6bfe' },
    dark: { bg: '#111111', sidebar: '#181818', bubble: '#222222', card: '#1a1a1a', text: '#eeeeee', user: '#dddddd', userText: '#111111', accent: '#4d6bfe' },
  }
  const themes = resolveThemes({ themes: { 'my-test': own, 'not-a-user-theme': own, 'my-broken': { label: 'x' } } })
  assert.equal(themes['my-test'].label, 'Mine')
  assert.equal(themes['my-test'].own, true)
  assert.equal(themes['not-a-user-theme'], undefined, 'ids outside my-* stay out')
  assert.equal(themes['my-broken'], undefined, 'invalid themes are dropped')
  assert.deepEqual(Object.keys(themes).slice(0, 5), Object.keys(BUILT_IN_THEMES))
  // The desktop resolves the same user theme through its own path.
  assert.equal(themesOf({ themes: { 'my-test': own } })['my-test'].label, 'Mine')
})

test('motion-springs numbers are the desktop springs, and motion.js consumes them', () => {
  assert.deepEqual(SPRINGS.shape, { stiffness: 400, damping: 31.2 })
  assert.deepEqual(SPRINGS.tap, { stiffness: 900, damping: 48 })
  assert.deepEqual(SPRINGS.list, { stiffness: 676, damping: 52 })
  assert.deepEqual(SPRINGS.stretch, { stiffness: 320, damping: 20 })
  assert.deepEqual(SPRINGS.pop, { stiffness: 500, damping: 31.3 })
  assert.deepEqual(SPRINGS.lead, { stiffness: 784, damping: 48.2 })
  assert.deepEqual(SPRINGS.trail, { stiffness: 289, damping: 29.2 })
  assert.deepEqual(SPRINGS.glide, { stiffness: 1000, damping: 63 })
  assert.deepEqual(SPRINGS.slide, { stiffness: 784, damping: 56 })
  // springOf: ω² stiffness and 2ζω damping reproduce each spring from its physical parameters.
  assert.deepEqual(springOf(20, 0.78), { mass: 1, stiffness: 400, damping: 31.2 })
  assert.deepEqual(springOf(30, 0.8), { mass: 1, stiffness: 900, damping: 48 })
  assert.deepEqual(springOf(26, 1), { mass: 1, stiffness: 676, damping: 52 })
  assert.deepEqual(springOf(28, 1), { mass: 1, stiffness: 784, damping: 56 })
  // The desktop client must derive its easings from the shared numbers, not restate them.
  const springs = readFileSync(new URL('../src/client/springs.js', import.meta.url), 'utf8')
  for (const key of ['shape', 'tap', 'list', 'stretch', 'pop', 'lead', 'trail', 'glide', 'slide']) {
    assert.ok(
      springs.includes(`SPRINGS.${key}.stiffness, SPRINGS.${key}.damping`),
      `springs.js derives SPRING_${key.toUpperCase()} from shared/motion-springs.js`,
    )
  }
  assert.doesNotMatch(springs, /springEasing\(\d/, 'no hard-coded spring numbers left in springs.js')
})

test('canCallEndpoint allows everything natively and only allowlisted endpoints on the web', () => {
  assert.equal(canCallEndpoint('computer-stop', 'ios'), true)
  assert.equal(canCallEndpoint('computer-stop', 'android'), true)
  assert.equal(canCallEndpoint('computer-stop', 'web'), false)
  assert.equal(canCallEndpoint('computer-app-answer', 'web'), false)
  assert.equal(canCallEndpoint('answer-question', 'web'), true)
  assert.equal(canCallEndpoint('view-reply', 'web'), true)
  assert.equal(canCallEndpoint('browser-give-back', 'web'), true)
  assert.equal(canCallEndpoint('mail-send-answer', 'web'), false)
  assert.equal(canCallEndpoint('secret-set', 'web'), false)
  assert.equal(canCallEndpoint('secret-cancel', 'web'), true)
  assert.equal(canCallEndpoint('learning-answer', 'web'), false)
  assert.equal(canCallEndpoint('anything', undefined), true)
})

test('your bubble follows a picked accent only in a theme whose bubble is the tint of its accent', () => {
  for (const [modeName, dark] of [['light', false], ['dark', true]]) {
    const deepseek = BUILT_IN_THEMES.deepseek[modeName]
    assert.equal(derivePaletteTokens(deepseek, dark).user, deepseek.user)
    for (const id of ACCENT_INKS) {
      const { user, userInk } = derivePaletteTokens(deepseek, dark, ACCENTS[id][dark ? 1 : 0])
      assert.ok(contrast(userInk, user) >= 4.5, `${id} ${modeName}`)
      if (id !== 'deepseek') assert.notEqual(user, deepseek.user, id)
    }
    const mono = BUILT_IN_THEMES.mono[modeName]
    assert.equal(derivePaletteTokens(mono, dark, ACCENTS.rose[0]).user, mono.user)
  }
})

test('a phone gets a preset accent as a color, which reads back as the preset', () => {
  for (const id of ACCENT_INKS) {
    const state = { prefs: { theme: 'deepseek', accent: id } }
    const sent = remoteState(state).prefs.accent
    assert.match(sent, /^#[0-9A-F]{6}$/)
    assert.equal(accentPreset(sent), id)
    assert.equal(state.prefs.accent, id)
    assert.equal(remoteState(state, { browser: true }).prefs.accent, id)
  }
  assert.equal(remoteState({ prefs: { accent: '#123456' } }).prefs.accent, '#123456')
})

test('in a chat with a Bot your bubble takes its color, equally strong and readable for every color', () => {
  for (const name of [...Object.keys(INKS), 'kimi', undefined, '#ffff00', '#0000ff', '#ffffff', '#000000']) {
    const tint = botTintStyle(name)
    for (const slot of ['light', 'dark']) {
      assert.ok(contrast('#141414', tint[`--bt-bot-${slot}-pale`]) >= 10, `${name} ${slot} pale`)
      assert.ok(contrast('#f2f2f2', tint[`--bt-bot-${slot}-deep`]) >= 7, `${name} ${slot} deep`)
    }
  }
  assert.notEqual(botTintStyle('rose')['--bt-bot-light-pale'], botTintStyle('sky')['--bt-bot-light-pale'])
  assert.equal(botTintStyle('deepseek')['--bt-bot-light-pale'], BUILT_IN_THEMES.deepseek.light.user)
  const css = themeCss(BUILT_IN_THEMES.deepseek)
  assert.ok(css.includes('html body [data-bt-bot-tint]{--bt-user:var(--bt-bot-light-pale)}'))
  assert.ok(css.includes('html body[data-ds-dark-theme] [data-bt-bot-tint]{--bt-user:var(--bt-bot-dark-deep)}'))
  // The settings preview shows the team's own bubble, with the accent it picked.
  assert.ok(css.includes(`html body .bt-look{--bt-user:${BUILT_IN_THEMES.deepseek.light.user}}`))
  const rose = themeCss(BUILT_IN_THEMES.deepseek, 'rose')
  assert.ok(rose.includes(`html body .bt-look{--bt-user:${bubbleTint(lightAccent('rose'), false)}}`))
  assert.ok(rose.includes(`html body[data-ds-dark-theme] .bt-look{--bt-user:${bubbleTint(darkAccent('rose'), true)}}`))
  // A theme that names its own bubble color keeps it.
  assert.ok(!themeCss(BUILT_IN_THEMES.mono).includes('data-bt-bot-tint'))
  // One mode with its own bubble color keeps it while the other follows the Bot.
  const { deepseek } = BUILT_IN_THEMES
  const mixed = themeCss({ ...deepseek, dark: { ...deepseek.dark, user: '#445566' } })
  assert.ok(mixed.includes('html body[data-ds-dark-theme] [data-bt-bot-tint]{--bt-user:#445566}'))
  assert.equal(bubbleTint(deepseek.dark.accent, true), deepseek.dark.user)
  // A new accent keeps the bubble following, also after the background moved; a bubble of
  // its own color stays.
  for (const mode of [deepseek.light, deepseek.dark, moveBasics(deepseek.light, { bg: '#f7f4eb' })]) {
    const moved = moveAccent(mode, '#22aa55')
    assert.equal(moved.accent, '#22aa55')
    assert.ok(bubbleFollows(moved))
    assert.ok(bubbleFollows(moveBasics(moved, { bg: '#fafafa' })))
  }
  assert.equal(moveAccent(BUILT_IN_THEMES.mono.light, '#22aa55').user, BUILT_IN_THEMES.mono.light.user)
})
