import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { chromium } from 'playwright-core'
import { allThemes, themeCss } from '../../src/client/themes.js'
import { DSH_CONVERSATION_CSS, DSH_SHELL_CSS, dshThemeCss } from '../../src/client/styles-dsh.js'
import { CONVERSATION_CSS, SHELL_CSS } from '../../src/client/styles.js'
import { PASTE_CSS } from '../../src/client/paste-card.js'
import { QUEUE_CSS } from '../../src/client/queue-dock.js'
import { FONT_DIR } from '../../src/host/fonts.js'
import { REPLY_FAMILY } from '../../src/shared/reply-fonts.js'

// Module registration exposes the shipped styles without running the plugin factories.
const moduleCss = (name, paths) => {
  const url = new URL(import.meta.resolve(`@deepseek-ai/${name}/client`))
  const sheets = new Map()
  runInNewContext(readFileSync(url, 'utf8'), {
    window: { __ModuleLoader__: { load({ meta }) {
      for (const [path, sheet] of Object.entries(meta?.().stylesheets ?? {})) sheets.set(path, sheet)
    } } },
  })
  return paths.map(path => {
    const sheet = sheets.get(path)
    assert.ok(sheet, `DSH stylesheet ${name}/${path}`)
    const css = sheet.text({ asset: reference => reference })
    assert.equal(typeof css, 'string')
    return css
  }).join('\n')
}
const tokensCss = moduleCss('dsh-client-ui-theme', ['src/styles/base.css', 'src/styles/gradient-shadow-text.css'])
assert.match(tokensCss, /--dsw-font-markdown-base:/)
const markdownCss = moduleCss('dsh-client-ui-primitives', ['src/client/markdown/MarkdownText.module.css'])
const markdown = markdownCss.match(/\.([\w-]+)\{[^}]*font:var\(--dsw-font-markdown-base\)/)?.[1]
const tableScroll = markdownCss.match(/\.([\w-]+) td\{[^}]*font:var\(--dsw-font-markdown-table\)/)?.[1]

const reply = `<div class="${markdown}">
  <p id="p">Hello 你好，世界 <strong id="strong">粗体 bold</strong> <em id="em">italic 斜体</em> <code id="code">inline()</code></p>
  <h2 id="h2">标题 Heading</h2>
  <div class="${tableScroll}"><table><tr><th id="th">表头</th></tr><tr><td id="td">单元格 cell</td></tr></table></div>
  <pre id="pre"><code>const x = 1</code></pre>
</div>`
const page = (css) => `<!doctype html><html lang="zh-CN"><head><style>${tokensCss}</style><style>${markdownCss}</style><style>${css}</style></head>
<body><div class="bt-bubble">${reply}<span class="bt-fold"><span class="bt-fold-note" id="note">显示全部 · Show all</span></span></div><div class="bt-model-dock"><div class="bt-bubble" id="greeting">你好，我是 Bot。Pick a model</div></div><div class="${markdown}"><p id="outside">Not a reply 不是回复</p></div></body></html>`

async function launchBrowser() {
  const options = { headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}) }
  try {
    return await chromium.launch(options)
  } catch (error) {
    if (process.env.BROWSER_EXECUTABLE_PATH) throw error
    return chromium.launch({ channel: 'chrome', headless: true }).catch(() => { throw error })
  }
}

test('Fei draws Bot replies in its bundled serif under DSH\'s own Markdown styles', async (t) => {
  assert.ok(markdown && tableScroll, 'DSH Markdown classes found')
  let browser
  try {
    browser = await launchBrowser()
  } catch (error) {
    if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required for the reply font check')
      return
    }
    throw error
  }
  try {
    const tab = await browser.newPage()
    const fontRequests = []
    await tab.route('http://dsbot.test/**', async (route) => {
      const { pathname } = new URL(route.request().url())
      if (pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: page(themeCss(allThemes().fei) + dshThemeCss(allThemes().fei)) })
      if (pathname.startsWith('/api/bot/fonts/')) {
        const file = pathname.slice('/api/bot/fonts/'.length)
        fontRequests.push(file)
        return route.fulfill({ contentType: 'font/woff2', body: readFileSync(new URL(file, FONT_DIR)) })
      }
      return route.fulfill({ status: 404, body: '' })
    })
    await tab.goto('http://dsbot.test/')
    const fonts = await tab.evaluate(async () => {
      await document.fonts.ready
      const family = id => getComputedStyle(document.getElementById(id)).fontFamily
      return {
        ...Object.fromEntries(['p', 'strong', 'em', 'h2', 'th', 'td', 'code', 'pre', 'outside', 'note', 'greeting'].map(id => [id, family(id)])),
        bodyVariable: getComputedStyle(document.body).getPropertyValue('--dsw-font-family'),
        replyVariable: getComputedStyle(document.querySelector('.bt-bubble')).getPropertyValue('--dsw-font-family'),
        loaded: [...document.fonts].filter(face => face.status === 'loaded').map(face => `${face.style} ${face.weight} ${face.unicodeRange.startsWith('U+3000') ? 'cjk' : 'latin'}`),
      }
    })
    const serif = `"${REPLY_FAMILY}"`
    for (const id of ['p', 'strong', 'em', 'h2', 'th', 'td', 'greeting']) assert.ok(fonts[id].startsWith(serif), `${id}: ${fonts[id]}`)
    for (const id of ['code', 'pre', 'outside', 'note']) assert.ok(!fonts[id].includes(REPLY_FAMILY), `${id}: ${fonts[id]}`)
    // DSH's own font variable is left alone, so code-block chrome keeps the interface font.
    assert.equal(fonts.replyVariable, fonts.bodyVariable)
    // Latin and Chinese load together, upright and bold, and italic Latin.
    for (const face of ['normal 100 500 latin', 'normal 100 500 cjk', 'normal 600 900 latin', 'normal 600 900 cjk', 'italic 100 500 latin']) {
      assert.ok(fonts.loaded.includes(face), `${face} loaded: ${fonts.loaded.join(', ')}`)
    }
    assert.ok(fontRequests.length > 0)

    // A text font the user set in Settings goes first.
    const custom = await tab.evaluate(() => {
      document.body.style.setProperty('--dsh-font-family-text', '"Reader Font"')
      return getComputedStyle(document.getElementById('p')).fontFamily
    })
    assert.ok(custom.startsWith('"Reader Font"'), custom)
  } finally {
    await browser.close()
  }
})

test('plugin CSS bridges body- and container-scoped --dsh-* tokens onto --bt-* without fallback lock-in', async (t) => {
  let browser
  try {
    browser = await launchBrowser()
  } catch (error) {
    if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required for the CSS variable bridge check')
      return
    }
    throw error
  }
  try {
    const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    const sheet = [SHELL_CSS, DSH_SHELL_CSS, CONVERSATION_CSS, DSH_CONVERSATION_CSS, PASTE_CSS, QUEUE_CSS].join('\n')
    await tab.setContent(`<!doctype html><html><head><style>${sheet}</style><style>
      .dsh_body{--dsh-chat-content-width:960px;--dsh-composer-card-max-width:992px;--dsh-composer-side-clearance:16px;--dsh-composer-dock-inset:8px}
      .dsh_composerStack{--dsh-composer-stack-gap:6px}
      .dsh_flowItem{--dsh-chat-flow-gap:16px}
    </style></head>
    <body style="--dsh-content-font-size:18px;--dsh-font-family-code:'JetBrains Mono',monospace">
      <div class="dsh_body">
        <div data-chat-flow>
          <div class="dsh_flowItem"><div class="bt-bubble" id="bubble">Hello</div></div>
        </div>
        <div class="dsh_composerStack">
          <div class="bt-paste-list" id="paste"></div>
          <div class="bt-queue-dock" id="queue"></div>
        </div>
      </div>
    </body></html>`)
    const actual = await tab.evaluate(() => {
      const bubble = document.getElementById('bubble')
      const paste = document.getElementById('paste')
      const queue = document.getElementById('queue')
      const cs = el => getComputedStyle(el)
      return {
        bubbleFontSize: cs(bubble).fontSize,
        bubbleMono: cs(bubble).getPropertyValue('--bt-mono').trim(),
        flowGap: cs(bubble).getPropertyValue('--bt-flow-gap').trim(),
        pasteMaxW: cs(paste).getPropertyValue('--bt-composer-max-w').trim(),
        pasteSide: cs(paste).getPropertyValue('--bt-composer-side').trim(),
        pasteGap: cs(paste).getPropertyValue('--bt-composer-gap').trim(),
        queueMaxW: cs(queue).getPropertyValue('--bt-composer-max-w').trim(),
        queueInset: cs(queue).getPropertyValue('--bt-composer-dock-inset').trim(),
      }
    })
    assert.equal(actual.bubbleFontSize, '18px', 'body --dsh-content-font-size must reach .bt-bubble')
    assert.match(actual.bubbleMono, /JetBrains Mono/, 'body --dsh-font-family-code must not be shadowed by SHELL_CSS --bt-mono')
    assert.equal(actual.flowGap, '16px', 'container --dsh-chat-flow-gap must reach --bt-flow-gap')
    assert.equal(actual.pasteMaxW, '992px', 'container --dsh-composer-card-max-width must reach .bt-paste-list')
    assert.equal(actual.pasteSide, '16px', 'container --dsh-composer-side-clearance must reach .bt-paste-list')
    assert.equal(actual.pasteGap, '6px', '.composerStack --dsh-composer-stack-gap must reach --bt-composer-gap')
    assert.equal(actual.queueMaxW, '992px', 'container --dsh-composer-card-max-width must reach .bt-queue-dock')
    assert.equal(actual.queueInset, '8px', 'container --dsh-composer-dock-inset must reach .bt-queue-dock')

    // Inside a Bot conversation, DSH_CONVERSATION_CSS aligns --bt-composer-max-w with
    // [data-composer-card] (812px) so .bt-queue-dock never stretches to a wider host 992px measure.
    await tab.setContent(`<!doctype html><html><head><style>${sheet}</style><style>
      .dsh_body{--dsh-chat-content-width:960px;--dsh-composer-card-max-width:992px;--dsh-composer-side-clearance:16px;--dsh-composer-dock-inset:8px;width:1200px}
      .dsh_composerStack{--dsh-composer-stack-gap:6px;width:100%}
      .dsh_composerStack>.dsh_root{width:100%;box-sizing:border-box}
      [data-composer-card]{width:100%;margin:0 auto;box-sizing:border-box}
    </style></head>
    <body>
      <div data-slot="main.conversation">
        <div class="dsh_root">
          <div class="dsh_body">
            <div class="dsh_composerStack">
              <div class="bt-queue-dock" id="conv-queue"><div class="bt-queue-panel">queued</div></div>
              <div class="dsh_root"><div data-composer-card id="conv-card">composer</div></div>
            </div>
          </div>
        </div>
      </div>
    </body></html>`)
    const conv = await tab.evaluate(() => {
      const queue = document.getElementById('conv-queue')
      const card = document.getElementById('conv-card')
      const cs = el => getComputedStyle(el)
      return {
        queueVar: cs(queue).getPropertyValue('--bt-composer-max-w').trim(),
        cardVar: cs(card).getPropertyValue('--bt-composer-max-w').trim(),
        queueWidth: Math.round(queue.getBoundingClientRect().width),
        cardWidth: Math.round(card.getBoundingClientRect().width),
      }
    })
    assert.equal(conv.queueVar, 'min(812px,100%)', 'Bot conversation must align --bt-composer-max-w on .bt-queue-dock')
    assert.equal(conv.cardVar, 'min(812px,100%)', 'Bot conversation must align --bt-composer-max-w on [data-composer-card]')
    assert.equal(conv.cardWidth, 812, 'Bot conversation [data-composer-card] must clamp to 812px')
    assert.equal(conv.queueWidth, 796, 'Bot conversation .bt-queue-dock must clamp to 812px minus 2*8px dock inset (not 976px)')
  } finally {
    await browser.close()
  }
})

test('long quoted user bubbles never overflow .bt-uhost or truncate short quotes under DSH CSS', async (t) => {
  const userMsgSource = readFileSync(new URL('../../src/client/user-message.js', import.meta.url), 'utf8')
  const userMsgLiteral = userMsgSource.match(/export const USER_MESSAGE_CSS = (`(?:[^`\\]|\\.)*`)/)?.[1]
  assert.ok(userMsgLiteral && !userMsgLiteral.includes('${'), 'USER_MESSAGE_CSS template literal found')
  const userMessageCss = runInNewContext(userMsgLiteral)
  const quoteBubbleCss = moduleCss('dsh-client-ui-primitives', [
    'src/client/UserMessageBubble.module.css',
    'src/client/QuotePreview.module.css',
  ])
  const bubbleCls = quoteBubbleCss.match(/\.([\w-]+_bubble)\{[^}]*--dsw-specific-bubble/)?.[1]
  const quoteCls = quoteBubbleCss.match(/\.([\w-]+_quote)\{[^}]*min\(80%,\s*300px\)/)?.[1]
  const sourceCls = quoteBubbleCss.match(/\.([\w-]+_source)\{[^}]*text-overflow:ellipsis/)?.[1]
  const markerCls = quoteBubbleCss.match(/\.([\w-]+_marker)\{[^}]*pointer-events:none/)?.[1]
  assert.ok(bubbleCls && quoteCls && sourceCls && markerCls, 'DSH user bubble and quote classes found')

  let browser
  try {
    browser = await launchBrowser()
  } catch (error) {
    if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required for the quoted user bubble layout check')
      return
    }
    throw error
  }
  try {
    const tab = await browser.newPage({ viewport: { width: 1024, height: 768 } })
    const sheet = [
      tokensCss,
      quoteBubbleCss,
      themeCss(allThemes().deepseek),
      SHELL_CSS,
      DSH_SHELL_CSS,
      CONVERSATION_CSS,
      DSH_CONVERSATION_CSS,
      userMessageCss,
    ].join('\n')
    const longQuote = '这是一段很长的引用文本用于复现长文本引用在折叠和展开状态下的布局溢出问题。'.repeat(25)
    const quoteMarkup = (text) => `<div class="dsh_userStack"><div class="${bubbleCls}" data-message-bubble=""><span class="${quoteCls}" data-quote-preview=""><span class="${markerCls}">“</span><span class="${sourceCls}" data-quote-preview-text="">${text}</span></span></div></div>`
    await tab.setContent(`<!doctype html><html><head><style>${sheet}</style><style>
      body{margin:0;padding:24px;--bt-msg-w:0.8}
      .col{width:748px;margin:0 auto;display:flex;flex-direction:column;gap:16px}
      .col.narrow{width:300px}
      .dsh_userStack{display:flex;flex-direction:column;align-items:flex-end;gap:8px;min-width:0;max-width:min(calc(var(--dsh-chat-content-width,748px) * 0.702),82%)}
    </style></head>
    <body data-ds-dark-theme="">
      <div class="col">
        <div id="folded-long" class="bt-umsg"><div class="bt-ustack"><div class="bt-uhost" data-folded=""><div class="bt-fold-body">${quoteMarkup(longQuote)}</div><span class="bt-fold"><button type="button" class="bt-more">显示全部 · 25,000 字</button></span></div></div></div>
        <div id="unfolded-long" class="bt-umsg"><div class="bt-ustack"><div class="bt-uhost">${quoteMarkup(longQuote)}</div></div></div>
        <div id="short-quote" class="bt-umsg"><div class="bt-ustack"><div class="bt-uhost">${quoteMarkup('简短引用')}</div></div></div>
      </div>
      <div class="col narrow">
        <div id="narrow-folded" class="bt-umsg"><div class="bt-ustack"><div class="bt-uhost" data-folded=""><div class="bt-fold-body">${quoteMarkup(longQuote)}</div><span class="bt-fold"><button type="button" class="bt-more">显示全部 · 25,000 字</button></span></div></div></div>
      </div>
    </body></html>`)

    const geom = await tab.evaluate(() => {
      const box = (el) => {
        const r = el.getBoundingClientRect()
        return { x: r.x, right: r.right, width: r.width, height: r.height }
      }
      const inspect = (id) => {
        const root = document.getElementById(id)
        const ustack = root.querySelector('.bt-ustack')
        const foldBody = root.querySelector('.bt-fold-body')
        const bubble = root.querySelector('[data-message-bubble]')
        const quote = root.querySelector('[data-quote-preview]')
        const source = root.querySelector('[data-quote-preview-text]')
        return {
          umsg: box(root),
          ustack: box(ustack),
          foldBody: foldBody ? box(foldBody) : null,
          bubble: box(bubble),
          quote: box(quote),
          sourceOverflow: source.scrollWidth > source.clientWidth,
          maskImage: foldBody ? getComputedStyle(foldBody).maskImage : null,
        }
      }
      return {
        foldedLong: inspect('folded-long'),
        unfoldedLong: inspect('unfolded-long'),
        shortQuote: inspect('short-quote'),
        narrowFolded: inspect('narrow-folded'),
      }
    })

    for (const [name, g] of Object.entries(geom)) {
      assert.ok(g.bubble.x >= g.umsg.x - 1, `${name}: bubble must not overflow left of message row (${g.bubble.x} < ${g.umsg.x})`)
      assert.ok(g.bubble.right <= g.umsg.right + 1, `${name}: bubble must not overflow right of message row`)
      assert.ok(g.bubble.width <= g.ustack.width + 1, `${name}: bubble (${g.bubble.width}) must stay within .bt-ustack (${g.ustack.width})`)
      assert.ok(g.quote.x >= g.bubble.x && g.quote.right <= g.bubble.right + 1, `${name}: quote must stay visible inside bubble`)
      if (g.foldBody) {
        assert.ok(g.foldBody.width <= g.ustack.width + 1, `${name}: .bt-fold-body (${g.foldBody.width}) must not overflow .bt-ustack (${g.ustack.width})`)
        assert.match(g.maskImage ?? '', /min\(40px,\s*35%\)/, `${name}: short folded mask clamps fade to 35%`)
      }
    }
    assert.ok(geom.foldedLong.bubble.width <= 340, `folded long quote bubble stays tightly sized around 300px quote (got ${geom.foldedLong.bubble.width})`)
    assert.ok(geom.unfoldedLong.bubble.width <= 340, `unfolded long quote bubble stays tightly sized around 300px quote (got ${geom.unfoldedLong.bubble.width})`)
    assert.equal(geom.shortQuote.sourceOverflow, false, 'short standalone quote must not be truncated to 80%')
    assert.ok(geom.narrowFolded.bubble.width <= geom.narrowFolded.umsg.width * 0.8 + 2, 'narrow column folded quote fits within --bt-msg-w')
  } finally {
    await browser.close()
  }
})
