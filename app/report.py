"""Height QA report computed from the normalised GeoPackage.

Reads the GeoPackage read-only through Python's sqlite3 (attribute queries
only; no spatial functions needed). Feature locations come from the bounding
box stored in each GeoPackage geometry header.
"""

from __future__ import annotations

import math
import re
import sqlite3
from contextlib import closing
import struct
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from . import tools
from .probe import quote_ident as q
from .sqlbuild import HEIGHT_FIELD

H = q(HEIGHT_FIELD)

HEIGHT_BIN_EDGES: tuple[float, ...] = (0, 3, 6, 10, 15, 25, 40, 60, 100, 200)
CATEGORY_LIMIT = 25
CATEGORY_FETCH_LIMIT = 1000
OUTLIER_LIMIT = 100
TALLEST_LIMIT = 20
REAL_HEIGHT_SOURCES = ("height", "levels", "clamped")

GPKG_MAGIC = b"GP"
GPKG_HEADER_BYTES = 8
# Envelope indicator -> number of doubles stored after the 8-byte header.
GPKG_ENVELOPE_DOUBLES = {0: 0, 1: 4, 2: 6, 3: 6, 4: 8}
WKB_POINT_TYPES = {1, 1001, 2001, 3001}


@dataclass(frozen=True)
class ReportSpec:
    """Which columns the report should look at."""

    table: str
    geom_col: str = "geom"
    has_height: bool = True
    id_col: str | None = None
    height_col: str | None = None
    levels_col: str | None = None
    prov_col: str | None = None
    category_cols: tuple[str, ...] = field(default_factory=tuple)
    where: str | None = None  # only the rows matching this SQL condition (one province)
    category_limit: int = CATEGORY_LIMIT
    outlier_limit: int = OUTLIER_LIMIT
    tallest_limit: int = TALLEST_LIMIT


def _from(spec: ReportSpec) -> str:
    """The rows the report reads: the table, or its rows matching spec.where (SQLite flattens it)."""
    t = q(spec.table)
    return f"(SELECT * FROM {t} WHERE {spec.where})" if spec.where else t


def build_report(gpkg: Path, spec: ReportSpec) -> dict[str, Any]:
    """Compute the height report for one GeoPackage table.

    Complexity: a handful of full scans plus GROUP BYs; fine for 10^7 rows.
    """
    with closing(tools.connect_ro(gpkg)) as conn:
        columns = _table_columns(conn, spec.table)
        t = _from(spec)
        total = conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
        report: dict[str, Any] = {"total": total, "height": None, "categories": [], "outliers": [], "tallest": []}
        has_height = spec.has_height and HEIGHT_FIELD in columns
        if has_height and total:
            report["height"] = _height_section(conn, spec, columns, total)
        for col in spec.category_cols:
            if col in columns:
                report["categories"].append(_category_section(conn, spec, col, total, has_height))
        if has_height:
            report["outliers"] = _feature_rows(conn, spec, columns, where='"h_outlier" = 1',
                                               order=_outlier_order(spec, columns), limit=spec.outlier_limit)
            report["tallest"] = _feature_rows(conn, spec, columns, where='"h_outlier" = 0',
                                              order=f"{H} DESC", limit=spec.tallest_limit)
    return report


GROUP_CATEGORY_LIMIT = 10
GROUP_OUTLIER_LIMIT = 20
GROUP_TALLEST_LIMIT = 10


def build_group_reports(gpkg: Path, spec: ReportSpec, column: str, labels: dict[str, str] | None = None
                        ) -> list[dict[str, Any]]:
    """The report of each value of `column` (one province each), largest first; rows where it is NULL
    come last with value None. Shorter lists than the whole report keep the JSON small.

    Complexity: the same queries as build_report once per value, each reading its rows only through
    an index on `column` (the pipeline creates one)."""
    with closing(tools.connect_ro(gpkg)) as conn:
        values = conn.execute(f"SELECT {q(column)}, COUNT(*) FROM {q(spec.table)} GROUP BY 1 "
                              "ORDER BY ({0} IS NULL), 2 DESC".format(q(column))).fetchall()
    out = []
    for value, _ in values:
        where = f"{q(column)} IS NULL" if value is None else f"{q(column)} = {_sql_text(value)}"
        sub = replace(spec, where=where, category_limit=GROUP_CATEGORY_LIMIT, outlier_limit=GROUP_OUTLIER_LIMIT,
                      tallest_limit=GROUP_TALLEST_LIMIT)
        r = build_report(gpkg, sub)
        out.append({"value": value, "code": (labels or {}).get(value), "report": r})
    return out


H3_RES = 8  # the cells builds are planned in
VERSION_COLUMN, BUILD_COLUMN = "config_version", "build_id"
_BUILD_STAMP = re.compile(r"(\d{8})-(\d{6})")


def version_section(gpkg: Path, table: str) -> dict[str, Any] | None:
    """One row per config_version, newest build first, and which version that is. None without the column.

    "Newest" is the date-time inside build_id (build-bldg-20261229-164843), not updated_at, which is the
    same on every row of a MapOps export."""
    with closing(tools.connect_ro(gpkg)) as conn:
        columns = _table_columns(conn, table)
        if VERSION_COLUMN not in columns:
            return None
        build = q(BUILD_COLUMN) if BUILD_COLUMN in columns else "NULL"
        groups = conn.execute(f"SELECT {q(VERSION_COLUMN)}, {build}, COUNT(*) FROM {q(table)} GROUP BY 1, 2").fetchall()
    found: dict[Any, dict[str, Any]] = {}
    total = 0
    for version, build_id, n in groups:
        row = found.setdefault(version, {"value": version, "count": 0, "built": None})
        row["count"] += n
        total += n
        if m := _BUILD_STAMP.search(str(build_id or "")):
            d, t = m.groups()
            stamp = f"{d[:4]}-{d[4:6]}-{d[6:]}T{t[:2]}:{t[2:4]}:{t[4:]}"
            row["built"] = max(row["built"] or "", stamp)
    rows = sorted(found.values(), key=lambda r: (r["built"] or "", r["count"]), reverse=True)
    for r in rows:
        r["pct"] = _pct(r["count"], total)
    return {"column": VERSION_COLUMN, "rows": rows, "latest": rows[0]["value"] if rows and rows[0]["built"] else None}


def cell_section(gpkg: Path, table: str, geom_col: str) -> dict[str, Any]:
    """Buildings per H3 r8 cell and config_version, retired ones left out. A building is in the cell of
    its bounding box centre (as app.provinces does), read from the GeoPackage geometry header."""
    import h3

    with closing(tools.connect_ro(gpkg)) as conn:
        columns = _table_columns(conn, table)
        retired = "lower(coalesce(\"status\", '')) = 'retired'" if "status" in columns else "0"
        found: dict[str, dict[Any, int]] = {}
        out = {"res": H3_RES, "active": 0, "retired": 0, "unplaced": 0}
        # 64 bytes hold the header and its envelope (or a whole point), so big footprints cost nothing.
        for blob, version, gone in conn.execute(
                f"SELECT substr({q(geom_col)}, 1, 64), {q(VERSION_COLUMN)}, {retired} FROM {q(table)}"):
            if gone:
                out["retired"] += 1
                continue
            out["active"] += 1
            box = gpkg_envelope(blob)
            if box is None:
                out["unplaced"] += 1
                continue
            versions = found.setdefault(h3.latlng_to_cell((box[1] + box[3]) / 2, (box[0] + box[2]) / 2, H3_RES), {})
            versions[version] = versions.get(version, 0) + 1
    out["cells"] = [{"cell": cell, "count": sum(v.values()), "versions": sorted(v.items(), key=lambda kv: -kv[1])}
                    for cell, v in sorted(found.items())]
    return out


def _sql_text(value: Any) -> str:
    return "'" + str(value).replace("'", "''") + "'"


def group_summary(item: dict[str, Any]) -> dict[str, Any]:
    """One row of the province overview: the headline figures of a group's report."""
    r = item["report"]
    h = r.get("height") or {}
    src = {s["src"]: s for s in h.get("by_source", [])}
    ov = r.get("overlap") or {}
    return {
        "value": item["value"], "code": item.get("code"), "total": r["total"],
        "real_pct": h.get("real_pct"), "default_pct": (src.get("default") or {}).get("pct", 0.0 if h else None),
        "outliers": h.get("outlier_count"), "median_h": (h.get("stats") or {}).get("median"),
        "max_h": (h.get("stats") or {}).get("max"),
        "small_pct": (ov.get("small") or {}).get("pct"), "overlap_pct": ov.get("ratio_pct"),
    }


def _height_section(conn: sqlite3.Connection, spec: ReportSpec, columns: set[str], total: int) -> dict[str, Any]:
    t = _from(spec)
    pairs = [(float(v), int(n)) for v, n in conn.execute(
        f"SELECT {H}, COUNT(*) FROM {t} WHERE {H} IS NOT NULL GROUP BY {H} ORDER BY {H}"
    )]
    counted = sum(n for _, n in pairs)
    mean = sum(v * n for v, n in pairs) / counted if counted else None

    by_source = []
    if "h_src" in columns:
        for src, n in conn.execute(f'SELECT "h_src", COUNT(*) FROM {t} GROUP BY 1 ORDER BY 2 DESC'):
            by_source.append({"src": src, "count": n, "pct": _pct(n, total)})
    real = sum(s["count"] for s in by_source if s["src"] in REAL_HEIGHT_SOURCES)
    outliers = conn.execute(f'SELECT COUNT(*) FROM {t} WHERE "h_outlier" = 1').fetchone()[0] \
        if "h_outlier" in columns else 0

    raw = None
    if spec.height_col and spec.height_col in columns:
        h = q(spec.height_col)
        row = conn.execute(
            f"SELECT SUM({h} IS NULL), SUM(CAST({h} AS REAL) <= 0), MIN(CAST({h} AS REAL)), "
            f"MAX(CAST({h} AS REAL)) FROM {t}"
        ).fetchone()
        raw = {"column": spec.height_col, "null": row[0] or 0, "zero_or_negative": row[1] or 0,
               "min": row[2], "max": row[3]}

    return {
        "stats": {
            "count": counted,
            "min": pairs[0][0] if pairs else None,
            "max": pairs[-1][0] if pairs else None,
            "mean": mean,
            "median": quantile(pairs, 0.5),
            "p90": quantile(pairs, 0.9),
            "p99": quantile(pairs, 0.99),
        },
        "real_count": real,
        "real_pct": _pct(real, total),
        "outlier_count": outliers,
        "by_source": by_source,
        "histogram": histogram(pairs, HEIGHT_BIN_EDGES, total),
        "raw": raw,
    }


def _category_section(conn: sqlite3.Connection, spec: ReportSpec, col: str, total: int,
                      has_height: bool) -> dict[str, Any]:
    t, c = _from(spec), q(col)
    metrics = f", AVG({H}), MAX({H}), SUM(\"h_src\" = 'default')" if has_height else ""
    rows = conn.execute(
        f"SELECT {c}, COUNT(*){metrics} FROM {t} GROUP BY 1 ORDER BY 2 DESC LIMIT {CATEGORY_FETCH_LIMIT}"
    ).fetchall()
    out = []
    for r in rows[:spec.category_limit]:
        item = {"value": r[0], "count": r[1], "pct": _pct(r[1], total)}
        if has_height:
            item |= {"mean_h": r[2], "max_h": r[3], "default_pct": _pct(r[4] or 0, r[1])}
        out.append(item)
    shown = sum(item["count"] for item in out)
    return {"column": col, "rows": out, "other_count": total - shown, "distinct_shown": len(out)}


def _outlier_order(spec: ReportSpec, columns: set[str]) -> str:
    if spec.height_col and spec.height_col in columns:
        return f"CAST({q(spec.height_col)} AS REAL) DESC"
    return f"{H} DESC"


def _feature_rows(conn: sqlite3.Connection, spec: ReportSpec, columns: set[str], *, where: str,
                  order: str, limit: int) -> list[dict[str, Any]]:
    wanted = ["fid"]
    for col in (spec.id_col, spec.height_col, spec.levels_col, spec.prov_col, *spec.category_cols,
                HEIGHT_FIELD, "h_src"):
        if col and col in columns and col not in wanted:
            wanted.append(col)
    select = ", ".join(q(c) for c in wanted)
    geom = q(spec.geom_col) if spec.geom_col in columns else "NULL"
    sql = f"SELECT {select}, {geom} FROM {_from(spec)} WHERE {where} ORDER BY {order} LIMIT {limit}"
    rows = []
    for record in conn.execute(sql):
        item = dict(zip(wanted, record[:-1]))
        bbox = gpkg_envelope(record[-1])
        item["bbox"] = bbox
        item["center"] = [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2] if bbox else None
        rows.append(item)
    return rows


def _table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    return {row[1] for row in conn.execute(f"PRAGMA table_info({q(table)})")}


def _pct(part: int | float, whole: int | float) -> float:
    return round(100.0 * part / whole, 2) if whole else 0.0


def quantile(pairs: list[tuple[float, int]], p: float) -> float | None:
    """Nearest-rank quantile over sorted (value, count) pairs.

    Args:
        pairs: (value, count) sorted ascending by value.
        p: Quantile in [0, 1].

    Returns:
        The value at that rank, or None for empty input.
    """
    total = sum(n for _, n in pairs)
    if total == 0:
        return None
    rank = max(1, math.ceil(p * total))
    cumulative = 0
    for value, n in pairs:
        cumulative += n
        if cumulative >= rank:
            return value
    return pairs[-1][0]


def histogram(pairs: list[tuple[float, int]], edges: tuple[float, ...], total: int) -> list[dict[str, Any]]:
    """Bucket (value, count) pairs into [edge_i, edge_i+1) bins plus a last open bin.

    Values below the first edge (negative heights in "keep" mode) land in the first bin.
    """
    counts = [0] * len(edges)
    for value, n in pairs:
        idx = 0
        for i, edge in enumerate(edges):
            if value >= edge:
                idx = i
        counts[idx] += n
    bins = []
    for i, edge in enumerate(edges):
        hi = edges[i + 1] if i + 1 < len(edges) else None
        label = f"{_fmt_edge(edge)}–{_fmt_edge(hi)} m" if hi is not None else f"≥ {_fmt_edge(edge)} m"
        bins.append({"label": label, "lo": edge, "hi": hi, "count": counts[i], "pct": _pct(counts[i], total)})
    return bins


def _fmt_edge(value: float) -> str:
    return str(int(value)) if float(value).is_integer() else str(value)


def gpkg_envelope(blob: bytes | None) -> list[float] | None:
    """Return [minx, miny, maxx, maxy] from a GeoPackage geometry blob header.

    Falls back to the coordinates of a WKB point when no envelope is stored
    (GDAL omits it for points).
    """
    if not blob or len(blob) < GPKG_HEADER_BYTES or blob[:2] != GPKG_MAGIC:
        return None
    flags = blob[3]
    endian = "<" if flags & 0b1 else ">"
    envelope_kind = (flags >> 1) & 0b111
    if envelope_kind not in GPKG_ENVELOPE_DOUBLES:
        return None
    if envelope_kind:
        minx, maxx, miny, maxy = struct.unpack_from(endian + "4d", blob, GPKG_HEADER_BYTES)
        return [minx, miny, maxx, maxy]
    wkb = blob[GPKG_HEADER_BYTES:]
    if len(wkb) < 21:
        return None
    wkb_endian = "<" if wkb[0] == 1 else ">"
    (geom_type,) = struct.unpack_from(wkb_endian + "I", wkb, 1)
    if geom_type not in WKB_POINT_TYPES:
        return None
    x, y = struct.unpack_from(wkb_endian + "2d", wkb, 5)
    return [x, y, x, y]


def render_markdown(report: dict[str, Any], title: str) -> str:
    """Render the report as Markdown for sharing (e.g. in a ticket or chat)."""
    lines = [f"# Báo cáo chiều cao — {title}", ""]
    acc = report.get("accounting") or {}
    lines.append(f"- Tổng số building: **{report['total']:,}**")
    if acc:
        lines.append(f"- Input: {acc.get('input_count', '?'):,} → GPKG: {acc.get('normalized_count', '?'):,}"
                     + (f" → PMTiles: {acc['pmtiles_features']:,} feature" if acc.get("pmtiles_features") else ""))
    sh = report.get("shadows")
    if sh:
        suns = ", ".join(f"{p['label']} {p['azimuth']:g}°/{p['altitude']:g}°" for p in sh["presets"].values())
        taller = f" cao hơn {sh['min_height']:g} m" if sh.get("min_height") else ""
        lines.append(f"- Layer bóng `{sh['layer']}` z{sh.get('minzoom', '?')}–{sh.get('maxzoom', '?')}: "
                     f"{sh['features']:,} polygon từ {sh['casting']:,} building{taller}, "
                     f"{(sh.get('tiles_bytes') or 0) / 1e6:.1f} MB tile, {sh['seconds']:.0f}s (nắng: {suns})")
    if versions := report.get("versions"):
        lines += ["", "## Theo config_version", "", "| config_version | build gần nhất | Building | % |", "|---|---|---:|---:|",
                  *[f"| {r['value'] or '(trống)'} | {(r['built'] or '—').replace('T', ' ')} | {r['count']:,} | {r['pct']} |"
                    for r in versions["rows"]], ""]
    height = report.get("height")
    if height:
        s = height["stats"]
        lines += [
            f"- Có chiều cao thực (height/levels): **{height['real_count']:,}** ({height['real_pct']}%)",
            f"- Outlier (ngoài khoảng hợp lệ): **{height['outlier_count']:,}**",
            f"- {HEIGHT_FIELD}: min {_n(s['min'])} · trung vị {_n(s['median'])} · TB {_n(s['mean'])} · "
            f"p90 {_n(s['p90'])} · p99 {_n(s['p99'])} · max {_n(s['max'])} m",
            "",
            "## Nguồn chiều cao (h_src)",
            "",
            "| h_src | Số lượng | % |",
            "|---|---:|---:|",
            *[f"| {r['src']} | {r['count']:,} | {r['pct']} |" for r in height["by_source"]],
            "",
            f"## Phân bố {HEIGHT_FIELD}",
            "",
            "| Khoảng | Số lượng | % |",
            "|---|---:|---:|",
            *[f"| {b['label']} | {b['count']:,} | {b['pct']} |" for b in height["histogram"]],
        ]
    if report.get("tile_schema"):
        lines += ["", *_schema_lines(report["tile_schema"])]
    for cat in report.get("categories", []):
        lines += ["", f"## Theo `{cat['column']}`", ""]
        if height:
            lines += [f"| Giá trị | Số lượng | % | {HEIGHT_FIELD} TB | {HEIGHT_FIELD} max | % mặc định |",
                      "|---|---:|---:|---:|---:|---:|"]
            lines += [f"| {r['value']} | {r['count']:,} | {r['pct']} | {_n(r.get('mean_h'))} | "
                      f"{_n(r.get('max_h'))} | {r.get('default_pct')} |" for r in cat["rows"]]
        else:
            lines += ["| Giá trị | Số lượng | % |", "|---|---:|---:|"]
            lines += [f"| {r['value']} | {r['count']:,} | {r['pct']} |" for r in cat["rows"]]
    if report.get("outliers"):
        lines += ["", f"## Outlier (tối đa {OUTLIER_LIMIT})", ""]
        keys = [k for k in report["outliers"][0] if k not in ("bbox", "center")]
        lines += ["| " + " | ".join(keys) + " | lon, lat |", "|" + "---|" * (len(keys) + 1)]
        for r in report["outliers"]:
            center = f"{r['center'][0]:.6f}, {r['center'][1]:.6f}" if r.get("center") else ""
            lines.append("| " + " | ".join(str(r.get(k, "")) for k in keys) + f" | {center} |")
    ov = report.get("overlap")
    if ov:
        lines += ["", "## Footprint chồng lấn", "",
                  f"- Tỷ lệ chồng lấn = Σ diện tích giao từng cặp / Σ diện tích footprint = "
                  f"{ov['overlap_m2']:,} / {ov['total_m2']:,} m² = **{ov['ratio_pct']}%**",
                  f"- {ov['pairs']:,} cặp chồng nhau (≥ {ov['min_m2']:g} m²), {ov['overlapping_footprints']:,}/"
                  f"{ov['footprints']:,} footprint bị chồng" + (" · không tính khối con" if ov["parts_excluded"] else "")]
        if sm := ov.get("small"):
            lines.append(f"- Footprint dưới {sm['below_m2']:g} m²: {sm['count']:,}/{ov['footprints']:,} = **{sm['pct']}%**")
        if ov["top"]:
            keys = [k for k in ov["top"][0] if k != "center"]
            lines += ["", "| " + " | ".join(keys) + " | lat, long |", "|" + "---|" * (len(keys) + 1)]
            for r in ov["top"]:
                lines.append("| " + " | ".join(str(r.get(k, "")) for k in keys)
                             + f" | {r['center'][1]:.6f}, {r['center'][0]:.6f} |")
    if report.get("building_tier"):
        lines += _tier_lines(report["building_tier"])
    if report.get("provinces"):
        lines += _province_lines(report["provinces"])
    return "\n".join(lines) + "\n"


def _province_lines(pv: dict[str, Any]) -> list[str]:
    """The province overview: one row per province, largest first (the JSON has each one's report)."""
    rows = [group_summary(it) for it in pv["items"]]
    pct = lambda v: "—" if v is None else f"{v:g}"
    lines = ["", f"## Theo tỉnh thành ({pv['count']} tỉnh có dữ liệu)", "",
             f"- Gán theo tâm bbox của footprint vào ranh giới {pv.get('source') or '34 tỉnh'}"
             + (f"; {pv['unassigned']:,} building ngoài mọi tỉnh" if pv.get("unassigned") else ""), "",
             "| Tỉnh | Building | % chiều cao thực | % mặc định | Outlier | height_m trung vị | height_m max "
             "| % footprint nhỏ | % chồng lấn |",
             "|---|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for r in rows:
        outliers = "—" if r["outliers"] is None else f"{r['outliers']:,}"
        lines.append(f"| {r['value'] or '(ngoài 34 tỉnh)'} | {r['total']:,} | {pct(r['real_pct'])} | {pct(r['default_pct'])} "
                     f"| {outliers} | {_n(r['median_h'])} | {_n(r['max_h'])} | {pct(r['small_pct'])} "
                     f"| {pct(r['overlap_pct'])} |")
    return lines


def _tier_lines(t: dict[str, Any]) -> list[str]:
    """[B-05] Building Tier v2: counts by tier, rule / basis, height_class, QC flags, tag sources."""
    total = t["total"] or 1

    def table(title: str, head: str, counts: dict[str, int]) -> list[str]:
        return ["", f"### {title}", "", f"| {head} | Số lượng | % |", "|---|---:|---:|",
                *[f"| {k or '(trống)'} | {v:,} | {100 * v / total:.2f} |" for k, v in counts.items()]]

    lines = ["", "## Building tier v2 ([B-05])", "",
             (f"- Tag OSM: {t['osm_tags_found']:,}/{t['with_osm_id']:,} feature có id OSM khớp file "
              f"`{t['osm_tags_file'] or '(không có)'}` (id ở cột `{t['osm_id_col'] or '-'}`); "
              f"cột tag trong file: {', '.join(t['tag_columns']) or '(không có)'}; "
              f"số tầng: `{t['levels_col'] or 'building:levels'}`"),
             f"- building:part: {t['parts']:,} kế thừa tier từ footprint cha"
             + (f", **{t['parts_without_parent']:,} không có footprint cha** (để trống tier)" if t["parts_without_parent"] else "")]
    lines += table("building_tier", "Tier", t["counts"])
    lines += table("tier_rule", "tier_rule", t["tier_rule"])
    lines += table("tier_basis", "tier_basis", t["tier_basis"])
    lines += table("height_class", "height_class", t["height_class"])
    if t["flags"]:
        lines += table("qc_flags", "Cờ", t["flags"])
    return lines


def _schema_lines(ts: dict[str, Any]) -> list[str]:
    """The tile schema section: what the data lacked or added, and how the PMTiles compares."""
    lines = [f"## Schema PMTiles `{ts['name']}`", ""]
    chk = ts.get("check")
    if chk is None:
        lines.append("- Chưa kiểm tra PMTiles theo schema (cần pmtiles CLI).")
    elif chk["ok"]:
        lines.append(f"- PMTiles **khớp** {chk['matched']}/{chk['fields']} field, layer `{chk['layer']}`, "
                     f"z{chk['zooms'][0]}–{chk['zooms'][1]}")
    else:
        lines.append(f"- PMTiles **lệch schema**: {chk['matched']}/{chk['fields']} field khớp")
        if not chk["layer_found"]:
            lines.append(f"- Không có layer `{chk['layer']}`")
        if chk["missing"]:
            lines.append(f"- Thiếu (không có cột, hoặc cột toàn NULL): {', '.join(chk['missing'])}")
        if chk["extra"]:
            lines.append(f"- Thừa: {', '.join(chk['extra'])}")
        for w in chk["wrong_type"]:
            lines.append(f"- Sai kiểu: `{w['field']}` là {w['got']}, cần {w['expected']}")
        if chk["layer_found"] and chk["zooms"] != chk["expected_zooms"]:
            lines.append(f"- Zoom {chk['zooms'][0]}–{chk['zooms'][1]}, cần "
                         f"{chk['expected_zooms'][0]}–{chk['expected_zooms'][1]}")
    if ts.get("dropped"):
        lines.append(f"- Cột của dữ liệu không có trong schema, không đưa vào tile: {', '.join(ts['dropped'])}")
    if ts.get("copies"):
        lines.append("- Chép từ field khác: " + ", ".join(f"`{f}` = `{src}`" for f, src in ts["copies"].items()))
    if ts.get("deprecated"):
        lines.append(f"- Giữ tạm, sẽ bỏ: {', '.join(ts['deprecated'])}")
    return lines


def _n(value: float | None) -> str:
    return "—" if value is None else f"{value:,.1f}"
