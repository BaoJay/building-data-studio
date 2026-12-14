"""Footprint overlap QA of the normalised GeoPackage.

ratio = Σ area(A∩B) over every overlapping pair / Σ footprint area. Building parts (is_part) are left
out: they overlap their outline by design. Pairs come from the GeoPackage R-tree; GDAL's SpatiaLite
functions read the GeoPackage geometries, so this runs through ogr2ogr (CSV out), not raw sqlite3.
"""

from __future__ import annotations

import csv
import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Any, Callable

from . import tools
from .probe import quote_ident as q

MIN_OVERLAP_M2 = 1.0  # smaller intersections are drawing / snapping noise
TOP_LIMIT = 50
GROUP_TOP_LIMIT = 20  # per province


def _m2(area_deg2: str, lat: str) -> str:
    # shortcut: degrees² × local scale (±0.5% vs geodesic); use ST_Area(g, 1) if exact m² ever matter.
    return f"({area_deg2}) * 12308520000.0 * COS(RADIANS({lat}))"


def pairs_sql(table: str, geom: str, has_is_part: bool, group_col: str | None = None) -> str:
    """Overlapping pairs; with group_col each pair also carries A's group (`ga`), the province it counts in."""
    t, g, rt = q(table), q(geom), q(f"rtree_{table}_{geom}")
    group = f"A.{q(group_col)} AS ga, " if group_col else ""
    lat = "(r1.miny + r1.maxy) / 2"
    parts = 'AND NOT coalesce(A."is_part", 0) AND NOT coalesce(B."is_part", 0) ' if has_is_part else ""
    return (
        f"SELECT * FROM (SELECT {group}r1.id AS a, r2.id AS b, "
        f"{_m2(f'ST_Area(ST_Intersection(A.{g}, B.{g}))', lat)} AS i, "
        f"{_m2(f'ST_Area(A.{g})', lat)} AS a_m2, {_m2(f'ST_Area(B.{g})', lat)} AS b_m2, "
        "(r1.minx + r1.maxx) / 2 AS ax, (r1.miny + r1.maxy) / 2 AS ay, "
        "(r2.minx + r2.maxx) / 2 AS bx, (r2.miny + r2.maxy) / 2 AS by "
        f"FROM {rt} r1 JOIN {rt} r2 ON r2.id > r1.id AND r2.minx <= r1.maxx AND r2.maxx >= r1.minx "
        "AND r2.miny <= r1.maxy AND r2.maxy >= r1.miny "
        f"JOIN {t} A ON A.fid = r1.id JOIN {t} B ON B.fid = r2.id "
        f"WHERE ST_Intersects(A.{g}, B.{g}) {parts}) WHERE i >= {MIN_OVERLAP_M2}"
    )


def total_sql(table: str, geom: str, has_is_part: bool, small_m2: float | None = None,
              group_col: str | None = None) -> str:
    """Σ area, count (and count below small_m2): one row, or one per value of group_col (column `grp`)."""
    g = q(geom)
    where = 'WHERE NOT coalesce("is_part", 0)' if has_is_part else ""
    area = _m2(f'ST_Area({g})', f'(ST_MinY({g}) + ST_MaxY({g})) / 2')
    small = f", SUM(CASE WHEN {area} < {float(small_m2)} THEN 1 ELSE 0 END) AS small" if small_m2 else ""
    if group_col:
        return f"SELECT {q(group_col)} AS grp, SUM({area}) AS m2, COUNT(*) AS n{small} FROM {q(table)} {where} GROUP BY 1"
    return f"SELECT SUM({area}) AS m2, COUNT(*) AS n{small} FROM {q(table)} {where}"


def _query_csv(gpkg: Path, sql: str, out: Path, run: Callable[[list[str]], None]) -> list[dict[str, str]]:
    out.unlink(missing_ok=True)
    run([tools.require("ogr2ogr"), "-f", "CSV", str(out), str(gpkg), "-sql", sql])
    with out.open(encoding="utf-8", newline="") as f:
        return list(csv.DictReader(f))


def overlap_section(gpkg: Path, table: str, geom: str, id_col: str | None, work: Path,
                    run: Callable[[list[str]], None], small_m2: float | None = None,
                    group_col: str | None = None) -> dict[str, Any]:
    """The overlap section; with group_col also `groups`: {value: section} (a pair counts in A's group,
    a NULL value is the key None)."""
    with closing(tools.connect_ro(gpkg)) as conn:
        columns = {r[1] for r in conn.execute(f"PRAGMA table_info({q(table)})")}
    has_is_part = "is_part" in columns
    group_col = group_col if group_col in columns else None
    totals = _query_csv(gpkg, total_sql(table, geom, has_is_part, small_m2, group_col), work / "overlap_total.csv", run)
    pairs = _query_csv(gpkg, pairs_sql(table, geom, has_is_part, group_col), work / "overlap_pairs.csv", run)
    ids = lambda fids: _ids(gpkg, table, id_col, fids)

    def one(rows: list[dict[str, str]], total: list[dict[str, str]], top: int) -> dict[str, Any]:
        m2 = sum(float(t["m2"] or 0) for t in total)
        n = sum(int(t["n"] or 0) for t in total)
        sec = summarize(rows, m2, n, ids, id_col, has_is_part, top)
        if small_m2:
            small = sum(int(float(t.get("small") or 0)) for t in total)
            sec["small"] = {"below_m2": small_m2, "count": small, "pct": round(100 * small / n, 2) if n else 0.0}
        return sec

    section = one(pairs, totals, TOP_LIMIT)
    if group_col:
        by_group: dict[str | None, list[dict[str, str]]] = {}
        for p in pairs:
            by_group.setdefault(p["ga"] or None, []).append(p)
        section["groups"] = {(t["grp"] or None): one(by_group.get(t["grp"] or None, []), [t], GROUP_TOP_LIMIT)
                             for t in totals}
    return section


def summarize(pairs: list[dict[str, str]], total_m2: float, footprints: int,
              ids: Callable[[set[int]], dict[int, Any]], id_col: str | None, parts_excluded: bool,
              top_limit: int = TOP_LIMIT) -> dict[str, Any]:
    """Aggregate the pair rows into the ratio and the worst footprints (by % of their area overlapped)."""
    per: dict[int, dict[str, Any]] = {}
    overlap_m2 = 0.0
    for p in pairs:
        i = float(p["i"])
        overlap_m2 += i
        for me, other, area, x, y in ((p["a"], p["b"], p["a_m2"], p["ax"], p["ay"]),
                                      (p["b"], p["a"], p["b_m2"], p["bx"], p["by"])):
            f = per.setdefault(int(me), {"area": float(area), "overlap": 0.0, "n": 0, "worst": (0.0, None),
                                         "center": [float(x), float(y)]})
            f["overlap"] += i
            f["n"] += 1
            f["worst"] = max(f["worst"], (i, int(other)), key=lambda w: w[0])
    top = sorted(per.items(), key=lambda kv: kv[1]["overlap"] / kv[1]["area"] if kv[1]["area"] else 0,
                 reverse=True)[:top_limit]
    names = ids({fid for fid, _ in top} | {f["worst"][1] for _, f in top})
    key = id_col or "feature_fid"  # the report tables hide a column named "fid"
    rows = [{
        key: names.get(fid, fid),
        "area_m2": round(f["area"], 1),
        "overlap_m2": round(f["overlap"], 1),
        "overlap_pct": round(100 * f["overlap"] / f["area"], 1) if f["area"] else None,
        "overlaps": f["n"],
        "worst_with": names.get(f["worst"][1], f["worst"][1]),
        "center": f["center"],
    } for fid, f in top]
    return {
        "footprints": footprints,
        "total_m2": round(total_m2, 1),
        "overlap_m2": round(overlap_m2, 1),
        "ratio_pct": round(100 * overlap_m2 / total_m2, 3) if total_m2 else 0.0,
        "pairs": len(pairs),
        "overlapping_footprints": len(per),
        "min_m2": MIN_OVERLAP_M2,
        "parts_excluded": parts_excluded,
        "top": rows,
    }


def _ids(gpkg: Path, table: str, id_col: str | None, fids: set[int]) -> dict[int, Any]:
    if not id_col or not fids:
        return {}
    with closing(tools.connect_ro(gpkg)) as conn:
        try:
            return dict(conn.execute(f"SELECT fid, {q(id_col)} FROM {q(table)} WHERE fid IN "
                                     f"({','.join(str(int(f)) for f in fids)})"))
        except sqlite3.OperationalError:  # id column not in this table
            return {}
