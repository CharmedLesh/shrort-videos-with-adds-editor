"""create_video.py: midroll placement rules + banner / midroll renders on generated assets."""
import json
import subprocess

import numpy as np
import pytest

import create_video as cv
import layout
from conftest import ff, ffprobe_streams, frame_at, volume

MID = {"tail_guard": 3, "long_from": 20, "window": [9, 21], "min_at": 1}
RED = (230, 20, 20)


# ------------------------------------------------------------ placement rules

def test_midroll_window():
    assert layout.midroll_window(15, MID) == [0.0, 12.0]       # short: anywhere but the tail
    assert layout.midroll_window(40, MID) == [9.0, 21.0]       # long: the window
    assert layout.midroll_window(22, MID) == [9.0, 19.0]       # window clipped by the tail guard


def test_midroll_candidates_and_point():
    silences = [[0.2, 0.6], [5.0, 5.4], [10.0, 11.0], [14.0, 16.0], [38.0, 39.5]]
    c = layout.midroll_candidates(40, silences, MID)
    # 0.4 is before min_at, 38.8 is inside the 3 s tail guard
    assert [x["at"] for x in c] == [5.2, 10.5, 15.0]
    assert [x["in_window"] for x in c] == [False, True, True]
    assert layout.midroll_point(40, silences, MID) == 15.0     # longest in-window silence
    assert layout.midroll_point(40, [], MID) == 15.0           # no silences: window middle
    assert layout.midroll_point(15, [], MID) == 6.0


# ------------------------------------------------------------------ renders

@pytest.fixture(scope="module")
def midroll_clip(project):
    """3 s full-frame red clip with a loud 1 kHz tone (the 'ad')."""
    p = project["root"] / "assets" / "mid.mp4"
    if not p.exists():
        ff("-f", "lavfi", "-i", "color=c=0xE61414:s=720x1280:r=30:d=3",
           "-f", "lavfi", "-i", "sine=f=1000:r=48000:d=3,volume=4",
           "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", p)
    return p


def render(project, items):
    spec = project["root"] / "create_spec.json"
    spec.write_text(json.dumps({"items": items}), encoding="utf-8")
    out = subprocess.run(["python", "create_video.py", "render", "--spec", str(spec),
                          "--config", str(project["cfg"]["image"])],
                         capture_output=True, text=True, encoding="utf-8",
                         cwd=str(cv.Path(cv.__file__).parent))
    events = [json.loads(l[2:]) for l in out.stdout.splitlines() if l.startswith("@@")]
    done = [e for e in events if e["type"] == "item" and e["status"] in ("done", "failed")]
    return out.returncode, done, out


def comment(path):
    """The recipe of a created video (kept next to it in .recipes.json, not inside it)."""
    path = cv.Path(path)
    return cv.read_recipes(path.parent)[cv.fingerprint(path)]


def tags(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format_tags:stream_tags",
                          "-of", "json", str(path)], capture_output=True, text=True).stdout
    return json.loads(out)


def test_plan_errors(project, midroll_clip):
    ctx = cv.build_context(project["cfg"]["image"])
    root = project["root"]
    short = cv.plan_all([{"mode": "banner", "input": str(root / "input" / "t_001.mp4"),
                          "background": None, "banner": None}], ctx)[0]
    assert short["errors"] == ["choose a background", "choose a banner"]  # no minimum length
    p = cv.plan_all([{"mode": "midroll", "input": str(root / "input" / "t_003.mp4"),
                      "background": None, "midroll": str(midroll_clip), "midroll_at": 0.3}], ctx)[0]
    assert any("must be between" in e for e in p["errors"])
    assert p["midroll"]["window"] == [9.0, 21.0]
    assert p["circle"] is None and p["format"] == "full"  # no background: full frame, no circle
    # formats are explicit now: full ignores a background, circle requires one
    full = cv.plan_all([{"mode": "banner", "format": "full", "input": str(root / "input" / "t_002.mp4"),
                         "background": str(root / "assets" / "bg_image" / "solid.png"),
                         "banner": str(root / "assets" / "banner" / "alpha.mov")}], ctx)[0]
    assert full["errors"] == [] and full["background"] is None and full["circle"] is None
    assert not any("circle" in w for w in full["warnings"])
    circ = cv.plan_all([{"mode": "midroll", "format": "circle", "input": str(root / "input" / "t_003.mp4"),
                         "background": None, "midroll": str(midroll_clip)}], ctx)[0]
    assert circ["errors"] == ["choose a background"]
    bad = cv.plan_all([{"mode": "banner", "format": "hexagon", "input": str(root / "input" / "t_002.mp4")}], ctx)[0]
    assert any("unknown format" in e for e in bad["errors"])


def test_banner_layout_override(project):
    ctx = cv.build_context(project["cfg"]["image"])
    root = project["root"]
    base = {"mode": "banner", "input": str(root / "input" / "t_002.mp4"),
            "background": str(root / "assets" / "bg_image" / "solid.png"),
            "banner": str(root / "assets" / "banner" / "alpha.mov")}
    d = cv.plan_all([base], ctx)[0]["banner"]
    assert d["scale"] == 100 and d["top"] == d["default_top"] == d["bbox"][1]
    small = cv.plan_all([{**base, "banner_layout": {"scale": 50}}], ctx)[0]
    sb = small["banner"]
    assert sb["top"] == d["default_top"]                       # only scaled: same top
    assert sb["size"][0] == pytest.approx(d["size"][0] / 2, abs=2)
    assert any(e.startswith("banner_area") for e in small["errors"])   # the blocker
    moved = cv.plan_all([{**base, "banner_layout": {"scale": 100, "top": 300}}], ctx)[0]
    assert moved["banner"]["top"] == 300 and moved["banner"]["bbox"][1] == 300
    low = cv.plan_all([{**base, "banner_layout": {"top": 700}}], ctx)[0]
    assert "banner overlaps the video circle" in low["warnings"]
    z = d and cv.plan_all([base], ctx)[0]["ui_zones"]  # per platform, from safe_zones
    assert {r["name"] for r in z["tiktok"]} == {"top_bar", "bottom_bar", "right_buttons"}
    assert next(r["rect"] for r in z["instagram"] if r["name"] == "top_bar") == [0, 0, 1080, 200]
    assert next(r["rect"] for r in z["tiktok"] if r["name"] == "top_bar") == [0, 0, 1080, 130]
    bad = cv.plan_all([{**base, "banner_layout": {"scale": 1}}], ctx)[0]
    assert any("between 5% and 500%" in e for e in bad["errors"])


def test_midroll_with_background(project, midroll_clip):
    root = project["root"]
    code, done, out = render(project, [{
        "mode": "midroll", "input": str(root / "input" / "t_002.mp4"),
        "background": str(root / "assets" / "bg_image" / "solid.png"),
        "midroll": str(midroll_clip), "midroll_at": 5.0, "recipe": {"key": "k1"}}])
    assert code == 0, out.stderr
    path = cv.Path(done[0]["path"])
    assert path.name == "t_002 - midroll.mp4"
    info = ffprobe_streams(path)
    assert abs(float(info["format"]["duration"]) - 16.0) < 0.1      # 13 s + 3 s midroll
    rec = comment(path)
    assert rec["key"] == "k1" and rec["mode"] == "midroll" and rec["midroll_at"] == 5.0
    during = frame_at(path, 6.5)                                    # inside the midroll
    assert np.abs(during[960, 540] - RED).max() < 40
    assert np.abs(during[100, 100] - RED).max() < 40                 # full screen, not a circle
    after = frame_at(path, 10)                                      # video continues in the circle
    assert np.abs(after[100, 100] - RED).max() > 60


def test_midroll_without_background_or_audio(project, midroll_clip):
    root = project["root"]
    code, done, out = render(project, [{
        "mode": "midroll", "input": str(root / "input" / "t_004.mp4"),  # 15 s, no audio
        "background": None, "midroll": str(midroll_clip), "midroll_at": 4.0, "recipe": {}}])
    assert code == 0, out.stderr
    path = cv.Path(done[0]["path"])
    info = ffprobe_streams(path)
    kinds = [s["codec_type"] for s in info["streams"]]
    assert kinds.count("audio") == 1 and kinds.count("video") == 1
    assert abs(float(info["format"]["duration"]) - 18.0) < 0.1
    assert volume(path)[1] > -20       # the midroll's tone is in the output


def test_banner_mode_and_unique_names(project):
    root = project["root"]
    item = {"mode": "banner", "input": str(root / "input" / "t_002.mp4"),
            "background": str(root / "assets" / "bg_image" / "solid.png"),
            "banner": str(root / "assets" / "banner" / "alpha.mov"), "recipe": {"key": "b"}}
    code, done, out = render(project, [item, item])
    assert code == 0, out.stderr
    names = [cv.Path(d["path"]).name for d in done]
    assert names == ["t_002 - banner.mp4", "t_002 - banner (2).mp4"]
    assert abs(float(ffprobe_streams(cv.Path(done[0]["path"]))["format"]["duration"]) - 13.0) < 0.1


def test_circle_layout_override(project):
    ctx = cv.build_context(project["cfg"]["image"])
    root = project["root"]
    base = {"mode": "banner", "format": "circle", "input": str(root / "input" / "t_002.mp4"),
            "background": str(root / "assets" / "bg_image" / "solid.png"),
            "banner": str(root / "assets" / "banner" / "alpha.mov")}
    d = cv.plan_all([base], ctx)[0]["circle"]
    # compose_cfg: d=900 centred at (540, 1200) -> bottom edge 1650 -> 270 px above the frame bottom
    assert (d["diameter"], d["pos"], d["bottom"], d["default_bottom"]) == (900, [90, 750], 270, 270)
    small = cv.plan_all([{**base, "circle_layout": {"scale": 50}}], ctx)[0]["circle"]
    assert small["diameter"] == 450 and small["bottom"] == 270          # grows/shrinks upwards
    assert small["pos"] == [315, 1200]                                   # still centred: 540 - 225
    moved = cv.plan_all([{**base, "circle_layout": {"scale": 100, "bottom": 510}}], ctx)[0]["circle"]
    assert moved["pos"] == [90, 510] and moved["bottom"] == 510         # (1920 - 900) / 2: centred
    big = cv.plan_all([{**base, "circle_layout": {"scale": 150}}], ctx)[0]
    assert "the circle extends outside the frame" in big["warnings"]    # 1350 px > 1080 wide
    bad = cv.plan_all([{**base, "circle_layout": {"scale": 5}}], ctx)[0]
    assert any("between 10% and 300%" in e for e in bad["errors"])


def test_circle_layout_render(project):
    """The rendered circle follows the override: 50 %, centred vertically."""
    root = project["root"]
    code, done, out = render(project, [{
        "mode": "banner", "format": "circle", "input": str(root / "input" / "t_005.mp4"),
        "background": str(root / "assets" / "bg_image" / "solid.png"),
        "banner": str(root / "assets" / "banner" / "alpha.mov"),
        "circle_layout": {"scale": 50, "bottom": 735}, "recipe": {}}])  # d 450 -> y 735..1185
    assert code == 0, out.stderr
    from conftest import BARRED_RGB, BG_IMAGE_RGB
    f = frame_at(cv.Path(done[0]["path"]), 1.0)
    assert np.abs(f[960, 540] - BARRED_RGB).max() < 40        # circle centre = the video
    assert np.abs(f[1400, 540] - BARRED_RGB).max() > 60       # below it: background, not video


@pytest.mark.parametrize("fit", ["cover", "contain", "contain_cut"])
def test_circle_fit_render(project, fit):
    """t_002 (1280x720 testsrc2) in the 900 px circle at (540, 1200) -> circle y 750..1650."""
    root = project["root"]
    code, done, out = render(project, [{
        "mode": "banner", "format": "circle", "input": str(root / "input" / "t_002.mp4"),
        "background": str(root / "assets" / "bg_image" / "solid.png"),
        "banner": str(root / "assets" / "banner" / "alpha.mov"),
        "circle_layout": {"scale": 100, "fit": fit}, "recipe": {}}])
    assert code == 0, out.stderr
    path = cv.Path(done[0]["path"])
    f = frame_at(path, 1.0)
    near_top = f[820, 540]      # inside the circle, 70 px below its top edge
    middle_left = f[1200, 110]  # inside the circle, 20 px right of its left edge
    centre = f[1200, 540]
    assert centre.max() > 40                        # video in the middle every time
    if fit == "cover":
        assert near_top.max() > 40 and middle_left.max() > 40      # video edge to edge
    elif fit == "contain":
        assert near_top.max() < 25 and middle_left.max() < 25      # black around the box
    else:
        assert near_top.max() < 25 and middle_left.max() > 40      # gaps top/bottom only


def test_square_geometry():
    assert layout.square_size(900, "1:1") == [900, 900]
    assert layout.square_size(900, "16:9") == [900, 506]
    assert layout.square_size(900, "3:4") == [676, 900]
    assert layout.square_size(900, "1:1", 50) == [450, 450]
    # cover: a 1280x720 picture into a square box -> the middle 720x720
    assert layout.box_crop([0, 0, 1280, 720], 900, 900, 0.5) == [720, 720, 280, 0]
    # into a tall 3:4 box -> 540x720 from the middle
    assert layout.box_crop([0, 0, 1280, 720], 676, 900, 0.5) == [540, 720, 370, 0]
    # into a wider-than-the-picture box -> full width, height cut (focus 0 = top)
    assert layout.box_crop([0, 0, 1280, 720], 1000, 400, 0.0) == [1280, 512, 0, 0]


def test_square_layout(project):
    ctx = cv.build_context(project["cfg"]["image"])
    root = project["root"]
    base = {"mode": "banner", "format": "square", "input": str(root / "input" / "t_002.mp4"),
            "background": str(root / "assets" / "bg_image" / "solid.png"),
            "banner": str(root / "assets" / "banner" / "alpha.mov")}
    # no compose.square in the test config: the circle's size and place (d 900, bottom 270)
    sq = cv.plan_all([base], ctx)[0]
    assert sq["format"] == "square" and sq["circle"] is None
    assert (sq["square"]["size"], sq["square"]["pos"], sq["square"]["bottom"]) == ([900, 900], [90, 750], 270)
    wide = cv.plan_all([{**base, "square_layout": {"aspect": "16:9", "scale": 100}}], ctx)[0]["square"]
    assert wide["size"] == [900, 506] and wide["pos"] == [90, 1144]       # grows upwards from the bottom
    tall = cv.plan_all([{**base, "square_layout": {"aspect": "3:4", "scale": 50, "bottom": 100}}], ctx)[0]["square"]
    assert tall["size"] == [338, 450] and tall["pos"] == [371, 1370]
    custom = cv.plan_all([{**base, "square_layout": {"aspect": "custom", "width": 1200, "height": 301}}], ctx)[0]
    assert custom["square"]["size"] == [1200, 302]   # even, halves up (like the app)
    assert "the video box extends outside the frame" in custom["warnings"]
    bad = cv.plan_all([{**base, "square_layout": {"aspect": "custom", "width": 10, "height": 300}}], ctx)[0]
    assert any("between 32 and 3240px" in e for e in bad["errors"])
    nobg = cv.plan_all([{**base, "background": None}], ctx)[0]
    assert "choose a background" in nobg["errors"]


def test_square_render(project, midroll_clip):
    """t_002 (1280x720) in a 16:9 box, 900x506 at y 1144..1650; background above it."""
    root = project["root"]
    item = {"format": "square", "input": str(root / "input" / "t_002.mp4"),
            "background": str(root / "assets" / "bg_image" / "solid.png"),
            "square_layout": {"aspect": "16:9", "scale": 100}}
    code, done, out = render(project, [
        {**item, "mode": "banner", "banner": str(root / "assets" / "banner" / "alpha.mov"), "recipe": {"key": "sq1"}},
        {**item, "mode": "midroll", "midroll": str(midroll_clip), "midroll_at": 2.0, "recipe": {"key": "sq2"}}])
    assert code == 0, out.stderr
    from conftest import BG_IMAGE_RGB
    for d in done:
        path = cv.Path(d["path"])
        f = frame_at(path, 1.0)
        assert np.abs(f[1000, 540] - BG_IMAGE_RGB).max() < 40       # above the box: background
        assert np.abs(f[1400, 540] - BG_IMAGE_RGB).max() > 40       # in the box: the video
        assert np.abs(f[1400, 95] - BG_IMAGE_RGB).max() > 40        # sharp corners: video to the edge
        assert np.abs(f[1400, 85] - BG_IMAGE_RGB).max() < 40        # left of it: background
    mid = frame_at(cv.Path(done[1]["path"]), 3.0)
    assert np.abs(mid[300, 540] - RED).max() < 40                      # midroll full screen


def test_rounded_rect_mask():
    m = layout.rounded_rect_mask(100, 60, 20)
    assert m.shape == (60, 100)
    assert m[0, 0] == 0 and m[59, 99] == 0 and m[0, 99] == 0 and m[59, 0] == 0   # corners cut
    assert m[30, 0] == 255 and m[0, 50] == 255 and m[30, 50] == 255              # edges kept
    assert ((m > 0) & (m < 255)).any()                                          # anti-aliased arc
    assert (m == m[:, ::-1]).all() and (m == m[::-1, :]).all()                   # symmetric
    assert (layout.rounded_rect_mask(40, 40, 0) == 255).all()
    pill = layout.rounded_rect_mask(40, 20, 99)                                  # clamped to 10
    assert pill[10, 0] == 255 and pill[0, 0] == 0


def test_square_rounded_render(project):
    """1:1 900 px box at (90, 750) with 200 px corners: the corner shows the background."""
    root = project["root"]
    ctx = cv.build_context(project["cfg"]["image"])
    item = {"mode": "banner", "format": "square", "input": str(root / "input" / "t_002.mp4"),
            "background": str(root / "assets" / "bg_image" / "solid.png"),
            "banner": str(root / "assets" / "banner" / "alpha.mov"),
            "square_layout": {"aspect": "1:1", "scale": 100, "radius": 200}}
    p = cv.plan_all([item], ctx)[0]
    assert p["square"]["radius"] == 200 and p["square"]["default_radius"] == 0
    assert cv.plan_all([{**item, "square_layout": {"aspect": "1:1", "radius": 5000}}], ctx)[0]["square"]["radius"] == 450
    code, done, out = render(project, [{**item, "recipe": {}}])
    assert code == 0, out.stderr
    from conftest import BG_IMAGE_RGB
    f = frame_at(cv.Path(done[0]["path"]), 1.0)
    assert np.abs(f[1630, 110] - BG_IMAGE_RGB).max() < 40      # bottom-left corner: rounded off
    assert np.abs(f[1630, 540] - BG_IMAGE_RGB).max() > 40      # bottom edge middle: video
    assert np.abs(f[1200, 100] - BG_IMAGE_RGB).max() > 40      # left edge middle: video


def test_banner_full_frame(project):
    """Banner over the full-frame input: no circle, no background."""
    root = project["root"]
    code, done, out = render(project, [{
        "mode": "banner", "format": "full", "input": str(root / "input" / "t_005.mp4"),
        "background": None, "banner": str(root / "assets" / "banner" / "alpha.mov"), "recipe": {"key": "f"}}])
    assert code == 0, out.stderr
    path = cv.Path(done[0]["path"])
    assert comment(path)["format"] == "full"
    f = frame_at(path, 1.0)
    # t_005 (1280x720, a blue 300x600 picture between black bars) contain-fits into
    # 1080x1920 at y ~656-1264: the centre is the picture; below it is black padding,
    # not a background, and there is no circle cropping it.
    from conftest import BARRED_RGB
    assert np.abs(f[960, 540] - BARRED_RGB).max() < 40
    assert f[1500, 540].max() < 30 and f[960, 5].max() < 30


def test_outputs_have_no_metadata(project):
    root = project["root"]
    code, done, out = render(project, [{
        "mode": "banner", "format": "full", "input": str(root / "input" / "t_002.mp4"),
        "background": None, "banner": str(root / "assets" / "banner" / "alpha.mov"),
        "recipe": {"key": "clean-1"}}])
    assert code == 0, out.stderr
    path = cv.Path(done[0]["path"])
    t = tags(path)
    fmt = t["format"].get("tags", {})
    assert "comment" not in fmt and "encoder" not in fmt
    assert all("encoder" not in s.get("tags", {}) for s in t["streams"])
    data = path.read_bytes()
    for marker in (b"x264", b"Lavf", b"Lavc", b"shorts-pipeline", b"alpha.mov"):
        assert marker not in data, marker
    # the recipe lives next to it, keyed by content: survives a rename
    assert comment(path)["key"] == "clean-1"
    renamed = path.with_name("renamed by user.mp4")
    path.rename(renamed)
    assert comment(renamed)["key"] == "clean-1"
    renamed.rename(path)


def test_clean_moves_old_comment_recipes(project, tmp_path):
    """Videos from before: recipe in the comment tag -> stripped, recipe in .recipes.json."""
    ctx = cv.build_context(project["cfg"]["image"])
    out_dir = ctx["out_dir"]
    out_dir.mkdir(parents=True, exist_ok=True)
    old = out_dir / "old style.mp4"
    rec = {"key": "old-1", "app": "shorts-pipeline", "mode": "banner"}
    ff("-f", "lavfi", "-i", "testsrc2=s=320x240:d=1", "-f", "lavfi", "-i", "sine=d=1",
       "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest",
       "-metadata", "comment=" + json.dumps(rec), old)
    assert b"Lavc" in old.read_bytes()                  # AAC encoder signature in the audio
    import os, time
    os.utime(old, (time.time() - 3600, time.time() - 3600))
    mtime = old.stat().st_mtime
    assert cv.clean_outputs(ctx) >= 1
    assert "comment" not in tags(old)["format"].get("tags", {})
    data = old.read_bytes()
    assert not any(m in data for m in cv.LEAK_MARKERS)
    assert comment(old)["key"] == "old-1" and comment(old)["file"] == "old style.mp4"
    assert abs(old.stat().st_mtime - mtime) < 1          # the date is kept
    assert cv.clean_outputs(ctx) == 0                    # already clean: nothing to do
    old.unlink()


def test_failed_item_does_not_stop_batch(project):
    root = project["root"]
    code, done, _ = render(project, [
        {"mode": "banner", "input": str(root / "input" / "t_001.mp4"),
         "background": str(root / "assets" / "bg_image" / "solid.png"),
         "banner": str(root / "assets" / "banner_green" / "green.mov")},  # no alpha, no chroma key
        {"mode": "banner", "input": str(root / "input" / "t_003.mp4"),
         "background": str(root / "assets" / "bg_image" / "solid.png"),
         "banner": str(root / "assets" / "banner" / "alpha.mov")}])
    assert code == 1
    assert [d["status"] for d in done] == ["failed", "done"]
