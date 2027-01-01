// Building Data Studio — UI logic (vanilla JS, no build step).

import { $, $$, api, bindDropzone, colOptions, esc, fmtBytes, fmtDur, fmtInt, fmtNum, hbars, kpi, loadJSON, previewUrl, reveal, saveJSON, section, toast, uploadFile } from "./util.js";
import { mountH3Check } from "./h3check.js";
import { initDiff, renderDiffReport, setDiffHealth } from "./diff.js";

const GENERATED_HEIGHT = ["height_m", "h_src", "h_outlier"];
const GENERATED_PARTS = ["has_parts", "is_part"];
// When the height rule reads height_m itself, the measured value is kept in h_raw.
const RAW_HEIGHT = "h_raw";
// A file holding this share of a tile schema's own fields (copies aside) gets the schema by default.
const SCHEMA_MIN_SHARE = 0.4;
// Columns app/xlsx.py adds to a staged sheet; small, so they go into the tiles by default.
const SHEET_TILE_ATTRS = ["xlsx_row", "osm_way_id", "buffer_m"];
const CRS_PRESETS = [
  ["EPSG:4326", "EPSG:4326 — WGS 84 (mặc định)"],
  ["EPSG:3857", "EPSG:3857 — Web Mercator"],
  ["EPSG:32648", "EPSG:32648 — WGS 84 / UTM 48N"],
  ["EPSG:32649", "EPSG:32649 — WGS 84 / UTM 49N"],
  ["EPSG:3405", "EPSG:3405 — VN-2000 / UTM 48N"],
  ["EPSG:3406", "EPSG:3406 — VN-2000 / UTM 49N"],
];
const STATUS_LABEL = { queued: "Đang chờ", running: "Đang chạy", done: "Hoàn tất", failed: "Lỗi", cancelled: "Đã huỷ" };
const KIND_LABEL = { convert: "Convert", diff: "So sánh", base: "Base OSM", canonical: "Canonical" };
const TAB_KEY = "building-data-studio.tab.v1";
const PREF_KEY = "building-data-studio.prefs.v1";
const LEGACY_PREF_KEY = "building-converter.prefs.v1"; // before the rename
const DEFAULTS = {
  want_gpkg: true, want_pmtiles: true, want_csv: false, out_dir: "", gpkg_layer: "buildings", gpkg_crs: "EPSG:4326",
  m_per_level: 3.5, default_m: 3.5, min_valid_m: 2, max_valid_m: 500, max_levels: 200, outlier_mode: "fallback",
  decimals: 1, tiles_layer: "buildings", minzoom: 13, maxzoom: 15, drop: "drop-densest", extend_zooms: true,
  simplification: "", max_tile_kb: 500, shared_borders: false, attribution: "", makevalid: false, keep_temp: false,
  shadows: false, shadow_min_height: 0, tier_enabled: true, tier_osm_tags: "",
  small_on: false, small_m2: 10, by_province: true,
};

const state = {
  health: null,
  probe: null,
  sheet: null, // an Excel workbook being set up (kind "sheet"), before it is staged
  staged: null, // the result of staging that sheet; state.probe is then the staged GeoPackage
  jobId: null,
  logSince: 0,
  pollTimer: null,
  tileAttrs: new Set(),
  tileSchemaOn: false,
  catCols: new Set(),
  reportKey: null,
  outputsKey: null,
  prefs: migratePrefs({ ...DEFAULTS, ...loadJSON(PREF_KEY, LEGACY_PREF_KEY) }),
};

// The default height was 4 m until [B-03] set it to 3.5 m (one level): a remembered 4 was the old
// default, moved once (a 4 typed after that stays).
function migratePrefs(prefs) {
  const key = "building-data-studio.default-height-3.5";
  if (loadJSON(key).done) return prefs;
  if (prefs.default_m === 4) {
    prefs.default_m = DEFAULTS.default_m;
    saveJSON(PREF_KEY, prefs);
  }
  saveJSON(key, { done: true });
  return prefs;
}

const savePrefs = (prefs) => saveJSON(PREF_KEY, prefs);

// ------------------------------------------------------------------ init
async function init() {
  setupTabs();
  setupDropzone();
  initDiff({ showJob });
  $("#pathBtn").addEventListener("click", () => openPath($("#pathInput").value));
  $("#pathInput").addEventListener("keydown", (e) => { if (e.key === "Enter") openPath(e.target.value); });
  $("#runBtn").addEventListener("click", runJob);
  $("#analyzeBtn").addEventListener("click", runAnalysis);
  $("#analyzeForm").addEventListener("submit", (e) => e.preventDefault());
  $("#resetBtn").addEventListener("click", () => {
    state.prefs = { ...DEFAULTS, out_dir: state.health?.defaults.output_dir || "" };
    savePrefs({});
    if (state.probe?.kind === "vector") renderOptions(state.probe);
  });
  document.addEventListener("click", onGlobalClick);
  try {
    state.health = await api("/api/health");
    if (!state.prefs.out_dir) state.prefs.out_dir = state.health.defaults.output_dir;
    $("#fileInput").accept = state.health.accept_convert.join(",");
    renderTools(state.health);
    setDiffHealth(state.health);
  } catch (e) {
    toast(`Không kết nối được server: ${e.message}`);
  }
  $("#baseActions").addEventListener("click", onBaseAction);
  loadBase();
  $("#canonCard").addEventListener("click", onCanonAction);
  $("#canonForm").addEventListener("change", syncCanonForm);
  $("#canonForm").addEventListener("submit", onCanonSubmit);
  loadCanonical();
  loadHistory();
}

// ------------------------------------------------------------------ base (Hà Nội, OSM)
// The OSM buildings of the whole city, built once from Overture (app/osmbase.py). The 3D preview
// (and its landmark drawer) opens on it when no file is given.
const base = { timer: null, status: null };
const isActive = (job) => Boolean(job && ["queued", "running"].includes(job.status));

async function loadBase() {
  clearTimeout(base.timer);
  let st;
  try { st = await api("/api/base"); } catch { return; }
  const wasActive = isActive(base.status?.job);
  base.status = st;
  renderBase(st);
  if (isActive(st.job)) base.timer = setTimeout(loadBase, 1500);
  else if (wasActive) loadHistory();
}

function renderBase(st) {
  const b = st.base;
  const job = st.job;
  const active = isActive(job);
  let info;
  if (b) {
    const h = b.height?.real_pct;
    info = `<div class="base-count">${fmtInt(b.counts.buildings)} building + ${fmtInt(b.counts.parts)} khối con</div>
      <div class="hint">OSM ngày ${esc(b.osm_snapshot || "?")} qua Overture ${esc(b.release)} · ${esc(b.boundary?.name || st.label)} (${fmtNum(b.boundary?.area_km2, 0)} km²)${h == null ? "" : ` · có chiều cao thật ${fmtNum(h, 1)}%`} · tạo lúc ${esc(new Date(b.built_at).toLocaleString("vi-VN"))}</div>`;
  } else if (active) {
    info = `<div class="hint">Đang tạo base lần đầu từ OpenStreetMap (qua Overture Maps), khoảng 3–5 phút. Xong là trang xem 3D tự mở base này, cùng các landmark đăng ký trên nó.</div>`;
  } else {
    info = `<div class="hint">Chưa có base. Bấm <b>Tạo base</b> để tải building OSM của toàn thành phố từ Overture Maps (cần internet, khoảng 3–5 phút).</div>`;
  }
  if (job?.status === "failed") {
    info += `<div class="alert bad"><span class="icon">!</span><div>Lần tạo base gần nhất bị lỗi: ${esc(job.error || "xem log")}</div></div>`;
  }
  $("#baseInfo").innerHTML = info;

  const buttons = [];
  if (b) {
    // /preview without a file opens the canonical build in use when there is one: the base needs its own link.
    const href = canon.status?.active ? previewUrl(b.pmtiles_token, { name: b.name }) : "/preview";
    buttons.push(`<a class="btn primary" href="${esc(href)}" target="_blank" rel="noopener" title="Building LoD1 và các landmark 3D đang dùng">Xem bản đồ 3D</a>`,
      `<a class="btn" href="/api/files/${encodeURIComponent(b.gpkg_token)}?download=1" title="${esc(b.gpkg)}">Tải GeoPackage</a>`,
      `<button class="btn" type="button" data-base="folder">Mở thư mục</button>`);
  }
  if (job) buttons.push(`<button class="btn" type="button" data-base="job">${active ? "Xem tiến trình" : "Log lần tạo"}</button>`);
  if (!active) {
    buttons.push(b
      ? `<button class="btn" type="button" data-base="build" title="Tạo lại từ release Overture mới nhất. Bản đang dùng giữ nguyên tới khi bản mới xong.">Cập nhật</button>`
      : `<button class="btn primary" type="button" data-base="build">Tạo base</button>`);
  }
  $("#baseActions").innerHTML = buttons.join("");

  $("#baseProgress").hidden = !active;
  if (active) {
    const steps = job.steps || [];
    const cur = steps.find((s) => s.status === "running");
    const done = steps.filter((s) => s.status === "done" || s.status === "skipped").length;
    $("#baseStep").textContent = job.status === "queued" ? "Đang chờ job khác chạy xong…"
      : `Bước ${Math.min(done + 1, steps.length)}/${steps.length}: ${cur?.title || "…"}${cur?.progress ? ` (${fmtNum(cur.progress, 0)}%)` : ""}`;
    $("#baseBar").style.width = `${steps.length ? (100 * (done + (cur?.progress || 0) / 100)) / steps.length : 0}%`;
  }
}

async function onBaseAction(e) {
  const btn = e.target.closest("[data-base]");
  const st = base.status;
  if (!btn || !st) return;
  if (btn.dataset.base === "folder") reveal(st.base.folder_token);
  else if (btn.dataset.base === "job") showJob(st.job.id, true);
  else if (btn.dataset.base === "build") {
    btn.disabled = true;
    try {
      await api("/api/base/build", { method: "POST", body: { area: st.area } });
    } catch (err) {
      toast(err.message);
    }
    loadBase();
    loadHistory();
  }
}

// ------------------------------------------------------------------ canonical building data
// OSM + Google Open Buildings (+ GBA) -> one dataset (app/canonical.py). The build in use is what
// the 3D preview opens; earlier builds can be put back in use (rollback).
const CANON_KEY = "building-data-studio.canonical.v1";
const canon = { timer: null, status: null, formOpen: false };

async function loadCanonical() {
  clearTimeout(canon.timer);
  let st;
  try { st = await api("/api/canonical"); } catch { return; }
  const wasActive = isActive(canon.status?.job);
  canon.status = st;
  renderCanonical(st);
  if (base.status && Boolean(st.active) !== Boolean(canon.prevActive)) renderBase(base.status);
  canon.prevActive = Boolean(st.active);
  if (isActive(st.job)) canon.timer = setTimeout(loadCanonical, 2000);
  else if (wasActive) loadHistory();
}

function renderCanonical(st) {
  const a = st.active;
  const job = st.job;
  const active = isActive(job);
  let info;
  if (a) {
    const by = a.counts?.by_winning_source || {};
    const parts = Object.entries(by).map(([k, v]) => `${esc(k)} ${fmtInt(v)}`).join(" · ");
    info = `<div class="base-count">${fmtInt(a.counts?.total)} building <span class="hint">(${parts})</span></div>
      <div class="hint"><code>${esc(a.build_id)}</code> · ${esc(a.aoi?.label || "")} · cấu hình <code>${esc(a.config_version)}</code> · build lúc ${esc(new Date(a.built_at).toLocaleString("vi-VN"))}</div>`;
  } else if (active) {
    info = `<div class="hint">Đang build canonical lần đầu. Lần đầu app tải Google Open Buildings (Hà Nội khoảng 1,4 GB), các lần sau dùng lại.</div>`;
  } else {
    info = `<div class="hint">Chưa có canonical. Bấm <b>Build canonical</b>: app tải OSM và Google Open Buildings, ghép (conflation) rồi xuất Parquet + GeoPackage + PMTiles theo schema VMAP.</div>`;
  }
  if (job?.status === "failed") {
    info += `<div class="alert bad"><span class="icon">!</span><div>Lần build gần nhất bị lỗi: ${esc(job.error || "xem log")}</div></div>`;
  }
  $("#canonInfo").innerHTML = info;
  const buttons = [];
  if (a) {
    buttons.push(`<a class="btn primary" href="/preview" target="_blank" rel="noopener" title="Canonical đang dùng, cùng các landmark 3D">Xem bản đồ 3D</a>`,
      `<a class="btn" href="/api/files/${encodeURIComponent(a.parquet_token)}?download=1">Tải Parquet</a>`,
      `<a class="btn" href="/api/files/${encodeURIComponent(a.gpkg_token)}?download=1">Tải GeoPackage</a>`,
      `<button class="btn" type="button" data-canon="folder">Mở thư mục</button>`);
  }
  if (job) buttons.push(`<button class="btn" type="button" data-canon="job">${active ? "Xem tiến trình" : "Log lần build"}</button>`);
  if (!active) buttons.push(`<button class="btn${a ? "" : " primary"}" type="button" data-canon="form" aria-expanded="${canon.formOpen}">Build canonical…</button>`);
  $("#canonActions").innerHTML = buttons.join("");

  $("#canonProgress").hidden = !active;
  if (active) {
    const steps = job.steps || [];
    const cur = steps.find((s) => s.status === "running");
    const done = steps.filter((s) => s.status === "done" || s.status === "skipped").length;
    $("#canonStep").textContent = job.status === "queued" ? "Đang chờ job khác chạy xong…"
      : `Bước ${Math.min(done + 1, steps.length)}/${steps.length}: ${cur?.title || "…"}${cur?.progress ? ` (${fmtNum(cur.progress, 0)}%)` : ""}`;
    $("#canonBar").style.width = `${steps.length ? (100 * (done + (cur?.progress || 0) / 100)) / steps.length : 0}%`;
  }
  const form = $("#canonForm");
  if (active) canon.formOpen = false;
  if (canon.formOpen && form.hidden) form.innerHTML = canonFormHtml(st);
  form.hidden = !canon.formOpen;
  renderCanonBuilds(st);
}

function canonFormHtml(st) {
  const saved = loadJSON(CANON_KEY);
  const pick = (k, d) => (saved[k] ?? d);
  const aoi = pick("aoi", "area");
  const osm = pick("osm_source", "overpass");
  const osmSnap = st.snapshots?.osm?.[0];
  const gobSnap = st.snapshots?.gob?.[0];
  const radio = (name, value, cur, label, extra = "") =>
    `<label class="check"><input type="radio" name="${name}" value="${esc(value)}" ${cur === value ? "checked" : ""} ${extra}> ${label}</label>`;
  // A path box plus "Chọn…", which opens the OS file dialog on the server (the user's own machine).
  const pathInput = (name, placeholder, accept) => `<span class="path-row">
    <input type="text" name="${name}" value="${esc(pick(name, ""))}" placeholder="${esc(placeholder)}" spellcheck="false">
    <button class="btn small" type="button" data-canon="browse" data-target="${name}" data-accept="${accept}">Chọn…</button></span>`;
  const presets = (st.presets || []).map((p) => radio("aoi", `h3:${p.key}`, aoi, `${esc(p.label)} <span class="hint">(${p.cells} ô)</span>`)).join("");
  return `
    <div class="row2">
      <fieldset class="canon-group"><legend>Vùng build</legend>
        ${radio("aoi", "area", aoi, `Toàn ${esc(st.label)} <span class="hint">(mặc định)</span>`)}
        ${presets}
        ${radio("aoi", "h3:custom", aoi, "Danh sách ô H3")}
        <label class="field" data-show="h3:custom"><span>Ô H3 (cách nhau bằng dấu phẩy, khoảng trắng hoặc xuống dòng)</span>
          <textarea name="h3_cells" rows="3" spellcheck="false">${esc(pick("h3_cells", ""))}</textarea></label>
      </fieldset>
      <fieldset class="canon-group"><legend>Nguồn OSM</legend>
        ${radio("osm_source", "overpass", osm, "Tải mới qua Overpass <span class=\"hint\">(vài phút với cả Hà Nội)</span>")}
        ${radio("osm_source", "file", osm, "File .osm.pbf")}
        <label class="field" data-show-osm="file"><span>Đường dẫn file .osm.pbf (vd Geofabrik vietnam-latest.osm.pbf)</span>
          ${pathInput("osm_file", "…/vietnam-latest.osm.pbf", ".pbf .osm")}</label>
        ${radio("osm_source", "snapshot", osmSnap ? osm : "", osmSnap
          ? `Snapshot đã tải <span class="hint">(${esc(osmSnap.snapshot_id)}, ${fmtInt(osmSnap.rows)} đối tượng)</span>`
          : `Snapshot đã tải <span class="hint">(chưa có)</span>`, osmSnap ? "" : "disabled")}
      </fieldset>
    </div>
    <div class="row2">
      <fieldset class="canon-group"><legend>Google Open Buildings v3</legend>
        <div class="hint">${gobSnap ? `Dùng lại snapshot ${esc(gobSnap.snapshot_id)} (${fmtInt(gobSnap.rows)} footprint) nếu nó phủ vùng build.` : "Chưa tải: lần build đầu tự tải (Hà Nội nằm trong ô S2 3135, khoảng 1,4 GB)."}
          Giữ footprint có confidence ≥ 0,75.</div>
        <label class="check"><input type="checkbox" name="gob_refresh" ${pick("gob_refresh", false) ? "checked" : ""}> Tải lại từ Google</label>
      </fieldset>
      <fieldset class="canon-group"><legend>Tuỳ chọn</legend>
        <label class="field"><span>File GBA (Global Building Atlas, tuỳ chọn): footprint gba_ms và chiều cao</span>
          ${pathInput("gba_file", ".parquet / .gpkg / .geojson / .fgb", ".parquet .gpkg .geojson .fgb")}</label>
        <label class="field"><span>File POI Parquet (tuỳ chọn): luật tier 4, POI neo trong footprint</span>
          ${pathInput("poi_file", "poi-dump-….parquet", ".parquet")}</label>
        <label class="field"><span>File canonical production để giữ building_id ${st.registry ? "(đã có ID registry, không bắt buộc)" : "(nên chọn ở lần build đầu)"}</span>
          ${pathInput("seed_file", "canonical_building_v7_….parquet", ".parquet")}</label>
      </fieldset>
    </div>
    <label class="check"><input type="checkbox" name="activate" ${pick("activate", true) ? "checked" : ""}> Xong thì đặt làm canonical đang dùng (trang 3D mở bản này)</label>
    <div class="btn-row"><button class="btn primary" type="submit">Bắt đầu build</button><button class="btn" type="button" data-canon="close">Đóng</button>
      <span class="hint">Cấu hình <code>${esc(st.configs?.[0] || "")}</code> · tier <code>${esc(st.tier_rules?.[0] || "")}</code></span></div>`;
}

function syncCanonForm() {
  const form = $("#canonForm");
  const aoi = form.querySelector('input[name="aoi"]:checked')?.value;
  const osm = form.querySelector('input[name="osm_source"]:checked')?.value;
  form.querySelectorAll("[data-show]").forEach((el) => { el.hidden = el.dataset.show !== aoi; });
  form.querySelectorAll("[data-show-osm]").forEach((el) => { el.hidden = el.dataset.showOsm !== osm; });
}

function readCanonForm() {
  const form = $("#canonForm");
  const v = (name) => form.elements[name]?.value?.trim() || "";
  const aoi = form.querySelector('input[name="aoi"]:checked')?.value || "area";
  const saved = {
    aoi, h3_cells: v("h3_cells"), osm_source: form.querySelector('input[name="osm_source"]:checked')?.value || "overpass",
    osm_file: v("osm_file"), gob_refresh: form.elements.gob_refresh.checked, gba_file: v("gba_file"), poi_file: v("poi_file"),
    seed_file: v("seed_file"), activate: form.elements.activate.checked,
  };
  saveJSON(CANON_KEY, saved);
  const body = { ...saved, area: canon.status.area, aoi: aoi.startsWith("h3:") ? "h3" : "area" };
  if (aoi.startsWith("h3:") && aoi !== "h3:custom") body.h3_preset = aoi.slice(3);
  if (aoi !== "h3:custom") delete body.h3_cells;
  return body;
}

function renderCanonBuilds(st) {
  const builds = st.builds || [];
  $("#canonBuilds").hidden = !builds.length;
  if (!builds.length) return;
  $("#canonBuildList").innerHTML = builds.map((b) => `<li>
    <div class="canon-build-head"><code>${esc(b.build_id)}</code>${b.active ? ' <span class="badge done">đang dùng</span>' : ""}
      ${b.landmark_warnings ? ` <span class="badge running">${b.landmark_warnings} cảnh báo landmark</span>` : ""}</div>
    <div class="hint">${esc(b.aoi)} · ${fmtInt(b.counts?.total)} building · <code>${esc(b.config_version)}</code> · ${esc(new Date(b.built_at).toLocaleString("vi-VN"))}</div>
    <div class="btn-row">
      <a class="btn small" href="${esc(previewUrl(b.pmtiles_token, { name: b.build_id }))}" target="_blank" rel="noopener">Xem 3D</a>
      <a class="btn small" href="/api/files/${encodeURIComponent(b.report_token)}" target="_blank" rel="noopener">Báo cáo</a>
      <button class="btn small" type="button" data-canon="reveal" data-token="${esc(b.folder_token)}">Thư mục</button>
      ${b.qc_token
        ? `<button class="btn small" type="button" data-canon="reveal" data-token="${esc(b.qc_token)}" title="Danh sách building và review dạng CSV, mở bằng Excel / Google Sheets">CSV cho QC</button>`
        : `<button class="btn small" type="button" data-canon="qc" data-folder="${esc(b.folder)}" title="Xuất Parquet và danh sách review ra CSV cho QC">Xuất CSV cho QC</button>`}
      ${b.active ? "" : `<button class="btn small" type="button" data-canon="activate" data-folder="${esc(b.folder)}">Đặt làm đang dùng</button>`}
    </div></li>`).join("");
}

async function onCanonAction(e) {
  const btn = e.target.closest("[data-canon]");
  const st = canon.status;
  if (!btn || !st) return;
  const what = btn.dataset.canon;
  if (what === "folder") reveal(st.active.folder_token);
  else if (what === "reveal") reveal(btn.dataset.token);
  else if (what === "job") showJob(st.job.id, true);
  else if (what === "browse") {
    btn.disabled = true;
    try {
      const { path } = await api("/api/pick-file", { method: "POST", body: { accept: btn.dataset.accept.split(" ") } });
      if (path) $("#canonForm").elements[btn.dataset.target].value = path;
    } catch (err) { toast(err.message); } finally { btn.disabled = false; }
  }
  else if (what === "form" || what === "close") {
    canon.formOpen = what === "form" ? !canon.formOpen : false;
    $("#canonForm").hidden = true;  // re-rendered from the latest status
    renderCanonical(st);
    if (canon.formOpen) syncCanonForm();
  } else if (what === "qc") {
    btn.disabled = true;
    btn.textContent = "Đang xuất CSV…";
    try {
      const res = await api("/api/canonical/qc-csv", { method: "POST", body: { area: st.area, folder: btn.dataset.folder } });
      canon.status = res;
      renderCanonical(res);
      toast(`Đã xuất ${res.files.length} file CSV vào thư mục qc/ của build.`);
    } catch (err) { toast(err.message); btn.disabled = false; btn.textContent = "Xuất CSV cho QC"; }
  } else if (what === "activate") {
    if (!window.confirm(`Đặt build ${btn.dataset.folder} làm canonical đang dùng? Trang 3D và landmark sẽ mở bản này.`)) return;
    try {
      canon.status = await api("/api/canonical/activate", { method: "POST", body: { area: st.area, folder: btn.dataset.folder } });
      renderCanonical(canon.status);
      toast("Đã đổi canonical đang dùng.");
    } catch (err) { toast(err.message); }
  }
}

async function onCanonSubmit(e) {
  e.preventDefault();
  const btn = e.submitter;
  if (btn) btn.disabled = true;
  try {
    await api("/api/canonical/build", { method: "POST", body: readCanonForm() });
    canon.formOpen = false;
    toast("Đã bắt đầu build canonical.");
  } catch (err) {
    toast(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
  loadCanonical();
  loadHistory();
}

function renderTools(health) {
  const label = (name, info) => {
    if (!info.path) return `Thiếu ${name}`;
    const v = (info.version || "").split(",")[0].trim();
    if (name === "ogr2ogr") return v.replace(/\s*".*"/, "");
    return v.toLowerCase().startsWith(name) ? v : `${name} ${v}`;
  };
  const shown = ["ogr2ogr", "tippecanoe", "pmtiles"];
  $("#toolStatus").innerHTML = shown.map((name) => {
    const info = health.tools[name];
    const cls = info.path ? "" : name === "pmtiles" ? "warn" : "bad";
    return `<span class="chip ${cls}" title="${esc(info.path || "chưa cài")}"><span class="dot"></span>${esc(label(name, info))}</span>`;
  }).join("");
  if (health.missing.length) {
    toast(`Thiếu công cụ: ${health.missing.join(", ")} — cài bằng: brew install gdal tippecanoe pmtiles`);
  }
}

// ------------------------------------------------------------------ tabs
function setupTabs() {
  $$("[data-tab-btn]").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tabBtn, true)));
  const tabs = ["convert", "analyze", "diff"];
  const fromHash = tabs.includes(location.hash.slice(1)) ? location.hash.slice(1) : null;
  setTab(fromHash || loadJSON(TAB_KEY).tab || "convert");
  window.addEventListener("hashchange", () => { if (tabs.includes(location.hash.slice(1))) setTab(location.hash.slice(1)); });
}

function setTab(tab, remember = false) {
  document.body.dataset.tab = tab;
  $$("[data-tab-btn]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tabBtn === tab)));
  if (remember) {
    saveJSON(TAB_KEY, { tab });
    history.replaceState(null, "", `#${tab}`);
  }
}

function onGlobalClick(e) {
  const btn = e.target.closest("[data-reveal]");
  if (btn) { e.preventDefault(); reveal(btn.dataset.reveal); }
}

// ------------------------------------------------------------------ input
function setupDropzone() {
  bindDropzone($("#dropzone"), $("#fileInput"), handleFile);
  // A file dropped outside the zones must not navigate the tab away. On the convert tab it is
  // taken as the input; on the diff tab there are two slots, so it is ignored.
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    if (document.body.dataset.tab === "diff" || e.target.closest(".dropzone")) return;
    if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]);
  });
}

async function handleFile(file) {
  const ext = `.${file.name.split(".").pop().toLowerCase()}`;
  if (state.health && !state.health.accept_convert.includes(ext)) {
    toast(`Định dạng ${ext} chưa hỗ trợ.`);
    return;
  }
  const status = $("#uploadStatus");
  status.hidden = false;
  const bar = $("#uploadBar > span");
  $("#uploadText").textContent = `Đang upload ${file.name} (${fmtBytes(file.size)}) vào thư mục uploads/…`;
  try {
    const res = await uploadFile(file, (pct) => { bar.style.width = `${pct}%`; });
    bar.style.width = "100%";
    status.hidden = true;
    $("#pathInput").value = res.path;
    await probePath(res.path);
  } catch (e) {
    $("#uploadText").textContent = `Lỗi upload: ${e.message}`;
  }
}

function openPath(raw) {
  const path = raw.trim().replace(/^["']|["']$/g, "");
  if (!path) { toast("Nhập đường dẫn file."); return; }
  probePath(path);
}

// `staged` is the result of staging an Excel sheet: the file then shows below the sheet form,
// which stays so the sheet can be staged again.
async function probePath(path, extra = {}, { staged = null } = {}) {
  const box = staged ? $("#stagedInfo") : $("#fileInfo");
  if (!staged) {
    state.sheet = null;
    $("#stagedInfo").innerHTML = "";
  }
  state.staged = staged;
  $("#analyzeCard").hidden = true;
  box.innerHTML = `<div class="upload-status"><div>Đang đọc file…</div><div class="progress indeterminate"><span></span></div></div>`;
  try {
    const res = await api("/api/probe", { method: "POST", body: { path, sheets: true, ...extra } });
    if (res.kind === "sheet") {
      state.probe = null;
      state.sheet = res;
      $("#optionsCard").hidden = true;
      renderSheetForm(res);
      return;
    }
    state.probe = res;
    renderFileInfo(res, box);
    if (res.kind === "vector") {
      const names = new Set(res.fields.map((f) => f.name));
      state.tileAttrs = new Set([...res.suggest.pmtiles_attrs, ...(staged ? SHEET_TILE_ATTRS.filter((a) => names.has(a)) : [])]);
      state.tileSchemaOn = schemaShare(tileSchema(), names) >= SCHEMA_MIN_SHARE;
      state.catCols = new Set(res.suggest.category_cols);
      renderOptions(res);
      $("#optionsCard").hidden = false;
      renderAnalyze();
      if (document.body.dataset.tab === "analyze") runAnalysis();
    } else {
      $("#optionsCard").hidden = true;
    }
  } catch (e) {
    state.probe = null;
    $("#optionsCard").hidden = true;
    box.innerHTML = `<div class="alert bad"><span class="icon">!</span><div>${esc(e.message)}</div></div>`;
  }
}

function renderFileInfo(p, box = $("#fileInfo")) {
  const kv = (k, v) => `<div><div class="k">${esc(k)}</div><div class="v">${v}</div></div>`;
  const alerts = [...(state.staged?.warnings || []), ...(p.warnings || [])].map((w) => `<div class="alert warn"><span class="icon">!</span><div>${esc(w)}</div></div>`).join("");
  if (p.kind === "pmtiles") {
    const h = p.header || {};
    const layers = (p.vector_layers || []).map((l) => l.id).join(", ") || "—";
    $("#fileInfo").innerHTML = `
      <div class="info-grid">
        ${kv("Tên file", esc(p.name))}
        ${kv("Dung lượng", fmtBytes(p.size))}
        ${kv("Zoom", h.minzoom != null ? `${h.minzoom}–${h.maxzoom}` : "—")}
        ${kv("Layer", esc(layers))}
        ${kv("Bounds", h.bounds ? h.bounds.map((b) => fmtNum(b, 4)).join(", ") : "—")}
      </div>
      ${alerts}
      <div class="out-actions">
        <a class="btn primary" href="${previewUrl(p.token, { name: p.name })}" target="_blank" rel="noopener">Xem bản đồ 3D</a>
        <button class="btn" type="button" data-reveal="${esc(p.token)}">Hiện trong Finder</button>
      </div>`;
    return;
  }
  const g = p.geometry;
  const crs = p.crs.missing
    ? `<span style="color:var(--warn-ink)">Không khai báo</span>`
    : esc(p.crs.label + (p.crs.name && p.crs.name !== p.crs.label ? ` (${p.crs.name})` : ""));
  const types = g.sampled_types?.length ? g.sampled_types.join("/") : g.type;
  const cols = p.fields.map((f) => `<span class="chip">${esc(f.name)} <em>${esc(f.subtype || f.type)}</em></span>`).join("");
  const st = state.staged;
  const stagedNote = st
    ? `<h3 class="staged-title">Dữ liệu bản đồ từ sheet <b>${esc(st.layer)}</b>: ${fmtInt(st.features)} feature${
      st.skipped ? ` <span class="hint">(bỏ qua ${fmtInt(st.skipped)} dòng)</span>` : ""}</h3>`
    : "";
  box.innerHTML = `${stagedNote}
    <div class="info-grid">
      ${kv("Tên file", esc(p.name))}
      ${kv("Dung lượng", fmtBytes(p.size))}
      ${kv("Định dạng", esc(p.driver))}
      ${kv("Số feature", fmtInt(p.feature_count))}
      ${kv("Geometry", `<span class="mono">${esc(g.column || "(geometry)")}</span> · ${esc(types)}`)}
      ${kv("CRS", crs)}
      ${kv("Extent", p.extent ? p.extent.map((b) => fmtNum(b, 4)).join(", ") : "—")}
      ${p.layers.length > 1 ? kv("Layer", `<select id="layerSelect">${p.layers.map((l) => `<option ${l === p.layer ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>`) : ""}
    </div>
    ${alerts}
    <div class="cols" aria-label="Các cột">${cols}</div>`;
  $("#layerSelect")?.addEventListener("change", (e) => probePath(p.path, { layer: e.target.value }, { staged: state.staged }));
}

// ------------------------------------------------------------------ Excel input
// A sheet has no geometry of its own: this form picks the header row and where the geometry comes
// from (a WKT / GeoJSON column, or OSM way ids fetched from Overpass and buffered). The server
// stages it into a GeoPackage (app/xlsx.py) that then goes through the normal options and convert.
function renderSheetForm(s) {
  const kv = (k, v) => `<div><div class="k">${esc(k)}</div><div class="v">${v}</div></div>`;
  const sg = s.suggest;
  const mode = sg.mode || "wkt";
  const width = Math.max(1, ...s.preview.map(([, cells]) => cells.length));
  const rows = s.preview.map(([n, cells]) => {
    const tds = Array.from({ length: width }, (_, i) => `<td title="${esc(cells[i] || "")}">${esc(cells[i] || "")}</td>`).join("");
    return `<tr class="${n === s.header_row ? "hdr" : ""}"><td class="rownum">${n}</td>${tds}</tr>`;
  }).join("");
  const sheets = s.sheets.map((sh) => `<option value="${esc(sh.name)}" ${sh.name === s.sheet ? "selected" : ""}>${esc(sh.name)}</option>`).join("");
  const crsList = CRS_PRESETS.map(([v, label]) => `<option value="${esc(v)}">${esc(label)}</option>`).join("");
  const seg = (m, label) => `<button type="button" data-mode="${m}" aria-pressed="${m === mode}">${label}</button>`;

  $("#fileInfo").innerHTML = `
    <div class="info-grid">
      ${kv("Tên file", esc(s.name))}
      ${kv("Dung lượng", fmtBytes(s.size))}
      ${kv("Định dạng", "Excel (.xlsx)")}
      ${kv("Sheet", `<select id="sheetSelect">${sheets}</select>`)}
      ${kv("Dòng header", `<input type="number" id="headerRow" min="0" step="1" value="${s.header_row}">`)}
      ${kv("Dòng dữ liệu", `${fmtInt(s.data_rows)}`)}
    </div>
    <p class="hint">Dòng tô đậm là header (tự dò: dòng ${s.header_detected}; nhập 0 nếu sheet không có header). Các dòng dưới nó là dữ liệu.</p>
    ${rows ? `<div class="tbl-wrap sheet-preview"><table><tbody>${rows}</tbody></table></div>` : `<p class="hint">Sheet trống.</p>`}
    <form id="sheetForm" class="sheet-form" data-mode="${mode}" autocomplete="off">
      <fieldset>
        <legend>Nguồn hình học</legend>
        <div class="seg" role="group" aria-label="Nguồn hình học">${seg("wkt", "Cột WKT / GeoJSON")}${seg("osm", "Cột way ID OpenStreetMap")}</div>
        <div class="row2" data-for="wkt">
          <label class="field"><span>Cột hình học (WKT / GeoJSON)</span><select name="wkt_col">${colOptions(s.columns, sg.wkt_col, "— chọn cột —")}</select></label>
          <label class="field"><span>CRS của toạ độ</span><input type="text" name="crs" value="${esc(s.defaults.crs)}" list="sheetCrsList"></label>
          <datalist id="sheetCrsList">${crsList}</datalist>
        </div>
        <div data-for="osm">
          <div class="row3">
            <label class="field"><span>Cột way ID</span><select name="osm_col">${colOptions(s.columns, sg.osm_col, "— chọn cột —")}</select></label>
            <label class="field"><span>Cột buffer mỗi bên (m)</span><select name="buffer_col">${colOptions(s.columns, sg.buffer_col)}</select></label>
            <label class="field"><span>Buffer mặc định (m)</span><input type="number" name="buffer_m" min="0.5" step="0.5" value="${s.defaults.buffer_m}"></label>
          </div>
          <span class="hint">Hình đường tải từ OpenStreetMap (Overpass API, cần internet), rồi buffer mỗi bên theo cột đã chọn thành polygon. Dòng không có số buffer dùng số mặc định.</span>
        </div>
      </fieldset>
    </form>
    <div class="run-row">
      <button class="btn primary" id="stageBtn" type="button">Tạo dữ liệu bản đồ</button>
      <span class="hint">Sau đó chọn tuỳ chọn và chạy convert như file thường. Có cột chiều cao / số tầng thì dựng 3D, không thì polygon phẳng.</span>
    </div>
    <div id="stageStatus"></div>`;

  const form = $("#sheetForm");
  const setMode = (m) => {
    form.dataset.mode = m;
    $$("[data-mode]", form).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === m)));
    $$("[data-for]", form).forEach((d) => { d.hidden = d.dataset.for !== m; });
  };
  setMode(mode);
  form.addEventListener("click", (e) => { const b = e.target.closest("[data-mode]"); if (b) setMode(b.dataset.mode); });
  form.addEventListener("submit", (e) => e.preventDefault());
  $("#sheetSelect").addEventListener("change", (e) => probePath(s.path, { layer: e.target.value }));
  $("#headerRow").addEventListener("change", (e) => {
    const row = Number(e.target.value);
    if (Number.isInteger(row) && row >= 0) probePath(s.path, { layer: s.sheet, header_row: row });
    else toast("Dòng header phải là số nguyên ≥ 0.");
  });
  $("#stageBtn").addEventListener("click", stageSheet);
}

async function stageSheet() {
  const s = state.sheet;
  const form = $("#sheetForm");
  const el = form.elements;
  const mode = form.dataset.mode;
  const geom = mode === "wkt"
    ? { mode, column: el.wkt_col.value, crs: el.crs.value.trim() }
    : { mode, column: el.osm_col.value, buffer_col: el.buffer_col.value || null, buffer_m: el.buffer_m.value };
  if (!geom.column) { toast(mode === "wkt" ? "Chọn cột hình học." : "Chọn cột way ID."); return; }
  const btn = $("#stageBtn");
  const status = $("#stageStatus");
  btn.disabled = true;
  $("#stagedInfo").innerHTML = "";
  $("#optionsCard").hidden = true;
  status.innerHTML = `<div class="upload-status"><div>${mode === "osm"
    ? `Đang tải hình học ${fmtInt(s.data_rows)} dòng way từ OpenStreetMap… (Overpass có thể mất 1–2 phút)`
    : "Đang dựng geometry từ cột WKT / GeoJSON…"}</div><div class="progress indeterminate"><span></span></div></div>`;
  try {
    const res = await api("/api/xlsx/stage", { method: "POST", body: { path: s.path, sheet: s.sheet, header_row: s.header_row, geom } });
    status.innerHTML = "";
    await probePath(res.path, {}, { staged: res });
    $("#stagedInfo").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    status.innerHTML = `<div class="alert bad"><span class="icon">!</span><div>${esc(e.message)}</div></div>`;
  } finally {
    btn.disabled = false;
  }
}

// ------------------------------------------------------------------ tile schema
// The PMTiles schema agreed with the app (schemas/*.json, served by /api/health); null if unreadable.
function tileSchema() {
  const sc = state.health?.tile_schema;
  return sc?.fields ? sc : null;
}

// Share of the schema's own fields (not copies of another field) a file has.
function schemaShare(sc, names) {
  if (!sc) return 0;
  const own = Object.keys(sc.fields).filter((f) => !(f in sc.copies));
  return own.filter((f) => names.has(f)).length / (own.length || 1);
}

// With the schema on, the layer name and zooms are the schema's; off, the user's own.
function syncTileFields(el, sc) {
  const on = Boolean(sc && el.tile_schema?.checked);
  for (const [name, key] of [["tiles_layer", "layer"], ["minzoom", "minzoom"], ["maxzoom", "maxzoom"]]) {
    el[name].disabled = on;
    el[name].value = on ? sc[key] : state.prefs[name];
  }
}

// The schema's fields, marked by whether the data fills them; the tiles get exactly these.
function renderSchemaAttrs(sc, available, generated) {
  const have = new Set(available);
  const names = Object.keys(sc.fields);
  const filled = (f) => have.has(sc.copies[f] || f);
  $("#attrList").innerHTML = names.map((f) => {
    const derived = f in sc.copies || generated.includes(f);
    const title = [sc.fields[f], f in sc.copies ? `= ${sc.copies[f]}` : "", sc.deprecated.includes(f) ? "giữ tạm, sẽ bỏ" : "",
      filled(f) ? "" : "dữ liệu không có"].filter(Boolean).join(" · ");
    return `<label class="${derived ? "gen" : ""} ${filled(f) ? "" : "gone"}" title="${esc(title)}"><input type="checkbox" disabled ${filled(f) ? "checked" : ""}>${esc(f)}</label>`;
  }).join("");
  const missing = names.filter((f) => !filled(f));
  const dropped = available.filter((c) => !(c in sc.fields) && !generated.includes(c));
  const copies = Object.entries(sc.copies).map(([f, src]) => `${f} = ${src}`).join(", ");
  $("#attrHint").innerHTML = `${names.length - missing.length}/${names.length} field có dữ liệu, đúng tên và kiểu của schema. Viền nét đứt = app tính hoặc chép (${esc(copies)}).`
    + (missing.length ? ` <b>Thiếu:</b> ${esc(missing.join(", "))}.` : "")
    + (dropped.length ? ` <b>Không có trong schema nên không đưa vào tile:</b> ${esc(dropped.join(", "))}.` : "");
}

// ------------------------------------------------------------------ options form
function renderOptions(p) {
  const pr = state.prefs;
  const s = p.suggest;
  const fields = p.fields.filter((f) => !f.generated);
  const valueCols = fields.filter((f) => ["Integer", "Integer64", "Real", "String"].includes(f.type));
  const textCols = fields.filter((f) => f.type === "String");
  const isParquet = p.driver === "Parquet";
  const crsCustom = !CRS_PRESETS.some(([v]) => v === pr.gpkg_crs);
  const num = (name, value, attrs = "") => `<input type="number" name="${name}" value="${esc(value)}" ${attrs}>`;
  const chk = (name, on) => `<input type="checkbox" name="${name}" ${on ? "checked" : ""}>`;
  const sc = tileSchema();
  const schemaErr = state.health?.tile_schema?.error;

  const geomField = isParquet && (p.geometry_candidates.length > 1 || p.open_options.GEOM_POSSIBLE_NAMES)
    ? `<label class="field"><span>Cột geometry (WKB/WKT)</span><select name="geom_column">${
      [...new Set([g(p), ...p.geometry_candidates])].filter(Boolean).map((c) => `<option ${c === g(p) ? "selected" : ""}>${esc(c)}</option>`).join("")
    }</select></label>`
    : `<div class="field"><span>Cột geometry</span><div class="mono">${esc(p.geometry.column || "(mặc định)")}</div></div>`;

  const crsField = p.crs.missing
    ? `<label class="field"><span>CRS nguồn <b style="color:var(--warn-ink)">— cần xác nhận</b></span>
         <input type="text" name="src_crs" value="${esc(p.crs.suggested || "")}" placeholder="vd: EPSG:4326">
       </label>
       <span class="hint">File không ghi CRS. ${p.crs.suggested ? "Extent là kinh/vĩ độ nên đề xuất EPSG:4326 — sửa nếu dữ liệu ở hệ khác (vd VN-2000)." : "Bắt buộc nhập."}</span>`
    : `<div class="field"><span>CRS nguồn</span><div>${esc(p.crs.label)} <span class="hint">(đọc từ file)</span></div></div>`;

  $("#optForm").innerHTML = `
  <div class="opt-grid">
    <fieldset>
      <legend>Output</legend>
      <label class="check">${chk("want_gpkg", pr.want_gpkg)} GeoPackage (.gpkg) <span class="hint">— kiểm tra trên QGIS</span></label>
      <label class="check">${chk("want_pmtiles", pr.want_pmtiles)} PMTiles (.pmtiles) <span class="hint">— publish cho app mobile</span></label>
      <label class="check" title="Mỗi building một dòng: h3_r8, lat, lon, link Google Maps và các cột; file dài hơn giới hạn Excel được chia part">${chk("want_csv", pr.want_csv)} CSV (.csv) <span class="hint">— cho QC mở bằng Excel / Google Sheets</span></label>
      <label class="field"><span>Tên file output</span><input type="text" name="out_name" value="${esc(p.name.replace(/\.[^.]+$/, ""))}"></label>
      <label class="field"><span>Thư mục output</span><input type="text" name="out_dir" value="${esc(pr.out_dir)}"></label>
      <span class="hint">Mỗi lần chạy tạo thư mục con <code>tên__ngày-giờ</code>, không ghi đè lần chạy trước.</span>
    </fieldset>

    <fieldset>
      <legend>Nguồn dữ liệu</legend>
      ${geomField}
      ${crsField}
      <span class="hint">Dữ liệu được chuẩn hoá về EPSG:4326 trước khi xuất.</span>
    </fieldset>

    <fieldset id="fsHeight">
      <legend><label class="check">${chk("height_enabled", !state.staged || Boolean(s.height_col || s.levels_col))} Chiều cao <code>height_m</code></label></legend>
      <div class="row2">
        <label class="field"><span>Cột chiều cao (m)</span><select name="height_col">${colOptions(valueCols, s.height_col)}</select></label>
        <label class="field"><span>Cột số tầng</span><select name="levels_col">${colOptions(valueCols, s.levels_col)}</select></label>
      </div>
      <div class="row3">
        <label class="field"><span>Mét / tầng</span>${num("m_per_level", pr.m_per_level, 'step="0.1" min="0.1"')}</label>
        <label class="field"><span>Mặc định (m)</span>${num("default_m", pr.default_m, 'step="0.5" min="0"')}</label>
        <label class="field"><span>Làm tròn</span><select name="decimals">${[0, 1, 2].map((d) => `<option value="${d}" ${+pr.decimals === d ? "selected" : ""}>${d} số lẻ</option>`).join("")}</select></label>
      </div>
      <div class="row3">
        <label class="field"><span>Hợp lệ từ (m)</span>${num("min_valid_m", pr.min_valid_m, 'step="0.5" min="0"')}</label>
        <label class="field"><span>đến (m)</span>${num("max_valid_m", pr.max_valid_m, 'step="10" min="1"')}</label>
        <label class="field"><span>Số tầng tối đa</span>${num("max_levels", pr.max_levels, 'step="1" min="1"')}</label>
      </div>
      <label class="field"><span>Giá trị ngoài khoảng hợp lệ</span>
        <select name="outlier_mode">
          <option value="fallback" ${pr.outlier_mode === "fallback" ? "selected" : ""}>Bỏ qua, dùng số tầng / mặc định (khuyên dùng)</option>
          <option value="clamp" ${pr.outlier_mode === "clamp" ? "selected" : ""}>Quá cao → kẹp về giá trị tối đa</option>
          <option value="keep" ${pr.outlier_mode === "keep" ? "selected" : ""}>Giữ nguyên, chỉ đánh dấu h_outlier</option>
        </select>
      </label>
      <div class="row2">
        <label class="field"><span>Cột nguồn chiều cao</span><select name="prov_col">${colOptions(textCols, s.prov_col)}</select></label>
        <label class="field"><span>Giá trị = không có số liệu thật</span><input type="text" name="prov_missing" value="${esc(s.prov_missing.join(", "))}" placeholder="vd: default"></label>
      </div>
      <div class="formula" id="formula"></div>
    </fieldset>

    <fieldset id="fsParts">
      <legend><label class="check">${chk("parts_enabled", Boolean(s.parent_col && s.id_col))} Toà nhà nhiều khối</label></legend>
      <div class="row2">
        <label class="field"><span>Cột ID building</span><select name="id_col">${colOptions(fields, s.id_col, "— chọn —")}</select></label>
        <label class="field"><span>Cột ID cha (parent)</span><select name="parent_col">${colOptions(fields, s.parent_col, "— chọn —")}</select></label>
      </div>
      <span class="hint">Thêm <code>has_parts</code> = outline có khối con (nên ẩn khi dựng 3D để không chồng hình) và <code>is_part</code> = là khối con.</span>
    </fieldset>

    <fieldset id="fsTier">
      <legend><label class="check">${chk("tier_enabled", pr.tier_enabled && p.geometry.nlt === "MULTIPOLYGON")} Building tier v2 <span class="hint">(B-05)</span></label></legend>
      <label class="field"><span>File tag OSM (.parquet có <code>osm_id</code>, <code>tags</code>)</span><input type="text" name="tier_osm_tags" value="${esc(pr.tier_osm_tags)}" placeholder="trống = snapshot OSM mới nhất của Canonical phủ vùng này"></label>
      <span class="hint">Thêm <code>building_tier</code> (T1/T2/T3), <code>height_class</code> (HC0–HC4), <code>tier_rule</code>, <code>tier_basis</code>, <code>qc_flags</code> cho mọi footprint. Tag OSM lấy từ cột của file và từ file tag OSM, khớp theo id <code>way/…</code>. <code>building:part</code> kế thừa tier của footprint chứa nó.</span>
    </fieldset>

    <fieldset id="fsGpkg">
      <legend>GeoPackage</legend>
      <div class="row2">
        <label class="field"><span>Tên layer</span><input type="text" name="gpkg_layer" value="${esc(pr.gpkg_layer)}"></label>
        <label class="field"><span>Hệ toạ độ output</span>
          <select name="gpkg_crs_sel">
            ${CRS_PRESETS.map(([v, l]) => `<option value="${v}" ${v === pr.gpkg_crs ? "selected" : ""}>${esc(l)}</option>`).join("")}
            <option value="custom" ${crsCustom ? "selected" : ""}>Khác…</option>
          </select>
        </label>
      </div>
      <label class="field" id="crsCustomField" ${crsCustom ? "" : "hidden"}><span>CRS khác (EPSG:xxxx, WKT hoặc PROJ)</span><input type="text" name="gpkg_crs_custom" value="${esc(crsCustom ? pr.gpkg_crs : "")}"></label>
      <label class="field"><span>Lọc bản ghi (SQL WHERE, tuỳ chọn)</span><input type="text" name="where" placeholder="vd: status = 'active'"></label>
      <label class="check">${chk("makevalid", pr.makevalid)} Sửa geometry lỗi (<code>-makevalid</code>)</label>
    </fieldset>

    <fieldset id="fsTiles">
      <legend>PMTiles</legend>
      ${sc ? `<label class="check">${chk("tile_schema", state.tileSchemaOn)} Theo schema <code>${esc(sc.name)}</code>
        <span class="hint">— layer <code>${esc(sc.layer)}</code>, z${sc.minzoom}–${sc.maxzoom}, ${Object.keys(sc.fields).length} field đúng tên và kiểu đã thống nhất với app Mobile</span></label>` : ""}
      ${schemaErr ? `<div class="alert warn"><span class="icon">!</span><div>${esc(schemaErr)}</div></div>` : ""}
      <div class="row3">
        <label class="field"><span>Tên layer</span><input type="text" name="tiles_layer" value="${esc(pr.tiles_layer)}"></label>
        <label class="field"><span>Min zoom</span>${num("minzoom", pr.minzoom, 'min="0" max="22"')}</label>
        <label class="field"><span>Max zoom</span>${num("maxzoom", pr.maxzoom, 'min="0" max="22"')}</label>
      </div>
      <label class="field"><span>Khi tile vượt dung lượng</span>
        <select name="drop">
          <option value="drop-densest" ${pr.drop === "drop-densest" ? "selected" : ""}>Bỏ bớt feature ở vùng dày đặc (drop-densest)</option>
          <option value="coalesce-densest" ${pr.drop === "coalesce-densest" ? "selected" : ""}>Gộp feature ở vùng dày đặc (coalesce-densest)</option>
          <option value="none" ${pr.drop === "none" ? "selected" : ""}>Không xử lý (tile lỗi nếu quá lớn)</option>
        </select>
      </label>
      <div class="row2">
        <label class="field"><span>Dung lượng tile tối đa (KB)</span>${num("max_tile_kb", pr.max_tile_kb, 'min="50" step="50"')}</label>
        <label class="field"><span>Simplification (trống = mặc định)</span>${num("simplification", pr.simplification, 'min="0" step="0.5" placeholder="1"')}</label>
      </div>
      <label class="check">${chk("extend_zooms", pr.extend_zooms)} Tự tăng max zoom nếu vẫn phải bỏ feature</label>
      <label class="check">${chk("shared_borders", pr.shared_borders)} Giữ khớp cạnh chung giữa polygon (<code>--detect-shared-borders</code>)</label>
      <label class="check">${chk("shadows", pr.shadows)} Thêm layer bóng <code>shadows</code> cho Bình minh / Ban ngày / Hoàng hôn (thử nghiệm)
        <span class="hint">— cần chiều cao height_m, tile từ zoom 15; cả nước mất thêm vài phút</span></label>
      <label class="field" id="shadowMinField"><span>Chỉ đổ bóng building cao hơn (m)</span>${num("shadow_min_height", pr.shadow_min_height, 'min="0" step="0.5"')}
        <span class="hint">0 = mọi building. 3.5 = bỏ nhà đang dùng chiều cao mặc định 3,5 m: layer bóng nhẹ hơn nhiều.</span></label>
      <label class="field"><span>Attribution</span><input type="text" name="attribution" value="${esc(pr.attribution)}" placeholder="vd: © OpenStreetMap contributors"></label>
    </fieldset>

    <fieldset class="wide">
      <legend>Cột giữ lại trong GeoPackage</legend>
      <div class="list-head"><span class="hint" id="colCount"></span>
        <span><button type="button" class="linkbtn" data-all="col">Chọn tất cả</button> · <button type="button" class="linkbtn" data-none="col">Bỏ hết</button></span></div>
      <div class="checklist" id="colList">${fields.map((f) => `<label><input type="checkbox" name="col" value="${esc(f.name)}" checked>${esc(f.name)}</label>`).join("")}</div>
    </fieldset>

    <fieldset class="wide">
      <legend>Thuộc tính đưa vào PMTiles</legend>
      <div class="list-head"><span class="hint" id="attrHint"></span>
        <span id="attrBtns"><button type="button" class="linkbtn" data-all="tattr">Chọn tất cả</button> · <button type="button" class="linkbtn" data-none="tattr">Bỏ hết</button></span></div>
      <div class="checklist" id="attrList"></div>
    </fieldset>

    <fieldset class="wide">
      <legend>Báo cáo</legend>
      <span class="hint">Thống kê chiều cao theo các cột phân loại:</span>
      <div class="checklist" id="catList"></div>
      <label class="check">${chk("by_province", pr.by_province)} Phân tích theo tỉnh thành (34 tỉnh, gán theo vị trí footprint)</label>
      <label class="check">${chk("small_on", pr.small_on)} Tỉ lệ footprint dưới ${num("small_m2", pr.small_m2, 'min="0.1" step="any" style="width:6em"')} m²</label>
      <label class="check">${chk("keep_temp", pr.keep_temp)} Giữ file tạm sau khi chạy (để debug)</label>
    </fieldset>
  </div>`;

  const form = $("#optForm");
  form.oninput = form.onchange = (e) => onFormChange(e);
  form.onclick = (e) => {
    const all = e.target.closest("[data-all]");
    const none = e.target.closest("[data-none]");
    if (!all && !none) return;
    const name = (all || none).dataset.all || (all || none).dataset.none;
    $$(`input[name="${name}"]`, form).forEach((cb) => {
      cb.checked = Boolean(all);
      if (name === "tattr") all ? state.tileAttrs.add(cb.value) : state.tileAttrs.delete(cb.value);
    });
    onFormChange();
  };
  form.elements.geom_column?.addEventListener("change", (e) => probePath(p.path, { geom_column: e.target.value, layer: p.layer }, { staged: state.staged }));
  syncTileFields(form.elements, sc);
  onFormChange();
}

function g(p) { return p.open_options?.GEOM_POSSIBLE_NAMES || p.geometry.column; }

function onFormChange(e) {
  const form = $("#optForm");
  const el = form.elements;
  if (e?.target?.name === "tattr") {
    e.target.checked ? state.tileAttrs.add(e.target.value) : state.tileAttrs.delete(e.target.value);
  }
  if (e?.target?.name === "cat") {
    e.target.checked ? state.catCols.add(e.target.value) : state.catCols.delete(e.target.value);
  }
  if (e?.target?.name === "tile_schema") {
    state.tileSchemaOn = e.target.checked;
    syncTileFields(el, tileSchema());
  }
  const schemaOn = Boolean(tileSchema() && el.tile_schema?.checked);
  const heightOn = el.height_enabled.checked;
  const partsOn = el.parts_enabled.checked;
  $("#fsHeight").classList.toggle("off", !heightOn);
  $("#fsParts").classList.toggle("off", !partsOn);
  $("#fsGpkg").classList.toggle("off", !el.want_gpkg.checked);
  $("#fsTiles").classList.toggle("off", !el.want_pmtiles.checked);
  $("#shadowMinField").hidden = !el.shadows.checked;
  $("#crsCustomField").hidden = el.gpkg_crs_sel.value !== "custom";

  const kept = $$('input[name="col"]', form).filter((c) => c.checked).map((c) => c.value);
  $("#colCount").textContent = `${kept.length}/${$$('input[name="col"]', form).length} cột`;

  // Tile attributes = kept columns + generated ones (dashed).
  const heightCols = [...GENERATED_HEIGHT, ...(el.height_col.value === "height_m" ? [RAW_HEIGHT] : [])];
  const generated = [...(heightOn ? heightCols : []), ...(partsOn ? GENERATED_PARTS : [])];
  const available = [...new Set([...kept.filter((c) => !generated.includes(c)), ...generated])];
  if (partsOn) [el.id_col.value, el.parent_col.value].forEach((c) => { if (c && !available.includes(c)) available.push(c); });
  $("#attrBtns").hidden = schemaOn;
  if (schemaOn) {
    renderSchemaAttrs(tileSchema(), available, generated);
  } else {
    $("#attrHint").textContent = "Càng ít thuộc tính, tile càng nhẹ. Viền nét đứt = cột do app tính ra.";
    $("#attrList").innerHTML = available.map((a) =>
      `<label class="${generated.includes(a) ? "gen" : ""}"><input type="checkbox" name="tattr" value="${esc(a)}" ${state.tileAttrs.has(a) ? "checked" : ""}>${esc(a)}</label>`).join("");
  }

  // Category candidates: text columns that are not identifiers (ids make useless breakdowns).
  const textFields = state.probe.fields
    .filter((f) => f.type === "String" && !f.generated && !/(^|_)(id|uuid)$/i.test(f.name))
    .map((f) => f.name);
  const cats = [...(heightOn ? ["h_src"] : []), ...textFields];
  $("#catList").innerHTML = cats.map((c) =>
    `<label class="${c === "h_src" ? "gen" : ""}"><input type="checkbox" name="cat" value="${esc(c)}" ${state.catCols.has(c) ? "checked" : ""}>${esc(c)}</label>`).join("");

  $("#formula").innerHTML = formulaText(el);
  const missingCrs = state.probe.crs.missing && !el.src_crs?.value.trim();
  $("#runHint").textContent = missingCrs ? "Cần nhập CRS nguồn trước khi chạy." : "";
}

function formulaText(el) {
  const h = el.height_col.value;
  const l = el.levels_col.value;
  const prov = el.prov_col.value;
  const missing = el.prov_missing.value.trim();
  const parts = [];
  if (h) {
    let cond = `${el.min_valid_m.value}–${el.max_valid_m.value} m`;
    if (prov && missing) cond += `, ${prov} ∉ {${missing}}`;
    parts.push(`<code>${esc(h)}</code> <span class="hint">(${esc(cond)})</span>`);
  }
  if (l) parts.push(`<code>${esc(l)}</code> × ${esc(el.m_per_level.value)} m <span class="hint">(1–${esc(el.max_levels.value)} tầng)</span>`);
  parts.push(`${esc(el.default_m.value)} m`);
  const raw = h === "height_m" ? " Giá trị gốc của <code>height_m</code> được giữ ở <code>h_raw</code> (chỉ trong GeoPackage)." : "";
  return `<b>height_m</b> = ${parts.join(" → ")}<br><span class="hint">Lấy giá trị đầu tiên hợp lệ. <code>h_src</code> ghi nguồn đã dùng; <code>h_outlier</code> = 1 khi giá trị gốc nằm ngoài khoảng hợp lệ.${raw}</span>`;
}

function collectConfig() {
  const p = state.probe;
  const el = $("#optForm").elements;
  const val = (n) => (el[n]?.value ?? "").trim();
  const numv = (n) => Number(val(n));
  const gpkgCrs = el.gpkg_crs_sel.value === "custom" ? val("gpkg_crs_custom") : el.gpkg_crs_sel.value;
  const schemaOn = Boolean(tileSchema() && el.tile_schema?.checked);
  // With the schema on, the layer and zooms shown are the schema's: keep the user's own in the prefs.
  const own = (name, value) => (schemaOn ? state.prefs[name] : value);
  const prefs = {
    want_gpkg: el.want_gpkg.checked, want_pmtiles: el.want_pmtiles.checked, want_csv: el.want_csv.checked, out_dir: val("out_dir"),
    gpkg_layer: val("gpkg_layer"), gpkg_crs: gpkgCrs, m_per_level: numv("m_per_level"), default_m: numv("default_m"),
    min_valid_m: numv("min_valid_m"), max_valid_m: numv("max_valid_m"), max_levels: numv("max_levels"),
    outlier_mode: val("outlier_mode"), decimals: numv("decimals"), tiles_layer: own("tiles_layer", val("tiles_layer")),
    minzoom: own("minzoom", numv("minzoom")), maxzoom: own("maxzoom", numv("maxzoom")), drop: val("drop"), extend_zooms: el.extend_zooms.checked,
    simplification: val("simplification"), max_tile_kb: numv("max_tile_kb"), shared_borders: el.shared_borders.checked,
    attribution: val("attribution"), makevalid: el.makevalid.checked, keep_temp: el.keep_temp.checked,
    shadows: el.shadows.checked, shadow_min_height: numv("shadow_min_height") || 0,
    tier_enabled: el.tier_enabled.checked, tier_osm_tags: val("tier_osm_tags"),
    small_on: el.small_on.checked, small_m2: numv("small_m2"), by_province: el.by_province.checked,
  };
  const config = {
    input: { path: p.path, layer: p.layer, geom_column: el.geom_column ? val("geom_column") : null, src_crs: el.src_crs ? val("src_crs") : null },
    output: { dir: prefs.out_dir, name: val("out_name"), gpkg: prefs.want_gpkg, pmtiles: prefs.want_pmtiles, csv: prefs.want_csv, gpkg_layer: prefs.gpkg_layer, gpkg_crs: gpkgCrs, keep_temp: prefs.keep_temp },
    attributes: { columns: $$('input[name="col"]:checked').map((c) => c.value), where: val("where"), makevalid: prefs.makevalid },
    height: {
      enabled: el.height_enabled.checked, height_col: val("height_col") || null, levels_col: val("levels_col") || null,
      m_per_level: prefs.m_per_level, default_m: prefs.default_m, min_valid_m: prefs.min_valid_m, max_valid_m: prefs.max_valid_m,
      max_levels: prefs.max_levels, outlier_mode: prefs.outlier_mode, decimals: prefs.decimals,
      prov_col: val("prov_col") || null, prov_missing: val("prov_missing").split(",").map((s) => s.trim()).filter(Boolean),
    },
    parts: { enabled: el.parts_enabled.checked, id_col: val("id_col") || null, parent_col: val("parent_col") || null },
    tiles: {
      layer: prefs.tiles_layer, minzoom: prefs.minzoom, maxzoom: prefs.maxzoom, schema: schemaOn,
      attributes: $$('input[name="tattr"]:checked').map((c) => c.value), drop: prefs.drop, extend_zooms: prefs.extend_zooms,
      simplification: prefs.simplification === "" ? null : Number(prefs.simplification), max_tile_kb: prefs.max_tile_kb,
      shared_borders: prefs.shared_borders, attribution: prefs.attribution, shadows: prefs.shadows,
      shadow_min_height: prefs.shadow_min_height,
    },
    report: { category_cols: $$('input[name="cat"]:checked').map((c) => c.value), id_col: val("id_col") || null,
      small_m2: prefs.small_on && prefs.small_m2 > 0 ? prefs.small_m2 : null, by_province: prefs.by_province },
    tier: { enabled: prefs.tier_enabled, osm_tags: prefs.tier_osm_tags || null },
  };
  return { config, prefs };
}

async function runJob() {
  if (!state.probe || state.probe.kind !== "vector") return;
  const { config, prefs } = collectConfig();
  if (!config.output.gpkg && !config.output.pmtiles && !config.output.csv) { toast("Chọn ít nhất một output."); return; }
  if (state.probe.crs.missing && !config.input.src_crs) { toast("Cần nhập CRS nguồn."); return; }
  if (config.parts.enabled && (!config.parts.id_col || !config.parts.parent_col)) { toast("Chọn cột ID và cột parent cho toà nhà nhiều khối."); return; }
  state.prefs = { ...state.prefs, ...prefs };
  savePrefs(state.prefs);
  const btn = $("#runBtn");
  btn.disabled = true;
  try {
    const { id } = await api("/api/jobs", { method: "POST", body: config });
    showJob(id, true);
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false;
  }
}

// ------------------------------------------------------------------ analysis (report only)
// The same columns and report choices as the convert form, copied so each tab keeps its own.
function renderAnalyze() {
  const el = $("#optForm").elements;
  const form = $("#analyzeForm").elements;
  $("#analyzeCats").innerHTML = $("#catList").innerHTML.replaceAll('name="cat"', 'name="acat"');
  form.by_province.checked = el.by_province.checked;
  form.small_on.checked = el.small_on.checked;
  form.small_m2.value = el.small_m2.value;
  $("#analyzeCard").hidden = false;
}

async function runAnalysis() {
  if (!state.probe || state.probe.kind !== "vector") return;
  const { config } = collectConfig();
  if (state.probe.crs.missing && !config.input.src_crs) { toast("Cần nhập CRS nguồn (tab Convert)."); return; }
  const form = $("#analyzeForm").elements;
  const small = Number(form.small_m2.value);
  config.output = { ...config.output, report_only: true };
  config.attributes = { ...config.attributes, columns: null, where: "" };
  config.tier = { enabled: false }; // recomputing would overwrite the file's own building_tier
  config.report = { ...config.report, category_cols: $$('input[name="acat"]:checked').map((c) => c.value),
    by_province: form.by_province.checked, small_m2: form.small_on.checked && small > 0 ? small : null };
  const btn = $("#analyzeBtn");
  btn.disabled = true;
  try {
    const { id } = await api("/api/jobs", { method: "POST", body: config });
    showJob(id, true);
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false;
  }
}

// ------------------------------------------------------------------ job progress
function showJob(id, scroll = false) {
  clearTimeout(state.pollTimer);
  state.jobId = id;
  state.logSince = 0;
  state.reportKey = null;
  state.outputsKey = null;
  $("#log").textContent = "";
  $("#jobCard").hidden = false;
  $("#reportCard").hidden = true;
  $("#diffReportCard").hidden = true;
  if (scroll) $("#jobCard").scrollIntoView({ behavior: "smooth", block: "start" });
  poll();
}

async function poll() {
  const id = state.jobId;
  let job;
  try {
    job = await api(`/api/jobs/${id}?since=${state.logSince}`);
  } catch (e) {
    toast(e.message);
    return;
  }
  if (id !== state.jobId) return;
  appendLog(job.log);
  state.logSince = job.log_total;
  renderJob(job);
  const final = ["done", "failed", "cancelled"].includes(job.status);
  if (final) loadHistory();
  else state.pollTimer = setTimeout(poll, 700);
}

function appendLog(lines) {
  if (!lines.length) return;
  const pre = $("#log");
  const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
  pre.textContent += lines.join("\n") + "\n";
  if (atBottom) pre.scrollTop = pre.scrollHeight;
}

function renderJob(job) {
  const now = Date.now() / 1000;
  const elapsed = job.started ? (job.ended || now) - job.started : null;
  const active = job.status === "running" || job.status === "queued";
  $("#jobHead").innerHTML = `
    <span class="badge kind">${esc(KIND_LABEL[job.kind] || job.kind)}</span>
    <span class="name">${esc(job.name)}</span>
    <span class="badge ${job.status}">${STATUS_LABEL[job.status] || job.status}</span>
    <span class="hint">${elapsed != null ? fmtDur(elapsed) : ""}</span>
    ${active ? `<button class="btn small danger" type="button" id="cancelBtn">Huỷ</button>` : ""}`;
  $("#cancelBtn")?.addEventListener("click", async () => {
    await api(`/api/jobs/${job.id}/cancel`, { method: "POST" }).catch((e) => toast(e.message));
  });

  $("#steps").innerHTML = job.steps.map((s) => {
    const icon = { pending: "○", running: '<span class="spinner"></span>', done: "✓", failed: "✕", skipped: "–" }[s.status] || "○";
    const dur = s.started ? fmtDur((s.ended || now) - s.started) : "";
    const bar = s.status === "running"
      ? `<div class="progress ${s.progress == null ? "indeterminate" : ""}"><span style="width:${s.progress ?? 0}%"></span></div>` : "";
    return `<li class="${s.status}"><span class="st">${icon}</span><div>${esc(s.title)}${s.detail ? ` <span class="detail">· ${esc(s.detail)}</span>` : ""}${bar}</div><span class="t">${dur}</span></li>`;
  }).join("");

  $("#jobError").innerHTML = job.status === "failed" && job.error
    ? `<div class="alert bad"><span class="icon">!</span><div>${esc(job.error)}<br><span class="hint">Xem “Log chi tiết” bên dưới. File trung gian được giữ trong thư mục _work.</span></div></div>` : "";

  const outputsKey = JSON.stringify([job.outputs, job.status]);
  if (outputsKey !== state.outputsKey) {
    state.outputsKey = outputsKey;
    renderOutputs(job);
  }
  if (job.report) {
    const key = `${job.id}:${job.status}`;
    if (key !== state.reportKey) {
      state.reportKey = key;
      if (job.kind === "diff") renderDiffReport(job);
      else renderReport(job);
    }
  }
}

function renderOutputs(job) {
  // CSV for QC: "csv", or "csv_1", "csv_2"… when it is split into parts.
  const csvKeys = Object.keys(job.outputs).filter((k) => /^csv(_\d+)?$/.test(k))
    .sort((a, b) => Number(a.slice(4) || 0) - Number(b.slice(4) || 0));
  const order = ["gpkg", "pmtiles", ...csvKeys, "grid", "report_md", "report_json", "log"];
  const icons = { gpkg: "GPKG", pmtiles: "PMT", csv: "CSV", geojson: "JSON", report: "MD", log: "LOG" };
  const outs = order.map((k) => job.outputs[k]).filter(Boolean);
  $("#outputs").innerHTML = outs.map((o) => `
    <div class="out-row">
      <div class="ico ${o.kind}">${o.key === "report_json" ? "JSON" : icons[o.kind] || "FILE"}</div>
      <div><div class="nm">${esc(o.name)}</div><div class="meta">${esc(o.label)} · ${fmtBytes(o.size)}</div></div>
      <div class="btn-row">
        <a class="btn small" href="/api/files/${esc(o.token)}?download=1" download>Tải về</a>
        <button class="btn small" type="button" data-reveal="${esc(o.token)}">Hiện trong Finder</button>
      </div>
    </div>`).join("");
  const pm = job.outputs.pmtiles;
  const map = job.kind === "diff"
    ? previewUrl(pm?.token, { mode: "diff", grid: job.outputs.grid?.token || "", name: job.name })
    : previewUrl(pm?.token, { name: pm?.name });
  $("#outActions").innerHTML = job.output_dir_token ? `
    <button class="btn" type="button" data-reveal="${esc(job.output_dir_token)}">Mở thư mục output</button>
    ${pm && job.status === "done" ? `<a class="btn primary" href="${map}" target="_blank" rel="noopener">${job.kind === "diff" ? "Xem bản đồ diff" : "Xem bản đồ 3D"}</a>` : ""}
    <span class="hint mono">${esc(job.output_dir || "")}</span>` : "";
}

// ------------------------------------------------------------------ report
function renderReport(job) {
  $("#reportCard").hidden = false;
  if (job.report.versions) renderVersions(job);
  else renderWholeReport(job, $("#report"));
}

const versionLabel = (value) => value ?? "(trống)";
const builtDate = (built) => (built ? new Date(built).toLocaleDateString("vi-VN") : "—");

// Which config_version is newest in the file, and a picker that reports on one version alone.
function renderVersions(job) {
  const v = job.report.versions;
  const latest = v.latest == null ? null : v.rows[0];
  const head = latest
    ? `<div class="base-count">Build mới nhất: <code>${esc(versionLabel(latest.value))}</code>, ngày ${builtDate(latest.built)}</div>
       <p class="hint">${fmtInt(latest.count)} / ${fmtInt(job.report.total)} building (${fmtNum(latest.pct, 2)}%) · chỉ tính các bản có trong file này</p>`
    : `<p class="hint">Không đọc được ngày từ <code>build_id</code> nên không kết luận bản nào mới nhất.</p>`;
  const rows = v.rows.map((r, i) => `<tr data-ver="${i}"><td><code>${esc(versionLabel(r.value))}</code></td>
    <td>${builtDate(r.built)}</td><td class="n">${fmtInt(r.count)}</td><td class="n">${fmtNum(r.pct, 2)}%</td></tr>`).join("");
  const options = v.rows.map((r, i) => `<option value="${i}">${esc(versionLabel(r.value))} · ${fmtInt(r.count)}</option>`).join("");
  $("#report").innerHTML = head
    + `<div class="tbl-wrap"><table class="province-table"><thead><tr><th>config_version</th><th>Build gần nhất</th><th class="n">Building</th><th class="n">%</th></tr></thead><tbody>${rows}</tbody></table></div>
    <div id="h3Check"></div>
    <label class="field province-pick"><span>Xem số liệu cho</span><select id="versionSel"><option value="">Toàn file · ${fmtInt(job.report.total)}</option>${options}</select></label>
    <div id="versionBody"></div>`;
  if (state.h3Picked?.job !== job.id) state.h3Picked = { job: job.id };
  if (job.report.cells && v.rows.length) mountH3Check($("#h3Check"), { cells: job.report.cells, versions: v, name: job.name, picked: state.h3Picked });
  const sel = $("#versionSel");
  const show = (index) => {
    sel.value = index;
    state.reportVersion = { job: job.id, index };
    $$("#report tr[data-ver]").forEach((tr) => tr.classList.toggle("active", tr.dataset.ver === index));
    if (index === "") { renderWholeReport(job, $("#versionBody")); return; }
    const { value } = v.rows[index];
    const item = v.items.find((it) => it.value === value);
    const r = { ...job.report, ...item.report, building_tier: null, provinces: null, overlap: null, versions: null };
    $("#versionBody").innerHTML = reportBody(job, r, { scope: "bản này" });
    bindCopy();
  };
  sel.addEventListener("change", () => show(sel.value));
  $$("#report tr[data-ver]").forEach((tr) => tr.addEventListener("click", () => show(tr.dataset.ver)));
  show(state.reportVersion?.job === job.id ? state.reportVersion.index : "");
}

function renderWholeReport(job, box) {
  const pv = job.report.provinces;
  if (!pv) { box.innerHTML = reportBody(job, job.report); bindCopy(); return; }
  // Keep the province picked while the job polls (the report is redrawn when the job ends).
  const keep = state.reportProvince?.job === job.id ? state.reportProvince.value : "";
  box.innerHTML = provinceOverview(job, pv) + `<div id="reportBody"></div>`;
  const sel = $("#provinceSel");
  const show = (value) => {
    sel.value = value;
    state.reportProvince = { job: job.id, value };
    const item = value === "" ? null : pv.items.find((it) => provinceKey(it) === value);
    // A province's report carries its own figures; accounting, tiles and schema stay the whole file's.
    const r = item ? { ...job.report, ...item.report, building_tier: null, provinces: null } : job.report;
    $("#reportBody").innerHTML = (item ? `<h3 class="province-title">${esc(provinceLabel(item))}${item.code ? ` <span class="hint mono">${esc(item.code)}</span>` : ""}</h3>` : "")
      + reportBody(job, r, item);
    $$("#provinceTable tr[data-prov]").forEach((tr) => tr.classList.toggle("active", tr.dataset.prov === value));
    bindCopy();
  };
  sel.addEventListener("change", () => show(sel.value));
  $$("#provinceTable tr[data-prov]").forEach((tr) => tr.addEventListener("click", (e) => {
    if (e.target.closest("a")) return;
    show(tr.dataset.prov);
    $("#reportBody").scrollIntoView({ behavior: "smooth", block: "start" });
  }));
  $$("#provinceTable th[data-sort]").forEach((th) => th.addEventListener("click", () => sortProvinceTable(th)));
  show(pv.items.some((it) => provinceKey(it) === keep) ? keep : "");
}

const provinceKey = (it) => (it.value == null ? "__none__" : it.value);
const provinceLabel = (it) => (it.value == null ? "Ngoài 34 tỉnh" : it.value);

// One row per province with its headline figures, and the picker that switches the report below.
function provinceOverview(job, pv) {
  const pm = job.outputs.pmtiles;
  const rows = pv.items.map((it) => {
    const r = it.report;
    const h = r.height;
    const def = h?.by_source.find((s) => s.src === "default");
    const ov = r.overlap;
    return { it, total: r.total, real: h?.real_pct, def: h ? (def?.pct ?? 0) : null, out: h?.outlier_count,
      med: h?.stats.median, max: h?.stats.max, small: ov?.small?.pct, ovl: ov?.ratio_pct };
  });
  const maxTotal = Math.max(...rows.map((x) => x.total), 1);
  const hasH = rows.some((x) => x.real != null);
  const hasSmall = rows.some((x) => x.small != null);
  const hasOv = rows.some((x) => x.ovl != null);
  const pct = (v) => (v == null ? "—" : `${fmtNum(v, 2)}%`);
  const col = (key, label, tip, show = true) => (show ? `<th class="n" data-sort="${key}" title="${esc(tip)}">${label}</th>` : "");
  const smallM2 = rows.find((x) => x.it.report.overlap?.small)?.it.report.overlap.small.below_m2;
  const head = `<tr><th data-sort="name">Tỉnh / thành</th>${col("total", "Building", "Số building trong tỉnh")}`
    + col("real", "% cao thực", "Có chiều cao từ cột chiều cao hoặc số tầng (không phải mặc định)", hasH)
    + col("def", "% mặc định", "Chiều cao gán mặc định (h_src = default)", hasH)
    + col("out", "Outlier", "Giá trị gốc ngoài khoảng hợp lệ", hasH)
    + col("med", "Trung vị m", "height_m trung vị", hasH) + col("max", "Max m", "height_m cao nhất", hasH)
    + col("small", `% &lt; ${smallM2 ?? ""} m²`, "Tỉ lệ footprint nhỏ hơn ngưỡng (thường là rác)", hasSmall)
    + col("ovl", "% chồng", "Σ diện tích giao từng cặp / Σ diện tích footprint", hasOv) + "<th></th></tr>";
  const body = rows.map((x) => {
    const b = x.it.report;
    const map = pm && x.it.code ? `<a class="btn small" href="${previewUrl(pm.token, { name: pm.name, province: x.it.code })}" target="_blank" rel="noopener">Bản đồ</a>` : "";
    const cell = (key, v, text, show = true) => (show ? `<td class="n" data-v="${v ?? ""}">${text}</td>` : "");
    return `<tr data-prov="${esc(provinceKey(x.it))}">
      <td data-v="${esc(provinceLabel(x.it))}">${x.it.value == null ? '<span class="hint">Ngoài 34 tỉnh</span>' : esc(x.it.value)}</td>
      <td class="n" data-v="${x.total}"><span class="inbar" style="width:${Math.max(2, (60 * x.total) / maxTotal)}px"></span>${fmtInt(x.total)}</td>
      ${cell("real", x.real, pct(x.real), hasH)}${cell("def", x.def, pct(x.def), hasH)}${cell("out", x.out, x.out == null ? "—" : fmtInt(x.out), hasH)}
      ${cell("med", x.med, fmtNum(x.med), hasH)}${cell("max", x.max, fmtNum(x.max), hasH)}
      ${cell("small", x.small, pct(x.small), hasSmall)}${cell("ovl", x.ovl, x.ovl == null ? "—" : `${fmtNum(x.ovl, 3)}%`, hasOv)}
      <td>${map}</td></tr>`;
  }).join("");
  const options = pv.items.map((it) => `<option value="${esc(provinceKey(it))}">${esc(provinceLabel(it))} · ${fmtInt(it.report.total)}</option>`).join("");
  const note = `${pv.count} tỉnh có dữ liệu · gán theo tâm footprint vào ranh giới 34 tỉnh${pv.source ? ` (${pv.source})` : ""}`
    + (pv.unassigned ? ` · ${fmtInt(pv.unassigned)} building ngoài mọi tỉnh` : "") + " · bấm một dòng để xem chi tiết, bấm tiêu đề cột để sắp xếp";
  return `<label class="field province-pick"><span>Phạm vi báo cáo</span><select id="provinceSel"><option value="">Toàn bộ file · ${fmtInt(job.report.total)}</option>${options}</select></label>`
    + section("Chất lượng theo tỉnh thành", note, `<div class="tbl-wrap scroll-y"><table id="provinceTable" class="province-table"><thead>${head}</thead><tbody>${body}</tbody></table></div>`);
}

function sortProvinceTable(th) {
  const table = th.closest("table");
  const idx = [...th.parentNode.children].indexOf(th);
  const desc = th.dataset.dir !== "desc";
  $$("th", table).forEach((x) => delete x.dataset.dir);
  th.dataset.dir = desc ? "desc" : "asc";
  const tbody = table.tBodies[0];
  const val = (tr) => tr.children[idx].dataset.v ?? "";
  const rows = [...tbody.rows].sort((a, b) => {
    const [x, y] = [val(a), val(b)];
    const num = x !== "" && y !== "" && !Number.isNaN(Number(x)) && !Number.isNaN(Number(y));
    if (x === "" || y === "") return x === y ? 0 : x === "" ? 1 : -1; // blanks last either way
    const c = num ? Number(x) - Number(y) : x.localeCompare(y, "vi");
    return desc ? -c : c;
  });
  rows.forEach((tr) => tbody.appendChild(tr));
}

function bindCopy() {
  $$("#report [data-copy]").forEach((b) => b.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(b.dataset.copy);
      b.textContent = "Đã copy";
      setTimeout(() => { b.textContent = "Copy lat,long"; }, 1500);
    } catch {
      window.prompt("Trình duyệt chặn clipboard, copy thủ công:", b.dataset.copy);
    }
  }));
}

// The report sections of the whole file, or of one province (`item`).
function reportBody(job, r, item = null) {
  const h = r.height;
  const pm = job.outputs.pmtiles;
  const acc = r.accounting || {};
  const idCol = r.id_col || null;

  let html = `<div class="kpis">${kpi(item ? `Building trong ${item.scope || "tỉnh"}` : "Tổng building", fmtInt(r.total), item ? `${fmtNum((100 * r.total) / (job.report.total || 1), 2)}% cả file` : "")}`;
  if (h) {
    html += kpi("Có chiều cao thực", fmtInt(h.real_count), `${fmtNum(h.real_pct, 2)}% · từ cột chiều cao/số tầng`)
      + kpi("Outlier", fmtInt(h.outlier_count), "giá trị gốc ngoài khoảng hợp lệ")
      + kpi("height_m trung vị", `${fmtNum(h.stats.median)} m`, `TB ${fmtNum(h.stats.mean)} · p90 ${fmtNum(h.stats.p90)} · p99 ${fmtNum(h.stats.p99)}`)
      + kpi("height_m cao nhất", `${fmtNum(h.stats.max)} m`, `thấp nhất ${fmtNum(h.stats.min)} m`);
  }
  if (r.small) html += kpi(`Footprint < ${r.small.below_m2} m²`, fmtInt(r.small.count), `${fmtNum(r.small.pct, 2)}%`);
  html += `</div>`;

  const flow = [`Input ${fmtInt(acc.input_count)}`, `GPKG ${fmtInt(acc.normalized_count)}`];
  if (acc.pmtiles_features != null) flow.push(`PMTiles ${fmtInt(acc.pmtiles_features)} feature`);
  const tiles = r.pmtiles;
  if (!item) html += `<p class="accounting">Đối soát: ${flow.join(" → ")}${acc.filtered_out ? ` · lọc bỏ ${fmtInt(acc.filtered_out)}` : ""}${acc.has_parts != null ? ` · ${fmtInt(acc.has_parts)} toà có khối con, ${fmtInt(acc.is_part)} khối con` : ""}${tiles ? ` · ${fmtInt(tiles.addressed_tiles)} tile z${tiles.minzoom}–${tiles.maxzoom}, ${fmtBytes(tiles.size_bytes)}${tiles.verified ? " · verify OK" : ""}` : ""}${r.shadows ? ` · layer bóng ${fmtInt(r.shadows.features)} polygon z${r.shadows.minzoom}–${r.shadows.maxzoom}, ${fmtBytes(r.shadows.tiles_bytes)}` : ""}</p>`;
  if (r.tile_schema && !item) html += schemaReport(r.tile_schema);
  if (item && pm && item.code) html += `<div class="out-actions"><a class="btn small primary" href="${previewUrl(pm.token, { name: pm.name, province: item.code })}" target="_blank" rel="noopener">Xem ${esc(item.value)} trên bản đồ 3D</a></div>`;

  if (h) {
    html += section("Phân bố height_m", "số building theo khoảng chiều cao", hbars(h.histogram.map((b) => ({ label: b.label, count: b.count, pct: b.pct }))));
    html += section("Nguồn chiều cao (h_src)", "height = cột chiều cao · levels = số tầng · default = mặc định", hbars(h.by_source.map((s) => ({ label: s.src, count: s.count, pct: s.pct }))));
    if (h.raw) {
      html += `<p class="accounting">Cột gốc <code>${esc(h.raw.column === RAW_HEIGHT ? "height_m" : h.raw.column)}</code>${h.raw.column === RAW_HEIGHT ? " (trước khi xử lý, lưu ở h_raw)" : ""}: trống ${fmtInt(h.raw.null)} · ≤ 0 m: ${fmtInt(h.raw.zero_or_negative)} · min ${fmtNum(h.raw.min)} · max ${fmtNum(h.raw.max)} m</p>`;
    }
  }

  for (const cat of r.categories) {
    const max = Math.max(...cat.rows.map((x) => x.count), 1);
    const rows = cat.rows.map((x) => `<tr>
      <td>${x.value == null ? '<span class="hint">(trống)</span>' : esc(x.value)}</td>
      <td class="n">${fmtInt(x.count)}</td>
      <td class="n"><span class="inbar" style="width:${Math.max(2, (60 * x.count) / max)}px"></span>${fmtNum(x.pct, 2)}%</td>
      ${h ? `<td class="n">${fmtNum(x.mean_h)}</td><td class="n">${fmtNum(x.max_h)}</td><td class="n">${fmtNum(x.default_pct)}%</td>` : ""}
    </tr>`).join("");
    const head = `<tr><th>Giá trị</th><th class="n">Số lượng</th><th class="n">%</th>${h ? '<th class="n">height_m TB</th><th class="n">height_m max</th><th class="n">% mặc định</th>' : ""}</tr>`;
    const more = cat.other_count > 0 ? `<p class="hint">+ ${fmtInt(cat.other_count)} building thuộc các giá trị khác</p>` : "";
    html += section(`Theo ${cat.column}`, "", `<div class="tbl-wrap"><table><thead>${head}</thead><tbody>${rows}</tbody></table></div>${more}`);
  }

  if (h) {
    html += section(`Outlier (${fmtInt(h.outlier_count)})`, "giá trị gốc ngoài khoảng hợp lệ — cần kiểm tra lại dữ liệu nguồn", featureTable(r.outliers, pm, idCol, true));
    html += section("Cao nhất (hợp lệ)", `top ${r.tallest.length} theo height_m`, featureTable(r.tallest, pm, idCol, false));
  }
  const ov = r.overlap;
  if (ov) {
    html += section(`Footprint chồng lấn: ${fmtNum(ov.ratio_pct, 3)}%`,
      `Σ diện tích giao từng cặp / Σ diện tích footprint = ${fmtInt(ov.overlap_m2)} / ${fmtInt(ov.total_m2)} m² · ${fmtInt(ov.pairs)} cặp ≥ ${ov.min_m2} m² · ${fmtInt(ov.overlapping_footprints)}/${fmtInt(ov.footprints)} footprint bị chồng${ov.parts_excluded ? " · không tính khối con" : ""}${ov.small ? ` · footprint < ${ov.small.below_m2} m²: ${fmtInt(ov.small.count)} (${fmtNum(ov.small.pct, 2)}%)` : ""} · top ${ov.top.length} theo % diện tích bị đè`,
      featureTable(ov.top, pm, idCol || "feature_fid", false,
        { ...OVERLAP_TIPS, ...(idCol ? { [idCol]: `id của footprint bị chồng lấn (cột ${idCol})` } : {}) }));
  }
  if (r.building_tier) html += tierReport(r.building_tier);
  const md = job.outputs.report_md;
  if (md) html += `<div class="out-actions"><a class="btn small" href="/api/files/${esc(md.token)}?download=1" download>Tải báo cáo .md</a><a class="btn small" href="/api/files/${esc(job.outputs.report_json.token)}?download=1" download>Tải báo cáo .json</a></div>`;
  return html;
}

// [B-05] Building Tier v2: counts by tier, basis, height_class and QC flag.
function tierReport(t) {
  const total = t.total || 1;
  const table = (head, counts) => `<div class="tbl-wrap"><table><thead><tr><th>${esc(head)}</th><th class="n">Số lượng</th><th class="n">%</th></tr></thead><tbody>${
    Object.entries(counts).map(([k, v]) => `<tr><td>${k ? `<code>${esc(k)}</code>` : '<span class="hint">(trống)</span>'}</td><td class="n">${fmtInt(v)}</td><td class="n">${fmtNum((100 * v) / total, 2)}%</td></tr>`).join("")
  }</tbody></table></div>`;
  const src = `Tag OSM: ${fmtInt(t.osm_tags_found)}/${fmtInt(t.with_osm_id)} feature có id OSM khớp ${t.osm_tags_file ? `<code>${esc(t.osm_tags_file)}</code>` : "<b>(không có file tag OSM)</b>"}`
    + ` · building:part: ${fmtInt(t.parts)}${t.parts_without_parent ? `, <b>${fmtInt(t.parts_without_parent)} không có footprint cha</b> (để trống tier)` : ""}`;
  return section("Building tier v2 (B-05)", src,
    `<div class="opt-grid">${table("building_tier", t.counts)}${table("height_class", t.height_class)}${table("tier_basis", t.tier_basis)}${
      Object.keys(t.flags).length ? table("qc_flags", t.flags) : ""}</div>`);
}

// How the written PMTiles compares with the tile schema, and what the data lacked or added.
function schemaReport(ts) {
  const chk = ts.check;
  const notes = [];
  if (ts.dropped?.length) notes.push(`Cột của dữ liệu không có trong schema, không đưa vào tile: ${ts.dropped.join(", ")}`);
  if (chk?.ok) {
    const extra = notes.length ? ` · ${esc(notes.join(" · "))}` : "";
    return `<p class="accounting">Schema PMTiles <code>${esc(ts.name)}</code>: khớp ${chk.matched}/${chk.fields} field · layer <code>${esc(chk.layer)}</code> · z${chk.zooms[0]}–${chk.zooms[1]}${extra}</p>`;
  }
  const problems = [];
  if (!chk) problems.push("Chưa kiểm tra file PMTiles (cần pmtiles CLI).");
  else {
    if (!chk.layer_found) problems.push(`Không có layer ${chk.layer}.`);
    if (chk.missing.length) problems.push(`Thiếu: ${chk.missing.join(", ")} (không có cột, hoặc cột toàn NULL).`);
    if (chk.extra.length) problems.push(`Thừa: ${chk.extra.join(", ")}.`);
    for (const w of chk.wrong_type) problems.push(`${w.field} là ${w.got}, cần ${w.expected}.`);
    if (chk.layer_found && String(chk.zooms) !== String(chk.expected_zooms)) problems.push(`Zoom ${chk.zooms[0]}–${chk.zooms[1]}, cần ${chk.expected_zooms[0]}–${chk.expected_zooms[1]}.`);
  }
  const head = chk ? `PMTiles lệch schema <code>${esc(ts.name)}</code>: ${chk.matched}/${chk.fields} field khớp.` : `Schema <code>${esc(ts.name)}</code>.`;
  return `<div class="alert warn"><span class="icon">!</span><div>${head} ${esc([...problems, ...notes].join(" "))}</div></div>`;
}

const OVERLAP_TIPS = {
  area_m2: "Diện tích footprint này (m²)",
  overlap_m2: "Tổng diện tích phần giao với mọi footprint khác (m², cộng từng cặp, mỗi cặp ≥ 1 m²)",
  overlap_pct: "overlap_m2 / area_m2 × 100. Trên 100% nghĩa là có nhiều footprint đè chồng lên cùng một chỗ (thường là dữ liệu trùng)",
  overlaps: "Số footprint khác đè lên footprint này",
  worst_with: "Footprint đè lên footprint này nhiều nhất (theo m² giao)",
  feature_fid: "fid của footprint trong GeoPackage (input không có cột id)",
};

function featureTable(rows, pm, idCol, isOutlier, tips = {}) {
  if (!rows?.length) return `<p class="hint">Không có.</p>`;
  const skip = new Set(["bbox", "center", "fid"]);
  const keys = Object.keys(rows[0]).filter((k) => !skip.has(k));
  const head = `<tr>${keys.map((k) => `<th class="${typeof rows[0][k] === "number" ? "n" : ""}"${tips[k] ? ` title="${esc(tips[k])}"` : ""}>${esc(k)}${k === "height_m" && isOutlier ? " (sau xử lý)" : ""}</th>`).join("")}<th></th></tr>`;
  const body = rows.map((r) => {
    const cells = keys.map((k) => {
      const v = r[k];
      if (typeof v === "number") return `<td class="n">${fmtNum(v, 2)}</td>`;
      return `<td class="${k === idCol ? "id" : ""}" title="${esc(v)}">${v == null ? "" : esc(v)}</td>`;
    }).join("");
    let link = "";
    if (r.center) {
      const params = { name: pm?.name || "", lon: r.center[0].toFixed(6), lat: r.center[1].toFixed(6), z: "17.5" };
      if (idCol && r[idCol] != null) Object.assign(params, { idcol: idCol, id: String(r[idCol]) });
      link = pm ? `<a class="btn small" href="${previewUrl(pm.token, params)}" target="_blank" rel="noopener">Xem 3D</a>`
        : `<span class="hint mono">${r.center[1].toFixed(5)}, ${r.center[0].toFixed(5)}</span>`;
      const ll = `${r.center[1].toFixed(6)},${r.center[0].toFixed(6)}`;
      link += ` <button type="button" class="btn small" data-copy="${ll}" title="Copy lat,long: ${ll}">Copy lat,long</button>`;
    }
    return `<tr>${cells}<td>${link}</td></tr>`;
  }).join("");
  return `<div class="tbl-wrap scroll-y"><table><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
}

// ------------------------------------------------------------------ history
async function loadHistory() {
  let list;
  try { list = await api("/api/jobs"); } catch { return; }
  $("#historyCard").hidden = list.length === 0;
  $("#history").innerHTML = list.map((j) => `
    <li><button type="button" data-job="${esc(j.id)}" class="${j.id === state.jobId ? "active" : ""}">
      <span><span class="badge kind">${esc(KIND_LABEL[j.kind] || j.kind)}</span> ${esc(j.name)} <span class="badge ${j.status}">${STATUS_LABEL[j.status] || j.status}</span></span>
      <span class="when">${new Date(j.created * 1000).toLocaleTimeString("vi-VN")}</span>
    </button></li>`).join("");
  $$("#history [data-job]").forEach((b) => b.addEventListener("click", () => showJob(b.dataset.job, true)));
}

init();
