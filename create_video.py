"""Create videos from hand-picked assets (the desktop app's "Create video" tab).

Two modes, both 1080x1920:
  banner   the input + a looping banner on top (same graph as compose_banner.py)
  midroll  the input with a midroll ad inserted at `midroll_at`: the video pauses, the
           midroll plays full screen with its own audio, then the video continues.

and a format (how the input is shown), see FORMATS:
  circle   input in a circle over a background (needs a background)
  square   input in a rectangle (1:1, 16:9, 3:4 or custom px) over a background
  full     input fills the frame (compose.full_frame.fit), no background

Commands (a spec is JSON: {"items": [item, ...]}):
  python create_video.py plan  < spec.json          geometry/rule checks/midroll recommendations -> stdout JSON
  python create_video.py render --spec spec.json    render every item into create.output_dir
  python create_video.py clean                      strip metadata from existing outputs (see below)

Outputs carry no metadata (no comment/encoder tags, no x264 settings in the stream). What
each video was made from ("recipe") is kept in <create.output_dir>/.recipes.json, keyed by
a content fingerprint of the video, so renaming a video keeps its recipe.

item = {"mode": "banner" | "midroll", "input": path, "background": path | null,
        "banner": path | null, "midroll": path | null, "midroll_at": seconds | null,
        "format": "circle" | "full", "banner_layout": {"scale", "top"} | null,
        "circle_layout": {"scale", "bottom", "fit": "cover" | "contain" | "contain_cut"} | null,
        "square_layout": {"aspect": "1:1" | "16:9" | "3:4" | "custom", "scale", "bottom",
                          "width", "height", "radius"} | null,   # width/height (px): custom only;
                                                                  # radius: rounded corners (px)
        "recipe": {...}}   # stored in .recipes.json under the output's fingerprint

`render` prints machine-readable progress lines starting with "@@" (JSON) for the app.
"""
import argparse
import hashlib
import json
import logging
import os
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import analyze
import compose_banner as cb
import layout

log = logging.getLogger("create")


# How the input is shown. New formats: add an entry here, handle it in plan_item /
# build_graph, and in the app's src/components/create/formats.ts.
FORMATS = {
    "circle": {"background": True},
    "square": {"background": True},
    "full": {"background": False},
}


def item_format(item):
    """The item's format; older specs without one: banner = circle, midroll = circle only
    with a background (what those modes did before formats existed)."""
    f = item.get("format")
    if f:
        return f
    return "circle" if item.get("mode") == "banner" or item.get("background") else "full"


def emit(**event):
    print("@@" + json.dumps(event, ensure_ascii=True), flush=True)


# ----------------------------------------------------------------- context

def build_context(config_path):
    cfg, root = cb.load_config(config_path)
    cc = cfg["compose"]
    out_dir = (root / cfg.get("create", {}).get("output_dir", "output/videos")).resolve()
    return {"cfg": cfg, "cc": cc, "root": root, "mid": cc.get("midroll", {}),
            "cache_dir": root / cfg.get("output_dir", "output") / ".cache",
            "out_dir": out_dir, "config_path": Path(config_path).resolve(), "banners": {}}


def file_key(path, *extra):
    st = Path(path).stat()
    return hashlib.sha256(json.dumps([str(path), st.st_size, st.st_mtime_ns, *extra])
                          .encode()).hexdigest()[:16]


def input_info(path, ctx):
    """probe + silences. Silences come from analyze.py's metadata when it is current,
    otherwise they are detected here (same settings) and cached."""
    info = analyze.probe(path)
    if info is None:
        raise cb.ComposeError(f"cannot read {path.name} (broken file or no video stream)")
    meta_path = ctx["root"] / ctx["cfg"].get("output_dir", "output") / "metadata" / f"{path.stem}.json"
    silences = None
    if analyze.is_up_to_date(meta_path, path, ctx["config_path"]):
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        if Path(ctx["root"] / meta.get("file", "")).resolve() == path.resolve():
            silences = meta.get("silences", [])
    if silences is None:
        acfg = ctx["cfg"]["analysis"]
        cache = ctx["cache_dir"] / f"silences_{file_key(path, acfg)}.json"
        if cache.exists():
            silences = json.loads(cache.read_text(encoding="utf-8"))
        else:
            silences = analyze.detect_silences(path, info["duration"], acfg) if info["has_audio"] else []
            ctx["cache_dir"].mkdir(parents=True, exist_ok=True)
            cache.write_text(json.dumps(silences), encoding="utf-8")
    return {"id": path.stem, "file": str(path), **info, "silences": silences}


def banner_info(path, ctx):
    path = Path(path).resolve()
    if path not in ctx["banners"]:
        ctx["banners"][path] = cb.analyse_banner(path, ctx["cc"], ctx["cache_dir"])
    return ctx["banners"][path]


def background_info(path, seg_id, ctx):
    kind = layout.media_kind(path)
    if kind is None:
        raise cb.ComposeError(f"unsupported background {path.name}")
    duration, offset = None, 0.0
    if kind == "video":
        duration = cb.probe(path)["duration"]
        offset = layout.background_offset(seg_id, duration,
                                          ctx["cc"]["background"].get("random_offset", False))
    return {"path": path, "kind": kind, "duration": duration, "offset": offset}


# -------------------------------------------------------------------- plan

def plan_item(item, ctx):
    """Everything about one item except running ffmpeg. Raises ComposeError."""
    cc, mcfg = ctx["cc"], ctx["mid"]
    mode = item.get("mode")
    if mode not in ("banner", "midroll"):
        raise cb.ComposeError(f"unknown mode {mode!r}")
    src = Path(item["input"]).resolve()
    seg = input_info(src, ctx)
    duration = float(seg["duration"])
    fps = layout.output_fps(seg["fps"], cc["max_fps"])
    errors, warnings = [], []

    fmt = item_format(item)
    if fmt not in FORMATS:
        raise cb.ComposeError(f"unknown format {fmt!r}")
    uses_bg = FORMATS[fmt]["background"]
    bg = Path(item["background"]).resolve() if uses_bg and item.get("background") else None
    if uses_bg and not bg:
        errors.append("choose a background")
    if mode == "banner" and not item.get("banner"):
        errors.append("choose a banner")
    if mode == "midroll" and not item.get("midroll"):
        errors.append("choose a midroll")

    p = {"mode": mode, "format": fmt, "input": {k: seg[k] for k in
                                 ("id", "file", "duration", "fps", "width", "height", "has_audio", "silences")},
         "fps": fps, "canvas": [cc["width"], cc["height"]], "background": None, "banner": None,
         "midroll": None, "circle": None, "square": None,
         "fit": cc.get("full_frame", {}).get("fit", "contain"), "midroll_fit": mcfg.get("fit", "contain"),
         "errors": errors, "warnings": warnings, "duration": duration,
         "ui_zones": platform_zones(cc)}
    if bg:
        b = background_info(bg, seg["id"], ctx)
        p["background"] = {"file": str(bg), "kind": b["kind"], "duration": b["duration"],
                           "offset": b["offset"], "darken": cc["background"].get("darken", 0) or 0,
                           "blur": cc["background"].get("blur", 0) or 0,
                           "motion": cc["background"].get("motion", "none")}
    if fmt == "circle":
        content = cb.detect_content(src, seg, cc, ctx["cache_dir"])
        p["circle"] = circle_layout_geometry(seg, content, item.get("circle_layout"), cc)
        cg = p["circle"]
        if cg["pos"][1] < 0 or cg["bottom"] < 0 or cg["diameter"] > cc["width"]:
            warnings.append("the circle extends outside the frame")
    if fmt == "square":
        content = cb.detect_content(src, seg, cc, ctx["cache_dir"])
        p["square"] = sq = square_layout_geometry(seg, content, item.get("square_layout"), cc)
        x, y = sq["pos"]
        w, h = sq["size"]
        if x < 0 or y < 0 or x + w > cc["width"] or y + h > cc["height"]:
            warnings.append("the video box extends outside the frame")
        hits = layout.rect_zone_hits(sq["rect"], layout.ui_zones(cc["safe_zones"], cc["width"], cc["height"]))
        if hits:
            warnings.append("video box overlaps UI: " + ", ".join(hits))

    if mode == "banner" and item.get("banner"):
        b = banner_info(item["banner"], ctx)
        bgeo, lay = banner_layout_geometry(b, item.get("banner_layout"), cc)
        checks, ratio, e, w = layout.geometry_checks(bgeo["bbox"], p["circle"], b["duration"],
                                                     duration, cc)
        errors += e
        warnings += w
        if p["circle"] and layout.circle_intersects_rect(
                p["circle"]["center"], p["circle"]["diameter"] / 2, bgeo["bbox"]):
            warnings.append("banner overlaps the video circle")
        if p["square"] and layout.intersects(p["square"]["rect"], bgeo["bbox"]):
            warnings.append("banner overlaps the video box")
        p["banner"] = {"file": str(b["path"]), **bgeo, "duration": b["duration"],
                       "area_ratio": ratio, "checks": checks, **lay}

    if mode == "midroll" and item.get("midroll"):
        m = cb.probe(Path(item["midroll"]))
        window = layout.midroll_window(duration, mcfg)
        default_at = layout.midroll_point(duration, seg["silences"], mcfg)
        at = item.get("midroll_at")
        at = default_at if at is None else round(float(at), 2)
        lo, guard = float(mcfg.get("min_at", 1)), float(mcfg.get("tail_guard", 3))
        if not lo <= at <= duration - 0.5:
            errors.append(f"midroll position {at:.1f}s must be between {lo:.1f}s and "
                          f"{duration - 0.5:.1f}s")
        elif at > duration - guard:
            warnings.append(f"midroll is in the last {guard:g}s of the video")
        elif not window[0] <= at <= window[1]:
            warnings.append(f"midroll is outside the recommended window "
                            f"{window[0]:g}-{window[1]:g}s")
        p["midroll"] = {"file": str(Path(item["midroll"]).resolve()), "duration": m["duration"],
                        "width": m["width"], "height": m["height"],
                        "has_audio": m["audio_streams"] > 0, "at": at, "default_at": default_at,
                        "window": window, "candidates": layout.midroll_candidates(
                            duration, seg["silences"], mcfg),
                        "tail_guard": guard, "min_at": lo}
        p["duration"] = duration + m["duration"]
    return p


def platform_zones(cc):
    """Each platform's UI zones (from compose.safe_zones), for the app's overlays:
    {"instagram": [{"name", "rect"}], "tiktok": [...]}."""
    sz = cc["safe_zones"]
    return {pl: [{"name": n, "rect": r} for n, _, r in
                 layout.ui_zones({**sz, "platforms": [pl]}, cc["width"], cc["height"])]
            for pl in ("instagram", "tiktok") if isinstance(sz.get(pl), dict)}


def circle_layout_geometry(seg, content, override, cc):
    """Circle geometry with the user's layout override from the app:
    {"scale": % of compose.circle.diameter, "bottom": gap (px) between the circle's bottom
    edge and the bottom of the frame (None = default)}. Always horizontally centred; only
    scaling keeps the bottom, so the circle grows upwards."""
    c, W, H = cc["circle"], cc["width"], cc["height"]
    focus = c.get("focus_y", 0.5)
    o = override or {}
    fit = o.get("fit") or c.get("fit", "cover")  # how the video fills the circle
    if fit not in layout.CIRCLE_FITS:
        raise cb.ComposeError(f"unknown circle fit {fit!r}")
    default = layout.circle_geometry(seg["width"], seg["height"], c["diameter"], c["center"],
                                     focus, content, fit)
    default_bottom = H - (default["pos"][1] + default["diameter"])
    scale = float(o.get("scale") or 100)
    if not 10 <= scale <= 300:
        raise cb.ComposeError(f"circle size {scale:g}% must be between 10% and 300%")
    geo = default
    if scale != 100 or o.get("bottom") is not None:
        d = layout.even(c["diameter"] * scale / 100)
        bottom = default_bottom if o.get("bottom") is None else int(round(float(o["bottom"])))
        geo = layout.circle_geometry(seg["width"], seg["height"], d, [W / 2, H - bottom - d / 2],
                                     focus, content, fit)
    return {**geo, "base_diameter": c["diameter"], "default_bottom": default_bottom,
            "default_center": list(c["center"]),
            "scale": scale, "bottom": H - (geo["pos"][1] + geo["diameter"])}


SQUARE_SIZE_LIMITS = (32, 3240)  # custom width/height (px)


def square_defaults(cc):
    """compose.square, defaulting to the circle's place: a box as big as the circle,
    sitting where the circle's bottom is."""
    c, s = cc["circle"], cc.get("square") or {}
    bottom = cc["height"] - (c["center"][1] + c["diameter"] / 2)
    return {"size": int(s.get("size", c["diameter"])), "bottom": int(round(s.get("bottom", bottom))),
            "aspect": s.get("aspect", "1:1"), "focus_y": s.get("focus_y", c.get("focus_y", 0.5)),
            "radius": int(s.get("radius", 0) or 0)}


def square_layout_geometry(seg, content, override, cc):
    """The video box (square format) with the user's layout from the app:
    {"aspect": "1:1" | "16:9" | "3:4" (the box fits in a compose.square.size square,
    times "scale" %) | "custom" ("width" x "height" px), "bottom": gap (px) between the
    box's bottom edge and the frame bottom (None = default)}. Always horizontally
    centred; the size keeps the bottom, so the box grows upwards. The video fills the
    box (cover)."""
    d, W, H = square_defaults(cc), cc["width"], cc["height"]
    o = override or {}
    aspect = o.get("aspect") or d["aspect"]
    scale = float(o.get("scale") or 100)
    if aspect == "custom":
        lo, hi = SQUARE_SIZE_LIMITS
        try:
            w, h = int(round(float(o["width"]))), int(round(float(o["height"])))
        except (KeyError, TypeError, ValueError):
            raise cb.ComposeError("custom box: set the width and height")
        for name, v in (("width", w), ("height", h)):
            if not lo <= v <= hi:
                raise cb.ComposeError(f"box {name} {v}px must be between {lo} and {hi}px")
        w, h = layout.even(w), layout.even(h)
    elif aspect in layout.SQUARE_ASPECTS:
        if not 10 <= scale <= 300:
            raise cb.ComposeError(f"box size {scale:g}% must be between 10% and 300%")
        w, h = layout.square_size(d["size"], aspect, scale)
    else:
        raise cb.ComposeError(f"unknown box aspect ratio {aspect!r}")
    bottom = d["bottom"] if o.get("bottom") is None else int(round(float(o["bottom"])))
    radius = d["radius"] if o.get("radius") is None else int(round(float(o["radius"])))
    if radius < 0:
        raise cb.ComposeError(f"corner radius {radius}px must be 0 or more")
    radius = min(radius, layout.max_radius(w, h))  # more than half the short side = a pill
    x, y = int(round((W - w) / 2)), H - bottom - h
    return {"size": [w, h], "pos": [x, y], "rect": [x, y, x + w, y + h],
            "crop": layout.box_crop(content, w, h, d["focus_y"]), "content": list(content),
            "aspect": aspect, "scale": scale, "bottom": bottom, "radius": radius,
            # for live layout editing in the app
            "base_size": d["size"], "default_bottom": d["bottom"], "focus_y": d["focus_y"],
            "default_radius": d["radius"]}


def add_square(g, src, p, fps, duration, ctx):
    """Background + the input cropped (cover) into the box (rounded corners: alpha mask)
    -> [base]."""
    cc, b, sq = ctx["cc"], p["background"], p["square"]
    cb.add_background(g, Path(b["file"]), {"duration": b["duration"]}, b["offset"], fps, duration, cc)
    i = g.add_input("-i", str(src))
    cw, ch, cx, cy = sq["crop"]
    w, h = sq["size"]
    g.chain(f"[{i}:v:0]fps={cb._num(fps)},trim=duration={cb._num(duration)},setpts=PTS-STARTPTS,"
            f"crop={cw}:{ch}:{cx}:{cy},scale={w}:{h}:flags=lanczos,setsar=1,"
            + ("format=yuva444p[sqv]" if sq["radius"] else "format=yuv420p[sq]"))
    if sq["radius"]:
        r = sq["radius"]
        mask = cb.cached_png(ctx["cache_dir"], f"box_{w}x{h}_r{r}.png",
                             lambda: layout.rounded_rect_mask(w, h, r))
        m = g.add_input("-loop", "1", "-framerate", cb._num(fps), "-i", str(mask))
        g.chain(f"[{m}:v:0]format=gray,trim=duration={cb._num(duration)},setpts=PTS-STARTPTS[sqm]")
        g.chain("[sqv][sqm]alphamerge[sq]")
    g.chain(f"[bg][sq]overlay=x={sq['pos'][0]}:y={sq['pos'][1]}:eof_action=repeat[base]")
    return "base", i


def banner_layout_geometry(b, override, cc):
    """Banner geometry with the user's layout override from the app:
    {"scale": % of compose.banner.width, "top": visible top edge in px (None = default)}.
    Only scaling keeps the default top, so the banner grows downwards (the top already
    sits at the UI band limit). Returns (geometry, info for the app's controls)."""
    src, vb = (b["width"], b["height"]), b["visible_bbox"]
    base_w, center = cc["banner"]["width"], cc["banner"]["center"]
    default = layout.banner_geometry(src, vb, base_w, center)
    o = override or {}
    scale = float(o.get("scale") or 100)
    if not 5 <= scale <= 500:
        raise cb.ComposeError(f"banner size {scale:g}% must be between 5% and 500%")
    top = o.get("top")
    geo = default
    if scale != 100 or top is not None:
        width = base_w * scale / 100
        t = default["bbox"][1] if top is None else int(round(float(top)))
        geo = layout.banner_geometry(src, vb, width,
                                     layout.banner_center_for_top(src, vb, width, center[0], t))
    return geo, {"src_size": list(src), "visible_src": list(vb), "base_width": base_w,
                 "center_x": center[0], "default_top": default["bbox"][1], "scale": scale,
                 "top": geo["bbox"][1],
                 "min_area_ratio": cc["rules"]["min_banner_area_ratio"]}


def plan_all(items, ctx):
    def one(item):
        try:
            return plan_item(item, ctx)
        except (cb.ComposeError, OSError) as e:
            return {"mode": item.get("mode"), "errors": [str(e)], "warnings": []}
    # cropdetect / silencedetect run once per new input; do a few at a time.
    with ThreadPoolExecutor(max_workers=4) as pool:
        return list(pool.map(one, items))


# ------------------------------------------------------------------ render

def add_fullframe(g, src, fps, duration, cc, fit):
    """Input scaled into the whole frame (no background) -> [base]."""
    i = g.add_input("-i", str(src))
    g.chain(f"[{i}:v:0]fps={cb._num(fps)},trim=duration={cb._num(duration)},setpts=PTS-STARTPTS,"
            f"{fit_filter(cc, fit)},format=yuv420p[base]")
    return "base", i


def fit_filter(cc, fit):
    W, H = cc["width"], cc["height"]
    if fit == "cover":
        return f"scale={W}:{H}:force_original_aspect_ratio=increase:flags=bicubic,crop={W}:{H},setsar=1"
    return (f"scale={W}:{H}:force_original_aspect_ratio=decrease:flags=bicubic,"
            f"pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:black,setsar=1")


AUDIO_FMT = "aformat=sample_fmts=fltp:channel_layouts=stereo"


def audio_part(g, label, src_label, start, end, rate):
    """[src_label] (already padded) trimmed to [start, end) -> [label]."""
    g.chain(f"[{src_label}]atrim={cb._num(start)}:{cb._num(end)},asetpts=PTS-STARTPTS[{label}]")


def silence(g, label, duration, rate):
    i = g.add_input("-f", "lavfi", "-i", f"anullsrc=r={rate}:cl=stereo")
    g.chain(f"[{i}:a:0]atrim=0:{cb._num(duration)},asetpts=PTS-STARTPTS,{AUDIO_FMT}[{label}]")


def build_graph(p, ctx):
    """Returns (Graph, video label, audio label, expected duration)."""
    cc = ctx["cc"]
    rate = cc["encode"]["audio_rate"]
    seg = p["input"]
    src = Path(seg["file"])
    fps, D = p["fps"], float(seg["duration"])
    g = cb.Graph()
    if p["format"] == "circle":
        b, cg = p["background"], p["circle"]
        # compose_base places the circle from compose.circle: hand it the planned one
        ccc = {**cc, "circle": {**cc["circle"], "diameter": cg["diameter"], "center": cg["center"],
                                "fit": cg["fit"]}}
        base, _, seg_input = cb.compose_base(
            g, src, seg, Path(b["file"]), {"duration": b["duration"]}, b["offset"], fps, D, ccc,
            ctx["cache_dir"], cg["content"])
    elif p["format"] == "square":
        base, seg_input = add_square(g, src, p, fps, D, ctx)
    else:
        base, seg_input = add_fullframe(g, src, fps, D, cc, p["fit"])

    if p["mode"] == "banner":
        vout = cb.add_banner(g, base, banner_info(p["banner"]["file"], ctx), p["banner"], fps, D, cc)
        aout = cb.add_segment_audio(g, seg, D, rate, seg_input)
        return g, vout, aout, D

    m = p["midroll"]
    at, M = float(m["at"]), float(m["duration"])
    g.chain(f"[{base}]format=yuv420p,split=2[b1][b2]")
    g.chain(f"[b1]trim=0:{cb._num(at)},setpts=PTS-STARTPTS[v1]")
    g.chain(f"[b2]trim={cb._num(at)}:{cb._num(D)},setpts=PTS-STARTPTS[v3]")
    mi = g.add_input("-i", m["file"])
    g.chain(f"[{mi}:v:0]fps={cb._num(fps)},trim=duration={cb._num(M)},setpts=PTS-STARTPTS,"
            f"{fit_filter(cc, p['midroll_fit'])},format=yuv420p[v2]")
    if seg["has_audio"]:
        g.chain(f"[{seg_input}:a:0]aresample={rate},{AUDIO_FMT},apad,atrim=0:{cb._num(D)},"
                f"asetpts=PTS-STARTPTS,asplit=2[sa1][sa2]")
        audio_part(g, "a1", "sa1", 0, at, rate)
        audio_part(g, "a3", "sa2", at, D, rate)
    else:
        silence(g, "a1", at, rate)
        silence(g, "a3", D - at, rate)
    if m["has_audio"]:
        g.chain(f"[{mi}:a:0]aresample={rate},{AUDIO_FMT},apad,atrim=0:{cb._num(M)},"
                f"asetpts=PTS-STARTPTS[a2]")
    else:
        silence(g, "a2", M, rate)
    g.chain("[v1][a1][v2][a2][v3][a3]concat=n=3:v=1:a=1[vout][aout]")
    return g, "vout", "aout", D + M


def unique_path(out_dir, stem):
    name = f"{stem}.mp4"
    n = 2
    while (out_dir / name).exists():
        name = f"{stem} ({n}).mp4"
        n += 1
    return out_dir / name


def run_with_progress(cmd, expected, index):
    """Run ffmpeg with -progress on stdout, emitting @@progress events."""
    with tempfile.TemporaryFile() as err:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=err, text=True, errors="replace")
        last = 0.0
        for line in proc.stdout:
            if line.startswith("out_time_us="):
                try:
                    t = int(line.split("=", 1)[1]) / 1e6
                except ValueError:
                    continue
                now = time.monotonic()
                if now - last >= 0.4:
                    last = now
                    emit(type="progress", index=index, pct=round(min(99.0, 100 * t / max(expected, 0.01)), 1))
        code = proc.wait()
        if code != 0:
            err.seek(0)
            tail = " | ".join(err.read().decode("utf-8", "replace").strip().splitlines()[-3:])
            raise RuntimeError(f"ffmpeg exit {code}: {tail}")


# ------------------------------------------------------------- clean outputs

# No metadata in the output: global/stream tags and chapters dropped, encoder tags
# blanked, x264's settings string (an SEI unit inside the H.264 stream) removed.
STRIP_ARGS = ["-map_metadata", "-1", "-map_chapters", "-1",
              "-metadata:s:v", "encoder=", "-metadata:s:v", "handler_name=",
              "-metadata:s:a", "handler_name=",
              "-bsf:v", "filter_units=remove_types=6",
              "-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact"]

RECIPES = ".recipes.json"
_CHUNK = 1024 * 1024


def fingerprint(path):
    """size + first and last MiB (sha1, 20 hex). Same as the app's electron/fingerprint.cjs."""
    size = Path(path).stat().st_size
    h = hashlib.sha1(str(size).encode())
    with open(path, "rb") as f:
        h.update(f.read(min(_CHUNK, size)))
        if size > _CHUNK:
            n = min(_CHUNK, size - _CHUNK)
            f.seek(size - n)
            h.update(f.read(n))
    return h.hexdigest()[:20]


def read_recipes(out_dir):
    try:
        data = json.loads((Path(out_dir) / RECIPES).read_text(encoding="utf-8"))
        return data.get("recipes", {}) if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def write_recipes(out_dir, recipes):
    path = Path(out_dir) / RECIPES
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps({"version": 1, "recipes": recipes}, indent=1, ensure_ascii=False),
                   encoding="utf-8")
    os.replace(tmp, path)


def prune_recipes(out_dir):
    """Drop recipes of videos that are no longer in the folder."""
    recipes = read_recipes(out_dir)
    if not recipes:
        return
    present = {fingerprint(f) for f in Path(out_dir).glob("*.mp4")}
    kept = {k: v for k, v in recipes.items() if k in present}
    if len(kept) != len(recipes):
        write_recipes(out_dir, kept)


# Encoder signatures written inside the streams (x264 settings SEI, the AAC encoder's
# "Lavc..." fill data) and the old recipe tag.
LEAK_MARKERS = (b"x264", b"Lavc", b"Lavf", b"shorts-pipeline")


def clean_outputs(ctx):
    """Older outputs carry metadata (their recipe in the `comment` tag, encoder tags) and
    encoder signatures inside the streams. Move the recipe to .recipes.json and rewrite the
    file clean: the video stream is copied as is (its x264 SEI dropped); the audio is
    re-encoded at the same bitrate, because the AAC encoder's signature sits inside the
    audio frames. The file date is kept."""
    out_dir = ctx["out_dir"]
    if not out_dir.exists():
        return 0
    cleaned = 0
    for f in sorted(out_dir.glob("*.mp4")):
        res = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format_tags:stream_tags",
                              "-of", "json", str(f)], capture_output=True, text=True, errors="replace")
        try:
            info = json.loads(res.stdout or "{}")
        except ValueError:
            continue
        tags = info.get("format", {}).get("tags", {})
        stream_enc = any("encoder" in s.get("tags", {}) for s in info.get("streams", []))
        if "comment" not in tags and "encoder" not in tags and not stream_enc                 and not any(m in f.read_bytes() for m in LEAK_MARKERS):
            continue
        recipe = None
        try:
            r = json.loads(tags.get("comment") or "null")
            if isinstance(r, dict) and r.get("app") == "shorts-pipeline":
                recipe = r
        except ValueError:
            pass
        st = f.stat()
        old_fp = fingerprint(f)
        tmp = f.with_name(f.name + ".part")
        enc = ctx["cc"]["encode"]
        cmd = (["ffmpeg", "-hide_banner", "-v", "error", "-y", "-i", str(f), "-map", "0:v:0", "-map", "0:a?",
                "-c:v", "copy", "-c:a", "aac", "-b:a", str(enc["audio_bitrate"]), "-ar", str(enc["audio_rate"])]
               + STRIP_ARGS + ["-movflags", "+faststart", "-f", "mp4", str(tmp)])
        try:
            cb.run_ffmpeg(cmd)
            os.replace(tmp, f)
        except (RuntimeError, OSError) as e:
            tmp.unlink(missing_ok=True)
            log.error("%s: not cleaned: %s", f.name, e)
            continue
        os.utime(f, ns=(st.st_atime_ns, st.st_mtime_ns))
        recipes = read_recipes(out_dir)
        known = recipes.pop(old_fp, None)  # already in the index: follow the new content
        if recipe or known:
            recipes[fingerprint(f)] = {**(known or {}), **(recipe or {}), "file": f.name}
        write_recipes(out_dir, recipes)
        cleaned += 1
        log.info("%s: metadata removed%s", f.name, ", recipe kept in " + RECIPES if recipe else "")
    log.info("clean: %d file(s) rewritten", cleaned)
    return cleaned


def render_item(index, item, ctx):
    cc = ctx["cc"]
    p = plan_item(item, ctx)
    if p["errors"]:
        raise cb.ComposeError("; ".join(p["errors"]))
    g, vout, aout, expected = build_graph(p, ctx)
    out_dir = ctx["out_dir"]
    out_dir.mkdir(parents=True, exist_ok=True)
    out = unique_path(out_dir, f"{Path(p['input']['file']).stem} - {p['mode']}")
    tmp = out.with_name(out.name + ".part")
    recipe = {**(item.get("recipe") or {}), "app": "shorts-pipeline", "version": 1,
              "mode": p["mode"], "format": p["format"], "midroll_at": p["midroll"]["at"] if p["midroll"] else None,
              "created": time.strftime("%Y-%m-%dT%H:%M:%S")}
    enc = cc["encode"]
    cmd = (["ffmpeg", "-hide_banner", "-v", "error", "-nostats", "-y", "-progress", "pipe:1"]
           + g.args() + [
               "-map", f"[{vout}]", "-map", f"[{aout}]",
               "-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p",
               "-crf", str(enc["crf"]), "-preset", str(enc["preset"]), "-r", cb._num(p["fps"]),
               "-c:a", "aac", "-b:a", str(enc["audio_bitrate"]), "-ar", str(enc["audio_rate"]),
               "-t", cb._num(expected), *STRIP_ARGS,
               "-movflags", "+faststart", "-f", "mp4", str(tmp)])
    log.info("%s: rendering %s (%.1fs) -> %s", p["input"]["id"], p["mode"], expected, out.name)
    try:
        run_with_progress(cmd, expected, index)
        info = cb.probe_output(tmp)
        tol = max(cc["rules"].get("duration_tolerance", 0.05), 2.0 / p["fps"])
        checks = layout.output_checks(info, cc["width"], cc["height"], expected, tol)
        bad = [k for k, v in checks.items() if not v]
        if bad:
            raise RuntimeError(f"{', '.join(bad)} (got {info['width']}x{info['height']}, "
                               f"{info['duration']:.3f}s, expected {expected:.3f}s)")
        os.replace(tmp, out)
    finally:
        tmp.unlink(missing_ok=True)
    recipes = read_recipes(out_dir)
    recipes[fingerprint(out)] = {**recipe, "file": out.name}
    write_recipes(out_dir, recipes)
    for w in p["warnings"]:
        log.info("%s: warning: %s", p["input"]["id"], w)
    return out


def render_all(items, ctx):
    for stale in ctx["out_dir"].glob("*.part") if ctx["out_dir"].exists() else []:
        stale.unlink(missing_ok=True)  # left over from a cancelled run
    if ctx["out_dir"].exists():
        prune_recipes(ctx["out_dir"])
    failed = 0
    for i, item in enumerate(items):
        emit(type="item", index=i, status="rendering")
        try:
            out = render_item(i, item, ctx)
        except (cb.ComposeError, RuntimeError, OSError) as e:
            failed += 1
            log.error("%s: failed: %s", Path(item.get("input", "?")).stem, e)
            emit(type="item", index=i, status="failed", error=str(e))
            continue
        log.info("%s: ok -> %s", Path(item["input"]).stem, cb.rel(out, ctx["root"]))
        emit(type="item", index=i, status="done", path=str(out))
    log.info("done: %d created, %d failed", len(items) - failed, failed)
    return failed


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("command", choices=["plan", "render", "clean"])
    p.add_argument("--spec", type=Path, help="spec JSON file (plan reads stdin when omitted)")
    p.add_argument("--config", type=Path, default=Path(__file__).with_name("config.yaml"))
    a = p.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)-7s %(message)s")
    if a.command == "clean":
        try:
            clean_outputs(build_context(a.config))
        except cb.ComposeError as e:
            log.error("%s", e)
            return 2
        return 0
    spec = json.loads(a.spec.read_text(encoding="utf-8") if a.spec else sys.stdin.read())
    items = spec.get("items", [])
    try:
        ctx = build_context(a.config)
    except cb.ComposeError as e:
        log.error("%s", e)
        if a.command == "plan":
            print(json.dumps({"error": str(e)}))
        return 2
    if a.command == "plan":
        print(json.dumps({"items": plan_all(items, ctx)}, ensure_ascii=True))
        return 0
    return 1 if render_all(items, ctx) else 0


if __name__ == "__main__":
    sys.exit(main())
