"""H3 cells for the /preview map (app/h3grid.py): the r8 grid of a view, a pasted list, the preset."""

import pytest

from app import h3grid


def test_grid_covers_view_with_r8_cells():
    g = h3grid.grid("105.80,21.00,105.85,21.04")
    assert 20 < len(g["features"]) < 50
    f = g["features"][0]
    assert f["properties"]["res"] == 8
    ring = f["geometry"]["coordinates"][0]
    assert ring[0] == ring[-1] and len(ring) == 7


@pytest.mark.parametrize("bbox", ["100,10,110,25", "a,b,c,d", "105.9,21,105.8,21.1"])
def test_grid_refuses_wide_or_bad_bbox(bbox):
    with pytest.raises(h3grid.H3Error):
        h3grid.grid(bbox)


def test_parse_dedups_keeps_order_and_reports_junk():
    cells, bad = h3grid.parse('88415CB4A5FFFFF, 88415cb4a1fffff\n"88415cb4a5fffff" foo 8841436945ffff0')
    assert cells == ["88415cb4a5fffff", "88415cb4a1fffff"]
    assert bad == ["foo", "8841436945ffff0"]


def test_preset_of_the_release():
    assert len(h3grid.presets()[0]["cells"]) == 48


def test_milestone_presets_m1_then_m2_and_its_corridors():
    ps = {p["key"]: p for p in h3grid.presets()}
    assert list(ps)[:2] == ["hanoi-48", "m2"]
    assert len(ps["m2"]["cells"]) == 2042 == len(set(ps["m2"]["cells"]))
    assert ps["m2"]["parts"] == ["m2-hn-hy", "m2-hcm"]
    north, south = set(ps["m2-hn-hy"]["cells"]), set(ps["m2-hcm"]["cells"])
    assert (len(north), len(south)) == (880, 1162) and not north & south
    assert north | south == set(ps["m2"]["cells"])
    assert set(ps["hanoi-48"]["cells"]) <= north  # Milestone 1 lies inside Milestone 2


def test_milestone_cells_carry_their_attributes():
    f = h3grid.cells("88415cb4a1fffff 8841434085fffff 8841642e47fffff")["features"]
    m1, m2 = f[0]["properties"], f[1]["properties"]
    assert m1["milestone"] == "M1 · M2" and m1["tinh"] == "Hà Nội" and m1["tuyen"] == "m2-hn-hy"
    assert m2["milestone"] == "M2" and m2["phuong_xa"] == "Xã Lương Bằng" and m2["diem"] == 0.328
    assert "milestone" not in f[2]["properties"]


def test_build_form_presets_by_area():
    from app import canonical
    assert list(canonical.presets_for("hanoi")) == ["hanoi-48"]
    assert {"hanoi-48", "m2", "m2-hn-hy", "m2-hcm"} <= set(canonical.presets_for("vietnam"))
    opts = canonical.parse_options({"area": "vietnam", "aoi": "h3", "h3_preset": "m2-hcm"})
    assert len(opts.h3_cells) == 1162 and opts.aoi_label.startswith("Milestone 2")
