// The basemap reaches the page through the host (`src/host/map-tiles.js`), so the
// page's Content Security Policy keeps `connect-src` at 'self' and the tile server
// never sees the browser. MapLibre asks for the style's own absolute URLs; they
// become a private scheme here and are fetched from the host's route.
const MAP_ORIGIN = "https://tiles.openfreemap.org";
const MAP_ROUTE = "api/bot/map";
const MAP_SCHEME = "dsbot-map";
// A browser opens about six connections to one HTTP/1.1 address, and the chat uses
// the same address. Tiles leave some free, so a stalled map cannot hold up a message.
const MAP_LANES = 3;
let busy = 0;
const waiting = [];
function enterLane(signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  if (busy < MAP_LANES) {
    busy += 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const start = () => {
      signal.removeEventListener("abort", quit);
      resolve();
    };
    const quit = () => {
      waiting.splice(waiting.indexOf(start), 1);
      reject(signal.reason);
    };
    waiting.push(start);
    signal.addEventListener("abort", quit, { once: true });
  });
}
function leaveLane() {
  const next = waiting.shift();
  if (next === undefined) busy -= 1;
  else next();
}
function mapTransformRequest(url) {
  return { url: url.startsWith(`${MAP_ORIGIN}/`) ? `${MAP_SCHEME}://${url.slice(MAP_ORIGIN.length + 1)}` : url };
}
function mapRouteUrl(url, base = document.baseURI) {
  const target = new URL(MAP_ROUTE, base);
  target.searchParams.set("path", `/${url.slice(MAP_SCHEME.length + 3)}`);
  return target.href;
}
// `HttpError` is MapLibre's own AJAXError. Tiles are asked for by its worker, and only
// that type keeps `status` on the way there: a missing tile (404) is an empty area,
// not a failure.
function createMapLoader(HttpError) {
  return async ({ url, type }, { signal }) => {
    await enterLane(signal);
    try {
      const response = await fetch(mapRouteUrl(url), { signal });
      if (!response.ok) throw new HttpError(response.status, response.statusText, url, await response.blob());
      const data = type === "json" ? await response.json() : type === "string" ? await response.text() : await response.arrayBuffer();
      return { data, cacheControl: response.headers.get("cache-control") };
    } finally {
      leaveLane();
    }
  };
}
// What a MapLibre error means while the map loads. Without its style or a source there
// is no map; a missing icon or font leaves one that can be read.
function mapErrorKind(event, styleLoaded) {
  if (event.tile !== undefined) return "tile";
  return !styleLoaded || event.sourceId !== undefined ? "map" : "detail";
}
export {
  MAP_LANES,
  MAP_ORIGIN,
  MAP_ROUTE,
  MAP_SCHEME,
  createMapLoader,
  mapErrorKind,
  mapRouteUrl,
  mapTransformRequest
};
