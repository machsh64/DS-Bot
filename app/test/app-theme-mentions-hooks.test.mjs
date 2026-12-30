import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { appearanceCss, backgroundShown, effectiveBackground, setPinnedPicture } from '../../ds-bot/src/client/appearance.js'
import { allThemes, effectsOf, layoutOf, themeCss, themesOf, widthOf, flatWidthOf } from '../../ds-bot/src/client/themes.js'
import { readAppearance } from '../../ds-bot/src/shared/appearance.js'

const APP_SOURCE = readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`)
  assert.notEqual(start, -1, `${name} not found in app/ui/src/app.js`)
  const open = source.indexOf('{', start)
  assert.notEqual(open, -1, `${name} opening brace not found`)
  let depth = 0
  let quote = ''
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i]
    if (quote !== '') {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  throw new Error(`unterminated function ${name}`)
}

function createFakeDom() {
  const headChildren = []
  const events = []
  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      dataset: {},
      attributes: new Map(),
      textContent: '',
      style: {
        values: new Map(),
        setProperty(k, v) { this.values.set(k, v) },
        removeProperty(k) { this.values.delete(k) },
        getPropertyValue(k) { return this.values.get(k) ?? '' },
      },
      setAttribute(k, v) { this.attributes.set(k, v) },
      remove() {
        const idx = headChildren.indexOf(el)
        if (idx !== -1) headChildren.splice(idx, 1)
      },
    }
    return el
  }
  const head = {
    append(node) { headChildren.push(node) },
    appendChild(node) { headChildren.push(node); return node },
  }
  const body = makeEl('body')
  const document = {
    head,
    body,
    createElement: tag => makeEl(tag),
    dispatchEvent(event) { events.push(event.type) },
  }
  return { document, headChildren, events, body }
}

function createHookHarness() {
  const slots = []
  const effects = []
  const cleanups = []
  let cursor = 0
  const depsEqual = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const hooks = {
    useState(initial) {
      const idx = cursor++
      if (!(idx in slots)) slots[idx] = typeof initial === 'function' ? initial() : initial
      return [slots[idx], (next) => { slots[idx] = typeof next === 'function' ? next(slots[idx]) : next }]
    },
    useRef(initial) {
      const idx = cursor++
      if (!(idx in slots)) slots[idx] = { current: initial }
      return slots[idx]
    },
    useEffect(fn, deps) {
      const idx = cursor++
      const prev = slots[idx]
      if (!prev || !depsEqual(prev.deps, deps)) {
        slots[idx] = { deps }
        effects.push({ idx, fn })
      }
    },
    useLayoutEffect(fn, deps) {
      hooks.useEffect(fn, deps)
    },
  }
  return {
    hooks,
    render(run) {
      cursor = 0
      effects.length = 0
      run()
      for (const { idx, fn } of effects.splice(0)) {
        cleanups[idx]?.()
        const cleanup = fn()
        cleanups[idx] = typeof cleanup === 'function' ? cleanup : undefined
      }
    },
    unmount() {
      for (let i = cleanups.length - 1; i >= 0; i -= 1) {
        cleanups[i]?.()
        cleanups[i] = undefined
      }
    },
  }
}

test('useMentions mounts and updates without throwing ReferenceError or emitting ds-bot:user-stylesheet', () => {
  const dom = createFakeDom()
  const harness = createHookHarness()
  const fnSource = extractFunction(APP_SOURCE, 'useMentions')
  const useMentions = runInNewContext(`(${fnSource})`, {
    ...harness.hooks,
    document: dom.document,
    Event: class Event { constructor(type) { this.type = type } },
    MENTION_ORIGIN: 'https://bot.mention.invalid/',
    installStyles(css, name) {
      const style = dom.document.createElement('style')
      style.dataset.dsBot = name
      style.textContent = css
      dom.document.head.append(style)
      return style
    },
    lookOf: bot => ({ color: bot.color ?? '#4d6bfe', shape: bot.avatar?.shape ?? 'round', image: bot.avatar?.image ?? '' }),
    maskOf: shape => `url("data:image/svg+xml,${shape}")`,
    paintCss: color => color,
    inkText: color => color,
  })

  harness.render(() => useMentions([{ id: 'bot-a', color: '#4d6bfe', avatar: { shape: 'round' } }], 1))
  assert.equal(dom.headChildren.length, 1)
  assert.match(dom.headChildren[0].textContent, /bot\.mention\.invalid\/bot-a/)
  assert.deepEqual(dom.events, [])

  // Updating Bot look re-runs the second effect cleanly without undefined bindings.
  harness.render(() => useMentions([{ id: 'bot-a', color: '#e02135', avatar: { shape: 'square' } }], 2))
  assert.match(dom.headChildren[0].textContent, /#e02135/)
  assert.deepEqual(dom.events, [])

  harness.unmount()
  assert.equal(dom.headChildren.length, 0)
})

test('useTheme dispatches ds-bot:user-stylesheet once when only appearance.css changes and keeps user CSS out of <style>', () => {
  const dom = createFakeDom()
  const harness = createHookHarness()
  const fnSource = extractFunction(APP_SOURCE, 'useTheme')
  const useTheme = runInNewContext(`(${fnSource})`, {
    ...harness.hooks,
    document: dom.document,
    navigator: { platform: 'Win32' },
    Event: class Event { constructor(type) { this.type = type } },
    safeAppearance: () => false,
    onSafeAppearance: () => () => {},
    watchSafeAppearance: () => () => {},
    effectiveBackground,
    readAppearance,
    themesOf,
    allThemes,
    pictureUrl: () => undefined,
    call: async () => undefined,
    themeCss,
    appearanceCss,
    backgroundShown,
    effectsOf,
    layoutOf,
    widthOf,
    flatWidthOf,
    setPinnedPicture,
    paintMode: () => {},
    t: value => value,
  })

  // Initial mount writes <style data-ds-bot="theme"> without firing ds-bot:user-stylesheet.
  const basePrefs = { theme: 'deepseek', appearance: { css: 'body::before{content:"";background:rgb(10,20,30)}' } }
  harness.render(() => useTheme(basePrefs, null, {}, 1))
  assert.equal(dom.headChildren.length, 1)
  const themeStyle = dom.headChildren[0]
  assert.equal(themeStyle.dataset.dsBot, 'theme')
  assert.doesNotMatch(themeStyle.textContent, /rgb\(10,20,30\)/, 'user CSS must never enter <style> text')
  assert.deepEqual(dom.events, [])

  // Changing only appearance.css leaves <style> text identical and dispatches once.
  const changedCssPrefs = { theme: 'deepseek', appearance: { css: 'body::before{content:"";background:rgb(20,180,220)}' } }
  harness.render(() => useTheme(changedCssPrefs, null, {}, 1))
  assert.doesNotMatch(themeStyle.textContent, /rgb\(20,180,220\)/, 'user CSS must never enter <style> text')
  assert.deepEqual(dom.events, ['ds-bot:user-stylesheet'])

  // Re-rendering with unchanged prefs emits no extra event.
  harness.render(() => useTheme({ ...changedCssPrefs, appearance: { ...changedCssPrefs.appearance } }, null, {}, 1))
  assert.deepEqual(dom.events, ['ds-bot:user-stylesheet'])

  // Changing the <style> text (background color) relies on MutationObserver and skips redundant event.
  const changedBgPrefs = {
    theme: 'deepseek',
    appearance: {
      css: 'body::before{content:"";background:rgb(99,88,77)}',
      background: { kind: 'color', color: '#112233', surface: 80 },
    },
  }
  harness.render(() => useTheme(changedBgPrefs, null, {}, 1))
  assert.match(themeStyle.textContent, /#112233/)
  assert.deepEqual(dom.events, ['ds-bot:user-stylesheet'])

  harness.unmount()
  assert.equal(dom.headChildren.length, 0)
})
