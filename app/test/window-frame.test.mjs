import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { CAPTION_HEIGHT, cssColor, frameOptions, framelessOn, keepVibrancy, materialOf, nativeThemeSource } from '../src/window-frame.mjs'

test('Mica only on Windows 11 22H2 and later, the vibrancy on macOS', () => {
  assert.equal(materialOf('win32', '10.0.22621'), 'mica')
  assert.equal(materialOf('win32', '10.0.26100'), 'mica')
  assert.equal(materialOf('win32', '10.0.22000'), undefined)
  assert.equal(materialOf('win32', '10.0.19045'), undefined)
  assert.equal(materialOf('darwin', '25.0.0'), 'vibrancy')
  assert.equal(materialOf('linux', '6.8.0'), undefined)
})

test('Windows and macOS draw the page under their window controls; Linux keeps its title bar', () => {
  assert.equal(framelessOn('win32'), true)
  assert.equal(framelessOn('darwin'), true)
  assert.equal(framelessOn('linux'), false)
  const caption = { color: '#f9fafb', symbolColor: '#0f1115' }
  assert.deepEqual(frameOptions('win32', 'mica', caption), { titleBarStyle: 'hidden', titleBarOverlay: { height: CAPTION_HEIGHT, ...caption }, backgroundMaterial: 'mica' })
  assert.deepEqual(frameOptions('win32', undefined, caption), { titleBarStyle: 'hidden', titleBarOverlay: { height: CAPTION_HEIGHT, ...caption } })
  const mac = frameOptions('darwin', 'vibrancy', caption)
  assert.equal(mac.titleBarStyle, 'hidden')
  assert.equal(mac.vibrancy, 'sidebar')
  assert.equal(mac.titleBarOverlay, undefined)
  // The 14 px traffic lights sit in the middle of the band.
  assert.equal(mac.trafficLightPosition.y * 2 + 14, CAPTION_HEIGHT)
  assert.deepEqual(frameOptions('linux', undefined, caption), {})
})

test('a minimized or hidden macOS window paints the fill until the vibrancy is back', () => {
  const win = Object.assign(new EventEmitter(), {
    minimized: false, visible: true, calls: [],
    isDestroyed: () => false, isMinimized() { return this.minimized }, isVisible() { return this.visible },
    setVibrancy(value) { this.calls.push(['vibrancy', value]) }, setBackgroundColor(value) { this.calls.push(['background', value]) },
  })
  keepVibrancy(win, () => '#f9fafb')
  win.minimized = true
  win.emit('minimize')
  assert.deepEqual(win.calls.splice(0), [['vibrancy', null], ['background', '#f9fafb']])
  win.minimized = false
  win.emit('restore')
  assert.deepEqual(win.calls.splice(0), [['vibrancy', 'sidebar'], ['background', '#00000000']])
  win.visible = false
  win.emit('hide')
  assert.deepEqual(win.calls.splice(0), [['vibrancy', null], ['background', '#f9fafb']])
})

test('only plain CSS colors reach the caption buttons', () => {
  assert.equal(cssColor('rgba(252, 252, 252, 1)'), true)
  assert.equal(cssColor('rgb(20, 20, 20)'), true)
  assert.equal(cssColor('#f9fafb'), true)
  assert.equal(cssColor('red'), false)
  assert.equal(cssColor('url(x)'), false)
  assert.equal(cssColor(7), false)
})

test('a theme id does not reach the native theme', () => {
  assert.equal(nativeThemeSource('dark'), 'dark')
  assert.equal(nativeThemeSource('system'), 'system')
  assert.equal(nativeThemeSource('moonlight'), undefined)
  assert.equal(nativeThemeSource(null), undefined)
})

test('the Settings scrim dims without backdrop blur over macOS window material (#2619)', () => {
  const css = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  const rule = /html\[data-windows-titlebar\] body\[data-bt-os=macos\]\[data-bt-material=on\] \.bt-ui-dialog-mask\[data-variant="console"\]\{([^}]*)\}/u.exec(css)
  assert.ok(rule, 'the vibrancy override is scoped to the Settings console dialog mask with window material on')
  assert.match(rule[1], /(?:^|;)\s*-webkit-backdrop-filter:\s*none;/u)
  assert.match(rule[1], /(?:^|;)\s*backdrop-filter:\s*none;/u)
  assert.doesNotMatch(rule[1], /\b(?:background|opacity|animation)\b/u)
})

test('the frameless sidebar drag strip reserves space outside its bounds for the toggle', () => {
  const css = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  const rule = /html\[data-windows-titlebar\] body \.bt-leftcol:not\(\[data-left=rail\]\) \.bt-side-top\{([^}]*)\}/u.exec(css)
  assert.ok(rule)
  assert.match(rule[1], /(?:^|;)margin-left:calc\(var\(--bt-caption-start,0px\) \+ 34px\)(?:;|$)/u)
  assert.match(rule[1], /(?:^|;)padding-left:0(?:;|$)/u)
})

test('modal cards, pickers and app-shell dialogs keep a top drag strip in frameless windows', () => {
  const cardCss = readFileSync(new URL('../src/page-card.css', import.meta.url), 'utf8')
  const cardStrip = /:is\(html\[data-windows-titlebar\],html\[data-frame=band\]\):not\(\[data-fullscreen\]\) \.dsb-card-layer::before\{([^}]*)\}/u.exec(cardCss)
  assert.ok(cardStrip, 'page-card.css defines a top drag strip for main and start windows')
  assert.match(cardStrip[1], /position:absolute/)
  assert.match(cardStrip[1], /inset:0 0 auto/)
  assert.match(cardStrip[1], /z-index:1/)
  assert.match(cardStrip[1], /-webkit-app-region:drag/)
  assert.match(cardStrip[1], /app-region:drag/)

  const cardBox = /\.dsb-card\{([^}]*)\}/u.exec(cardCss)
  assert.ok(cardBox)
  assert.match(cardBox[1], /position:relative/)
  assert.match(cardBox[1], /z-index:2/)
  assert.match(cardBox[1], /-webkit-app-region:no-drag/)
  assert.match(cardBox[1], /var\(--dsb-card-top,16px\)/)

  // Start page explicitly sets data-frame="band" when frameless so page-card.css matches it.
  const startJs = readFileSync(new URL('../src/start/start.js', import.meta.url), 'utf8')
  assert.match(startJs, /root\.dataset\.frame = next\.frame === 'system' \? 'system' : 'band'/u)

  const appCss = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  const drawerStrip = /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) \.dsb-drawer-scrim::before\{([^}]*)\}/u.exec(appCss)
  assert.ok(drawerStrip, 'app.css defines a top drag strip for the mobile drawer scrim')
  assert.match(drawerStrip[1], /z-index:1/)
  assert.match(drawerStrip[1], /-webkit-app-region:drag/)
  assert.match(drawerStrip[1], /app-region:drag/)

  // Unified Dialog masks (modals, shortcuts, presets, feedback, sign-in, lightbox) own the frameless drag strip centrally in ui/dialog.js.
  const dialogJs = readFileSync(new URL('../../ds-bot/src/client/ui/dialog.js', import.meta.url), 'utf8')
  const dialogStrip = /:where\(:is\(html\[data-windows-titlebar\],html\[data-platform=darwin\]\):not\(\[data-fullscreen\]\) \.bt-ui-dialog-mask:not\(\[data-has-scrim\]\)\)::before,:where\(:is\(html\[data-windows-titlebar\],html\[data-platform=darwin\]\):not\(\[data-fullscreen\]\) \.bt-ui-dialog-mask\[data-has-scrim\]>\[data-bt-dialog-scrim\]\)::before\{([^}]*)\}/u.exec(dialogJs)
  assert.ok(dialogStrip, 'DIALOG_CSS defines a top drag strip for all masked dialogs including lightbox and modals')
  assert.match(dialogStrip[1], /z-index:1/)
  assert.match(dialogStrip[1], /-webkit-app-region:drag/)
  assert.match(dialogStrip[1], /app-region:drag/)
  assert.match(dialogJs, /:where\(\.bt-ui-dialog\)\{[^}]*z-index:2[^}]*-webkit-app-region:no-drag;app-region:no-drag/)

  assert.match(appCss, /\.dsb-lightbox>:is\(\.dsb-lightbox-close,\.dsb-lightbox-save\)\{[^}]*z-index:3[^}]*-webkit-app-region:no-drag/)
  assert.match(appCss, /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) \.dsb-lightbox>:is\(\.dsb-lightbox-close,\.dsb-lightbox-save\)\{top:calc\(var\(--bt-titlebar-h,var\(--dsb-band\)\) \+ 12px\)\}/)
})

test('side panels and panes do not double-offset Windows caption buttons horizontally below the caption band', () => {
  const appCss = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  const stylesJs = readFileSync(new URL('../../ds-bot/src/client/styles.js', import.meta.url), 'utf8')
  // styles.js already shifts .bt-panel and .bt-pane below the Windows caption bar via padding-top.
  assert.match(stylesJs, /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) :is\(\.bt-pane,\.bt-panel\)\{[^}]*padding-top:var\(--bt-caption-band\)/)
  // Therefore app.css must not also reserve horizontal titlebar button clearance on their top rows.
  assert.doesNotMatch(appCss, /--dsb-buttons-w/)
  assert.doesNotMatch(appCss, /\.bt-panel[^}]*\.bt-drawer-top\{[^}]*padding-right:/)
  assert.doesNotMatch(appCss, /\.bt-panel \.bt-ptabs\{[^}]*padding-right:/)
  assert.doesNotMatch(appCss, /\.bt-pane :is\(\.bt-to,\.bt-create-head\)\{[^}]*padding-right:/)
  // Strip-less drawer top rows breathe cleanly inside the unified 52px top band,
  // Windows keeps a hairline below the OS caption band except in the strip-less details view,
  // and macOS panels reach the window's top edge with no dead caption band.
  assert.equal(CAPTION_HEIGHT, 52)
  assert.match(stylesJs, /:is\(\.bt-drawer-top,\.bt-subhead\)\[data-window-drag\]\{padding-top:11px\}/)
  assert.match(stylesJs, /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) body\[data-bt-os=windows\] \.bt-panel:is\(:not\(\[data-view=details\]\),:has\(>\.bt-ptabs\)\)::before\{border-bottom:\.5px solid var\(--bt-line\);box-sizing:border-box\}/)
  assert.match(stylesJs, /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) body\[data-bt-os=macos\] \.bt-panel\{--bt-caption-band:0px;padding-top:0\}/)
  assert.match(stylesJs, /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) body\[data-bt-os=macos\] \.bt-panel::before\{display:none\}/)
  assert.match(stylesJs, /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) body\[data-bt-os=macos\] \.bt-panel\[data-overlay\]>\.bt-ptabs,html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) body\[data-bt-os=macos\] \.bt-panel\[data-overlay\]>\.bt-panel-view>:is\(\.bt-drawer-top,\.bt-subhead\)\{padding-left:calc\(var\(--bt-caption-start,76px\) \+ 12px\)\}/)
  assert.match(stylesJs, /html\[data-windows-titlebar\] body\[data-bt-os=macos\] \.bt-panel>\[data-window-drag\],html\[data-windows-titlebar\] body\[data-bt-os=macos\] \.bt-panel>\.bt-panel-view>\[data-window-drag\]\{-webkit-app-region:drag;app-region:drag\}/)
  const startCss = readFileSync(new URL('../src/start/start.css', import.meta.url), 'utf8')
  const cardCss = readFileSync(new URL('../src/page-card.css', import.meta.url), 'utf8')
  assert.match(startCss, /\.band\{[^}]*height:52px/)
  assert.match(cardCss, /--dsb-card-top:var\(--bt-titlebar-h,52px\)/)
})

test('floating header pill keeps optical vertical balance with synced fade mask and scroll clearances', () => {
  const appCss = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  assert.match(appCss, /\.dsb-head\{[^}]*padding:16px 0 0/)
  assert.match(appCss, /\.dsb-head::before\{[^}]*height:calc\(84px \+ env\(safe-area-inset-top,0px\)\);background:linear-gradient\(to bottom,var\(--bt-main\) 0%,var\(--bt-main\) calc\(34px \+ env\(safe-area-inset-top,0px\)\),color-mix\(in srgb,var\(--bt-main\) 78%,transparent\) calc\(59px \+ env\(safe-area-inset-top,0px\)\),color-mix\(in srgb,var\(--bt-main\) 0%,transparent\) 100%\)/)
  assert.match(appCss, /\.dsb-head\{padding-top:calc\(16px \+ env\(safe-area-inset-top,0px\)\)\}/)
  assert.match(appCss, /\.dsb-scroll\{padding:calc\(76px \+ env\(safe-area-inset-top,0px\)\)/)
  assert.match(appCss, /body\[data-bt-goal\] \.dsb-main:not\(\[data-classic\]\) \.dsb-scroll\{padding-top:calc\(102px \+ env\(safe-area-inset-top,0px\)\)\}/)
  assert.match(appCss, /body\[data-bt-goal="2"\] \.dsb-main:not\(\[data-classic\]\) \.dsb-scroll\{padding-top:calc\(132px \+ env\(safe-area-inset-top,0px\)\)\}/)
  assert.match(appCss, /\.dsb-head-conn\{[^}]*top:calc\(16px \+ env\(safe-area-inset-top,0px\)\)/)
  assert.match(appCss, /\.dsb-mobile-menu\{[^}]*top:calc\(18px \+ env\(safe-area-inset-top,0px\)\)/)
})

test('chat layout chain locks full viewport height and pins composer to the bottom across Bot switches (#3444)', () => {
  const appCss = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  const sidebarSlotsCss = readFileSync(new URL('../ui/src/sidebar-slots.css', import.meta.url), 'utf8')
  const appJs = readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
  const composerAreaJs = readFileSync(new URL('../ui/src/composer-area.js', import.meta.url), 'utf8')

  const ruleBodies = (css, selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return [...css.matchAll(new RegExp(`(?:^|[}\\n])${escaped}\\{([^}]*)\\}`, 'g'))].map(m => m[1]).join(';')
  }
  const declsOf = (css, selector) => new Set(
    ruleBodies(css, selector).split(';').map(s => s.trim()).filter(Boolean),
  )

  // Viewport roots use overflow:clip and overscroll-behavior:none so focus/scrollIntoView/rubber-banding can never shift .dsb-main or clip the floating header pill.
  const rootDecls = declsOf(appCss, 'html,body,#root')
  assert.ok(rootDecls.has('height:100%'))
  assert.ok(rootDecls.has('overflow:clip'))
  assert.ok(rootDecls.has('overscroll-behavior:none'))

  // .dsb-frame locks row 1 unconditionally to 100% so implicit extra rows can never steal vertical height from .dsb-main.
  const frameDecls = declsOf(appCss, '.dsb-frame')
  assert.ok(frameDecls.has('display:grid'))
  assert.ok(frameDecls.has('grid-template-rows:100%'))
  assert.ok(frameDecls.has('overflow:clip'))

  // .dsb-side and .dsb-main anchor into row 1 at height:100%, and crashed shell overlays stay out of grid flow.
  const sideDecls = declsOf(appCss, '.dsb-side')
  assert.ok(sideDecls.has('grid-row:1'))
  assert.ok(sideDecls.has('height:100%'))
  const mainDecls = declsOf(appCss, '.dsb-main')
  for (const decl of ['grid-row:1', 'display:flex', 'flex-direction:column', 'height:100%', 'min-width:0', 'min-height:0', 'overflow:clip']) {
    assert.ok(mainDecls.has(decl), `.dsb-main missing ${decl}`)
  }
  assert.ok(declsOf(appCss, '.dsb-frame>.dsb-slot-error').has('position:fixed'))

  // .dsb-conversation-seat is a real flex column (not display:contents) so Bot-switch remounts cannot collapse flex height in Chromium.
  assert.doesNotMatch(sidebarSlotsCss, /\.dsb-conversation-seat[^{]*\{[^}]*display\s*:\s*contents/)
  const seatDecls = declsOf(sidebarSlotsCss, '.dsb-conversation-seat')
  for (const decl of ['display:flex', 'flex-direction:column', 'flex:1 1 0%', 'min-width:0', 'min-height:0', 'height:100%', 'overflow:clip']) {
    assert.ok(seatDecls.has(decl), `.dsb-conversation-seat missing ${decl}`)
  }
  assert.ok(declsOf(sidebarSlotsCss, '.dsb-conversation-seat[hidden]').has('display:none'))

  // .dsb-chat avoids contain:style and uses definite 0% flex-basis alongside .dsb-scroll and non-shrinking .dsb-composer-root.
  assert.doesNotMatch(appCss, /\.dsb-chat[^{]*\{[^}]*contain\s*:\s*style/)
  const chatDecls = declsOf(appCss, '.dsb-chat')
  for (const decl of ['display:flex', 'flex-direction:column', 'flex:1 1 0%', 'min-width:0', 'min-height:0', 'overflow:clip']) {
    assert.ok(chatDecls.has(decl), `.dsb-chat missing ${decl}`)
  }
  const scrollDecls = declsOf(appCss, '.dsb-scroll')
  assert.ok(scrollDecls.has('flex:1 1 0%'))
  assert.ok(scrollDecls.has('min-height:0'))
  assert.ok(scrollDecls.has('overscroll-behavior:contain'))
  assert.ok(declsOf(appCss, '.dsb-composer-root').has('flex:none'))
  assert.ok(declsOf(appCss, '.dsb-classic-panels').has('flex:1 1 0%'))
  assert.ok(declsOf(appCss, '.dsb-classic-conversation').has('height:100%'))

  // Composer and clipboard focus paths avoid triggering ancestor scroll.
  const primitivesJs = readFileSync(new URL('../ui/src/primitives.js', import.meta.url), 'utf8')
  assert.match(appJs, /querySelector\('\[data-bt-composer-input\]'\)\?\.focus\?\.\(\{\s*preventScroll:\s*true\s*\}\)/)
  assert.match(composerAreaJs, /field\.current\?\.focus\?\.\(\{\s*preventScroll:\s*true\s*\}\)/)
  assert.doesNotMatch(composerAreaJs, /\.focus\?\.\(\s*\)/)
  assert.doesNotMatch(primitivesJs, /\.focus\(\s*\)/)
})
