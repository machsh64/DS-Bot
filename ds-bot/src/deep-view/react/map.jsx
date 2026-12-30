import React, { useEffect, useMemo, useRef, useState } from "react";
import { resolveCssColors } from "../css-color.js";
import { AskButton } from "./ask.jsx";
import { MAP_ORIGIN, mapErrorKind, mapTransformRequest } from "./map-source.js";
import { english, useDvuiColorScheme } from "./ui.jsx";
const MAP_STYLE_LIGHT = `${MAP_ORIGIN}/styles/liberty`;
const MAP_STYLE_DARK = `${MAP_ORIGIN}/styles/dark`;
const DEFAULT_MAP_STYLE = MAP_STYLE_LIGHT;
const MAP_ATTRIBUTION = [
  ["OpenFreeMap", "https://openfreemap.org"],
  ["\xA9 OpenMapTiles", "https://www.openmaptiles.org/"],
  ["\xA9 OpenStreetMap contributors", "https://www.openstreetmap.org/copyright"]
];
function mapStyleFor(scheme) {
  return scheme === "dark" ? MAP_STYLE_DARK : MAP_STYLE_LIGHT;
}
function mapColorScheme(element) {
  const cardScheme = element?.closest?.(".dvui-root")?.getAttribute("data-dvui-scheme");
  if (cardScheme === "dark" || cardScheme === "light") return cardScheme;
  if (typeof window === "undefined") return "light";
  try {
    const probe = element ?? (typeof document === "undefined" ? null : document.documentElement);
    const declared = probe === null ? "" : String(getComputedStyle(probe).colorScheme ?? "");
    if (/\bdark\b/.test(declared)) return "dark";
    if (/\blight\b/.test(declared)) return "light";
  } catch {
  }
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    const hint = `${root.getAttribute("data-theme") ?? ""} ${root.getAttribute("data-color-scheme") ?? ""} ${root.className ?? ""}`.toLowerCase();
    if (/\bdark\b/.test(hint)) return "dark";
    if (/\blight\b/.test(hint)) return "light";
  }
  try {
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches === true ? "dark" : "light";
  } catch {
    return "light";
  }
}
const MAP_ROUTE_SOURCE = "dvui-map-routes";
const MAP_ROUTE_LAYER = "dvui-map-routes-line";
const isLngLat = (value) => Array.isArray(value) && value.length === 2 && value.every((part) => typeof part === "number" && Number.isFinite(part));
const isLocation = (value) => value !== null && typeof value === "object" && typeof value.id === "string" && value.id !== "" && typeof value.label === "string" && isLngLat(value.coordinates);
function mapData(node) {
  const locations = (Array.isArray(node.locations) ? node.locations : []).filter(isLocation);
  const routes = (Array.isArray(node.routes) ? node.routes : []).filter((route) => route !== null && typeof route === "object" && Array.isArray(route.coordinates) && route.coordinates.length >= 2 && route.coordinates.every(isLngLat));
  const center = isLngLat(node.center) ? [node.center[0], node.center[1]] : locations.length > 0 ? [locations[0].coordinates[0], locations[0].coordinates[1]] : void 0;
  const zoom = typeof node.zoom === "number" && Number.isFinite(node.zoom) ? Math.max(0, Math.min(22, node.zoom)) : locations.length <= 1 ? 4 : 3;
  return { locations, routes, center, zoom };
}
function routesToGeoJSON(routes) {
  return {
    type: "FeatureCollection",
    features: routes.map((route) => ({
      type: "Feature",
      geometry: { type: "LineString", coordinates: route.coordinates.map((pair) => [pair[0], pair[1]]) },
      properties: { label: typeof route.label === "string" ? route.label : "" }
    }))
  };
}
const ROUTE_LINE_COLOR = [["--dvui-accent-fg", "#2563eb"]];
function lineColor(element) {
  return resolveCssColors(element, ROUTE_LINE_COLOR)[0];
}
import { loadMapLibre } from "./map-loader.js";
function webglAvailable() {
  if (typeof document === "undefined" || typeof WebGLRenderingContext === "undefined" && typeof WebGL2RenderingContext === "undefined") return true;
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    if (gl === null) return false;
    gl.getExtension?.("WEBGL_lose_context")?.loseContext();
    return true;
  } catch {
    return false;
  }
}
function MapView({ node, lookup, setInput, t = english, editable = true, ask }) {
  const id = typeof node.id === "string" ? node.id : "";
  const data = useMemo(() => mapData(node), [node]);
  const geo = useMemo(() => routesToGeoJSON(data.routes), [data.routes]);
  const selected = (() => {
    try {
      return id !== "" ? lookup(id) : void 0;
    } catch {
      return void 0;
    }
  })();
  const selectedId = typeof selected === "string" && selected !== "" ? selected : null;
  const selectedLocation = data.locations.find((location) => location.id === selectedId) ?? null;
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  const hostRef = useRef(null);
  const mapRef = useRef(null);
  const markersRef = useRef([]);
  const readyRef = useRef(false);
  const geoRef = useRef(geo);
  geoRef.current = geo;
  const selectRef = useRef(() => {
  });
  const [failure, setFailure] = useState(null);
  const failureRef = useRef(null);
  failureRef.current = failure;
  const choose = (location) => {
    if (id === "" || !editable) return;
    setInput(id, selectedId === location.id ? "" : location.id);
  };
  selectRef.current = choose;
  const syncRoutes = () => {
    const map = mapRef.current;
    if (!map || !readyRef.current || failureRef.current !== null) return;
    try {
      const source = map.getSource(MAP_ROUTE_SOURCE);
      if (source?.setData !== void 0) source.setData(geoRef.current);
      else map.addSource(MAP_ROUTE_SOURCE, { type: "geojson", data: geoRef.current });
      if (map.getLayer?.(MAP_ROUTE_LAYER) == null) {
        map.addLayer({
          id: MAP_ROUTE_LAYER,
          type: "line",
          source: MAP_ROUTE_SOURCE,
          layout: { "line-cap": "round", "line-join": "round" },
          paint: { "line-color": lineColor(hostRef.current), "line-width": 3, "line-opacity": 0.85 }
        });
      }
    } catch {
    }
  };
  const docScheme = useDvuiColorScheme();
  const [cardThemeTick, setCardThemeTick] = useState(0);
  useEffect(() => {
    const card = hostRef.current?.closest?.(".dvui-root") ?? null;
    if (card === null) return void 0;
    let scheme = mapColorScheme(hostRef.current);
    const onChange = () => {
      const next = mapColorScheme(hostRef.current);
      if (next === scheme) return;
      scheme = next;
      setCardThemeTick((tick) => tick + 1);
    };
    const observer = typeof MutationObserver === "function" ? new MutationObserver(onChange) : void 0;
    observer?.observe(card, { attributes: true, attributeFilter: ["data-dvui-scheme", "style"] });
    return () => {
      observer?.disconnect();
    };
  }, []);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return void 0;
    let cancelled = false;
    const subscriptions = [];
    const markers = [];
    let map = null;
    setFailure(null);
    failureRef.current = null;
    readyRef.current = false;
    void (async () => {
      let lib;
      try {
        lib = await loadMapLibre();
      } catch {
        if (!cancelled) setFailure("init");
        return;
      }
      if (cancelled) return;
      if (!webglAvailable()) {
        if (!cancelled) setFailure("init");
        return;
      }
      try {
        map = new lib.Map({
          container: host,
          style: mapStyleFor(mapColorScheme(host)),
          ...data.center !== void 0 ? { center: data.center } : {},
          zoom: data.zoom,
          // Scrolling past a map scrolls the page; pinching, two fingers or the buttons move the map.
          cooperativeGestures: true,
          attributionControl: false,
          locale: {
            "Map.Title": t("Map"),
            "Marker.Title": t("Map marker"),
            "NavigationControl.ZoomIn": t("Zoom in"),
            "NavigationControl.ZoomOut": t("Zoom out"),
            "NavigationControl.ResetBearing": t("Reset bearing to north")
          },
          transformRequest: mapTransformRequest
        });
      } catch {
        if (!cancelled) setFailure("init");
        return;
      }
      if (cancelled) {
        try {
          map.remove();
        } catch {
        }
        return;
      }
      mapRef.current = map;
      const fail = () => {
        failureRef.current = "style";
        setFailure("style");
      };
      let styleLoaded = false;
      let tilesDrawn = 0;
      let tilesFailed = 0;
      subscriptions.push(
        map.on("style.load", () => {
          styleLoaded = true;
        }),
        // 'load' waits for the first tiles; one lost tile must not hide the others.
        map.on("error", (event) => {
          if (cancelled || readyRef.current) return;
          const kind = mapErrorKind(event, styleLoaded);
          if (kind === "map") fail();
          else if (kind === "tile") tilesFailed += 1;
        }),
        map.on("data", (event) => {
          if (event.tile?.state === "loaded") tilesDrawn += 1;
        }),
        map.on("load", () => {
          if (cancelled || failureRef.current !== null) return;
          if (tilesFailed > 0 && tilesDrawn === 0) {
            fail();
            return;
          }
          readyRef.current = true;
          try {
            map?.addControl(new lib.NavigationControl({ showCompass: false }), "top-right");
          } catch {
          }
          syncRoutes();
        })
      );
      for (const location of data.locations) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "dvui-map-pin";
        button.disabled = !editable;
        button.setAttribute("aria-label", location.label);
        button.setAttribute("aria-pressed", location.id === selectedRef.current ? "true" : "false");
        button.setAttribute("title", location.label);
        button.addEventListener("click", (event) => {
          event.stopPropagation();
          selectRef.current(location);
        });
        try {
          const marker = new lib.Marker({ element: button }).setLngLat([location.coordinates[0], location.coordinates[1]]).addTo(map);
          markers.push({ button, location, marker });
        } catch {
        }
      }
      markersRef.current = markers;
    })();
    return () => {
      cancelled = true;
      readyRef.current = false;
      for (const { marker } of markers) {
        try {
          marker.remove();
        } catch {
        }
      }
      markersRef.current = [];
      for (const subscription of subscriptions) {
        try {
          subscription.unsubscribe();
        } catch {
        }
      }
      mapRef.current = null;
      if (map) {
        try {
          map.remove();
        } catch {
        }
      }
    };
  }, [data, editable, docScheme, cardThemeTick]);
  useEffect(() => {
    syncRoutes();
  }, [geo]);
  useEffect(() => {
    for (const { button, location } of markersRef.current) {
      button.setAttribute("aria-pressed", location.id === selectedId ? "true" : "false");
    }
  }, [selectedId]);
  return <div className="dvui-map">
    {node.label !== void 0 ? <div className="dvui-input-label">{node.label}</div> : null}
    <div className="dvui-map-frame">
      <div ref={hostRef} className="dvui-map-host" />
      {failure !== null ? <div className="dvui-map-notice" role="status">
        <span>{t(failure === "init" ? "Map is unavailable in this environment." : "Map failed to load.")}</span>
        {data.locations.length > 0 ? <small>{t("You can still pick a location below.")}</small> : null}
      </div> : null}
    </div>
    {
    /* The attribution is a licence requirement, so it is literal text and stays visible even when the map fails. */
  }
    <div className="dvui-map-attribution">{MAP_ATTRIBUTION.map(([name, url]) => <a key={url} href={url} target="_blank" rel="noopener noreferrer">{name}</a>)}</div>
    {selectedLocation !== null ? <div className="dvui-map-detail">
      <span role="status">
        <span>{selectedLocation.label}</span>
        {typeof selectedLocation.detail === "string" && selectedLocation.detail !== "" ? <span>{selectedLocation.detail}</span> : null}
      </span>
      <AskButton ask={ask} element={{ label: selectedLocation.label, detail: selectedLocation.detail }} t={t} />
    </div> : null}
    {data.locations.length > 0 ? <div className="dvui-map-locations" role="group" aria-label={t("Locations")}>
      {data.locations.map((location) => <span key={location.id} className="dvui-map-place">
        <button
    type="button"
    className="dvui-map-location"
    aria-pressed={location.id === selectedId}
    title={typeof location.detail === "string" ? location.detail : void 0}
    disabled={!editable}
    onClick={() => choose(location)}
  >{location.label}</button>
        <AskButton ask={ask} element={{ label: location.label, detail: location.detail }} t={t} />
      </span>)}
    </div> : null}
  </div>;
}
export {
  DEFAULT_MAP_STYLE,
  MAP_ATTRIBUTION,
  MAP_ROUTE_LAYER,
  MAP_ROUTE_SOURCE,
  MAP_STYLE_DARK,
  MAP_STYLE_LIGHT,
  MapView,
  mapColorScheme,
  mapData,
  mapStyleFor,
  routesToGeoJSON
};
