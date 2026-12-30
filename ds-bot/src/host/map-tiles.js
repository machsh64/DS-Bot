// Fetches the Deep View map's basemap for the page. The page may only connect to its
// own host, and this way the tile server sees neither the browser nor its headers;
// the request also follows the host's proxy settings. The route answers from one
// fixed server and is not a general proxy.
import { MAP_ORIGIN, MAP_ROUTE } from '../deep-view/react/map-source.js'

const TIMEOUT_MS = 30_000

const refuse = (status, text) => new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } })

// The path must stay on the map server: `//other.host/x` and `\\other.host` parse as another origin.
function upstreamUrl(request) {
  const path = new URL(request.url).searchParams.get('path')
  if (path === null || !path.startsWith('/')) return undefined
  try {
    const url = new URL(path, MAP_ORIGIN)
    return url.origin === MAP_ORIGIN && url.username === '' && url.password === '' ? url : undefined
  } catch {
    return undefined
  }
}

export function createMapRoute({ fetchImpl = (...args) => fetch(...args), timeoutMs = TIMEOUT_MS } = {}) {
  return {
    path: `/${MAP_ROUTE}`,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const url = upstreamUrl(request)
      if (url === undefined) return refuse(400, 'Bad map path')
      const timeout = AbortSignal.timeout(timeoutMs)
      try {
        const response = await fetchImpl(url.href, { redirect: 'error', signal: AbortSignal.any([request.signal, timeout]) })
        if (!response.ok) {
          await response.body?.cancel()
          return refuse(response.status, 'The map server refused the request')
        }
        const body = await response.arrayBuffer()
        const age = response.headers.get('age')
        return new Response(body, {
          status: 200,
          headers: {
            'content-type': response.headers.get('content-type') ?? 'application/octet-stream',
            'cache-control': response.headers.get('cache-control') ?? 'no-cache',
            // How much of that lifetime is already used up: the index of current tiles
            // comes from a cache and goes stale.
            ...(age === null ? {} : { age }),
            // The answer comes from another site but carries this page's origin: opened
            // as a document, it must stay inert.
            'content-security-policy': "default-src 'none'; sandbox",
            'x-content-type-options': 'nosniff',
          },
        })
      } catch {
        return timeout.aborted ? refuse(504, 'The map server did not answer in time') : refuse(502, 'The map server could not be reached')
      }
    },
  }
}

export function install(rt) {
  const { ctx } = rt
  ctx.effect(() => ctx.connection.fetch.register(createMapRoute()), 'ds-bot: map route')
}
