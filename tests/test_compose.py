"""End-to-end rendering tests for compose_banner.py on generated assets."""
import json

import numpy as np
import pytest

import compose_banner as cb
from conftest import BG_IMAGE_RGB, ffprobe_streams, frame_at, volume

# expected geometry from compose_cfg(): circle d=900 at (540, 1200) -> square (90, 750)
CIRCLE_POS, CIRCLE_D = (90, 750), 900
BANNER_CENTRE = (540, 470)


@pytest.fixture(scope="module")
def rendered(project):
    res = cb.run(project["cfg"]["video"], ids=["t_001", "t_002", "t_003", "t_004"], jobs=3)
    return {"res": res, "dir": project["root"] / "output" / "final_video"}


@pytest.fixture(scope="module")
def rendered_image(project):
    cb.run(project["cfg"]["image"], ids=["t_002"])
    return project["root"] / "output" / "final_image" / "t_002" / "banner.mp4"


def test_statuses_and_manifest(rendered):
    d = rendered["dir"]
    m = json.loads((d / "render_manifest.json").read_text(encoding="utf-8"))
    st = {e["id"]: e["variants"] for e in m["videos"]}
    for sid in ("t_001", "t_002", "t_003", "t_004"):  # no minimum length: 10 s renders too
        assert st[sid] == {"banner": "ok", "midroll": "pending"}
    assert m["summary"]["banner"]["rendered"] == 4
    assert m["summary"]["banner"]["skipped"] == 0
    assert m["summary"]["banner"]["failed"] == 0
    assert (d / "t_001" / "banner.mp4").exists()


@pytest.mark.parametrize("sid,dur", [("t_002", 13), ("t_003", 25), ("t_004", 15)])
def test_output_format(rendered, sid, dur):
    mp4 = rendered["dir"] / sid / "banner.mp4"
    info = ffprobe_streams(mp4)
    v = [s for s in info["streams"] if s["codec_type"] == "video"]
    a = [s for s in info["streams"] if s["codec_type"] == "audio"]
    assert len(v) == 1 and len(a) == 1  # exactly one audio track, also for silent source
    assert (v[0]["width"], v[0]["height"]) == (1080, 1920)
    assert v[0]["codec_name"] == "h264" and v[0]["profile"] == "High"
    assert v[0]["pix_fmt"] == "yuv420p"
    assert abs(float(info["format"]["duration"]) - dur) <= 0.05

    meta = json.loads((rendered["dir"] / sid / "banner.json").read_text(encoding="utf-8"))
    r = meta["render"]
    assert meta["id"] == sid and "creative" not in meta
    assert r["variant"] == "banner" and r["background_type"] == "video"
    assert r["background"] == "assets/bg_video/loop.mp4"
    assert r["background_offset"] == 0.0
    assert all(r["checks"][k] for k in ("resolution_ok", "duration_ok", "banner_area_ok",
                                        "banner_in_safe_zone", "banner_full_cycle_ok"))
    assert r["banner_area_ratio"] >= 0.1667


def test_background_audio_never_leaks(rendered):
    # silent segment over a background (and banner) that both carry a loud sine
    _, max_db = volume(rendered["dir"] / "t_004" / "banner.mp4")
    assert max_db <= -60


def test_segment_loudness_preserved(project, rendered):
    src_mean, _ = volume(project["root"] / "input" / "t_002.mp4")
    out_mean, _ = volume(rendered["dir"] / "t_002" / "banner.mp4")
    assert abs(src_mean - out_mean) <= 1.0


def test_background_video_loops(rendered):
    mp4 = rendered["dir"] / "t_002" / "banner.mp4"
    region = (slice(900, 1400), slice(0, 60))  # left of the circle, below the banner
    f1, f3, f15 = (frame_at(mp4, t)[region] for t in (1.0, 3.0, 1.5))
    assert np.abs(f1 - f3).mean() < 4          # 2 s loop restarted: same picture
    assert np.abs(f1 - f15).mean() > 4         # ...and the background is animated
    f12 = frame_at(mp4, 12.0)[region]          # still animating near the end (no freeze)
    f125 = frame_at(mp4, 12.5)[region]
    assert np.abs(f12 - f125).mean() > 4


def test_pixels_circle_background_banner(rendered_image):
    f = frame_at(rendered_image, 2.0)
    bg = f[1000, 20]
    assert np.abs(bg - np.array(BG_IMAGE_RGB)).max() <= 6       # darken 0 in this config
    cx, cy = CIRCLE_POS[0] + CIRCLE_D // 2, CIRCLE_POS[1] + CIRCLE_D // 2
    assert np.abs(f[cy, cx] - bg).max() > 30                    # circle centre: video
    corner = f[CIRCLE_POS[1] + 15, CIRCLE_POS[0] + 15]           # bounding-square corner
    assert np.abs(corner - bg).max() <= 6                        # outside circle: background
    b = f[BANNER_CENTRE[1], BANNER_CENTRE[0]]
    assert b[0] > 180 and b[1] < 80 and np.abs(b - bg).max() > 60  # red banner box


def test_idempotent_rerun(project, rendered):
    mp4 = rendered["dir"] / "t_003" / "banner.mp4"
    before = mp4.stat().st_mtime_ns
    res = cb.run(project["cfg"]["video"], ids=["t_003"])
    assert res["results"][0][1] == "ok"
    assert mp4.stat().st_mtime_ns == before
    # other entries keep their status after a partial run
    m = json.loads((rendered["dir"] / "render_manifest.json").read_text(encoding="utf-8"))
    assert len(m["videos"]) == 4


def test_midroll_status_preserved(project, rendered):
    path = rendered["dir"] / "render_manifest.json"
    m = json.loads(path.read_text(encoding="utf-8"))
    m["videos"][1]["variants"]["midroll"] = "ok"
    path.write_text(json.dumps(m), encoding="utf-8")
    cb.run(project["cfg"]["video"], ids=["t_002"])
    m = json.loads(path.read_text(encoding="utf-8"))
    assert m["videos"][1]["variants"] == {"banner": "ok", "midroll": "ok"}


def test_wide_background_is_cover_scaled(project):
    res = cb.run(project["cfg"]["wide"], ids=["t_002"], preview=True)
    png = res["previews"][0]
    from PIL import Image
    img = np.asarray(Image.open(png).convert("RGB")).astype(int)
    assert img.shape == (1920, 1080, 3)
    # cover, not letterbox: the top/bottom edges are background, not black
    # (top band has the red safe-zone tint drawn on top, so check the sides mid-height)
    assert img[1000, 10].sum() > 60 and img[1919, 540].sum() > 60


def test_dry_run_renders_nothing(project, capsys):
    res = cb.run(project["cfg"]["wide"], dry_run=True)
    out = capsys.readouterr().out
    assert "t_001" in out and "skip" not in out
    assert len(res["plans"]) == 5
    assert not (project["root"] / "output" / "final_wide" / "t_003").exists()


def test_chroma_key_banner(project):
    root = project["root"]
    res = cb.run(project["cfg"]["green"], ids=["t_002"], preview=True)
    plan = res["plans"][0]
    assert not plan["errors"]
    # union bbox measured through colorkey ~ the moving red box, not the whole canvas
    bx0, by0, bx1, by1 = plan["banner_geo"]["bbox"]
    assert abs(bx0 - 108) <= 6 and abs(by0 - 218) <= 6
    assert abs(bx1 - 900) <= 6 and abs(by1 - 722) <= 6
    from PIL import Image
    img = np.asarray(Image.open(res["previews"][0]).convert("RGB")).astype(int)
    # canvas area left of the box (green in the source; canvas spans x 60-1020) is
    # keyed out -> the plain background shows through
    keyed, bg = img[400, 80], img[1000, 20]
    assert np.abs(keyed - bg).max() <= 12
    assert img[BANNER_CENTRE[1], BANNER_CENTRE[0]][0] > 180     # red box visible
    assert (root / "output" / "final_green" / "t_002" / "banner_preview.png").exists()


def test_banner_without_alpha_or_key_is_a_clear_error(project):
    with pytest.raises(cb.ComposeError, match="no alpha channel.*chroma_key"):
        cb.run(project["cfg"]["green_nokey"], dry_run=True)
    assert cb.main(["--config", str(project["cfg"]["green_nokey"]), "--dry-run"]) == 2


def test_rule_violation_is_skipped_not_written(project, tmp_path):
    import yaml
    cfg = yaml.safe_load(project["cfg"]["video"].read_text(encoding="utf-8"))
    cfg["compose"]["banner"]["center"] = [100, 470]  # half of the banner off the left edge
    cfg["compose"]["output_dir"] = "output/final_bad"
    p = project["root"] / "bad.yaml"
    p.write_text(yaml.safe_dump(cfg), encoding="utf-8")
    res = cb.run(p, ids=["t_002"])
    status = res["results"][0][1]
    assert status.startswith("skipped:") and "outside the frame" in status
    assert not (project["root"] / "output" / "final_bad" / "t_002" / "banner.mp4").exists()


def test_banner_in_ui_zone_renders_with_warning(project):
    import yaml
    cfg = yaml.safe_load(project["cfg"]["video"].read_text(encoding="utf-8"))
    cfg["compose"]["banner"]["center"] = [540, 300]  # into the top UI band
    cfg["compose"]["output_dir"] = "output/final_zone"
    p = project["root"] / "zone.yaml"
    p.write_text(yaml.safe_dump(cfg), encoding="utf-8")
    seg, status, warnings = cb.run(p, ids=["t_002"])["results"][0]
    assert status == "ok"
    assert any("banner intersects UI zone(s): top_bar" in w for w in warnings)
    assert (project["root"] / "output" / "final_zone" / "t_002" / "banner.mp4").exists()


def test_circle_is_cover_filled_despite_black_bars(project):
    """A 300x600 picture pillarboxed in 1280x720 must fill the circle edge to edge."""
    from conftest import BARRED_RGB
    from PIL import Image
    res = cb.run(project["cfg"]["image"], ids=["t_005"], preview=True)
    plan = res["plans"][0]
    # detected picture area (minus the 2 px inset) and a square crop inside it
    x0, y0, x1, y1 = plan["content"]
    assert abs(x0 - 490) <= 4 and abs(y0 - 60) <= 4
    assert abs(x1 - 790) <= 4 and abs(y1 - 660) <= 4
    side, _, cx, cy = plan["circle_geo"]["crop"]
    assert x0 <= cx and cx + side <= x1 and y0 <= cy and cy + side <= y1
    img = np.asarray(Image.open(res["previews"][0]).convert("RGB")).astype(int)
    r = CIRCLE_D // 2
    ccx, ccy = CIRCLE_POS[0] + r, CIRCLE_POS[1] + r
    # just inside the circle edge: left, upper-right at 45 deg, top (avoids red zone tints)
    d45 = int((r - 12) * 0.7071)
    for x, y in ((ccx - r + 12, ccy), (ccx + d45, ccy - d45), (ccx, ccy - r + 12)):
        px = img[y, x]
        assert np.abs(px - np.array(BARRED_RGB)).max() <= 40, (x, y, px)


def test_black_bar_removal_can_be_disabled(project):
    import yaml
    cfg = yaml.safe_load(project["cfg"]["image"].read_text(encoding="utf-8"))
    cfg["compose"]["circle"]["remove_black_bars"] = False
    cfg["compose"]["output_dir"] = "output/final_bars"
    p = project["root"] / "bars.yaml"
    p.write_text(yaml.safe_dump(cfg), encoding="utf-8")
    res = cb.run(p, ids=["t_005"], dry_run=True)
    assert res["plans"][0]["circle_geo"]["crop"] == [720, 720, 280, 0]
