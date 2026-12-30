import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { build } from 'esbuild'

import { launchTestBrowser, NO_TEST_BROWSER } from './helpers/test-browser.mjs'

const root = resolve(import.meta.dirname, '../..')
const app = join(root, 'app')

async function bundle(native) {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: app,
      contents: `
        import { createElement as h } from 'react'
        import { createRoot } from 'react-dom/client'
        import { applyFrame, emptyLog } from '../ds-bot/src/client/session-log.js'
        import { CONVERSATION_CSS, SHELL_CSS } from '../ds-bot/src/client/styles.js'
        import { DSH_CONVERSATION_CSS } from '../ds-bot/src/client/styles-dsh.js'
        import { allThemes, themeCss } from '../ds-bot/src/client/themes.js'
        import { UserMessageCell, USER_MESSAGE_CSS } from '../ds-bot/src/client/user-message.js'
        ${native
          ? "import { UserContent } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/UserContent.tsx'"
          : "import { SessionTranscript } from './ui/src/session-chat.js'"}

        const roster = { bots: [], rooms: [], byId: {}, roomsById: {}, prefs: {} }
        const image = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="150" height="80"><rect width="150" height="80" fill="#b1c8d6"/></svg>')
        const renderImages = () => h('img', { src: image, alt: 'Sample image', width: 150, height: 80 })
        const file = name => ({ type: 'file', attachment: { name, bytes: 24576 } })
        const files = [file('Quarterly summary.pdf'), file('Reference notes.txt')]
        const imageBlock = { type: 'image', attachment: { name: 'Sample image', attachmentId: 'sample', previewUrl: image } }
        const text = value => ({ type: 'text', text: value })
        const foldedText = ('A long folded user message that should keep Copy centered on the bubble. ').repeat(26)
        const foldedLinesText = Array.from({ length: 30 }, (_, index) => 'Folded line ' + (index + 1) + ' with enough text to wrap cleanly.').join('\\n')
        const scenarios = {
          single: [files[0], text('Please review.')],
          multiple: [...files, text('Please review.')],
          image: [imageBlock, text('Please review.')],
          text: [text(('A multiline message that should wrap at the configured message width. ').repeat(5))],
          folded: [text(foldedText)],
          foldedLines: [text(foldedLinesText)],
          attachmentOnly: [...files],
        }

        const container = createRoot(document.querySelector('main'))
        const sheet = document.createElement('style')
        document.head.appendChild(sheet)
        window.renderScenario = (surface, layout, scenario, width) => {
          document.body.dataset.btLayout = layout
          document.body.dataset.btRoom = surface === 'desktop' ? '' : 'room'
          document.body.style.setProperty('--bt-msg-w', String(width))
          sheet.textContent = SHELL_CSS + CONVERSATION_CSS + USER_MESSAGE_CSS
            + (surface === 'native' ? DSH_CONVERSATION_CSS : '')
            + themeCss(allThemes().deepseek)
          const time = 1_700_000_000_000
          const data = { source: { kind: 'user' }, seq: 1, time, content: scenarios[scenario] }
          const sessionId = 'sample-session'
          if (surface === 'desktop') {
            const { log } = applyFrame(emptyLog(), {
              type: 'snapshot', header: { id: sessionId }, cursor: 2, hasMore: false,
              records: [
                { type: 'event', event: { type: 'user/message', seq: 1, time, data } },
                { type: 'event', event: { type: 'turn/start', seq: 2, time, data: { turn: 1 } } },
              ],
            })
            container.render(h(SessionTranscript, { key: scenario, log, sessionId, roster, actions: {} }))
          } else {
            const renderFactorySlot = (name, props) => name === 'conversation.chat.user.content'
              ? h(UserContent, { ...props, renderFactorySlot, renderSlot: renderImages, t: key => key })
              : h('span', null, props.text)
            container.render(h(UserMessageCell, {
              key: scenario, node: { kind: 'user', data }, sessionId, useRoster: pick => pick(roster), actions: {},
              renderFactorySlot, renderMessageImages: renderImages,
            }))
          }
        }
      `,
      loader: 'js',
    },
    bundle: true,
    jsx: 'automatic',
    write: false,
    outdir: 'fixture',
    logLevel: 'silent',
    nodePaths: [join(app, 'node_modules')],
    loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' },
    alias: {
      react: join(app, 'node_modules/react'),
      'react-dom': join(app, 'node_modules/react-dom'),
    },
    plugins: [{
      name: 'user-content-primitives',
      setup(builder) {
        builder.onResolve({ filter: /^ds-bot\/deep-view\/(core|fence-languages|react)$/ }, ({ path }) => ({
          path: join(root, 'ds-bot/src/deep-view', `${path.slice('ds-bot/deep-view/'.length)}.js`),
        }))
        builder.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({
          path: native ? 'native' : 'projected', namespace: 'fixture',
        }))
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives(?:\/client)?$|^clsx$/ }, ({ path }) => ({
          path: path === 'clsx' ? 'clsx' : 'native-content', namespace: 'fixture',
        }))
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({
          contents: {
            native: "export * from './ui/src/primitives.js'; export const projectUserText = undefined",
            projected: "export * from './ui/src/primitives.js'; export const projectUserText = text => text",
            'native-content': `
              export { UserMessageBubble } from '@deepseek-ai/dsh-client-ui-primitives/src/client/UserMessageBubble.tsx'
              export { FileTypeIcon, fileExtension } from '@deepseek-ai/dsh-client-ui-primitives/src/client/FileTypeIcon.tsx'
              export { fileSizeText } from '@deepseek-ai/dsh-client-ui-primitives/src/client/file-size.ts'
              export { JsonBlock } from '@deepseek-ai/dsh-client-ui-primitives/src/client/markdown/JsonBlock.tsx'
            `,
            clsx: "export default (...classes) => classes.filter(Boolean).join(' ')",
          }[path],
          resolveDir: app,
        }))
      },
    }],
  })
  return {
    js: outputFiles.find(file => file.path.endsWith('.js')).text,
    css: outputFiles.find(file => file.path.endsWith('.css'))?.text ?? '',
  }
}

const frame = `<meta name="viewport" content="width=device-width,initial-scale=1"><main></main><style>
  body { margin: 0; font: 14px system-ui; background: var(--bt-main); color: var(--bt-ink); }
  main { max-width: 880px; margin: 82px auto 0; width: calc(100% - 96px); }
</style>`
const appCss = readFileSync(join(app, 'ui/src/app.css'), 'utf8').replace(/^@import[^\n]*\n/, '')

async function render(page, surface, layout, scenario, width = .8) {
  await page.evaluate(args => window.renderScenario(...args), [surface, layout, scenario, width])
  await page.locator('.bt-umsg').waitFor({ timeout: 5000 })
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
}

async function measure(page) {
  return page.locator('.bt-umsg').evaluate(row => {
    const rect = selector => row.querySelector(selector)?.getBoundingClientRect().toJSON()
    return {
      row: row.getBoundingClientRect().toJSON(),
      stack: rect('.bt-ustack'),
      attachments: rect('.bt-uattach, [data-message-attachments]'),
      bubble: rect('.bt-ubody, [data-message-bubble]'),
      tool: rect('.bt-utools'),
      foldInsideLine: Boolean(row.querySelector('.bt-ubody-line .bt-fold')),
      folded: Boolean(row.querySelector('[data-folded]')),
      hasMore: Boolean(row.querySelector('.bt-more')),
      overflow: document.documentElement.scrollWidth > innerWidth,
    }
  })
}

async function openFixture(page, fixture, surface) {
  await page.route('**/*', route => route.abort())
  await page.setContent(frame)
  const css = fixture.css + (surface === 'desktop' ? appCss : '')
  if (css) await page.addStyleTag({ content: css })
  await page.addScriptTag({ content: fixture.js })
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async text => { window.copied = text } },
  }))
}

async function checkHoverAndKeyboard(page, surface, layout, label, failures) {
  await page.mouse.move(1, 1)
  await render(page, surface, layout, 'multiple')
  const button = page.locator('.bt-utools button')
  await page.keyboard.press('Tab')
  if (!await button.evaluate(element => element === document.activeElement)) failures.push(`${label} Copy is outside the tab order`)
  await button.evaluate(element => element.blur())
  const { bubble, tool } = await measure(page)
  const y = bubble.top + bubble.height / 2
  await page.mouse.move(bubble.left + 5, y)
  const showing = () => getComputedStyle(document.querySelector('.bt-utools')).opacity === '1'
  await page.waitForFunction(showing, null, { timeout: 2000 })
  await page.mouse.move(tool.left + tool.width / 2, tool.top + tool.height / 2, { steps: 8 })
  if (!await page.evaluate(showing)) failures.push(`${label} Copy disappears on hover transfer`)
  await button.click()
  assert.equal(await page.evaluate(() => window.copied), 'Please review.', label)
  await page.mouse.move(1, 1)
  await button.evaluate(element => element.blur())
}

test('Copy sits beside user text with files and images across chat layouts', async (t) => {
  const browser = await launchTestBrowser()
  if (!browser) return t.skip(NO_TEST_BROWSER)
  const results = []
  const failures = []
  try {
    const bundles = await Promise.all([bundle(false), bundle(true)])
    for (const surface of ['desktop', 'projected', 'native']) {
      const fixture = bundles[Number(surface === 'native')]
      for (const width of [1280, 650]) {
        const page = await browser.newPage({ viewport: { width, height: 800 }, deviceScaleFactor: 2 })
        try {
          await openFixture(page, fixture, surface)
          for (const layout of ['bubble', 'flat']) {
            for (const scenario of ['single', 'multiple', 'image', 'text', 'folded', 'foldedLines', 'attachmentOnly']) {
              const label = `${surface}/${width}/${layout}/${scenario}`
              await render(page, surface, layout, scenario)
              const geometry = await measure(page)
              results.push({ label, ...geometry })
              const { row, stack, attachments, bubble, tool, foldInsideLine, folded, hasMore, overflow } = geometry
              if (overflow || Math.abs(row.right - stack.right) > 1 || stack.width > row.width * .8 + 1) failures.push(`${label} stack bounds`)
              if (attachments && Math.abs(row.right - attachments.right) > 1) failures.push(`${label} attachment bounds`)
              if (foldInsideLine) failures.push(`${label} fold control inside .bt-ubody-line`)
              if (scenario === 'attachmentOnly') {
                if (tool || bubble) failures.push(`${label} unexpected Copy or bubble`)
                continue
              }
              assert.ok(tool && bubble, label)
              const dy = (tool.top + tool.height / 2) - (bubble.top + bubble.height / 2)
              const gap = bubble.left - tool.right
              if (Math.abs(dy) > 1 || gap < 0 || gap > 8) failures.push(`${label} Copy center Δ${dy.toFixed(1)}px, gap ${gap.toFixed(1)}px`)
              if (Math.abs(row.right - bubble.right) > 1) failures.push(`${label} bubble right edge`)
              if (scenario === 'text' && Math.abs(bubble.width - row.width * .8) > 1) failures.push(`${label} text width ${bubble.width}px`)
              if (scenario === 'folded' || scenario === 'foldedLines') {
                if (!folded || !hasMore) failures.push(`${label} did not enter folded state`)
                await page.locator('.bt-more').click()
                await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
                const expanded = await measure(page)
                if (expanded.folded || !expanded.hasMore) failures.push(`${label} did not expand`)
                if (expanded.foldInsideLine) failures.push(`${label} expanded fold control inside .bt-ubody-line`)
                const expDy = (expanded.tool.top + expanded.tool.height / 2) - (expanded.bubble.top + expanded.bubble.height / 2)
                const expGap = expanded.bubble.left - expanded.tool.right
                if (Math.abs(expDy) > 1 || expGap < 0 || expGap > 8) failures.push(`${label} expanded Copy center Δ${expDy.toFixed(1)}px, gap ${expGap.toFixed(1)}px`)
              }
              if (process.env.DSBOT_COPY_CAPTURE && surface === 'desktop' && layout === 'bubble' && scenario === 'multiple') {
                await page.mouse.move(bubble.right - 8, bubble.top + bubble.height / 2)
                await page.waitForFunction(() => getComputedStyle(document.querySelector('.bt-utools')).opacity === '1')
                await page.screenshot({ path: `${process.env.DSBOT_COPY_CAPTURE}-${width === 1280 ? 'wide' : 'narrow'}.png`, animations: 'disabled' })
              }
            }
            await checkHoverAndKeyboard(page, surface, layout, `${surface}/${width}/${layout}`, failures)
            await render(page, surface, layout, 'text', 1)
            const full = await measure(page)
            if (full.tool.left < full.row.left - 1 || full.bubble.width < full.row.width * .9 || full.overflow) {
              failures.push(`${surface}/${width}/${layout} maximum width bounds`)
            }
          }
        } finally {
          await page.close()
        }
      }
      const touch = await browser.newPage({ viewport: { width: 650, height: 800 }, isMobile: true, hasTouch: true })
      try {
        await openFixture(touch, fixture, surface)
        assert.equal(await touch.evaluate(() => matchMedia('(hover: none)').matches), true)
        for (const layout of ['bubble', 'flat']) {
          await render(touch, surface, layout, 'attachmentOnly')
          await render(touch, surface, layout, 'multiple')
          const { bubble, tool } = await measure(touch)
          assert.equal(tool.width, 44)
          await touch.touchscreen.tap(bubble.left + bubble.width / 2, bubble.top + bubble.height / 2)
          assert.equal(await touch.locator('.bt-utools').getAttribute('data-open'), 'true')
          await touch.touchscreen.tap(5, 5)
          assert.equal(await touch.locator('.bt-utools').getAttribute('data-open'), null)
        }
      } finally {
        await touch.close()
      }
    }
  } finally {
    await browser.close()
  }
  if (process.env.DSBOT_COPY_CAPTURE) console.log(JSON.stringify(results))
  assert.deepEqual(failures, [])
})
