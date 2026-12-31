import sqlite3
import struct
from contextlib import closing

from app import report
from app.report import gpkg_envelope, histogram, quantile, render_markdown


def test_quantile_nearest_rank() -> None:
    pairs = [(4.0, 95), (20.0, 4), (300.0, 1)]
    assert quantile(pairs, 0.5) == 4.0
    assert quantile(pairs, 0.99) == 20.0
    assert quantile(pairs, 1.0) == 300.0
    assert quantile([], 0.5) is None


def test_histogram_bins_and_open_last_bin() -> None:
    bins = histogram([(-1.0, 1), (4.0, 2), (250.0, 3)], (0, 3, 6, 200), total=6)
    assert [b["count"] for b in bins] == [1, 2, 0, 3]
    assert bins[-1]["label"] == "≥ 200 m"
    assert bins[1]["label"] == "3–6 m"


def test_gpkg_envelope_from_header() -> None:
    header = b"GP" + bytes([0, 0b0000_0011]) + struct.pack("<i", 4326)
    blob = header + struct.pack("<4d", 105.0, 106.0, 10.0, 11.0) + b"\x01"
    assert gpkg_envelope(blob) == [105.0, 10.0, 106.0, 11.0]


def test_gpkg_envelope_point_without_envelope() -> None:
    header = b"GP" + bytes([0, 0b0000_0001]) + struct.pack("<i", 4326)
    wkb = b"\x01" + struct.pack("<I", 1) + struct.pack("<2d", 106.7, 10.8)
    assert gpkg_envelope(header + wkb) == [106.7, 10.8, 106.7, 10.8]


def test_gpkg_envelope_rejects_garbage() -> None:
    assert gpkg_envelope(None) is None
    assert gpkg_envelope(b"XX\x00\x00\x00\x00\x00\x00") is None


def test_render_markdown_smoke() -> None:
    report = {"total": 2, "accounting": {"input_count": 2, "normalized_count": 2}, "height": None,
              "categories": [{"column": "tier", "rows": [{"value": "A", "count": 2, "pct": 100.0}],
                              "other_count": 0}], "outliers": []}
    md = render_markdown(report, "demo")
    assert "Báo cáo chiều cao — demo" in md and "| A | 2 | 100.0 |" in md


def test_version_section_picks_newest_build_id(tmp_path):
    db = tmp_path / "v.gpkg"
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute("CREATE TABLE b (config_version TEXT, build_id TEXT)")
        conn.executemany("INSERT INTO b VALUES (?, ?)", [("old", "build-bldg-20261012-082046")] * 3 + [
            ("new", "build-bldg-20261229-164843"), (None, "import:x")])
    v = report.version_section(db, "b")
    assert v["latest"] == "new"
    assert [(r["value"], r["count"]) for r in v["rows"]] == [("new", 1), ("old", 3), (None, 1)]
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute("UPDATE b SET build_id = NULL")
    assert report.version_section(db, "b")["latest"] is None
