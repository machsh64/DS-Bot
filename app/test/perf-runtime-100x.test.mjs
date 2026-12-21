import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { test } from 'node:test'
import { BotBrowserGuests } from '../src/bot-browser.mjs'
import { renderHighlightedBlock } from '../ui/src/code-highlight.js'

const appDir = fileURLToPath(new URL('..', import.meta.url))

test('loopback 127.0.0.1 webserver disables gzip compression to eliminate double zlib CPU', () => {
  const yaml = readFileSync(join(appDir, 'engine', 'cordis.patch.yml'), 'utf8')
  assert.match(yaml, /host:\s*127\.0\.0\.1/)
  assert.match(yaml, /compression:\s*none/)
  assert.doesNotMatch(yaml, /compression:\s*gzip/)
})

test('BotBrowserGuests.forget drops partition from configured set so deleted Bots are not resurrected on applyProxy', async () => {
  const fromPartitionCalls = []
  const fakeSession = {
    fromPartition(partition) {
      fromPartitionCalls.push(partition)
      return {
        webRequest: { onBeforeRequest() {} },
        on() {},
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        setDevicePermissionHandler() {},
        setDisplayMediaRequestHandler() {},
        setBluetoothPairingHandler() {},
        setProxy() {},
        async clearStorageData() {},
        async clearCache() {},
      }
    },
  }
  const guests = new BotBrowserGuests({
    session: fakeSession,
    origin: () => 'http://127.0.0.1:12345',
    devTools: false,
  })
  const owner = {}
  guests.storageFor('bot-deleted')
  await guests.forget(owner, 'bot-deleted')
  fromPartitionCalls.length = 0
  await guests.applyProxy(async () => {})
  assert.equal(fromPartitionCalls.length, 0, 'forgotten Bot partition must not be resurrected by applyProxy')
})

test('MarkdownText is memoized and hastCache is enlarged with byte budget', () => {
  const src = readFileSync(join(appDir, 'ui', 'src', 'primitives.js'), 'utf8')
  assert.match(src, /export const MarkdownText = memo\(/)
  assert.match(src, /const MAX_HAST_CACHE = 1024/)
  assert.match(src, /const MAX_HAST_CACHE_CHARS = /)
})

test('SessionTranscript wires 1:1 dsb-vrow virtualization, docTop anchoring, and fast-path SlotOutlet check', () => {
  const src = readFileSync(join(appDir, 'ui', 'src', 'session-chat.js'), 'utf8')
  const css = readFileSync(join(appDir, 'ui', 'src', 'app.css'), 'utf8')
  assert.match(src, /const VIRTUAL_THRESHOLD = 48/)
  assert.match(src, /const VIRTUAL_ROW_GAP_PX = 6/)
  assert.match(src, /useSlotEntries\(registry, CHAT_NODE_SLOT\)/)
  assert.match(src, /className:\s*'dsb-vspacer'/)
  assert.match(src, /className:\s*'dsb-vrow'/)
  assert.match(src, /'data-bt-vrow':\s*wrapVirtualRow === 'committed' \? row\.key : undefined/)
  assert.match(src, /wrapVirtualRow:\s*virtualActive \? 'committed' : null/)
  assert.match(src, /wrapVirtualRow:\s*virtualActive \? 'live' : null/)
  assert.match(src, /docTop:\s*scrollTop \+ viewportTop/)
  assert.match(src, /computeAnchorDrift\(anchorRef\.current, scroller\)/)
  assert.match(src, /setAttribute\('data-bt-virtual', ''\)/)
  assert.match(src, /Math\.round\(virtualLayout\.topPx\) - VIRTUAL_ROW_GAP_PX/)
  assert.match(css, /\.dsb-vrow:empty\{display:none\}/)
  assert.match(css, /\.dsb-scroll\[data-bt-virtual\]\{overflow-anchor:none\}/)
  assert.match(css, /\.dsb-vrow:not\(\[data-vkind="earlier"\]\) :is\([^)]*\.bt-bubble[^)]*\)\{content-visibility:visible;contain-intrinsic-block-size:none;contain-intrinsic-size:none\}/)
})

test('renderHighlightedBlock caches parsed React token arrays for identical highlight HTML', () => {
  const html = '<span class="hljs-keyword">const</span> x = <span class="hljs-number">42</span>\nreturn x'
  const first = renderHighlightedBlock(html)
  const second = renderHighlightedBlock(html)
  assert.equal(first, second, 'repeated renderHighlightedBlock must return cached array reference')
  assert.ok(Array.isArray(first) && first.length > 0)
})
