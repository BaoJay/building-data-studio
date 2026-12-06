"""H3 cells as GeoJSON for the /preview map: the grid of one resolution over a bbox, and the
cells of a pasted list. A cell of a milestone (canonical.H3_PRESETS) carries the milestones it is
in, and a Milestone 2 cell the columns of its CSV row, shown when the mouse is over it."""

from __future__ import annotations

import functools
import math
import re
from typing import Any

import h3

from . import canonical

GRID_RES = 8
MAX_GRID_CELLS = 6000  # ~5,000 r8 cells cover a 30 x 30 km view; beyond that the map is too far out
MAX_LIST_CELLS = 20000


class H3Error(ValueError):
    pass


@functools.lru_cache(maxsize=1)
def _attributes() -> dict[str, dict[str, Any]]:
    """cell -> extra properties: milestone ("M1", "M1 · M2"), and for Milestone 2 its CSV row."""
    out: dict[str, dict[str, Any]] = {}
    for p in canonical.H3_PRESETS.values():
        if "parts" in p or not p.get("milestone"):
            continue
        for c in p["cells"]:
            ms = out.setdefault(c, {}).setdefault("_ms", [])
            if p["milestone"] not in ms:
                ms.append(p["milestone"])
    if canonical.M2_CSV.is_file():
        for r in canonical.read_milestone_csv(canonical.M2_CSV):
            a = out.setdefault(r["h3_r8"], {})
            a.update(tinh=r.get("tinh", ""), phuong_xa=r.get("phuong_xa_2025", ""), loai_vung=r.get("loai_vung", ""),
                     vung=r.get("vung", ""), tuyen=canonical.route_of(r.get("tinh", "")))
            try:
                a["diem"] = float(r.get("diem_ket_hop") or "")
            except ValueError:
                pass
    for a in out.values():
        a["milestone"] = " · ".join(sorted(a.pop("_ms", [])))
    return out


def _feature(cell: str) -> dict[str, Any]:
    ring = [[round(lng, 7), round(lat, 7)] for lat, lng in h3.cell_to_boundary(cell)]
    ring.append(ring[0])
    props = {"h3": cell, "res": h3.get_resolution(cell), **_attributes().get(cell, {})}
    return {"type": "Feature", "properties": props, "geometry": {"type": "Polygon", "coordinates": [ring]}}


def _collection(cells) -> dict[str, Any]:
    return {"type": "FeatureCollection", "features": [_feature(c) for c in cells]}


def grid(bbox: str, res: int = GRID_RES) -> dict[str, Any]:
    """Cells of `res` whose centre falls in bbox 'west,south,east,north'."""
    try:
        w, s, e, n = (float(v) for v in bbox.split(","))
    except ValueError:
        raise H3Error("bbox phải là 'west,south,east,north'.") from None
    if not (-180 <= w < e <= 180 and -90 <= s < n <= 90):
        raise H3Error("bbox không hợp lệ.")
    # Estimate the count first so a world-wide bbox is refused before polygon_to_cells fills memory.
    km2 = (e - w) * (n - s) * 111.32 ** 2 * math.cos(math.radians((s + n) / 2))
    if km2 / h3.average_hexagon_area(res, "km^2") > MAX_GRID_CELLS * 1.5:
        raise H3Error("Khung nhìn quá rộng để vẽ lưới H3, hãy phóng to thêm.")
    shape = h3.LatLngPoly([(s, w), (s, e), (n, e), (n, w)])
    cells = h3.polygon_to_cells(shape, res)
    if len(cells) > MAX_GRID_CELLS:
        raise H3Error("Khung nhìn quá rộng để vẽ lưới H3, hãy phóng to thêm.")
    return _collection(sorted(cells))


def parse(text: str) -> tuple[list[str], list[str]]:
    """Valid cells (deduplicated, in pasted order) and the tokens that are not H3 cells."""
    cells, bad, seen = [], [], set()
    for tok in re.split(r"[\s,;\"'\[\]()]+", text or ""):
        tok = tok.strip().lower()
        if not tok or tok in seen:
            continue
        seen.add(tok)
        if re.fullmatch(r"[0-9a-f]{15}", tok) and h3.is_valid_cell(tok):
            cells.append(tok)
        else:
            bad.append(tok)
    if len(cells) > MAX_LIST_CELLS:
        raise H3Error(f"Tối đa {MAX_LIST_CELLS} ô một lần.")
    return cells, bad


def cells(text: str) -> dict[str, Any]:
    good, bad = parse(text)
    out = _collection(good)
    out["invalid"] = bad
    return out


def presets() -> list[dict[str, Any]]:
    """Every H3 preset, Milestone 1 first; one made of corridors names them in parts."""
    return [{"key": k, "label": v["label"], "milestone": v.get("milestone", ""), "parts": list(v.get("parts", ())),
             "cells": list(v["cells"])} for k, v in canonical.H3_PRESETS.items()]
