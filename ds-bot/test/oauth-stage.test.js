import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { build as esbuild } from 'esbuild'
import * as sharedStage from '../src/shared/oauth-stage.js'
import * as loopbackPage from '../src/host/oauth-callback-page.js'
import * as cloudPages from '../../cloud-auth/src/oauth-pages.js'

test('ds-bot/src/shared/oauth-stage.js is pure zero-dependency ESM without node:* imports', () => {
  const source = readFileSync(new URL('../src/shared/oauth-stage.js', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
  assert.doesNotMatch(source, /\bimport\s+[\s\S]*?\bfrom\s+['"]/, 'shared oauth-stage must have zero static imports')
  assert.doesNotMatch(source, /from\s+['"]node:/, 'shared oauth-stage must not import Node built-ins')
  assert.doesNotMatch(source, /\brequire\s*\(/, 'shared oauth-stage must not use CommonJS require()')
})

test('shared escapeHtml, NONCE_RE, sanitizeScriptNonce, and parseAcceptLanguage handle edge cases', () => {
  assert.equal(sharedStage.escapeHtml(`<&>"'`), '&lt;&amp;&gt;&quot;&#39;')
  assert.equal(sharedStage.escapeHtml(null), '')
  assert.equal(sharedStage.escapeHtml(undefined), '')

  assert.equal(sharedStage.NONCE_RE.test('AbCdEfGhIjKlMnOpQrStUv'), true)
  assert.equal(sharedStage.sanitizeScriptNonce('AbCdEfGhIjKlMnOpQrStUv'), 'AbCdEfGhIjKlMnOpQrStUv')
  assert.equal(sharedStage.sanitizeScriptNonce('short'), null)
  assert.equal(sharedStage.sanitizeScriptNonce("'unsafe-inline'; script-src *"), null)
  assert.equal(sharedStage.sanitizeScriptNonce(null), null)

  const acceptCases = [
    [undefined, 'en'],
    ['', 'en'],
    ['zh-CN,zh;q=0.9,en;q=0.8', 'zh'],
    ['en-US,en;q=0.9,zh-CN;q=0.5', 'en'],
    ['fr-FR,fr;q=0.9,zh-Hans;q=0.7', 'zh'],
    ['zh-CN;q=0,en;q=0.5', 'en'],
    ['ja-JP,ko-KR;q=0.8', 'en'],
    ['zho,enm', 'en'],
  ]
  for (const [header, expected] of acceptCases) {
    assert.equal(sharedStage.parseAcceptLanguage(header), expected)
    assert.equal(loopbackPage.preferredCallbackLang(header), expected)
    assert.equal(cloudPages.preferredLang({ headers: new Headers(header ? { 'accept-language': header } : {}) }), expected)
  }
})

test('shared Whale SVG constants, favicon data URI, and renderWhaleMark render consistently', () => {
  assert.ok(sharedStage.DSBOT_WHALE_PATHS.includes(sharedStage.WHALE_BODY_PATH))
  assert.ok(sharedStage.DSBOT_WHALE_PATHS.includes(sharedStage.WHALE_BELLY_PATH))
  assert.ok(sharedStage.DSBOT_WHALE_PATHS.includes(sharedStage.WHALE_SHADE_PATH))
  assert.ok(sharedStage.DSBOT_WHALE_PATHS.includes(sharedStage.WHALE_HIGHLIGHT_PATH))
  assert.ok(sharedStage.DSBOT_FAVICON_SVG.includes(sharedStage.DSBOT_WHALE_PATHS))
  assert.equal(
    sharedStage.DSBOT_FAVICON_DATA_URI,
    `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sharedStage.DSBOT_FAVICON_SVG)}`,
  )

  const heroInteractive = sharedStage.renderWhaleMark({ size: 76, badge: 'ok', hero: true, interactive: true })
  assert.match(heroInteractive, /mark-wrap-hero mark-wrap-interactive/)
  assert.match(heroInteractive, /id="dsb-whale"/)
  assert.match(heroInteractive, /id="dsb-eyes"/)
  assert.match(heroInteractive, /id="dsb-whale-tilt"/)
  assert.match(heroInteractive, /<mask id="dsb-whale-eyes-hero">/)
  assert.match(heroInteractive, /mask="url\(#dsb-whale-eyes-hero\)"/)
  assert.match(heroInteractive, /mark-badge-ok/)

  const smallStatic = sharedStage.renderWhaleMark({ size: 26, hero: false, interactive: true })
  assert.match(smallStatic, /class="mark-wrap"/)
  assert.match(smallStatic, /<mask id="dsb-whale-eyes-brand">/)
  assert.match(smallStatic, /mask="url\(#dsb-whale-eyes-brand\)"/)
  assert.doesNotMatch(smallStatic, /id="dsb-whale"/)
  assert.doesNotMatch(smallStatic, /mark-badge/)

  const customMask = sharedStage.renderWhaleMark({ hero: false, maskId: 'custom_mask-1' })
  assert.match(customMask, /<mask id="custom_mask-1">/)
  assert.match(customMask, /mask="url\(#custom_mask-1\)"/)

  const unsafeMask = sharedStage.renderWhaleMark({ hero: true, maskId: '"><script>alert(1)</script>' })
  assert.match(unsafeMask, /<mask id="dsb-whale-eyes-hero">/)
  assert.doesNotMatch(unsafeMask, /<script>/)

  const roundedSize = sharedStage.renderWhaleMark({ size: 48.6, hero: false })
  assert.match(roundedSize, /style="width:49px;height:49px"/)
  assert.match(roundedSize, /width="49" height="49"/)

  const tinySize = sharedStage.renderWhaleMark({ size: 0.2, hero: false })
  assert.match(tinySize, /style="width:1px;height:1px"/)
  assert.match(tinySize, /width="1" height="1"/)

  for (const invalidSize of [0, -12, Number.NaN, Number.POSITIVE_INFINITY, '76" onload="alert(1)', '32', null]) {
    const fallbackMark = sharedStage.renderWhaleMark({ size: invalidSize, hero: false })
    assert.match(fallbackMark, /style="width:76px;height:76px"/)
    assert.match(fallbackMark, /width="76" height="76"/)
    assert.doesNotMatch(fallbackMark, /onload=/)
  }

  // Combining showBrandRow=true with a hero Whale mark must not emit duplicate DOM IDs.
  const combinedHtml = sharedStage.renderOAuthStagePage({
    title: 'Brand + Hero',
    showBrandRow: true,
    bodyHtml: sharedStage.renderWhaleMark({ size: 76, hero: true, interactive: true }),
    scriptNonce: 'AbCdEfGhIjKlMnOpQrStUv',
  })
  assert.match(combinedHtml, /<mask id="dsb-whale-eyes-brand">/)
  assert.match(combinedHtml, /<mask id="dsb-whale-eyes-hero">/)
  const domIds = [...combinedHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1])
  assert.equal(new Set(domIds).size, domIds.length, `expected unique DOM IDs, got duplicates in: ${domIds.join(', ')}`)
})

test('buildInteractiveCanvasScript emits valid, 100% static JS variants with zero dynamic interpolation', () => {
  const desktopScript = sharedStage.buildInteractiveCanvasScript({ includeHandoffControls: false, fallbackViewport: 'desktop' })
  const mobileHandoffScript = sharedStage.buildInteractiveCanvasScript({ includeHandoffControls: true, fallbackViewport: 'mobile' })

  assert.doesNotThrow(() => new vm.Script(desktopScript))
  assert.doesNotThrow(() => new vm.Script(mobileHandoffScript))

  assert.ok(desktopScript.includes('window.innerWidth||640'))
  assert.ok(desktopScript.includes('window.innerHeight||480'))
  assert.ok(desktopScript.includes('h*0.38'))
  assert.ok(!desktopScript.includes('dsb-copy-btn'))
  assert.ok(!desktopScript.includes('md-ripple'))

  assert.ok(mobileHandoffScript.includes('window.innerWidth||390'))
  assert.ok(mobileHandoffScript.includes('window.innerHeight||740'))
  assert.ok(mobileHandoffScript.includes('h*0.34'))
  assert.ok(mobileHandoffScript.includes('dsb-copy-btn'))
  assert.ok(mobileHandoffScript.includes('md-ripple'))

  // Arbitrary unknown options cannot interpolate dynamic strings into the emitted script.
  const injected = sharedStage.buildInteractiveCanvasScript({
    includeHandoffControls: false,
    fallbackViewport: 'alert(1)',
    extra: 'alert(2)',
  })
  assert.equal(injected, desktopScript)
  assert.ok(!injected.includes('alert('))
})

test('buildOAuthStageCss enforces static-CSS boundary and rejects tag breakout or malformed values', () => {
  const validCss = sharedStage.buildOAuthStageCss({
    bodyPadding: '40px 24px 52px',
    stageMaxWidth: '360px',
    markHeroSelector: '.stage-center .mark-hero',
    markHeroMarginBottom: '30px',
    headingMarginBottom: '8px',
    subMarginBottom: '32px',
    extraRootVars: '      --custom: #111;',
    extraDarkRootVars: '        --custom: #eee;',
    extraCss: '    .fallback > summary { color: var(--ink); }',
  })
  assert.ok(validCss.includes('padding: 40px 24px 52px;'))
  assert.ok(validCss.includes('.fallback > summary { color: var(--ink); }'))

  // Reject `<` across every CSS option to prevent closing `</style>` or injecting HTML tags.
  for (const field of [
    'bodyPadding',
    'stageMaxWidth',
    'markHeroSelector',
    'markHeroMarginBottom',
    'headingMarginBottom',
    'subMarginBottom',
    'extraRootVars',
    'extraDarkRootVars',
    'extraCss',
  ]) {
    assert.throws(
      () => sharedStage.buildOAuthStageCss({ [field]: '</style><script>alert(1)</script>' }),
      RangeError,
      `expected ${field} containing "<" to be rejected`,
    )
    assert.throws(
      () => sharedStage.buildOAuthStageCss({ [field]: 123 }),
      TypeError,
      `expected non-string ${field} to be rejected`,
    )
  }

  // Single-value declaration fields reject `;`, `{`, `}`, and newlines; selector rejects `{`, `}`, and newlines.
  assert.throws(() => sharedStage.buildOAuthStageCss({ bodyPadding: '0; background: red' }), RangeError)
  assert.throws(() => sharedStage.buildOAuthStageCss({ stageMaxWidth: '380px } body { display: none' }), RangeError)
  assert.throws(() => sharedStage.buildOAuthStageCss({ markHeroSelector: '.a { color: red } .b' }), RangeError)

  // renderOAuthStagePage propagates the same fail-closed check via cssOptions.
  assert.throws(
    () => sharedStage.renderOAuthStagePage({
      title: 'Test',
      cssOptions: { extraCss: '</style><script>alert(1)</script>' },
    }),
    RangeError,
  )
})

test('cross-package contract: ds-bot loopback and cloud-auth share primitives with zero local duplication', () => {
  assert.strictEqual(loopbackPage.escapeHtml, sharedStage.escapeHtml)
  assert.strictEqual(cloudPages.escapeHtml, sharedStage.escapeHtml)
  assert.strictEqual(cloudPages.DSBOT_FAVICON_SVG, sharedStage.DSBOT_FAVICON_SVG)

  const nonce = 'AbCdEfGhIjKlMnOpQrStUv'
  const loopbackHtml = loopbackPage.renderOAuthCallbackPage({
    ok: true,
    title: 'Signed in',
    body: 'Return to DS Bot',
    lang: 'en',
    scriptNonce: nonce,
  })
  const cloudHtml = cloudPages.renderMobileHandoffPage({
    ok: true,
    targetUrl: 'dsbot://auth/callback?code=c&state=s',
    providerLabel: 'GitHub',
    lang: 'en',
    scriptNonce: nonce,
  })

  // Runtime-specific favicon & layout values stay parameterized cleanly.
  assert.ok(loopbackHtml.includes(`href="${sharedStage.DSBOT_FAVICON_DATA_URI}"`))
  assert.ok(loopbackHtml.includes('padding: 40px 24px 72px;'))
  assert.ok(loopbackHtml.includes('max-width: 380px;'))
  assert.ok(loopbackHtml.includes('window.innerWidth||640'))
  assert.ok(!loopbackHtml.includes('dsb-copy-btn'))

  assert.ok(cloudHtml.includes('href="/dsbot-icon.svg"'))
  assert.ok(cloudHtml.includes('padding: 40px 24px 52px;'))
  assert.ok(cloudHtml.includes('max-width: 360px;'))
  assert.ok(cloudHtml.includes('window.innerWidth||390'))
  assert.ok(cloudHtml.includes('dsb-copy-btn'))
  assert.ok(cloudHtml.includes('md-ripple'))

  // Neither consumer defines local copies of shared helpers, Whale paths, or canvas loop.
  const loopbackSrc = readFileSync(new URL('../src/host/oauth-callback-page.js', import.meta.url), 'utf8')
  const cloudSrc = readFileSync(new URL('../../cloud-auth/src/oauth-pages.js', import.meta.url), 'utf8')
  for (const [label, src] of [['ds-bot/src/host/oauth-callback-page.js', loopbackSrc], ['cloud-auth/src/oauth-pages.js', cloudSrc]]) {
    assert.doesNotMatch(src, /function\s+escapeHtml\b/, `${label} must not define a local escapeHtml`)
    assert.doesNotMatch(src, /M65\.3 20\.9l5\.1/, `${label} must not duplicate WHALE_BODY_PATH`)
    assert.doesNotMatch(src, /M93\.3 55\.8l1-\.3/, `${label} must not duplicate WHALE_BELLY_PATH`)
    assert.doesNotMatch(src, /function\s+render(?:WhaleMark|HandoffBrandMark)\b/, `${label} must not define a local Whale mark renderer`)
    assert.doesNotMatch(src, /function\s+drawFrame\b/, `${label} must not duplicate the dot-matrix canvas script`)
  }
})

test('cloud-auth/src/index.js bundles cleanly with esbuild resolving ../../ds-bot/src/shared/oauth-stage.js', async () => {
  const entryPoint = fileURLToPath(new URL('../../cloud-auth/src/index.js', import.meta.url))
  const result = await esbuild({
    entryPoints: [entryPoint],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
  })
  assert.equal(result.errors.length, 0)
  assert.equal(result.warnings.length, 0)
  assert.equal(result.outputFiles.length, 1)
  const bundled = result.outputFiles[0].text
  assert.ok(bundled.includes('dsb-whale-eyes-hero'), 'bundle must inline ds-bot/src/shared/oauth-stage.js')
  assert.doesNotMatch(bundled, /from\s+['"]node:/, 'Worker bundle must not reference node:* built-ins')
  assert.doesNotMatch(bundled, /oauth-stage\.js['"]/, 'Worker bundle must inline oauth-stage.js rather than leaving an unresolved import')
})

