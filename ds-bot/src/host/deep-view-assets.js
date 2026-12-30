// Serves the lazy Deep View rich component bundle (`assets/deep-view-rich.js`)
// and the static document page cards run in (`api/bot/deep-view-html-frame.html`),
// so on-demand Flow/Math/Map views and sandboxed `deepui-html` / `{ type: 'html' }`
// cards work offline under strict parent `script-src 'self'` CSP.
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { INLINE_SELF_CONTAINED_CSP_POLICY } from '../deep-view/react/canvas/bootstrap.js'
import { createShellDocument, HASH_SLOT, HTML_SHELL_PATH } from '../deep-view/react/canvas/card-shell.js'
import { createStaticStreamingHtmlDocument } from '../deep-view/react/canvas/stream-bootstrap.js'

export const DEEP_VIEW_RICH_ROUTE = 'api/bot/deep-view-rich.js'
export const DEEP_VIEW_RICH_FILE = new URL('../../assets/deep-view-rich.js', import.meta.url)
export const DEEP_VIEW_HTML_FRAME_ROUTE = HTML_SHELL_PATH.slice(1)
// `sandbox` keeps the document out of this origin wherever it is opened from.
const HTML_FRAME_POLICY = `sandbox allow-scripts; ${INLINE_SELF_CONTAINED_CSP_POLICY}`

export function createDeepViewRichRoute(fileUrl = DEEP_VIEW_RICH_FILE) {
  return {
    path: `/${DEEP_VIEW_RICH_ROUTE}`,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let info
      try { info = await stat(fileUrl) } catch { return new Response('Not found', { status: 404 }) }
      // The URL stays the same when an update rebuilds the asset, so the browser checks
      // the tag on each load instead of keeping a stale copy for a fixed time.
      const etag = `"${info.size.toString(36)}-${Math.trunc(info.mtimeMs).toString(36)}"`
      const headers = { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache', etag }
      if (request?.headers?.get('if-none-match') === etag) return new Response(null, { status: 304, headers })
      return new Response(await readFile(fileUrl), { status: 200, headers })
    },
  }
}

let cachedHtmlFrame = null
function staticHtmlFramePayload() {
  if (cachedHtmlFrame) return cachedHtmlFrame
  const body = createShellDocument(createStaticStreamingHtmlDocument(JSON.stringify(HASH_SLOT)), { hashSlot: HASH_SLOT })
  const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 16)}"`
  cachedHtmlFrame = { body, etag }
  return cachedHtmlFrame
}

export function createDeepViewHtmlFrameRoute() {
  return {
    path: `/${DEEP_VIEW_HTML_FRAME_ROUTE}`,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const { body, etag } = staticHtmlFramePayload()
      const headers = {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': HTML_FRAME_POLICY,
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-cache',
        etag,
      }
      if (request?.headers?.get('if-none-match') === etag) return new Response(null, { status: 304, headers })
      return new Response(body, { status: 200, headers })
    },
  }
}

export function install(rt) {
  const { ctx } = rt
  ctx.effect(() => ctx.connection.fetch.register(createDeepViewRichRoute()), 'ds-bot: deep-view rich asset route')
  ctx.effect(() => ctx.connection.fetch.register(createDeepViewHtmlFrameRoute()), 'ds-bot: deep-view html frame route')
}
