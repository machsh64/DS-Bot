import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

async function launchBrowser() {
  const options = { headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}) }
  try {
    return await chromium.launch(options)
  } catch (error) {
    if (process.env.BROWSER_EXECUTABLE_PATH) throw error
    return chromium.launch({ channel: 'chrome', headless: true }).catch(() => { throw error })
  }
}

test('Back to DS Bot gets its own row only in the expanded Agent footer (#3920)', async t => {
  let browser
  try {
    browser = await launchBrowser()
  } catch (error) {
    if (!process.env.CI && !process.env.BROWSER_EXECUTABLE_PATH && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required for the sidebar return check')
      return
    }
    throw error
  }
  t.after(() => browser.close())
  const page = await browser.newPage()
  // DSH renders the slot with display:contents. The desktop app mounts the button directly.
  await page.setContent(`<!doctype html><style>
    footer {display:flex;width:264px}
  </style>
  <footer id="solo"><div data-slot="sidebar.footer.action" style="display:contents"></div></footer>
  <footer id="shared"><div data-slot="sidebar.footer.action" style="display:contents"></div></footer>
  <footer id="wrapped"><div data-slot="sidebar.footer.action" style="display:contents"></div></footer>
  <footer id="rail" style="width:56px"><div data-slot="sidebar.footer.action" style="display:contents"></div></footer>
  <footer id="desktop"></footer>`)
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
      contents: `
        import { createElement as h, Fragment } from 'react'
        import { createRoot } from 'react-dom/client'
        import { BotReturn, RETURN_CSS } from './src/client/sidebar.js'
        import { DSH_RETURN_CSS } from './src/client/styles-dsh.js'
        import { installCompiledStyles, RETURN_TOKENS } from './src/client/styles.js'
        installCompiledStyles(RETURN_TOKENS + RETURN_CSS + DSH_RETURN_CSS, 'return')
        for (const footer of document.querySelectorAll('footer')) {
          const button = h(BotReturn, {
            wide: footer.id !== 'rail', useSurface: select => select({ mode: 'agent' }),
            useRoster: select => select({ ready: false }), actions: {},
          })
          const wrapped = footer.id === 'wrapped'
          const slotItem = child => wrapped ? h('div', { 'data-slot-item': '', style: { display: 'contents' } }, child) : child
          const extra = footer.id === 'shared' || wrapped ? h('button', null, 'Remote') : null
          const root = createRoot(footer.firstElementChild ?? footer)
          root.render(h(Fragment, null, slotItem(button), extra && slotItem(extra)))
          if (footer.id === 'shared') window.leaveAgent = () => root.render(extra)
        }
      `,
    },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    external: ['@deepseek-ai/dsh-client-ui-primitives'], banner: { js: 'var require = () => ({});' },
  })
  await page.addScriptTag({ content: outputFiles[0].text })
  await page.waitForFunction(() => document.querySelectorAll('.bt-return').length === 5)
  const box = selector => page.locator(selector).boundingBox()
  const solo = await box('#solo .bt-return')
  assert.equal(solo.width, (await box('#solo')).width)
  assert.equal((await box('#shared')).y - solo.y - solo.height, 6, 'leave space before the account row')
  for (const width of [264, 148]) {
    for (const id of ['shared', 'wrapped']) {
      const footer = page.locator('#' + id)
      await footer.evaluate((el, px) => { el.style.width = px + 'px' }, width)
      const button = await footer.locator('.bt-return').boundingBox()
      assert.equal(button.width, width, id)
      const remote = await footer.getByText('Remote').boundingBox()
      assert.equal(remote.y - button.y - button.height, 6, 'leave space before the next plugin')
    }
  }
  assert.ok((await box('#rail .bt-return')).width < (await box('#rail')).width)
  assert.ok((await box('#desktop .bt-return')).width < (await box('#desktop')).width)

  // Leaving Agent mode keeps the other plugin mounted in the same slot.
  await page.evaluate(() => window.leaveAgent())
  await page.locator('#shared .bt-return').waitFor({ state: 'detached' })
  assert.equal(await page.locator('#shared button').innerText(), 'Remote')
  const layout = await page.locator('#shared').evaluate(el => {
    const style = getComputedStyle(el)
    return [style.flexWrap, style.marginBottom]
  })
  assert.deepEqual(layout, ['nowrap', '0px'])
})
