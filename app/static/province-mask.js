// Province focus on /preview: the province picked is outlined in red and glows, the rest of the map
// is dimmed. In 2D a dark mask over the buildings does it; in 3D the extrusions stand above any
// ground fill, so each building outside the province is also greyed through feature-state
// ({outOf: "VN-HN"}), worked out here from its tile geometry (MapLibre's `within` skips polygons).
// The state names the province, so switching never has to clear states (MapLibre applies a
// removeFeatureState after the setFeatureState calls of the same frame, wiping them).
// Outlines come from /api/provinces (app/provinces.py, the 34 provinces since 7/2025).

const SRC = "province-focus";
const MASK = "province-mask";
const GLOW = "province-glow";
const LINE = "province-line";
const ROWS = 512;

// ------------------------------------------------------------------ pure geometry (unit-tested)

/** The polygons of a Polygon / MultiPolygon geometry, each a list of rings. */
export function polygonsOf(geometry) {
  if (!geometry) return [];
  return geometry.type === "MultiPolygon" ? geometry.coordinates : geometry.type === "Polygon" ? [geometry.coordinates] : [];
}

/** [w, s, e, n] of a geometry. */
export function bboxOf(geometry) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const poly of polygonsOf(geometry)) for (const ring of poly) for (const [x, y] of ring) {
    if (x < w) w = x; if (x > e) e = x; if (y < s) s = y; if (y > n) n = y;
  }
  return [w, s, e, n];
}

/**
 * A point-in-province test: even-odd ray casting over every ring (holes and islands included), the
 * edges bucketed by horizontal band so a test only reads the edges of its band. ~O(edges / ROWS).
 */
export function containsFn(geometry, rows = ROWS) {
  const [w, s, e, n] = bboxOf(geometry);
  if (!(w < e && s < n)) return () => false;
  const h = (n - s) / rows;
  const bands = Array.from({ length: rows }, () => []);
  for (const poly of polygonsOf(geometry)) for (const ring of poly) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [x1, y1] = ring[j];
      const [x2, y2] = ring[i];
      if (y1 === y2) continue; // a horizontal edge never crosses a horizontal ray
      const lo = Math.max(0, Math.floor((Math.min(y1, y2) - s) / h));
      const hi = Math.min(rows - 1, Math.floor((Math.max(y1, y2) - s) / h));
      const edge = [x1, y1, x2, y2];
      for (let r = lo; r <= hi; r++) bands[r].push(edge);
    }
  }
  return (x, y) => {
    if (x < w || x > e || y < s || y > n) return false;
    const band = bands[Math.min(rows - 1, Math.floor((y - s) / h))];
    let inside = false;
    for (const [x1, y1, x2, y2] of band) {
      if ((y1 > y) !== (y2 > y) && x < ((x2 - x1) * (y - y1)) / (y2 - y1) + x1) inside = !inside;
    }
    return inside;
  };
}

/** The world with the province cut out (its enclaves stay dimmed): a MultiPolygon for a fill. */
export function maskGeometry(geometry) {
  const world = [[-180, -85], [180, -85], [180, 85], [-180, 85], [-180, -85]];
  const polys = polygonsOf(geometry);
  return {
    type: "MultiPolygon",
    coordinates: [[world, ...polys.map((p) => p[0])], ...polys.flatMap((p) => p.slice(1).map((hole) => [hole]))],
  };
}

/** The centre of a feature's bounding box (lng/lat GeoJSON geometry), as the server assigns it. */
export function featureCenter(geometry) {
  const [w, s, e, n] = bboxOf(geometry);
  return Number.isFinite(w) ? [(w + e) / 2, (s + n) / 2] : null;
}

// ------------------------------------------------------------------ map

/**
 * The focus on one province of a map whose buildings are the vector source `source`, layer
 * `layer()` (ids promoted, see main). onChange(feature|null) runs after each pick.
 */
export class ProvinceFocus {
  constructor(map, { source, layer, beforeLayer, onChange }) {
    Object.assign(this, { map, source, layer, beforeLayer, onChange });
    this.collection = null;
    this.feature = null;
    this.contains = null;
    this.seen = new Set(); // promoted ids tested against the current province
    this.timer = null;
    const refresh = () => this.schedule();
    map.on("sourcedata", (e) => { if (e.sourceId === source && e.isSourceLoaded) refresh(); });
    map.on("moveend", refresh);
  }

  async provinces() {
    if (!this.collection) {
      const r = await fetch("/api/provinces");
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
      this.collection = await r.json();
    }
    return this.collection.features;
  }

  get active() { return Boolean(this.feature); }

  /** Pick a province by code (VN-HN …), or none with null. Fits the view to it unless told not to. */
  async select(code, { fit = true } = {}) {
    const features = await this.provinces();
    this.seen.clear();
    this.feature = code ? features.find((f) => f.properties.code === code) || null : null;
    this.contains = this.feature ? containsFn(this.feature.geometry) : null;
    this.ensureLayers();
    if (this.feature && fit) {
      const [w, s, e, n] = this.feature.properties.bbox || bboxOf(this.feature.geometry);
      this.map.fitBounds([[w, s], [e, n]], { padding: 40, duration: 900 });
    }
    this.schedule();
    this.onChange?.(this.feature);
    return this.feature;
  }

  /** (Re)adds the mask and outline layers: after a basemap switch the style lost them. */
  ensureLayers() {
    const map = this.map;
    const data = this.feature
      ? { type: "FeatureCollection", features: [
        { type: "Feature", properties: { kind: "mask" }, geometry: maskGeometry(this.feature.geometry) },
        { type: "Feature", properties: { kind: "outline" }, geometry: this.feature.geometry }] }
      : { type: "FeatureCollection", features: [] };
    if (map.getSource(SRC)) map.getSource(SRC).setData(data);
    else map.addSource(SRC, { type: "geojson", data, tolerance: 0.2 });
    const before = map.getLayer(this.beforeLayer) ? this.beforeLayer : undefined;
    // Under the 3D buildings (they are greyed one by one), over the 2D ones (the mask dims them).
    if (!map.getLayer(MASK)) {
      map.addLayer({ id: MASK, type: "fill", source: SRC, filter: ["==", ["get", "kind"], "mask"],
        paint: { "fill-color": "#140f0a", "fill-opacity": 0.55 } }, before);
    }
    const outline = ["all", ["==", ["get", "kind"], "outline"]];
    if (!map.getLayer(GLOW)) {
      map.addLayer({ id: GLOW, type: "line", source: SRC, filter: outline, layout: { "line-join": "round" },
        paint: { "line-color": "#ff3b30", "line-width": ["interpolate", ["linear"], ["zoom"], 6, 8, 14, 22], "line-blur": ["interpolate", ["linear"], ["zoom"], 6, 6, 14, 14], "line-opacity": 0.6 } });
    }
    if (!map.getLayer(LINE)) {
      map.addLayer({ id: LINE, type: "line", source: SRC, filter: outline, layout: { "line-join": "round" },
        paint: { "line-color": "#e5191b", "line-width": ["interpolate", ["linear"], ["zoom"], 6, 1.8, 14, 3.2] } });
    }
  }

  /** Keeps the outline over layers added after it (landmarks, H3 …). */
  raise() {
    [GLOW, LINE].forEach((id) => { if (this.map.getLayer(id)) this.map.moveLayer(id); });
  }

  /** The paint expression of a building colour: grey once outside the province. */
  color(expr, grey) {
    if (!this.active) return expr;
    return ["case", ["==", ["feature-state", "outOf"], this.feature.properties.code], grey, expr];
  }

  schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.mark(), 120);
  }

  // Each building loaded in a tile, tested once per province: its bbox centre in the province or not.
  mark() {
    const { map, source } = this;
    const layer = this.layer();
    if (!this.contains || !layer || !map.getSource(source)) return;
    const code = this.feature.properties.code;
    for (const f of map.querySourceFeatures(source, { sourceLayer: layer })) {
      if (f.id == null || this.seen.has(f.id)) continue;
      this.seen.add(f.id);
      const c = featureCenter(f.geometry);
      if (!c || !this.contains(c[0], c[1])) map.setFeatureState({ source, sourceLayer: layer, id: f.id }, { outOf: code });
    }
  }

  /** The source was rebuilt (basemap switch, other layer): every building must be tested again. */
  reset() {
    this.seen.clear();
    if (this.feature) this.schedule();
  }
}
