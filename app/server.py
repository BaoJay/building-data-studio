"""HTTP server: JSON API + static UI. Binds to 127.0.0.1 only."""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import io
import json
import logging
import os
import re
import secrets
import shutil
import subprocess
import sys
import threading
import webbrowser
from pathlib import Path
from typing import Any
from urllib.parse import quote

import uvicorn
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, Response
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

from . import (
    __version__,
    canonical,
    diff,
    glb,
    landmark,
    landmark_library,
    landmark_shadow,
    osmbase,
    pipeline,
    probe,
    shadows,
    tileschema,
    tools,
    vmap,
    xlsx,
)
from .jobs import FileRegistry, Job, JobManager

log = logging.getLogger(__name__)

APP_DIR = Path(__file__).resolve().parent
STATIC_DIR = APP_DIR / "static"
UPLOAD_DIR = APP_DIR.parent / "uploads"
DEFAULT_PORT = 8765
HOST = "127.0.0.1"
ALLOWED_HOSTS = {"127.0.0.1", "localhost"}

registry = FileRegistry()
library = landmark_library.Library(landmark_library.default_dir())
BASE_DIR = osmbase.default_dir()
CANONICAL_DIR = canonical.default_dir()


# Job kinds the client may submit, and how the worker runs every kind.
CONFIG_PARSERS = {"convert": pipeline.parse_config, "diff": diff.parse_config}
RUNNERS = {
    "convert": lambda job: pipeline.execute(job, registry),
    "diff": lambda job: diff.execute(job, registry),
    "base": lambda job: osmbase.execute(job, registry, BASE_DIR),
    "canonical": lambda job: canonical.execute(job, registry, CANONICAL_DIR, library),
}


def execute(job: Job) -> None:
    """Run a job of any kind on the worker thread."""
    RUNNERS.get(job.kind, RUNNERS["convert"])(job)


jobs = JobManager(execute=execute)


class LocalOnlyMiddleware:
    """Reject requests not addressed to localhost (DNS rebinding) or sent cross-site.

    Pure ASGI (not BaseHTTPMiddleware) so streamed uploads pass through untouched.
    """

    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] == "http":
            headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope["headers"]}
            reason = _forbidden_reason(scope["method"], headers.get("host", ""), headers.get("origin"))
            if reason:
                await JSONResponse({"error": reason}, status_code=403)(scope, receive, send)
                return
        await self.app(scope, receive, send)


def _hostname(value: str) -> str:
    """'localhost:8765' / 'http://127.0.0.1:8765' / '[::1]:80' -> bare host name."""
    value = value.split("://", 1)[-1].split("/", 1)[0]
    if value.startswith("["):
        return value[1:].split("]", 1)[0]
    return value.rsplit(":", 1)[0] if value.count(":") == 1 else value


def _forbidden_reason(method: str, host: str, origin: str | None) -> str | None:
    if _hostname(host) not in ALLOWED_HOSTS:
        return "Forbidden host"
    if method not in ("GET", "HEAD") and origin and _hostname(origin) not in ALLOWED_HOSTS:
        return "Forbidden origin"
    return None


class RevalidatingStaticFiles(StaticFiles):
    """Static files that the browser must revalidate (ETag -> 304), so UI updates show up at once."""

    async def get_response(self, path: str, scope) -> Response:
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache"
        return response


NO_CACHE = {"Cache-Control": "no-cache"}


def _error(message: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"error": message}, status_code=status)


async def index(request: Request) -> Response:
    return FileResponse(STATIC_DIR / "index.html", headers=NO_CACHE)


async def preview_page(request: Request) -> Response:
    return FileResponse(STATIC_DIR / "preview.html", headers=NO_CACHE)


async def indoor_page(request: Request) -> Response:
    return FileResponse(STATIC_DIR / "indoor.html", headers=NO_CACHE)


async def health(request: Request) -> Response:
    versions = tools.tool_versions()
    missing = [name for name in tools.REQUIRED_TOOLS if not versions[name]["path"]]
    try:
        tile_schema: dict[str, Any] = tileschema.load().to_json()
    except tileschema.SchemaError as exc:
        tile_schema = {"error": str(exc)}
    return JSONResponse({
        "version": __version__,
        "tools": versions,
        "missing": missing,
        "defaults": {"output_dir": str(pipeline.DEFAULT_OUTPUT_DIR)},
        "tile_schema": tile_schema,
        "accept": sorted(probe.ALLOWED_SUFFIXES),
        "accept_convert": sorted(probe.CONVERT_SUFFIXES),
    })


async def upload(request: Request) -> Response:
    """Stream the request body to uploads/<random>/<name> (no size limit, no RAM copy)."""
    raw_name = request.query_params.get("name", "")
    name = pipeline.safe_name(Path(raw_name).name)
    suffix = Path(raw_name).suffix.lower()
    if suffix not in probe.CONVERT_SUFFIXES:
        return _error(f"Định dạng {suffix or '(không có đuôi)'} chưa hỗ trợ.")
    if not name.lower().endswith(suffix):
        name += suffix
    dest_dir = UPLOAD_DIR / secrets.token_hex(4)
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / name
    try:
        size = await _save_stream(request, dest)
    except OSError as exc:
        dest.unlink(missing_ok=True)
        return _error(f"Không ghi được file upload: {exc}", 500)
    log.info("Uploaded %s (%d bytes)", dest, size)
    return JSONResponse({"path": str(dest), "size": size})


async def probe_file(request: Request) -> Response:
    """Describe an input file; an Excel workbook (Convert tab only: `sheets`) gets its sheet form."""
    body = await _json(request)
    accept = probe.CONVERT_SUFFIXES if body.get("sheets") else probe.ALLOWED_SUFFIXES
    try:
        path = probe.resolve_input_path(str(body.get("path", "")), accept)
        if xlsx.is_sheet(path):
            result = await _in_thread(xlsx.inspect, path, body.get("layer") or None, _header_row(body))
        else:
            result = await _in_thread(probe.probe, path, body.get("geom_column") or None, body.get("layer") or None)
    except (probe.ProbeError, xlsx.XlsxError, tools.ToolMissingError, ValueError) as exc:
        return _error(str(exc))
    result["token"] = registry.register(path)
    return JSONResponse(result)


async def stage_sheet(request: Request) -> Response:
    """Build a GeoPackage from one Excel sheet, next to the uploads, for the normal convert flow."""
    body = await _json(request)
    try:
        path = probe.resolve_input_path(str(body.get("path", "")), probe.SHEET_SUFFIXES)
        sheet = str(body.get("sheet") or "")
        if not sheet:
            raise xlsx.XlsxError("Chọn sheet.")
        header_row = _header_row(body)
        spec = xlsx.parse_geom_spec(body.get("geom") or {})
        name = pipeline.safe_name(f"{path.stem}__{sheet}")
        out = UPLOAD_DIR / secrets.token_hex(4) / f"{name}.gpkg"
        result = await _in_thread(xlsx.stage, path, sheet, 1 if header_row is None else header_row, spec, out)
    except (probe.ProbeError, xlsx.XlsxError, tools.ToolMissingError, ValueError) as exc:
        return _error(str(exc))
    return JSONResponse(result)


def _header_row(body: dict[str, Any]) -> int | None:
    raw = body.get("header_row")
    if raw in (None, ""):
        return None
    try:
        row = int(raw)
    except (TypeError, ValueError) as exc:
        raise ValueError("Dòng header phải là số nguyên.") from exc
    if row < 0:
        raise ValueError("Dòng header phải ≥ 0 (0 = không có header).")
    return row


async def create_job(request: Request) -> Response:
    body = await _json(request)
    kind = body.get("kind") or "convert"
    if kind not in CONFIG_PARSERS:
        return _error(f"Loại job không hợp lệ: {kind}")
    try:
        cfg = CONFIG_PARSERS[kind](body)
    except pipeline.ConfigError as exc:
        return _error(str(exc))
    job = jobs.submit(body, name=cfg.out_name, kind=kind)
    return JSONResponse({"id": job.id}, status_code=201)


async def list_jobs(request: Request) -> Response:
    return JSONResponse([job.summary() for job in jobs.list()])


async def get_job(request: Request) -> Response:
    job = jobs.get(request.path_params["job_id"])
    if job is None:
        return _error("Không tìm thấy job.", 404)
    since = int(request.query_params.get("since", 0) or 0)
    return JSONResponse(job.to_dict(log_since=since))


async def cancel_job(request: Request) -> Response:
    ok = jobs.cancel(request.path_params["job_id"])
    return JSONResponse({"cancelled": ok})


async def get_file(request: Request) -> Response:
    """Serve a registered file. Range requests are supported (needed by PMTiles)."""
    path = _source_file(request.path_params["token"])
    if path is None:
        return _error("File không tồn tại.", 404)
    if request.query_params.get("download"):
        return FileResponse(path, filename=path.name)
    media = "application/octet-stream"
    if path.suffix == ".json":
        media = "application/json"
    elif path.suffix in (".md", ".txt"):
        media = "text/plain; charset=utf-8"
    return FileResponse(path, media_type=media)


async def reveal(request: Request) -> Response:
    """Open a registered folder, or reveal a registered file, in the OS file manager."""
    body = await _json(request)
    path = registry.get(str(body.get("token", "")))
    if path is None or not path.exists():
        return _error("Không tìm thấy đường dẫn.", 404)
    try:
        open_in_file_manager(path)
    except (OSError, subprocess.SubprocessError) as exc:
        return _error(f"Không mở được: {exc}", 500)
    return JSONResponse({"ok": True, "path": str(path)})


async def vmap_presets(request: Request) -> Response:
    return JSONResponse(vmap.presets_info(), headers=NO_CACHE)


async def vmap_style(request: Request) -> Response:
    """The mobile basemap in one light preset. ?download=1 keeps the assets.vmaps.vn URLs
    (a file to hand to the mobile app); otherwise sprite / glyphs go through vmap_asset."""
    preset = request.query_params.get("preset") or vmap.DEFAULT_PRESET
    if preset not in vmap.PRESETS:
        return _error(f"Không có preset {preset}.")
    download = bool(request.query_params.get("download"))
    asset_base = None if download else f"{request.base_url}api/vmap/assets/"
    body, source = await _in_thread(vmap.style_bytes, preset, asset_base)
    headers = {**NO_CACHE, "X-VMAP-Source": source}
    if download:
        headers["Content-Disposition"] = f'attachment; filename="{vmap.PRESETS[preset].style}.style.json"'
    return Response(body, media_type="application/json", headers=headers)


async def vmap_asset(request: Request) -> Response:
    """Same-origin copy of a sprite / glyph file from assets.vmaps.vn (it sends no CORS headers)."""
    try:
        body, media = await _in_thread(vmap.fetch_asset, request.path_params["path"])
    except vmap.AssetNotAllowed:
        return _error("Không hỗ trợ đường dẫn này.", 404)
    except vmap.UpstreamError as exc:
        return _error(f"Không tải được từ assets.vmaps.vn: {exc}", 502)
    return Response(body, media_type=media, headers={"Cache-Control": "max-age=86400"})


# ------------------------------------------------------------------ base (OSM buildings of a city)

def base_status(area_key: str = osmbase.DEFAULT_AREA) -> dict[str, Any]:
    """The base in use (with file tokens) and the latest build job of this session."""
    area = osmbase.AREAS[area_key]
    out: dict[str, Any] = {"area": area.key, "label": area.label, "dir": str(osmbase.area_dir(BASE_DIR, area)),
                           "ready": False, "job": None}
    manifest = osmbase.read_manifest(BASE_DIR, area)
    if manifest:
        out.update(ready=True, base={
            **{k: v for k, v in manifest.items() if not k.endswith("_path")},
            "pmtiles_token": registry.register(Path(manifest["pmtiles_path"])),
            "gpkg_token": registry.register(Path(manifest["gpkg_path"])),
            "folder_token": registry.register(Path(manifest["folder_path"])),
        })
    job = _base_job(area.key)
    if job is not None:
        d = job.to_dict(log_since=1 << 30)
        out["job"] = {k: d[k] for k in ("id", "status", "error", "steps", "started", "ended")}
    return out


def _base_job(area_key: str) -> Job | None:
    return next((j for j in jobs.list() if j.kind == "base" and j.config.get("area") == area_key), None)


def start_base_build(area_key: str = osmbase.DEFAULT_AREA, release: str | None = None,
                     source: str = "overture", osm_file: str | None = None) -> Job:
    """Queue a build of the base, unless one is already queued or running."""
    job = _base_job(area_key)
    if job is not None and job.status in ("queued", "running"):
        return job
    area = osmbase.AREAS[area_key]
    config = {"area": area.key, "release": release, "source": source, "osm_file": osm_file}
    return jobs.submit(config, name=osmbase.out_name(area), kind="base")


async def get_base(request: Request) -> Response:
    area = request.query_params.get("area") or osmbase.DEFAULT_AREA
    if area not in osmbase.AREAS:
        return _error(f"Không có khu vực {area}.", 404)
    return JSONResponse(base_status(area), headers=NO_CACHE)


async def build_base(request: Request) -> Response:
    body = await _json(request)
    area = str(body.get("area") or osmbase.DEFAULT_AREA)
    if area not in osmbase.AREAS:
        return _error(f"Không có khu vực {area}.", 404)
    release = str(body.get("release") or "").strip() or None
    source = str(body.get("source") or "overture")
    if source not in ("overture", "overpass", "file"):
        return _error(f"Nguồn không hợp lệ: {source} (overture | overpass | file).", 400)
    osm_file = str(body.get("osm_file") or "").strip() or None
    if source == "file" and not osm_file:
        return _error("Nguồn 'file' cần đường dẫn osm_file (.osm.pbf / .osm).", 400)
    job = start_base_build(area, release, source, osm_file)
    return JSONResponse({"id": job.id, **base_status(area)}, status_code=202)


# ------------------------------------------------------------------ canonical building data

def canonical_status(area_key: str = osmbase.DEFAULT_AREA) -> dict[str, Any]:
    """The canonical build in use, the recent builds, the sources already downloaded and the
    latest build job of this session."""
    area = osmbase.AREAS[area_key]
    out: dict[str, Any] = {
        "area": area.key, "label": area.label, "dir": str(canonical.area_dir(CANONICAL_DIR, area)),
        "dir_token": registry.register(CANONICAL_DIR), "ready": False, "job": None,
        "presets": [{"key": k, "label": v["label"], "cells": len(v["cells"])}
                    for k, v in canonical.presets_for(area.key).items()],
        "configs": list(canonical.conflation.CONFIGS), "tier_rules": list(canonical.buildingtier.RULES),
        "snapshots": {k: canonical.list_snapshots(CANONICAL_DIR, k, 3) for k in ("osm", "gob")},
        "registry": (canonical.area_dir(CANONICAL_DIR, area) / canonical.idregistry.FILE_NAME).is_file(),
    }
    active = canonical.read_active(CANONICAL_DIR, area)
    if active:
        out.update(ready=True, active={
            **{k: v for k, v in active.items() if not k.endswith("_path")},
            **{f"{k}_token": registry.register(Path(active[f"{k}_path"])) for k in ("pmtiles", "gpkg", "parquet", "folder")
               if active.get(f"{k}_path")},
        })
    builds = []
    for b in canonical.list_builds(CANONICAL_DIR, area, limit=10):
        folder = Path(b["folder_path"])
        builds.append({
            "build_id": b["build_id"], "folder": folder.name, "built_at": b["built_at"], "aoi": b["aoi"]["label"],
            "counts": b.get("counts"), "config_version": b["config_version"], "tier_rule": b.get("tier_rule"),
            "active": bool(active) and active["folder"] == folder.name,
            "folder_token": registry.register(folder),
            "pmtiles_token": registry.register(folder / b["files"]["pmtiles"]),
            "report_token": registry.register(folder / b["files"]["report"]),
            "files": {k: registry.register(folder / v) for k, v in b["files"].items() if (folder / v).exists()},
            "qc_token": registry.register(folder / canonical.qccsv.QC_DIR)
            if any((folder / canonical.qccsv.QC_DIR).glob("*.csv")) else None,
            "landmark_warnings": sum(1 for e in b.get("landmarks", {}).get("report", []) if e.get("warning")),
        })
    out["builds"] = builds
    job = _canonical_job(area.key)
    if job is not None:
        d = job.to_dict(log_since=1 << 30)
        out["job"] = {k: d[k] for k in ("id", "status", "error", "steps", "started", "ended")}
    return out


def _canonical_job(area_key: str) -> Job | None:
    return next((j for j in jobs.list() if j.kind == "canonical" and j.config.get("area") == area_key), None)


async def get_canonical(request: Request) -> Response:
    area = request.query_params.get("area") or osmbase.DEFAULT_AREA
    if area not in osmbase.AREAS:
        return _error(f"Không có khu vực {area}.", 404)
    return JSONResponse(await _in_thread(canonical_status, area), headers=NO_CACHE)


async def build_canonical(request: Request) -> Response:
    """Queue a canonical build (options: app.canonical.parse_options)."""
    body = await _json(request)
    try:
        opts = canonical.parse_options(body)
    except pipeline.ConfigError as exc:
        return _error(str(exc))
    job = _canonical_job(opts.area.key)
    if job is not None and job.status in ("queued", "running"):
        return _error("Đang có một build canonical chạy; đợi xong hoặc huỷ nó trước.", 409)
    job = jobs.submit({**body, "area": opts.area.key}, name=canonical.out_name(opts.area), kind="canonical")
    return JSONResponse({"id": job.id, **await _in_thread(canonical_status, opts.area.key)}, status_code=202)


async def activate_canonical(request: Request) -> Response:
    """Put an earlier build in use again (rollback), or a build made without activating it."""
    body = await _json(request)
    area = osmbase.AREAS.get(str(body.get("area") or osmbase.DEFAULT_AREA))
    if area is None:
        return _error("Không có khu vực này.", 404)
    try:
        await _in_thread(canonical.activate, CANONICAL_DIR, area, str(body.get("folder") or ""), library)
    except pipeline.ConfigError as exc:
        return _error(str(exc), 404)
    return JSONResponse(await _in_thread(canonical_status, area.key), headers=NO_CACHE)


async def canonical_qc_csv(request: Request) -> Response:
    """Write the QC CSVs (app.qccsv) of a finished build, e.g. one made before they existed."""
    body = await _json(request)
    area = osmbase.AREAS.get(str(body.get("area") or osmbase.DEFAULT_AREA))
    if area is None:
        return _error("Không có khu vực này.", 404)
    try:
        written = await _in_thread(canonical.export_qc, CANONICAL_DIR, area, str(body.get("folder") or ""))
    except pipeline.ConfigError as exc:
        return _error(str(exc), 404)
    return JSONResponse({"files": [p.name for p in written], **await _in_thread(canonical_status, area.key)},
                        headers=NO_CACHE)


def landmark_context(path: Path) -> dict[str, Any] | None:
    """What a PMTiles is to the landmark library: a canonical build (and the building_id of each
    landmark in it), a build of the OSM base (ids are OSM ids), or neither."""
    ctx = canonical.file_context(CANONICAL_DIR, path)
    if ctx is not None:
        return ctx
    try:
        if path.resolve().is_relative_to(BASE_DIR.resolve()):
            return {"kind": "base"}
    except OSError:
        pass
    return None


async def building_shadows(request: Request) -> Response:
    """Prototype: dissolved ground shadows of the buildings of a registered PMTiles over one
    area, cast along the light of a VMAP preset. ?download=1 saves the GeoJSON."""
    q = request.query_params
    path = _source_file(q.get("f", ""))
    if path is None:
        return _error("File không tồn tại.", 404)
    preset = q.get("preset") or vmap.DEFAULT_PRESET
    if preset not in vmap.PRESETS:
        return _error(f"Không có preset {preset}.")
    try:
        if vmap.PRESETS[preset].shadow is None:
            raise shadows.ShadowError("Chế độ này không có nắng nên không đổ bóng.")
        height = shadows.check_field(q.get("h"), "chiều cao")
        if not height:
            raise shadows.ShadowError("Thiếu cột chiều cao.")
        light = await _in_thread(vmap.effective_light, preset)
        if not light:
            raise shadows.ShadowError("Style không có khối light để lấy hướng nắng.")
        zoom = _zoom(q, path)
        layer = shadows.check_field(q.get("layer"), "layer") or ""
        # Released landmarks of this file cast from their GLB instead of their LoD1 box, unless
        # the preview shows them as their LoD1 box (?landmarks=0).
        landmarks, fallbacks = [], []
        if q.get("landmarks") != "0":
            landmarks, fallbacks = await _in_thread(landmark_shadow.released, library, path, preset,
                                                    landmark_context(path))
        req = shadows.Request(
            path=path,
            layer=layer,
            zoom=zoom,
            bbox=shadows.parse_bbox(q.get("bbox", "")),
            height=height,
            base=shadows.check_field(q.get("base"), "đáy"),
            parts=shadows.check_field(q.get("parts"), "has_parts"),
            sun=shadows.Sun.from_light(light),
            landmarks=tuple(lm for lm in landmarks if lm.layer in ("", layer)),
        )
        body, stats = await _in_thread(shadows.cached_compute, req)
    except ValueError as exc:  # ShadowError, bad z
        return _error(str(exc))
    except tools.ToolMissingError as exc:
        return _error(str(exc), 500)
    headers = {
        **NO_CACHE,
        "X-Shadow-Buildings": str(stats["buildings"]),
        "X-Shadow-Ms": str(stats["ms"]),
        "X-Sun-Azimuth": f"{req.sun.azimuth:g}",
        "X-Sun-Altitude": f"{req.sun.altitude:g}",
        "X-Shadow-Landmarks": str(stats["landmarks"]),
    }
    if fallbacks:  # landmarks that keep their LoD1 shadow, and why (UTF-8, percent-encoded)
        headers["X-Shadow-Landmark-Errors"] = quote(" · ".join(fallbacks)[:2000])
    if q.get("download"):
        headers["Content-Disposition"] = f'attachment; filename="shadows-{preset}.geojson"'
    return Response(body, media_type="application/geo+json", headers=headers)


async def building_footprint(request: Request) -> Response:
    """Footprint centroid, size and height of one building of a registered PMTiles, read
    around ?lon=&lat=: where the 3D preview anchors a landmark model (app/landmark.py)."""
    q = request.query_params
    path = _source_file(q.get("f", ""))
    if path is None:
        return _error("File không tồn tại.", 404)
    try:
        result = await _in_thread(landmark.lookup, _lookup_request(path, q))
    except ValueError as exc:  # LandmarkError, ShadowError, bad z / lon / lat
        return _error(str(exc))
    except tools.ToolMissingError as exc:
        return _error(str(exc), 500)
    return JSONResponse(result, headers=NO_CACHE)


def _lookup_request(path: Path, q) -> landmark.Lookup:
    """The building to read, from query parameters or a JSON body (same keys)."""
    id_field = shadows.check_field(q.get("idcol"), "id")
    building_id = str(q.get("id") or "").strip()
    if not id_field or not building_id:
        raise landmark.LandmarkError("Thiếu building_id.")
    req = landmark.Lookup(
        path=path,
        layer=shadows.check_field(q.get("layer"), "layer") or "",
        zoom=_zoom(q, path),
        id_field=id_field,
        building_id=building_id,
        lon=_coord(q.get("lon")),
        lat=_coord(q.get("lat")),
        height=shadows.check_field(q.get("h"), "chiều cao"),
        base=shadows.check_field(q.get("base"), "đáy"),
        parent=shadows.check_field(q.get("parent"), "building cha"),
    )
    if not (-180 <= req.lon <= 180 and -85 <= req.lat <= 85):
        raise landmark.LandmarkError("Toạ độ không hợp lệ.")
    return req


def _coord(value: Any) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        raise landmark.LandmarkError("Thiếu toạ độ lon / lat.") from None


# ------------------------------------------------------------------ landmark library

MAX_GLB_BYTES = 1 << 30


def _landmark_json(rec: dict[str, Any], status: int = 200) -> JSONResponse:
    """A landmark plus the token that reveals its folder in the file manager."""
    folder = library.root / rec["id"]
    return JSONResponse({**rec, "folder_token": registry.register(folder)}, status_code=status, headers=NO_CACHE)


def _library_error(exc: ValueError) -> JSONResponse:
    return _error(str(exc), 404 if isinstance(exc, landmark_library.NotFound) else 400)


async def list_landmarks(request: Request) -> Response:
    """Every landmark (with its footprint) and the PMTiles they were registered from.

    With ?f=<token>, each landmark also says whether it was registered from that PMTiles
    (`same_source`) and, when its own PMTiles still exists, the token that opens it."""
    library.root.mkdir(parents=True, exist_ok=True)
    items = await _in_thread(library.list)
    sources = [{**s, "token": registry.register(Path(s["path"]))} for s in await _in_thread(library.sources)]
    if request.query_params.get("f") is not None:
        current = _source_file(request.query_params["f"])
        paths = await _in_thread(library.source_paths)
        tokens = {s["path"]: s["token"] for s in sources}
        here = {}
        if current is not None:  # the landmarks standing on this file, with their building_id in it
            here = {r["id"]: r for r in await _in_thread(library.on_file, current, landmark_context(current))}
        for item in items:
            path = paths.get(item["id"], "")
            item["same_source"] = item["id"] in here
            if item["id"] in here:
                item["building_id"] = here[item["id"]]["building_id"]
            item["source_token"] = tokens.get(path)
    base = (await _in_thread(base_status)).get("base")
    if base:
        token = base["pmtiles_token"]
        sources = [{"token": token, "name": base["name"], "layer": "buildings", "id_field": "building_id",
                    "base": True, "view": base["view"]}, *(s for s in sources if s["token"] != token)]
    active = await _in_thread(canonical.read_active, CANONICAL_DIR, osmbase.AREAS[osmbase.DEFAULT_AREA])
    if active:
        # The canonical build in use comes first: the 3D preview opens it when no file is given.
        token = registry.register(Path(active["pmtiles_path"]))
        sources = [{"token": token, "name": active["name"], "layer": "buildings", "id_field": "building_id",
                    "canonical": True, "view": active["view"]}, *(s for s in sources if s["token"] != token)]
    return JSONResponse({"dir": str(library.root), "dir_token": registry.register(library.root),
                         "landmarks": items, "sources": sources}, headers=NO_CACHE)


async def render_landmarks(request: Request) -> Response:
    """The landmarks of one PMTiles (?f=<token>) that have a GLB, for the 3D preview: footprint,
    the version to draw (in use, else the newest), placement, model box and GLB URL. Landmarks
    registered from another file are left out: the token is resolved to its path and compared
    with each source.path."""
    path = _source_file(request.query_params.get("f", ""))
    if path is None:
        return _error("File PMTiles không tồn tại.", 404)
    items = await _in_thread(library.render, path, landmark_context(path))
    for item in items:
        item["glb"] = f"/api/landmarks/{item['id']}/versions/{item['version']}/glb"
        for lod in item["lods"]:  # one file per zoom range: ?z= picks it
            lod["glb"] = item["glb"] if lod["own"] else f"{item['glb']}?z={lod['lod_zoom']:g}"
    return JSONResponse({"source": {"name": path.name, "token": request.query_params["f"]}, "landmarks": items},
                        headers=NO_CACHE)


async def register_landmark(request: Request) -> Response:
    """Add a building of a registered PMTiles to the library: its footprint is read once, here."""
    body = await _json(request)
    path = _source_file(str(body.get("f", "")))
    if path is None:
        return _error("File PMTiles không tồn tại.", 404)
    try:
        req = _lookup_request(path, {k: v if v is None else str(v) for k, v in body.items()})
        found = await _in_thread(landmark.lookup, req, True)
        footprint = {k: found[k] for k in ("geometry", "centroid", "area_m2", "bbox", "size_m", "height", "base",
                                           "matched", "pieces", "height_field")}
        source = {"name": path.name, "path": str(path), "layer": req.layer, "id_field": req.id_field,
                  "zoom": req.zoom, "parent_field": req.parent}
        ctx = landmark_context(path)
        dataset = source_id = None
        if ctx and ctx["kind"] == "canonical":  # bound to the dataset: drawn on every later build
            dataset = ctx["dataset"]
            source_id = await _in_thread(canonical.source_id_of, path, req.building_id)
        link = str(body.get("link") or "") or (source_id or "")
        rec = await _in_thread(lambda: library.register(building_id=req.building_id, name=str(body.get("name") or ""),
                                                        link=link, footprint=footprint, source=source,
                                                        dataset=dataset, source_id=source_id))
    except ValueError as exc:  # LandmarkError, LibraryError, ShadowError
        return _error(str(exc))
    except tools.ToolMissingError as exc:
        return _error(str(exc), 500)
    return _landmark_json(rec, 201)


async def get_landmark(request: Request) -> Response:
    try:
        rec = await _in_thread(library.get, request.path_params["lid"])
    except ValueError as exc:
        return _library_error(exc)
    return _landmark_json(rec)


async def edit_landmark(request: Request) -> Response:
    body = await _json(request)
    try:
        rec = await _in_thread(lambda: library.update(request.path_params["lid"], name=body.get("name"), link=body.get("link")))
    except ValueError as exc:
        return _library_error(exc)
    return _landmark_json(rec)


async def delete_landmark(request: Request) -> Response:
    """Moves the landmark folder to <library>/_trash/ — nothing is erased."""
    try:
        dest = await _in_thread(library.trash, request.path_params["lid"])
    except ValueError as exc:
        return _library_error(exc)
    return JSONResponse({"ok": True, "moved_to": str(dest)})


# ------------------------------------------------------------------ building status (MapOps)
# The MapOps `status` field (active / retired) as seen in the 3D preview: a retired building is
# not drawn. The tiles carry the status MapOps exported; what the user changes in the preview is
# kept apart in <library>/_status.json, per dataset (a canonical build's dataset, so it survives
# rebuilds; else the PMTiles path), as {building_id: {status, updated_at}}. Tiles are untouched;
# the changes go back to MapOps as a CSV (GET /api/status/export).
STATUSES = ("active", "retired")
_status_lock = threading.Lock()


def _status_file() -> Path:
    return library.root / "_status.json"


def _legacy_hidden_file() -> Path:
    return library.root / "_hidden.json"


def _status_key(path: Path) -> str:
    ctx = landmark_context(path)
    return f"dataset:{ctx['dataset']}" if ctx and ctx["kind"] == "canonical" else f"file:{path.resolve()}"


def _write_status(data: dict) -> None:
    library.root.mkdir(parents=True, exist_ok=True)
    tmp = _status_file().with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", "utf-8")
    os.replace(tmp, _status_file())


def _read_status() -> dict[str, dict[str, dict]]:
    """Every dataset's changes. The ids of the former soft delete (_hidden.json) become retired
    once, and that file is set aside as _hidden.json.migrated. Call with _status_lock held."""
    try:
        data = json.loads(_status_file().read_text("utf-8"))
    except (OSError, ValueError):
        data = {}
    data = data if isinstance(data, dict) else {}
    legacy = _legacy_hidden_file()
    if legacy.is_file():
        try:
            hidden = json.loads(legacy.read_text("utf-8"))
        except (OSError, ValueError):
            hidden = {}
        now = _now_iso()
        for key, ids in (hidden.items() if isinstance(hidden, dict) else []):
            for bid in ids if isinstance(ids, list) else []:
                data.setdefault(key, {}).setdefault(str(bid), {"status": "retired", "updated_at": now})
        _write_status(data)
        os.replace(legacy, legacy.with_name(legacy.name + ".migrated"))
    return data


def _now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).astimezone().isoformat(timespec="seconds")


def get_status(path: Path) -> dict[str, dict]:
    with _status_lock:
        return _read_status().get(_status_key(path), {})


def set_status(path: Path, building_id: str | None, status: str | None) -> dict[str, dict]:
    """Set the status of one building; status None drops the change (back to the tiles' status).
    building_id None with status None: drop every change of that dataset."""
    if status is not None and status not in STATUSES:
        raise ValueError(f"status phải là {' / '.join(STATUSES)}")
    key = _status_key(path)
    with _status_lock:
        data = _read_status()
        changes = {} if building_id is None else dict(data.get(key, {}))
        if building_id is not None:
            changes.pop(building_id, None)
            if status is not None:
                changes[building_id] = {"status": status, "updated_at": _now_iso()}
        if changes:
            data[key] = changes
        else:
            data.pop(key, None)
        _write_status(data)
    return changes


def status_csv(changes: dict[str, dict]) -> str:
    """The changes as the CSV MapOps imports: building_id,status,updated_at (by building_id)."""
    out = io.StringIO()
    w = csv.writer(out, lineterminator="\n")
    w.writerow(["building_id", "status", "updated_at"])
    for bid in sorted(changes):
        w.writerow([bid, changes[bid]["status"], changes[bid].get("updated_at", "")])
    return out.getvalue()


async def building_status(request: Request) -> Response:
    """GET ?f=<token>: the status changes on that PMTiles, {changes: {id: {status, updated_at}}}.
    POST {f, id, status}: set one (status null: back to the tiles' status);
    POST {f, all: true, status: null}: drop every change."""
    body = await _json(request) if request.method == "POST" else dict(request.query_params)
    path = _source_file(str(body.get("f", "")))
    if path is None:
        return _error("File PMTiles không tồn tại.", 404)
    if request.method == "GET":
        return JSONResponse({"changes": await _in_thread(get_status, path)}, headers=NO_CACHE)
    status = body.get("status")
    if body.get("all") and status is None:
        return JSONResponse({"changes": await _in_thread(set_status, path, None, None)})
    bid = body.get("id")
    if not isinstance(bid, str) or not bid or len(bid) > 200:
        return _error("Thiếu id building.")
    try:
        changes = await _in_thread(set_status, path, bid, status)
    except ValueError as exc:
        return _error(str(exc))
    return JSONResponse({"changes": changes})


async def export_status(request: Request) -> Response:
    """GET ?f=<token>: the status changes as CSV, to import into MapOps."""
    path = _source_file(request.query_params.get("f", ""))
    if path is None:
        return _error("File PMTiles không tồn tại.", 404)
    body = status_csv(await _in_thread(get_status, path))
    name = f"{path.name.split('.')[0]}_status_changes.csv"
    return Response(body, media_type="text/csv; charset=utf-8",
                    headers={**NO_CACHE, "Content-Disposition": f"attachment; filename*=UTF-8''{quote(name)}"})


async def _receive_glb(request: Request, keep) -> Response:
    """Stream a .glb (?name=) into the landmark folder, then keep(tmp path, name) -> record."""
    lid = request.path_params["lid"]
    raw_name = Path(request.query_params.get("name", "")).name
    if Path(raw_name).suffix.lower() != ".glb":
        return _error("Chỉ nhận file .glb (glTF binary).")
    try:
        folder = library.folder(lid)
    except ValueError as exc:
        return _library_error(exc)
    tmp = folder / f".upload-{secrets.token_hex(4)}.glb"
    try:
        size = await _save_stream(request, tmp, MAX_GLB_BYTES)
        rec = await _in_thread(lambda: keep(tmp, raw_name))
    except ValueError as exc:  # LibraryError, GlbError
        return _library_error(exc)
    except OSError as exc:
        return _error(f"Không ghi được file GLB: {exc}", 500)
    finally:
        tmp.unlink(missing_ok=True)
    log.info("Landmark %s: %s from %s (%d bytes)", lid, request.url.path.rsplit("/", 1)[-1], raw_name, size)
    return _landmark_json(rec, 201)


async def upload_landmark_version(request: Request) -> Response:
    """Stream a .glb into the landmark folder and keep it as the next version (?lod=15|16|17: the
    zoom slot it was uploaded into)."""
    note = request.query_params.get("note", "")
    return await _receive_glb(request, lambda tmp, name: library.add_version(
        request.path_params["lid"], tmp, original_name=name, note=note, slot=request.query_params.get("lod")))


async def upload_landmark_lod(request: Request) -> Response:
    """Stream a .glb into the landmark folder and keep it as the file of another zoom range
    (?lod=15|16|17: the zoom slot's, else asset.extras.zoom_range) of version n."""
    return await _receive_glb(request, lambda tmp, name: library.add_lod(
        request.path_params["lid"], request.path_params["n"], tmp, original_name=name, slot=request.query_params.get("lod")))


async def landmark_glb(request: Request) -> Response:
    """The .glb of a version; ?z=<lod_zoom> the file of one of its zoom ranges."""
    z = None
    if request.query_params.get("z"):
        try:
            z = float(request.query_params["z"])
        except ValueError:
            return _error("Sai zoom.")
    try:
        path, version = await _in_thread(library.glb_path, request.path_params["lid"], request.path_params["n"], z)
    except ValueError as exc:
        return _library_error(exc)
    if request.query_params.get("download"):
        return FileResponse(path, filename=version["original_name"], media_type="model/gltf-binary")
    # Versions never change once written: the browser may keep them.
    return FileResponse(path, media_type="model/gltf-binary", headers={"Cache-Control": "max-age=31536000, immutable"})


async def landmark_shadow_file(request: Request) -> Response:
    """The ground shadow one version casts under a preset with sun (?preset=, default day), as
    GeoJSON: computed from the GLB on first use (app/landmark_shadow.py)."""
    preset = request.query_params.get("preset") or vmap.DEFAULT_PRESET
    if preset not in vmap.PRESETS:
        return _error(f"Không có preset {preset}.")
    if vmap.PRESETS[preset].shadow is None:
        return _error("Chế độ này không có nắng nên không đổ bóng.", 404)
    lid, n = request.path_params["lid"], request.path_params["n"]

    def cast() -> Path:
        rec = library.read(lid)
        return landmark_shadow.for_version(library.folder(lid), rec, library.version(rec, n), preset)

    try:
        path = await _in_thread(cast)
    except (landmark_library.LibraryError, glb.GlbError, shadows.ShadowError) as exc:
        return _library_error(exc)
    except tools.ToolMissingError as exc:
        return _error(str(exc), 500)
    return FileResponse(path, media_type="application/geo+json", headers=NO_CACHE)


async def set_landmark_placement(request: Request) -> Response:
    body = await _json(request)
    try:
        rec = await _in_thread(library.set_placement, request.path_params["lid"], request.path_params["n"], body)
    except ValueError as exc:
        return _library_error(exc)
    return _landmark_json(rec)


async def use_landmark_version(request: Request) -> Response:
    body = await _json(request)
    version = body.get("version")
    if version is not None and (isinstance(version, bool) or not isinstance(version, int)):
        return _error("Sai số version.")
    try:
        rec = await _in_thread(library.use, request.path_params["lid"], version, str(body.get("note") or ""))
    except ValueError as exc:
        return _library_error(exc)
    return _landmark_json(rec)


async def landmarks_manifest(request: Request) -> Response:
    """The version in use of every landmark with its placement and its ground shadow per preset
    with sun (?download=1 saves it)."""
    data = await _in_thread(lambda: landmark_shadow.add_to_manifest(library, library.manifest()))
    headers = dict(NO_CACHE)
    if request.query_params.get("download"):
        headers["Content-Disposition"] = 'attachment; filename="landmarks-manifest.json"'
    return JSONResponse(data, headers=headers)


def _is_wsl() -> bool:
    """WSL has no Linux desktop: xdg-open finds no browser or file manager there, so use Windows'."""
    return sys.platform == "linux" and "WSL_DISTRO_NAME" in os.environ and shutil.which("explorer.exe") is not None


def _windows_path(path: Path) -> str:
    return subprocess.run(["wslpath", "-w", str(path)], capture_output=True, text=True, check=True).stdout.strip()


def open_in_file_manager(path: Path) -> None:
    """Finder on macOS, Explorer on Windows and WSL, xdg-open elsewhere."""
    if sys.platform == "darwin":
        cmd = ["open", "-R", str(path)] if path.is_file() else ["open", str(path)]
    elif os.name == "nt":
        cmd = ["explorer", f"/select,{path}"] if path.is_file() else ["explorer", str(path)]
    elif _is_wsl():
        win = _windows_path(path)
        cmd = ["explorer.exe", f"/select,{win}"] if path.is_file() else ["explorer.exe", win]
    else:
        cmd = ["xdg-open", str(path.parent if path.is_file() else path)]
    subprocess.Popen(cmd)  # noqa: S603 — fixed argv, no shell


_WIN_PICK = r"""[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$d = New-Object System.Windows.Forms.OpenFileDialog
$d.Title = 'Building Data Studio: chọn file'
$d.Filter = '{filter}'
$owner = New-Object System.Windows.Forms.Form -Property @{{TopMost = $true}}
if ($d.ShowDialog($owner) -eq 'OK') {{ $d.FileName }}"""


def pick_file_dialog(exts: list[str]) -> str | None:
    """The OS open-file dialog on this machine (the server's, which is the user's): the chosen
    path as the server sees it, or None when cancelled. exts are already-validated '.abc' suffixes."""
    if sys.platform == "darwin":
        r = subprocess.run(["osascript", "-e", "POSIX path of (choose file)"], capture_output=True, text=True)  # noqa: S603, S607
        return r.stdout.strip() or None  # cancel exits 1 with no output
    if os.name == "nt" or _is_wsl():
        pattern = ";".join(f"*{e}" for e in exts)
        filt = (f"File {pattern}|{pattern}|" if exts else "") + "Tất cả|*.*"
        r = subprocess.run(["powershell.exe", "-NoProfile", "-STA", "-Command", _WIN_PICK.format(filter=filt)],  # noqa: S603, S607
                           capture_output=True, text=True, encoding="utf-8")
        win = r.stdout.strip()
        if not win or os.name == "nt":
            return win or None
        return subprocess.run(["wslpath", "-u", win], capture_output=True, text=True, check=True).stdout.strip()  # noqa: S603, S607
    if shutil.which("zenity"):
        r = subprocess.run(["zenity", "--file-selection"], capture_output=True, text=True)  # noqa: S603, S607
        return r.stdout.strip() or None
    raise OSError("máy này không có hộp chọn file (cần zenity), hãy dán đường dẫn")


async def pick_file(request: Request) -> Response:
    """Open the native file dialog and return {path} (null when cancelled). Localhost only."""
    body = await _json(request)
    accept = body.get("accept") if isinstance(body.get("accept"), list) else []
    exts = [e for e in accept if isinstance(e, str) and re.fullmatch(r"\.[A-Za-z0-9]{1,10}", e)]
    try:
        path = await _in_thread(pick_file_dialog, exts)
    except (OSError, subprocess.SubprocessError) as exc:
        return _error(f"Không mở được hộp chọn file: {exc}", 500)
    return JSONResponse({"path": path})


def _source_file(token: str) -> Path | None:
    """The file behind a token, or None when the token is unknown or its file is gone."""
    path = registry.get(token)
    return path if path is not None and path.is_file() else None


def _zoom(q, path: Path) -> int | None:
    """?z= for a PMTiles source (the tile zoom to read); other formats have no zoom."""
    return int(q["z"]) if q.get("z") and path.suffix.lower() == ".pmtiles" else None


async def _save_stream(request: Request, dest: Path, max_bytes: int | None = None) -> int:
    """Stream the request body to dest without holding it in memory; returns its size."""
    size = 0
    with dest.open("wb") as fh:
        async for chunk in request.stream():
            size += len(chunk)
            if max_bytes is not None and size > max_bytes:
                raise ValueError(f"File lớn hơn {max_bytes >> 20} MB.")
            fh.write(chunk)
    return size


async def _json(request: Request) -> dict[str, Any]:
    try:
        data = await request.json()
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}



# ------------------------------------------------------------------ H3 grid for /preview

async def h3_grid(request: Request) -> Response:
    """GeoJSON of the H3 cells (default r8) over ?bbox=west,south,east,north."""
    from . import h3grid

    q = request.query_params
    try:
        res = int(q.get("res") or h3grid.GRID_RES)
        if not 0 <= res <= 15:
            raise h3grid.H3Error("res phải từ 0 đến 15.")
        return JSONResponse(await _in_thread(h3grid.grid, q.get("bbox", ""), res))
    except (h3grid.H3Error, ValueError) as exc:
        return _error(str(exc))


async def h3_cells(request: Request) -> Response:
    """GeoJSON of a pasted list of H3 cells (POST {"cells": "..."}); tokens that are not H3
    cells come back in "invalid"."""
    from . import h3grid

    try:
        body = await request.json()
        text = body.get("cells", "") if isinstance(body, dict) else ""
        text = " ".join(map(str, text)) if isinstance(text, list) else str(text)
        return JSONResponse(await _in_thread(h3grid.cells, text))
    except h3grid.H3Error as exc:
        return _error(str(exc))
    except ValueError:
        return _error("Body phải là JSON {\"cells\": \"...\"}.")


async def h3_presets(request: Request) -> Response:
    from . import h3grid

    return JSONResponse({"presets": h3grid.presets()})


async def provinces_geojson(request: Request) -> Response:
    """The 34 province outlines (app.provinces) for the province picker of /preview; 404 without the file."""
    from . import provinces

    if not provinces.available():
        return _error("Chưa có file ranh giới tỉnh: chạy `python -m app.provinces fetch`.", 404)
    return FileResponse(provinces.PROVINCES_FILE, media_type="application/geo+json",
                        headers={"Cache-Control": "no-cache"})


async def _in_thread(fn, *args):
    import anyio.to_thread

    return await anyio.to_thread.run_sync(lambda: fn(*args))


routes = [
    Route("/", index),
    Route("/preview", preview_page),
    Route("/indoor", indoor_page),
    Route("/api/health", health),
    Route("/api/upload", upload, methods=["PUT", "POST"]),
    Route("/api/probe", probe_file, methods=["POST"]),
    Route("/api/xlsx/stage", stage_sheet, methods=["POST"]),
    Route("/api/jobs", list_jobs, methods=["GET"]),
    Route("/api/jobs", create_job, methods=["POST"]),
    Route("/api/jobs/{job_id}", get_job),
    Route("/api/jobs/{job_id}/cancel", cancel_job, methods=["POST"]),
    Route("/api/files/{token}", get_file, methods=["GET", "HEAD"]),
    Route("/api/reveal", reveal, methods=["POST"]),
    Route("/api/pick-file", pick_file, methods=["POST"]),
    Route("/api/base", get_base, methods=["GET"]),
    Route("/api/base/build", build_base, methods=["POST"]),
    Route("/api/canonical", get_canonical, methods=["GET"]),
    Route("/api/canonical/build", build_canonical, methods=["POST"]),
    Route("/api/canonical/activate", activate_canonical, methods=["POST"]),
    Route("/api/canonical/qc-csv", canonical_qc_csv, methods=["POST"]),
    Route("/api/vmap/presets", vmap_presets),
    Route("/api/vmap/style.json", vmap_style),
    Route("/api/vmap/assets/{path:path}", vmap_asset),
    Route("/api/shadows", building_shadows),
    Route("/api/h3/grid", h3_grid),
    Route("/api/h3/cells", h3_cells, methods=["POST"]),
    Route("/api/h3/presets", h3_presets),
    Route("/api/provinces", provinces_geojson),
    Route("/api/building", building_footprint),
    Route("/api/status", building_status, methods=["GET", "POST"]),
    Route("/api/status/export", export_status),
    Route("/api/landmarks", list_landmarks, methods=["GET"]),
    Route("/api/landmarks", register_landmark, methods=["POST"]),
    Route("/api/landmarks/manifest.json", landmarks_manifest),
    Route("/api/landmarks/render", render_landmarks, methods=["GET"]),
    Route("/api/landmarks/{lid}", get_landmark, methods=["GET"]),
    Route("/api/landmarks/{lid}", edit_landmark, methods=["PATCH"]),
    Route("/api/landmarks/{lid}", delete_landmark, methods=["DELETE"]),
    Route("/api/landmarks/{lid}/versions", upload_landmark_version, methods=["PUT", "POST"]),
    Route("/api/landmarks/{lid}/versions/{n:int}/lods", upload_landmark_lod, methods=["PUT", "POST"]),
    Route("/api/landmarks/{lid}/versions/{n:int}/glb", landmark_glb, methods=["GET", "HEAD"]),
    Route("/api/landmarks/{lid}/versions/{n:int}/shadow", landmark_shadow_file, methods=["GET"]),
    Route("/api/landmarks/{lid}/versions/{n:int}/placement", set_landmark_placement, methods=["PUT"]),
    Route("/api/landmarks/{lid}/use", use_landmark_version, methods=["POST"]),
    Mount("/static", RevalidatingStaticFiles(directory=STATIC_DIR), name="static"),
]

app = Starlette(routes=routes, middleware=[Middleware(LocalOnlyMiddleware)])


def main() -> None:
    parser = argparse.ArgumentParser(description="Building Data Studio — local web app")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", DEFAULT_PORT)))
    parser.add_argument("--no-browser", action="store_true", help="Không tự mở trình duyệt")
    parser.add_argument("--no-base", action="store_true",
                        help="Không tự tạo base building OSM Hà Nội khi chưa có (hoặc BDS_BASE_AUTOBUILD=0)")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

    missing = [n for n in tools.REQUIRED_TOOLS if tools.which(n) is None]
    if missing:
        log.warning("Thiếu công cụ: %s — cài bằng: brew install gdal tippecanoe pmtiles", ", ".join(missing))
    elif not args.no_base and os.environ.get("BDS_BASE_AUTOBUILD", "1") != "0" and not base_status()["ready"]:
        # First run: build the Hà Nội base in the background, so the 3D pages have buildings to show.
        start_base_build()
        print(f"  Chưa có base Hà Nội: đang tạo từ OpenStreetMap (Overture Maps), khoảng 3–5 phút → {BASE_DIR}", flush=True)

    url = f"http://{HOST}:{args.port}/"
    if not args.no_browser:
        open_url = (lambda: subprocess.Popen(["explorer.exe", url])) if _is_wsl() else (lambda: webbrowser.open(url))
        threading.Timer(1.0, open_url).start()
    print(f"\n  Building Data Studio đang chạy tại {url}  (Ctrl+C để dừng)\n", flush=True)
    uvicorn.run(app, host=HOST, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
