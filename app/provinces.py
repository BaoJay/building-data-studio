"""The 34 provinces of Vietnam (since 1 July 2025): their outlines, and the province of each building.

    Overture divisions / division_area (subtype region, class land, country VN)
      └─ `python -m app.provinces fetch` ──► config/admin/vn_provinces.geojson (simplified, in git)
           ├─ convert pipeline, step "province": a building takes the province holding its centroid
           │   (the nearest one within NEAREST_M when it is just off the coast) ──► column `province`
           └─ /api/provinces ──► the province picker of /preview (red outline, the rest dimmed)

The file is fetched once and kept in the repository, so every build assigns provinces the same way
and works offline. Fetch it again only when the boundaries change.
"""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from typing import Any, Callable

APP_DIR = Path(__file__).resolve().parent.parent
PROVINCES_FILE = APP_DIR / "config" / "admin" / "vn_provinces.geojson"
COLUMN = "province"  # the column the convert pipeline adds: the short name, e.g. "Hà Nội"
SIMPLIFY_DEG = 0.0002  # ~20 m: a building that close to a boundary may go to the neighbour
NEAREST_M = 2000  # a building off every outline (pier, islet) takes the nearest province within this
_PREFIX = re.compile(r"^(Tỉnh|Thành phố)\s+")


class ProvinceError(ValueError):
    pass


def short_name(name: str) -> str:
    """'Thành phố Hà Nội' -> 'Hà Nội', 'Tỉnh Hưng Yên' -> 'Hưng Yên'."""
    return _PREFIX.sub("", name.strip())


def available(path: Path = PROVINCES_FILE) -> bool:
    return path.is_file()


def load(path: Path = PROVINCES_FILE) -> dict[str, Any]:
    """The GeoJSON FeatureCollection (properties code, name, full_name, bbox)."""
    if not path.is_file():
        raise ProvinceError(f"Chưa có file ranh giới tỉnh {path}: chạy `python -m app.provinces fetch`.")
    return json.loads(path.read_text(encoding="utf-8"))


def listing(path: Path = PROVINCES_FILE) -> list[dict[str, Any]]:
    """[{code, name, full_name, bbox}], without geometry."""
    return [{k: f["properties"][k] for k in ("code", "name", "full_name", "bbox")} for f in load(path)["features"]]


# ------------------------------------------------------------------ assignment (DuckDB)

def assign_sql(points: str, provinces: str, out: str) -> list[str]:
    """SQL turning table `points` (fid, p POINT) into `out` (fid, province): the province whose outline
    holds the point, else the nearest within NEAREST_M (coast, piers), else NULL. `provinces` is a
    table (name, g)."""
    deg = NEAREST_M / 111_320
    return [
        f"""CREATE TABLE {out} AS SELECT p.fid, v.name AS province FROM {points} AS p
            JOIN {provinces} AS v ON ST_Intersects(v.g, p.p)
            QUALIFY row_number() OVER (PARTITION BY p.fid ORDER BY v.name) = 1""",
        f"""INSERT INTO {out} SELECT fid, name FROM (
              SELECT p.fid, v.name, ST_Distance(v.g, p.p) AS d FROM {points} AS p
              JOIN {provinces} AS v ON ST_DWithin(v.g, p.p, {deg!r})
              WHERE p.fid NOT IN (SELECT fid FROM {out})
              QUALIFY row_number() OVER (PARTITION BY p.fid ORDER BY d, v.name) = 1)""",
    ]


def assign_file(gpkg: Path, layer: str, out_csv: Path, *, path: Path = PROVINCES_FILE,
                on_con: Callable[[Any], None] | None = None) -> dict[str, Any]:
    """fid,province of every feature of one GeoPackage layer (EPSG:4326) -> out_csv.
    Returns {counts: {name: n}, unassigned: n, total: n, source: ...}."""
    import duckdb

    from .osmbase import load_extension
    from .sqlbuild import sql_str

    if not path.is_file():
        raise ProvinceError(f"Chưa có file ranh giới tỉnh {path}: chạy `python -m app.provinces fetch`.")
    con = duckdb.connect()
    if on_con:
        on_con(con)
    try:
        load_extension(con, "spatial")
        src = f"ST_Read({sql_str(str(gpkg))}, layer = {sql_str(layer)})"
        cols = {r[0]: r[1] for r in con.execute(f"DESCRIBE SELECT * FROM {src}").fetchall()}
        geom = next(c for c, t in cols.items() if t.startswith("GEOMETRY"))
        g = '"' + geom.replace('"', '""') + '"'
        # The centre of the bounding box: cheap, and inside the footprint for all but odd shapes.
        con.execute(f"CREATE TABLE pts AS SELECT fid, ST_Point((ST_XMin({g}) + ST_XMax({g})) / 2, "
                    f"(ST_YMin({g}) + ST_YMax({g})) / 2) AS p FROM {src} WHERE {g} IS NOT NULL")
        con.execute(f"CREATE TABLE prov AS SELECT name, geom AS g FROM ST_Read({sql_str(str(path))})")
        for sql in assign_sql("pts", "prov", "a"):
            con.execute(sql)
        total = con.execute(f"SELECT count(*) FROM {src}").fetchone()[0]
        counts = dict(con.execute("SELECT province, count(*) FROM a GROUP BY 1 ORDER BY 2 DESC").fetchall())
        con.execute(f"COPY (SELECT fid, province FROM a ORDER BY fid) TO {sql_str(str(out_csv))} (HEADER, DELIMITER ',')")
    finally:
        con.close()
    assigned = sum(counts.values())
    return {"counts": counts, "total": total, "unassigned": total - assigned, "source": source_note(path)}


def source_note(path: Path = PROVINCES_FILE) -> str:
    try:
        meta = load(path).get("metadata") or {}
    except (ProvinceError, OSError, ValueError):
        return ""
    return f"{meta.get('source', '')} {meta.get('release', '')}".strip()


# ------------------------------------------------------------------ fetch (once, from Overture)

def fetch(out: Path = PROVINCES_FILE, release: str | None = None, root: str | None = None,
          tolerance: float = SIMPLIFY_DEG) -> Path:
    """Download the land outline of each province from an Overture release, simplify it, write GeoJSON."""
    from . import osmbase

    root = root or osmbase.DEFAULT_ROOT
    release = release or osmbase.latest_release(root)
    con = osmbase.connect(root)
    try:
        src = osmbase.theme_glob(root, release, "divisions", "division_area")
        rows = con.execute(f"""
            SELECT region, names.primary,
                   ST_AsGeoJSON(ST_ReducePrecision(ST_SimplifyPreserveTopology(geometry, {tolerance!r}), 0.00001)) AS gj
            FROM read_parquet('{src}')
            WHERE country = 'VN' AND subtype = 'region' AND class = 'land'
            ORDER BY region""").fetchall()
    finally:
        con.close()
    if len(rows) < 30:
        raise ProvinceError(f"Overture {release}: chỉ thấy {len(rows)} tỉnh, cần 34.")
    features = []
    for code, full, gj in rows:
        geometry = json.loads(gj)
        xs, ys = zip(*_coords(geometry))
        features.append({"type": "Feature",
                         "properties": {"code": code, "name": short_name(full), "full_name": full,
                                        "bbox": [round(min(xs), 5), round(min(ys), 5), round(max(xs), 5), round(max(ys), 5)]},
                         "geometry": geometry})
    data = {"type": "FeatureCollection",
            "metadata": {"source": "Overture Maps divisions (OSM)", "release": release, "simplify_deg": tolerance,
                         "attribution": "© OpenStreetMap contributors (ODbL), Overture Maps Foundation"},
            "features": features}
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    return out


def _coords(geometry: dict[str, Any]):
    polys = geometry["coordinates"] if geometry["type"] == "MultiPolygon" else [geometry["coordinates"]]
    for poly in polys:
        for ring in poly:
            yield from ring


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(prog="python -m app.provinces", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    f = sub.add_parser("fetch", help="tải ranh giới 34 tỉnh từ Overture, ghi config/admin/vn_provinces.geojson")
    f.add_argument("--release", help="release Overture, mặc định bản mới nhất")
    f.add_argument("--tolerance", type=float, default=SIMPLIFY_DEG, help="độ đơn giản hoá (độ)")
    f.add_argument("--out", type=Path, default=PROVINCES_FILE)
    args = ap.parse_args(argv)
    path = fetch(args.out, args.release, tolerance=args.tolerance)
    data = json.loads(path.read_text(encoding="utf-8"))
    print(f"{len(data['features'])} tỉnh → {path} ({path.stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    main()
