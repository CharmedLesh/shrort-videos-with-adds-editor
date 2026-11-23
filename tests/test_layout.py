"""Pure-function tests for layout.py (geometry, safe zones, rules)."""
from pathlib import Path

import numpy as np
import pytest

import layout
from conftest import compose_cfg

# ------------------------------------------------------------------ layout


def test_alpha_bbox_and_union():
    a = np.zeros((100, 200), np.uint8)
    a[10:20, 30:50] = 255
    a[5, 5] = 10  # at threshold: not visible
    assert layout.alpha_bbox(a, 10) == [30, 10, 50, 20]
    assert layout.alpha_bbox(np.zeros((4, 4)), 10) is None
    assert layout.union_bbox([[0, 0, 5, 5], None, [3, 2, 9, 4]]) == [0, 0, 9, 5]


def test_banner_geometry_bbox_and_area_ratio():
    # full canvas visible: 860 wide, 2:1 -> 860x430 centred at (540, 420)
    g = layout.banner_geometry((2000, 1000), None, 860, [540, 420])
    assert g["size"] == [860, 430] and g["pos"] == [110, 205]
    assert g["bbox"] == [110, 205, 970, 635]
    # only the centre half of the canvas visible
    g = layout.banner_geometry((2000, 1000), [500, 250, 1500, 750], 860, [540, 420])
    assert g["bbox"] == [325, 312, 755, 528]
    cfg = compose_cfg("o", "b", "x")
    _, ratio, _, _ = layout.geometry_checks([0, 0, 1080, 320], {"center": [540, 1200],
                                            "diameter": 900}, 1, 13, cfg)
    assert ratio == pytest.approx(1080 * 320 / (1080 * 1920), abs=1e-4)


def test_area_rule_threshold():
    cfg = compose_cfg("o", "b", "x")
    circle = {"center": [540, 1200], "diameter": 900}
    ok, *_ = layout.geometry_checks([100, 250, 900, 700], circle, 3, 13, cfg)  # 17.4 %
    small, _, errors, _ = layout.geometry_checks([100, 250, 700, 700], circle, 3, 13, cfg)
    assert ok["banner_area_ok"] and not small["banner_area_ok"]
    assert any("banner_area" in e for e in errors)


@pytest.fixture
def zones():
    return layout.ui_zones(compose_cfg("o", "b", "x")["safe_zones"], 1080, 1920)


def test_safe_zone_edges(zones):
    # instagram top band is 200: touching y=200 is fine, 199 is not
    assert layout.rect_zone_hits([100, 200, 900, 690], zones) == []
    assert layout.rect_zone_hits([100, 199, 900, 690], zones) == ["top_bar"]
    # right column starts at x = 1080-140 = 940 and y = 700
    assert layout.rect_zone_hits([100, 300, 940, 800], zones) == []
    assert layout.rect_zone_hits([100, 300, 941, 800], zones) == ["right_buttons"]
    assert layout.rect_zone_hits([100, 300, 1080, 700], zones) == []  # above the column
    # bottom band: 1920-440 = 1480 (instagram)
    assert layout.rect_zone_hits([100, 1400, 900, 1480], zones) == []
    assert layout.rect_zone_hits([100, 1400, 900, 1481], zones) == ["bottom_bar"]


def test_union_of_platforms(zones):
    tik_only = layout.ui_zones({"platforms": ["tiktok"], "right_from_y": 700,
                                "tiktok": {"top": 130, "bottom": 420, "right": 140}},
                               1080, 1920)
    rect = [100, 150, 900, 600]  # inside instagram's top band only
    assert layout.rect_zone_hits(rect, tik_only) == []
    assert layout.rect_zone_hits(rect, zones) == ["top_bar"]


def test_circle_overlaps(zones):
    assert layout.circle_zone_hits([540, 1130], 960, zones) == ["bottom_bar",
                                                                "right_buttons"]
    assert layout.circle_zone_hits([500, 1000], 500, zones) == []
    # bounding square touches the right column but the disc does not
    assert layout.circle_zone_hits([700, 1100], 480, zones) == []


def test_banner_in_ui_zone_is_a_warning():
    cfg = compose_cfg("o", "b", "x")
    checks, _, errors, warnings = layout.geometry_checks(
        [100, 150, 900, 600], {"center": [540, 1200], "diameter": 900}, 3, 13, cfg)
    assert not checks["banner_in_safe_zone"]
    assert not errors and "banner intersects UI zone(s): top_bar" in warnings


def test_banner_outside_frame_is_an_error():
    cfg = compose_cfg("o", "b", "x")
    checks, _, errors, _ = layout.geometry_checks(
        [-50, 250, 800, 700], {"center": [540, 1200], "diameter": 900}, 3, 13, cfg)
    assert not checks["banner_in_safe_zone"] and errors


def test_full_cycle_rule():
    cfg = compose_cfg("o", "b", "x")
    circle = {"center": [540, 1200], "diameter": 900}
    bbox = [100, 250, 900, 700]
    assert layout.full_cycle_ok(13.0, 12.25) and layout.full_cycle_ok(12.25, 12.25)
    # a video shorter than the banner is allowed, with a warning
    checks, _, errors, warnings = layout.geometry_checks(bbox, circle, 20.0, 15.0, cfg)
    assert not checks["banner_full_cycle_ok"] and not errors
    assert any("15.00s shorter than banner 20.00s (banner never plays fully)" in w for w in warnings)
    checks, _, errors, warnings = layout.geometry_checks(bbox, circle, 12.0, 15.0, cfg)
    assert checks["banner_full_cycle_ok"] and not any("shorter than banner" in w for w in warnings)


def test_pick_background_deterministic_and_varied():
    files = [Path(f"bg/{n}.mp4") for n in "abcd"]
    picks = [layout.pick_background(f"memes-1_{n:03d}", files) for n in range(1, 9)]
    again = [layout.pick_background(f"memes-1_{n:03d}", list(reversed(files)))
             for n in range(1, 9)]
    assert picks == again  # order of the listing does not matter
    assert all(a != b for a, b in zip(picks, picks[1:]))  # consecutive differ
    assert layout.pick_background("x_001", [Path("only.mp4")]) == Path("only.mp4")
    assert layout.pick_background("x_001", []) is None


def test_background_offset():
    assert layout.background_offset("a_001", 54.2, False) == 0.0
    off = layout.background_offset("a_001", 54.2, True)
    assert 0 <= off < 54.2 and off == layout.background_offset("a_001", 54.2, True)


def test_circle_geometry_and_mask():
    g = layout.circle_geometry(1280, 720, 900, [540, 1200], 0.5)
    assert g["crop"] == [720, 720, 280, 0] and g["pos"] == [90, 750]
    g = layout.circle_geometry(720, 1280, 900, [540, 1200], 0.0)
    assert g["crop"] == [720, 720, 0, 0]
    assert layout.circle_geometry(720, 1280, 900, [540, 1200], 1.0)["crop"][3] == 560
    m = layout.circle_mask(100)
    assert m.shape == (100, 100) and m[50, 50] == 255 and m[0, 0] == 0
    assert len(np.unique(m)) > 3  # anti-aliased edge has intermediate values


def test_output_checks():
    ok = layout.output_checks({"width": 1080, "height": 1920, "duration": 13.03},
                              1080, 1920, 13.0, 0.05)
    assert ok == {"resolution_ok": True, "duration_ok": True}
    bad = layout.output_checks({"width": 1080, "height": 1920, "duration": 13.1},
                               1080, 1920, 13.0, 0.05)
    assert not bad["duration_ok"]


def test_banner_center_for_top_roundtrip():
    src, vb = (2000, 1920), [137, 295, 1796, 1545]
    for width in (946, 1100, 600):
        for top in (120, 201, 333):
            c = layout.banner_center_for_top(src, vb, width, 540, top)
            g = layout.banner_geometry(src, vb, width, c)
            assert g["bbox"][1] == top
            assert abs(g["pos"][0] + g["size"][0] / 2 - 540) <= 1  # canvas still centred


def test_circle_fits():
    # 1280x720 picture into a 900 px circle
    cover = layout.circle_geometry(1280, 720, 900, [540, 1200], 0.5)
    assert cover["fit"] == "cover" and cover["inner"] is None and cover["crop"] == [720, 720, 280, 0]
    contain = layout.circle_geometry(1280, 720, 900, [540, 1200], 0.5, fit="contain")
    w, h = contain["inner"]
    assert (w, h) == (784, 440) and (w * w + h * h) ** 0.5 <= 900   # corners inside the circle
    cut = layout.circle_geometry(1280, 720, 900, [540, 1200], 0.5, fit="contain_cut")
    assert cut["inner"] == [900, 506]                                # longer side = diameter
    tall = layout.circle_geometry(720, 1280, 900, [540, 1200], 0.5, fit="contain_cut")
    assert tall["inner"] == [506, 900]
    # black bars are removed first: the picture area is what gets fitted
    barred = layout.circle_geometry(1280, 720, 900, [540, 1200], 0.5, [490, 60, 790, 660], "contain_cut")
    assert barred["inner"] == [450, 900]
    with pytest.raises(ValueError):
        layout.circle_geometry(1280, 720, 900, [540, 1200], 0.5, fit="stretch")


def test_select_segments():
    segs = [{"id": "a", "duration": 10}, {"id": "b", "duration": 13}, {"id": "c",
                                                                      "duration": 30}]
    assert [s["id"] for s in layout.select_segments(segs, None)] == ["a", "b", "c"]  # no length limit
    assert [s["id"] for s in layout.select_segments(segs, ["c"])] == ["c"]


def test_parse_cropdetect_takes_last_report():
    err = ("[Parsed_cropdetect_1 @ 0x1] x1:0 ... crop=300:600:490:60\n"
           "[Parsed_cropdetect_1 @ 0x1] x1:0 ... crop=314:716:482:0\n")
    assert layout.parse_cropdetect(err) == [482, 0, 796, 716]
    assert layout.parse_cropdetect("nothing here") is None


def test_content_rect_sanitising():
    assert layout.content_rect(None, 1280, 720) == [0, 0, 1280, 720]
    assert layout.content_rect([0, 0, 10, 10], 1280, 720) == [0, 0, 1280, 720]  # too small
    # inset only on sides that are real bars, not frame edges
    assert layout.content_rect([482, 0, 796, 716], 1280, 720, inset=2) == [484, 0, 794, 714]
    assert layout.content_rect([0, 0, 1280, 720], 1280, 720, inset=2) == [0, 0, 1280, 720]


def test_circle_geometry_cover_fits_content():
    # portrait picture 310x714 inside 1280x720: square = full picture width
    g = layout.circle_geometry(1280, 720, 900, [540, 1200], 0.5, [484, 0, 794, 714])
    assert g["crop"] == [310, 310, 484, 202]
    # small landscape picture: square = its height, centred horizontally
    g = layout.circle_geometry(1280, 720, 900, [540, 1200], 0.0, [448, 250, 832, 470])
    assert g["crop"] == [220, 220, 530, 250]

