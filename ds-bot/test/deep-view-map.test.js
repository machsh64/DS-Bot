import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MAP_LANES, MAP_ORIGIN, MAP_ROUTE, MAP_SCHEME, createMapLoader, mapErrorKind, mapRouteUrl, mapTransformRequest } from '../src/deep-view/react/map-source.js'
import { createMapRoute } from '../src/host/map-tiles.js'

const ask = (path, init) => new Request(`http://127.0.0.1:3000/${MAP_ROUTE}?path=${encodeURIComponent(path)}`, init)
const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  delete globalThis.document
})

test('every request for the map server goes to the host, also below a path prefix', () => {
  const tile = mapTransformRequest(`${MAP_ORIGIN}/planet/20261220_pt/3/6/3.pbf`).url
  assert.equal(tile, `${MAP_SCHEME}://planet/20261220_pt/3/6/3.pbf`)
  const url = new URL(mapRouteUrl(tile, 'https://team.example/dsh/'))
  assert.equal(url.origin + url.pathname, `https://team.example/dsh/${MAP_ROUTE}`)
  assert.equal(url.searchParams.get('path'), '/planet/20261220_pt/3/6/3.pbf')
  const font = mapTransformRequest(`${MAP_ORIGIN}/fonts/Noto Sans Regular/0-255.pbf`).url
  assert.equal(new URL(mapRouteUrl(font, 'http://127.0.0.1:3000/')).searchParams.get('path'), '/fonts/Noto Sans Regular/0-255.pbf')
  assert.equal(mapTransformRequest(`${MAP_ORIGIN}.evil.test/x`).url, `${MAP_ORIGIN}.evil.test/x`, 'a look-alike host is not rewritten')
})

test('the map leaves the page policy alone', () => {
  const html = readFileSync(new URL('../../app/ui/index.html', import.meta.url), 'utf8')
  assert.match(html, /connect-src 'self' blob:"/)
})

test('the host fetches from the map server without passing the browser on', async () => {
  const calls = []
  const route = createMapRoute({
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return new Response('tile', { headers: { 'content-type': 'application/x-protobuf', 'cache-control': 'max-age=60', age: '45', 'set-cookie': 'a=b', 'content-encoding': 'identity' } })
    },
  })
  assert.equal(route.path, `/${MAP_ROUTE}`)
  assert.deepEqual(route.methods, ['GET'])
  const response = await route.fetch(ask('/fonts/Noto Sans Regular/0-255.pbf', { headers: { cookie: 'session=1', referer: 'http://127.0.0.1:3000/' } }))
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'tile')
  assert.equal(calls[0].url, `${MAP_ORIGIN}/fonts/Noto%20Sans%20Regular/0-255.pbf`)
  assert.equal(calls[0].init.redirect, 'error')
  assert.equal(calls[0].init.headers, undefined)
  assert.equal(response.headers.get('content-type'), 'application/x-protobuf')
  assert.equal(response.headers.get('cache-control'), 'max-age=60')
  assert.equal(response.headers.get('age'), '45', 'an answer from a cache keeps only the freshness it has left')
  assert.equal(response.headers.get('set-cookie'), null)
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'; sandbox/)
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
})

test('the route is not a general proxy', async () => {
  const route = createMapRoute({ fetchImpl: async () => assert.fail('must not leave the host') })
  for (const path of ['', 'planet', 'https://evil.test/', '//evil.test/x', '/\\evil.test/x', '\\\\evil.test/x', '//user:pw@tiles.openfreemap.org/x', '//tiles.openfreemap.org:8443/x']) {
    assert.equal((await route.fetch(ask(path))).status, 400, path)
  }
  assert.equal((await route.fetch(new Request(`http://127.0.0.1:3000/${MAP_ROUTE}`))).status, 400)
})

test('a missing tile, an unreachable server and a stalled one stay apart', async () => {
  const answer = async options => (await createMapRoute(options).fetch(ask('/planet')))
  assert.equal((await answer({ fetchImpl: async () => new Response('no', { status: 404 }) })).status, 404)
  const down = await answer({ fetchImpl: async () => { throw new TypeError('fetch failed') } })
  assert.equal(down.status, 502)
  assert.equal(down.headers.get('cache-control'), 'no-store')
  const stalled = (_url, { signal }) => new Promise((_resolve, reject) => {
    // Holds the event loop open: the timeout signal alone does not.
    const hold = setInterval(() => {}, 1000)
    signal.addEventListener('abort', () => { clearInterval(hold); reject(signal.reason) })
  })
  assert.equal((await answer({ timeoutMs: 20, fetchImpl: stalled })).status, 504)
})

test('a missing icon does not count as a failed map', () => {
  assert.equal(mapErrorKind({}, false), 'map', 'the style did not load')
  assert.equal(mapErrorKind({ sourceId: 'openmaptiles' }, true), 'map')
  assert.equal(mapErrorKind({ sourceId: 'openmaptiles', tile: {} }, true), 'tile')
  assert.equal(mapErrorKind({}, true), 'detail')
})

test('tiles use a few connections at a time, and one that is given up frees its place', async () => {
  globalThis.document = { baseURI: 'http://127.0.0.1:3000/' }
  const { AJAXError } = await import('maplibre-gl')
  const loadMapResource = createMapLoader(AJAXError)
  const open = []
  globalThis.fetch = (url, { signal }) => new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return }
    open.push({ url, resolve })
    signal.addEventListener('abort', () => reject(signal.reason))
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const controllers = Array.from({ length: MAP_LANES + 3 }, () => new AbortController())
  const loads = controllers.map((controller, index) => {
    const load = loadMapResource({ url: `${MAP_SCHEME}://t/${index}`, type: 'arrayBuffer' }, controller)
    load.catch(() => {})
    return load
  })
  await settle()
  assert.equal(open.length, MAP_LANES)
  controllers[MAP_LANES].abort()
  await assert.rejects(loads[MAP_LANES], { name: 'AbortError' })
  await assert.rejects(loadMapResource({ url: `${MAP_SCHEME}://t/late`, type: 'arrayBuffer' }, controllers[MAP_LANES]), { name: 'AbortError' }, 'a tile given up beforehand does not queue')
  assert.equal(open.length, MAP_LANES, 'giving up a waiting tile opens nothing')
  controllers[0].abort()
  await assert.rejects(loads[0], { name: 'AbortError' })
  await settle()
  assert.equal(open.length, MAP_LANES + 1)
  assert.match(open.at(-1).url, new RegExp(`${encodeURIComponent(`/t/${MAP_LANES + 1}`)}$`), 'the tile that was given up is skipped')
  open[1].resolve(new Response('gone', { status: 404 }))
  // Any other error type loses `status` between MapLibre's worker and the page.
  await assert.rejects(loads[1], error => error instanceof AJAXError && error.status === 404)
  await settle()
  for (const { resolve } of open.slice(2)) resolve(new Response('ok', { headers: { 'cache-control': 'max-age=5' } }))
  const last = await loads.at(-1)
  assert.equal(new TextDecoder().decode(last.data), 'ok')
  assert.equal(last.cacheControl, 'max-age=5')
  await Promise.all([loads[2], loads[MAP_LANES + 1]])
  globalThis.fetch = async () => new Response('{"version":8}')
  assert.deepEqual((await loadMapResource({ url: `${MAP_SCHEME}://styles/dark`, type: 'json' }, new AbortController())).data, { version: 8 })
})

test('MapLibre\'s own styles neither flatten the map nor stretch its pins', async () => {
  const { createRequire } = await import('node:module')
  const { join } = await import('node:path')
  const { DEEP_VIEW_CSS } = await import('../src/deep-view/styles.js')
  const { CONVERSATION_CSS } = await import('../src/client/styles.js')
  const harness = process.env.DSH_HARNESS ?? join(import.meta.dirname, '..', 'dev', 'harness')
  const { JSDOM } = createRequire(join(harness, 'package.json'))('jsdom')
  const { window } = new JSDOM('<div class="bt-q"><div class="dvui-root"><div class="dvui-map"><div class="dvui-map-frame"><div class="dvui-map-host maplibregl-map"><button class="dvui-map-pin maplibregl-marker"></button></div></div></div></div></div>')
  for (const css of [CONVERSATION_CSS, DEEP_VIEW_CSS]) window.document.head.append(Object.assign(window.document.createElement('style'), { textContent: css }))
  const style = selector => window.getComputedStyle(window.document.querySelector(selector))
  assert.equal(style('.dvui-map-host').position, 'absolute')
  assert.equal(parseFloat(style('.dvui-map-pin').minHeight), 0)
  window.close()
})
