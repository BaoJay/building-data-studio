import duckdb
import pytest

from app import provinces
from app.osmbase import load_extension


def test_short_name() -> None:
    assert provinces.short_name("Thành phố Hà Nội") == "Hà Nội"
    assert provinces.short_name("Tỉnh Hưng Yên") == "Hưng Yên"
    assert provinces.short_name("Huế") == "Huế"


def test_assign_inside_then_nearest_then_none() -> None:
    con = duckdb.connect()
    load_extension(con, "spatial")
    # A: [0,1]², B: [1,2]x[0,1] touching A along x = 1.
    con.execute("""CREATE TABLE prov AS SELECT * FROM (VALUES
        ('A', ST_GeomFromText('POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))')),
        ('B', ST_GeomFromText('POLYGON((1 0, 2 0, 2 1, 1 1, 1 0))'))) t(name, g)""")
    off = provinces.NEAREST_M / 111_320
    con.execute(f"""CREATE TABLE pts AS SELECT * FROM (VALUES
        (1, ST_Point(0.5, 0.5)), (2, ST_Point(1.5, 0.5)), (3, ST_Point(1.0, 0.5)),
        (4, ST_Point(0.5, -{off / 2})), (5, ST_Point(0.5, -{off * 3}))) t(fid, p)""")
    for sql in provinces.assign_sql("pts", "prov", "a"):
        con.execute(sql)
    got = dict(con.execute("SELECT fid, province FROM a").fetchall())
    # 3 lies on the shared edge: one province, the first by name. 4 is just off A; 5 too far.
    assert got == {1: "A", 2: "B", 3: "A", 4: "A"}


@pytest.mark.skipif(not provinces.available(), reason="config/admin/vn_provinces.geojson missing")
def test_repo_file_has_34_provinces() -> None:
    items = provinces.listing()
    assert len(items) == 34
    names = {p["name"] for p in items}
    assert {"Hà Nội", "Hưng Yên", "Hồ Chí Minh", "Đà Nẵng"} <= names
    hn = next(p for p in items if p["code"] == "VN-HN")
    w, s, e, n = hn["bbox"]
    assert w < 105.85 < e and s < 21.03 < n
