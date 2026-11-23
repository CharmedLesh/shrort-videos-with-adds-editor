"""Pipeline step 2: render the banner version of every input video.

Each video in output/manifest.json (written by analyze.py) becomes a 1080x1920 video: looping decorative background (video or image, muted) +
the video cropped to a circle + the animated banner (.mov with alpha, looped) on
top. Audio is the input video's own audio only. Output:
output/final/<id>/banner.mp4 + banner.json and output/final/render_manifest.json.

Usage:
  python compose_banner.py                       # all videos in output/manifest.json
  python compose_banner.py clip_03 --preview     # one PNG frame with safe zones drawn
  python compose_banner.py --dry-run             # geometry checks only
  python compose_banner.py --jobs 2 --overwrite
"""
import argparse
import hashlib
import json
import logging
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import yaml
from PIL import Image, ImageDraw

import layout

log = logging.getLogger("compose")
VARIANT = "banner"


class ComposeError(Exception):
    """A configuration/input problem that stops the whole run."""


# ------------------------------------------------------------------ config

def load_config(path):
    path = Path(path).resolve()
    cfg = yaml.safe_load(path.read_text(encoding="utf-8"))
    if "compose" not in cfg:
        raise ComposeError(f"{path}: missing `compose` section")
    return cfg, path.parent


def rel(path, root):
    try:
        return Path(path).resolve().relative_to(Path(root).resolve()).as_posix()
    except ValueError:
        return Path(path).resolve().as_posix()


# ----------------------------------------------------------------- probing

def _rate(s):
    try:
        num, den = str(s).split("/")
        return float(num) / float(den) if float(den) else 0.0
    except (ValueError, ZeroDivisionError):
        return 0.0


def probe(path):
    """Video stream 0 + format info. Returns dict or raises ComposeError."""
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries",
             "stream=codec_type,codec_name,profile,width,height,pix_fmt,avg_frame_rate,"
             "r_frame_rate,duration:format=duration", "-of", "json", str(path)],
            capture_output=True, text=True, errors="replace", check=True).stdout
        info = json.loads(out)
    except (subprocess.CalledProcessError, json.JSONDecodeError) as e:
        raise ComposeError(f"cannot probe {path}: {e}") from e
    streams = info.get("streams", [])
    video = [s for s in streams if s.get("codec_type") == "video"]
    if not video:
        raise ComposeError(f"{path}: no video stream")
    v = video[0]
    fps = _rate(v.get("avg_frame_rate")) or _rate(v.get("r_frame_rate"))
    duration = float(info.get("format", {}).get("duration") or v.get("duration") or 0)
    return {"width": int(v["width"]), "height": int(v["height"]),
            "pix_fmt": v.get("pix_fmt", ""), "codec": v.get("codec_name"),
            "profile": v.get("profile"), "fps": fps, "duration": duration,
            "audio_streams": sum(s.get("codec_type") == "audio" for s in streams),
            "video_streams": len(video)}


def has_alpha(pix_fmt):
    return "a" in (pix_fmt or "") and not (pix_fmt or "").startswith("pal")


# ------------------------------------------------------------------ assets

def resolve_banner(cc, root):
    p = (root / cc["banner"]["path"]).resolve()
    if p.is_dir():
        movs = [f for f in p.iterdir() if f.suffix.lower() == ".mov"]
        if not movs:
            raise ComposeError(f"no .mov banner in {p}")
        p = max(movs, key=lambda f: f.stat().st_mtime)
    if not p.is_file():
        raise ComposeError(f"banner not found: {p}")
    return p


def list_backgrounds(cc, root):
    d = (root / cc["background"]["dir"]).resolve()
    if not d.is_dir():
        raise ComposeError(f"background dir not found: {d}")
    files = sorted((f for f in d.iterdir() if f.is_file() and layout.media_kind(f)),
                   key=lambda f: f.name.lower())
    if not files:
        raise ComposeError(f"no background videos/images in {d}")
    return files


def banner_key_filter(info, cc):
    """Filter prefix that gives the banner an alpha channel (colorkey if needed)."""
    if info["alpha"]:
        return ""
    ck = cc["banner"].get("chroma_key")
    if not ck:
        raise ComposeError(
            f"banner {info['path'].name} has no alpha channel (pix_fmt "
            f"{info['pix_fmt']}) and compose.banner.chroma_key is not set. Export the "
            "banner with alpha (e.g. ProRes 4444) or set chroma_key: "
            "{color: '0x00FF00', similarity: 0.25, blend: 0.05}")
    return (f"colorkey={ck['color']}:{ck.get('similarity', 0.25)}:"
            f"{ck.get('blend', 0.05)},")


def analyse_banner(path, cc, cache_dir):
    """Probe the banner and measure the union bbox of its visible pixels (cached)."""
    p = probe(path)
    info = {"path": path, "width": p["width"], "height": p["height"],
            "duration": p["duration"], "pix_fmt": p["pix_fmt"],
            "alpha": has_alpha(p["pix_fmt"])}
    key_filter = banner_key_filter(info, cc)  # raises if no alpha and no chroma key
    thr = cc["banner"].get("alpha_threshold", 10)
    sample_fps = cc["banner"].get("sample_fps", 4)
    st = path.stat()
    key = hashlib.sha256(json.dumps(
        [str(path), st.st_size, st.st_mtime_ns, thr, sample_fps, key_filter]).encode()
    ).hexdigest()[:16]
    cache = cache_dir / f"banner_{key}.json"
    if cache.exists():
        info["visible_bbox"] = json.loads(cache.read_text(encoding="utf-8"))["visible_bbox"]
        return info

    w, h = info["width"], info["height"]
    cmd = ["ffmpeg", "-v", "error", "-i", str(path), "-map", "0:v:0",
           "-vf", f"{key_filter}fps={sample_fps},format=rgba,alphaextract",
           "-f", "rawvideo", "-pix_fmt", "gray", "-"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    boxes, size = [], w * h
    try:
        while True:
            buf = proc.stdout.read(size)
            if len(buf) < size:
                break
            boxes.append(layout.alpha_bbox(np.frombuffer(buf, np.uint8).reshape(h, w), thr))
    finally:
        proc.stdout.close()
        proc.wait()
    bbox = layout.union_bbox(boxes)
    if bbox is None:
        raise ComposeError(f"banner {path.name}: no visible pixels (alpha > {thr})")
    info["visible_bbox"] = bbox
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache.write_text(json.dumps({"visible_bbox": bbox, "frames": len(boxes)}), encoding="utf-8")
    return info


def cached_png(cache_dir, name, make):
    path = cache_dir / name
    if not path.exists():
        cache_dir.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(f".{os.getpid()}.tmp.png")
        Image.fromarray(make()).save(tmp)
        os.replace(tmp, path)
    return path


# ------------------------------------------------------------ filter graph

class Graph:
    """Collects ffmpeg inputs and filter_complex chains."""

    def __init__(self):
        self.inputs, self.chains = [], []

    def add_input(self, *args):
        self.inputs.append(list(args))
        return len(self.inputs) - 1

    def chain(self, text):
        self.chains.append(text)

    def args(self):
        out = []
        for a in self.inputs:
            out += a
        return out + ["-filter_complex", ";".join(self.chains)]


def _num(x):
    return f"{x:.6f}".rstrip("0").rstrip(".")


def add_background(g, bg, bg_info, offset, fps, duration, cc):
    """Background -> [bg]: looped, muted (video stream only), cover-scaled 1080x1920."""
    W, H, b = cc["width"], cc["height"], cc["background"]
    kind = layout.media_kind(bg)
    if kind == "video":
        i = g.add_input("-stream_loop", "-1", "-ss", _num(offset), "-i", str(bg))
    else:
        i = g.add_input("-loop", "1", "-framerate", _num(fps), "-i", str(bg))
    f = [f"[{i}:v:0]fps={_num(fps)}", f"trim=duration={_num(duration)}",
         "setpts=PTS-STARTPTS",
         f"scale={W}:{H}:force_original_aspect_ratio=increase:flags=bicubic",
         f"crop={W}:{H}", "setsar=1"]
    if kind == "image" and b.get("motion") == "slow_zoom":
        frames = max(1, int(round(duration * fps)))
        f.append(f"zoompan=z='1+0.08*on/{frames}':d=1:x='iw/2-(iw/zoom/2)':"
                 f"y='ih/2-(ih/zoom/2)':s={W}x{H}:fps={_num(fps)}")
    if b.get("blur"):
        f.append(f"gblur=sigma={_num(float(b['blur']))}")
    if b.get("darken"):
        f.append(f"drawbox=x=0:y=0:w=iw:h=ih:color=black@{_num(float(b['darken']))}:t=fill")
    f.append("format=yuv420p")
    g.chain(",".join(f) + "[bg]")
    return "bg"


def detect_content(seg_path, seg, cc, cache_dir):
    """Picture area of a video without burned-in black bars (cached per file).

    cropdetect with reset=0 accumulates over the whole clip, so the result covers
    every non-black pixel that ever appears (dark scenes cannot shrink it).
    """
    c = cc["circle"]
    w, h = seg["width"], seg["height"]
    if not c.get("remove_black_bars", True):
        return [0, 0, w, h]
    limit = c.get("bars_limit", 24)
    st = Path(seg_path).stat()
    key = hashlib.sha256(json.dumps([str(seg_path), st.st_size, st.st_mtime_ns, limit])
                         .encode()).hexdigest()[:16]
    cache = cache_dir / f"content_{key}.json"
    if cache.exists():
        detected = json.loads(cache.read_text(encoding="utf-8"))["detected"]
    else:
        res = subprocess.run(
            ["ffmpeg", "-hide_banner", "-nostats", "-i", str(seg_path), "-map", "0:v:0",
             "-vf", f"fps=2,cropdetect=limit={limit}:round=2:reset=0", "-f", "null", "-"],
            capture_output=True, text=True, errors="replace")
        detected = layout.parse_cropdetect(res.stderr)
        cache_dir.mkdir(parents=True, exist_ok=True)
        cache.write_text(json.dumps({"detected": detected}), encoding="utf-8")
    return layout.content_rect(detected, w, h, c.get("bars_min_area", 0.02),
                               c.get("bars_inset", 2))


def add_circle(g, seg_path, seg, fps, duration, cc, cache_dir, content=None):
    """Segment -> fitted into the circle (compose.circle.fit, default cover) -> circle
    (alpha mask) -> [circ] (+ ring). contain fits pad the picture with black."""
    c = cc["circle"]
    geo = layout.circle_geometry(seg["width"], seg["height"], c["diameter"],
                                 c["center"], c.get("focus_y", 0.5), content,
                                 c.get("fit", "cover"))
    d = geo["diameter"]
    i = g.add_input("-i", str(seg_path))
    mask = cached_png(cache_dir, f"circle_{d}.png", lambda: layout.circle_mask(d))
    m = g.add_input("-loop", "1", "-framerate", _num(fps), "-i", str(mask))
    if geo["inner"]:  # contain / contain_cut: the whole picture area, centred on black
        x0, y0, x1, y1 = geo["content"]
        w, h = geo["inner"]
        fitted = (f"crop={x1 - x0}:{y1 - y0}:{x0}:{y0},scale={w}:{h}:flags=lanczos,setsar=1,"
                  f"pad={d}:{d}:{(d - w) // 2}:{(d - h) // 2}:black")
    else:
        side, _, cx, cy = geo["crop"]
        fitted = f"crop={side}:{side}:{cx}:{cy},scale={d}:{d}:flags=lanczos,setsar=1"
    g.chain(f"[{i}:v:0]fps={_num(fps)},trim=duration={_num(duration)},setpts=PTS-STARTPTS,"
            f"{fitted},format=yuva444p[cv]")
    g.chain(f"[{m}:v:0]format=gray,trim=duration={_num(duration)},setpts=PTS-STARTPTS[cm]")
    g.chain("[cv][cm]alphamerge[circ]")
    ring = None
    bp = int(c.get("border_px") or 0)
    if bp > 0:
        color = str(c.get("border_color", "0xFFFFFF"))
        ring_png = cached_png(cache_dir, f"ring_{d}_{bp}_{color.replace('#', '')}.png",
                              lambda: layout.ring_rgba(d, bp, color))
        r = g.add_input("-loop", "1", "-framerate", _num(fps), "-i", str(ring_png))
        g.chain(f"[{r}:v:0]format=rgba,trim=duration={_num(duration)},"
                f"setpts=PTS-STARTPTS[ring]")
        ring = (geo["pos"][0] - bp, geo["pos"][1] - bp)
    return geo, ring, i


def compose_base(g, seg_path, seg, bg, bg_info, offset, fps, duration, cc, cache_dir,
                 content=None):
    """Background + circle video -> [base]. Shared with the midroll step (3).

    Returns (base label, circle geometry, video input index for its audio).
    """
    add_background(g, bg, bg_info, offset, fps, duration, cc)
    geo, ring, seg_input = add_circle(g, seg_path, seg, fps, duration, cc, cache_dir,
                                      content)
    x, y = geo["pos"]
    if ring:
        g.chain(f"[bg][circ]overlay=x={x}:y={y}:eof_action=repeat[base0]")
        g.chain(f"[base0][ring]overlay=x={ring[0]}:y={ring[1]}[base]")
    else:
        g.chain(f"[bg][circ]overlay=x={x}:y={y}:eof_action=repeat[base]")
    return "base", geo, seg_input


def add_segment_audio(g, seg, duration, audio_rate, seg_input=None):
    """Only the video's own audio (or silence) -> [aout]. Never the background's."""
    d = _num(duration)
    if seg.get("has_audio") and seg_input is not None:
        g.chain(f"[{seg_input}:a:0]aresample={audio_rate},apad,atrim=0:{d},"
                f"asetpts=PTS-STARTPTS[aout]")
    else:
        i = g.add_input("-f", "lavfi", "-i", f"anullsrc=r={audio_rate}:cl=stereo")
        g.chain(f"[{i}:a:0]atrim=0:{d},asetpts=PTS-STARTPTS[aout]")
    return "aout"


def add_banner(g, base, banner, geo, fps, duration, cc):
    """Looped banner (video stream only), scaled, rgba, overlaid -> [vout]."""
    i = g.add_input("-stream_loop", "-1", "-i", str(banner["path"]))
    w, h = geo["size"]
    x, y = geo["pos"]
    key = banner_key_filter(banner, cc)
    g.chain(f"[{i}:v:0]fps={_num(fps)},trim=duration={_num(duration)},setpts=PTS-STARTPTS,"
            f"{key}scale={w}:{h}:flags=lanczos,format=rgba[ban]")
    g.chain(f"[{base}][ban]overlay=x={x}:y={y}:eof_action=repeat,format=yuv420p,"
            f"trim=duration={_num(duration)},setpts=PTS-STARTPTS[vout]")
    return "vout"


# ------------------------------------------------------------------- plan

def plan_segment(seg, ctx):
    """Everything about a video except running ffmpeg."""
    cc, root = ctx["cc"], ctx["root"]
    duration = float(seg["duration"])
    fps = layout.output_fps(seg["fps"], cc["max_fps"])
    bg = layout.pick_background(seg["id"], ctx["backgrounds"])
    bg_kind = layout.media_kind(bg)
    bg_info = ctx["bg_info"][bg]
    offset = 0.0
    if bg_kind == "video":
        offset = layout.background_offset(seg["id"], bg_info["duration"],
                                          cc["background"].get("random_offset", False))
    banner = ctx["banner"]
    bgeo = layout.banner_geometry((banner["width"], banner["height"]),
                                  banner["visible_bbox"], cc["banner"]["width"],
                                  cc["banner"]["center"])
    seg_path = root / seg["file"]
    content = detect_content(seg_path, seg, cc, ctx["cache_dir"])
    cgeo = layout.circle_geometry(seg["width"], seg["height"], cc["circle"]["diameter"],
                                  cc["circle"]["center"], cc["circle"].get("focus_y", 0.5),
                                  content)
    checks, ratio, errors, warnings = layout.geometry_checks(
        bgeo["bbox"], cgeo, banner["duration"], duration, cc)
    out_dir = root / cc["output_dir"] / seg["id"]
    return {"seg": seg, "duration": duration, "fps": fps, "bg": bg, "bg_kind": bg_kind,
            "bg_info": bg_info, "offset": offset, "banner_geo": bgeo, "circle_geo": cgeo,
            "checks": checks, "ratio": ratio, "errors": errors, "warnings": warnings,
            "seg_path": seg_path, "content": content, "out_dir": out_dir,
            "mp4": out_dir / f"{VARIANT}.mp4", "json": out_dir / f"{VARIANT}.json"}


def build_command(plan, ctx, out_path, preview_at=None):
    cc = ctx["cc"]
    g = Graph()
    seg = plan["seg"]
    base, _, seg_input = compose_base(g, plan["seg_path"], seg, plan["bg"], plan["bg_info"],
                           plan["offset"], plan["fps"], plan["duration"], cc,
                           ctx["cache_dir"], plan["content"])
    vout = add_banner(g, base, ctx["banner"], plan["banner_geo"], plan["fps"],
                      plan["duration"], cc)
    cmd = ["ffmpeg", "-hide_banner", "-v", "error", "-y"]
    if preview_at is not None:
        return cmd + g.args() + ["-map", f"[{vout}]", "-ss", _num(preview_at),
                                 "-frames:v", "1", "-update", "1", str(out_path)]
    aout = add_segment_audio(g, seg, plan["duration"], cc["encode"]["audio_rate"], seg_input)
    enc = cc["encode"]
    return cmd + g.args() + [
        "-map", f"[{vout}]", "-map", f"[{aout}]",
        "-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p",
        "-crf", str(enc["crf"]), "-preset", str(enc["preset"]), "-r", _num(plan["fps"]),
        "-c:a", "aac", "-b:a", str(enc["audio_bitrate"]), "-ar", str(enc["audio_rate"]),
        "-t", _num(plan["duration"]), "-movflags", "+faststart", "-f", "mp4", str(out_path)]


def run_ffmpeg(cmd):
    res = subprocess.run(cmd, capture_output=True, text=True, errors="replace")
    if res.returncode != 0:
        tail = " | ".join(l for l in res.stderr.strip().splitlines()[-3:])
        raise RuntimeError(f"ffmpeg exit {res.returncode}: {tail}")


def probe_output(path):
    p = probe(path)
    return {"width": p["width"], "height": p["height"], "duration": p["duration"],
            "codec": p["codec"], "pix_fmt": p["pix_fmt"], "audio_streams": p["audio_streams"]}


# ----------------------------------------------------------------- render

def is_up_to_date(plan, ctx):
    mp4, meta = plan["mp4"], plan["json"]
    if not (mp4.exists() and meta.exists()):
        return False
    deps = [plan["seg_path"], ctx["banner"]["path"], ctx["config_path"], plan["bg"]]
    newest = max(p.stat().st_mtime for p in deps if Path(p).exists())
    return mp4.stat().st_mtime > newest


def remove_outputs(plan):
    for p in (plan["mp4"], plan["json"]):
        if p.exists():
            p.unlink()


def render_block(plan, ctx, checks):
    root = ctx["root"]
    return {
        "variant": VARIANT,
        "background": rel(plan["bg"], root),
        "background_type": plan["bg_kind"],
        "background_offset": plan["offset"],
        "banner": rel(ctx["banner"]["path"], root),
        "banner_bbox": plan["banner_geo"]["bbox"],
        "banner_area_ratio": plan["ratio"],
        "circle": {"center": plan["circle_geo"]["center"],
                   "diameter": plan["circle_geo"]["diameter"],
                   "source_content": plan["circle_geo"]["content"],
                   "source_crop": plan["circle_geo"]["crop"]},
        "fps": plan["fps"],
        "checks": checks,
        "warnings": plan["warnings"],
    }


def render_one(plan, ctx, overwrite):
    """Returns (status, warnings) where status is 'ok' / 'skipped: ..' / 'failed: ..'."""
    sid = plan["seg"]["id"]
    if plan["errors"]:
        remove_outputs(plan)  # never leave a video that violates the banner rules
        log.warning("%s: skipped: %s", sid, "; ".join(plan["errors"]))
        return "skipped: " + "; ".join(plan["errors"]), plan["warnings"]
    if not overwrite and is_up_to_date(plan, ctx):
        log.info("%s: up to date", sid)
        try:
            old = json.loads(plan["json"].read_text(encoding="utf-8"))
            return "ok", old.get("render", {}).get("warnings", [])
        except (OSError, json.JSONDecodeError):
            pass
    plan["out_dir"].mkdir(parents=True, exist_ok=True)
    tmp = plan["out_dir"] / f".{VARIANT}.tmp.mp4"
    try:
        log.info("%s: rendering %.2fs over %s", sid, plan["duration"], plan["bg"].name)
        run_ffmpeg(build_command(plan, ctx, tmp))
        info = probe_output(tmp)
    except (RuntimeError, ComposeError) as e:
        tmp.unlink(missing_ok=True)
        log.error("%s: failed: %s", sid, e)
        return f"failed: {e}", plan["warnings"]
    out_checks = layout.output_checks(info, ctx["cc"]["width"], ctx["cc"]["height"],
                                      plan["duration"],
                                      ctx["cc"]["rules"].get("duration_tolerance", 0.05))
    checks = {**out_checks, **plan["checks"]}
    bad = [k for k, v in out_checks.items() if not v]
    if bad:
        tmp.unlink(missing_ok=True)
        remove_outputs(plan)
        reason = (f"{', '.join(bad)} (got {info['width']}x{info['height']}, "
                  f"{info['duration']:.3f}s, expected {plan['duration']:.3f}s)")
        log.error("%s: failed: %s", sid, reason)
        return f"failed: {reason}", plan["warnings"]
    try:
        os.replace(tmp, plan["mp4"])
    except OSError as e:  # Windows: the old file is open in a player/explorer preview
        tmp.unlink(missing_ok=True)
        reason = f"cannot replace {plan['mp4'].name} (open in another program?): {e}"
        log.error("%s: failed: %s", sid, reason)
        return f"failed: {reason}", plan["warnings"]
    meta = {**plan["seg"], "render": render_block(plan, ctx, checks)}
    plan["json"].write_text(json.dumps(meta, indent=2), encoding="utf-8")
    for w in plan["warnings"]:
        log.info("%s: warning: %s", sid, w)
    log.info("%s: ok -> %s", sid, rel(plan["mp4"], ctx["root"]))
    return "ok", plan["warnings"]


def render_preview(plan, ctx):
    """One PNG at 1/3 of the duration with safe zones (red) and banner bbox (green)."""
    cc = ctx["cc"]
    plan["out_dir"].mkdir(parents=True, exist_ok=True)
    out = plan["out_dir"] / f"{VARIANT}_preview.png"
    run_ffmpeg(build_command(plan, ctx, out, preview_at=plan["duration"] / 3))
    img = Image.open(out).convert("RGBA")
    over = Image.new("RGBA", img.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(over)
    for _, _, r in layout.ui_zones(cc["safe_zones"], cc["width"], cc["height"]):
        d.rectangle([r[0], r[1], r[2] - 1, r[3] - 1], fill=(255, 0, 0, 55))
    b = plan["banner_geo"]["bbox"]
    d.rectangle([b[0], b[1], b[2] - 1, b[3] - 1], outline=(0, 255, 0, 255), width=4)
    Image.alpha_composite(img, over).convert("RGB").save(out)
    return out


# ------------------------------------------------------------------- main

def build_context(config_path):
    cfg, root = load_config(config_path)
    cc = cfg["compose"]
    out_root = root / cc["output_dir"]
    cache_dir = root / cfg.get("output_dir", "output") / ".cache"
    banner = analyse_banner(resolve_banner(cc, root), cc, cache_dir)
    backgrounds = list_backgrounds(cc, root)
    bg_info = {}
    for f in backgrounds:
        if layout.media_kind(f) == "video":
            p = probe(f)
            bg_info[f] = {"duration": p["duration"], "width": p["width"],
                          "height": p["height"]}
        else:
            bg_info[f] = {"duration": None}
    manifest = root / cfg.get("output_dir", "output") / "manifest.json"
    if not manifest.exists():
        raise ComposeError(f"{manifest} not found: run analyze.py first")
    segments = json.loads(manifest.read_text(encoding="utf-8")).get("videos", [])
    if not segments:
        raise ComposeError(f"{manifest} lists no videos: put short videos in "
                           f"{cfg.get('input_dir', 'input')}/ and run analyze.py")
    return {"cfg": cfg, "cc": cc, "root": root, "out_root": out_root,
            "cache_dir": cache_dir, "banner": banner, "backgrounds": backgrounds,
            "bg_info": bg_info, "segments": segments,
            "config_path": Path(config_path).resolve()}


def write_render_manifest(ctx, results):
    """Merge this run's banner statuses into render_manifest.json (keeps midroll)."""
    path = ctx["out_root"] / "render_manifest.json"
    entries = {}
    if path.exists():
        try:
            entries = {e["id"]: e for e in
                       json.loads(path.read_text(encoding="utf-8")).get("videos", [])}
        except (json.JSONDecodeError, KeyError):
            entries = {}
    for seg, status, warnings in results:
        e = entries.get(seg["id"], {"id": seg["id"], "variants": {}})
        e["duration"] = seg["duration"]
        e.setdefault("variants", {})
        e["variants"][VARIANT] = status
        e["variants"].setdefault("midroll", "pending")
        e.setdefault("warnings", {})[VARIANT] = list(warnings)
        entries[seg["id"]] = e
    order = {s["id"]: n for n, s in enumerate(ctx["segments"])}
    segs = sorted(entries.values(), key=lambda e: (order.get(e["id"], 1e9), e["id"]))
    statuses = [e["variants"].get(VARIANT, "") for e in segs]
    warn_lists = [w for e in segs for w in e.get("warnings", {}).get(VARIANT, [])]
    summary = {
        "videos": len(segs),
        VARIANT: {"rendered": sum(s == "ok" for s in statuses),
                  "skipped": sum(s.startswith("skipped") for s in statuses),
                  "failed": sum(s.startswith("failed") for s in statuses),
                  "videos_with_warnings": sum(bool(e.get("warnings", {}).get(VARIANT))
                                                for e in segs),
                  "warnings": len(warn_lists)},
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"summary": summary, "videos": segs}, indent=2),
                    encoding="utf-8")
    return summary


def print_table(plans, ctx):
    rows = [("id", "dur", "background", "area", "safe", "cycle", "circle_ui", "status")]
    for p in plans:
        c = p["checks"]
        rows.append((p["seg"]["id"], f"{p['duration']:.1f}", p["bg"].name,
                     f"{p['ratio']:.3f}", "ok" if c["banner_in_safe_zone"] else "NO",
                     "ok" if c["banner_full_cycle_ok"] else "NO",
                     ",".join(c["circle_overlaps_ui"]) or "-",
                     "render" if not p["errors"] else "skip: " + "; ".join(p["errors"])))
    widths = [max(len(str(r[i])) for r in rows) for i in range(len(rows[0]) - 1)]
    for r in rows:
        print("  ".join(str(v).ljust(w) for v, w in zip(r, widths)) + "  " + r[-1])
    b = ctx["banner"]
    print(f"\nbanner: {rel(b['path'], ctx['root'])} {b['width']}x{b['height']} "
          f"{b['duration']:.2f}s alpha={b['alpha']} visible_bbox(src)={b['visible_bbox']}")
    if plans:
        print(f"banner bbox (out): {plans[0]['banner_geo']['bbox']}  "
              f"circle: {plans[0]['circle_geo']['center']} d={plans[0]['circle_geo']['diameter']}")


def run(config_path, ids=None, preview=False, dry_run=False, jobs=1, overwrite=False):
    ctx = build_context(config_path)
    cc = ctx["cc"]
    known = {s["id"] for s in ctx["segments"]}
    for sid in ids or []:
        if sid not in known:
            log.warning("%s: not in manifest (run analyze.py?)", sid)
    plans = [plan_segment(s, ctx) for s in layout.select_segments(ctx["segments"], ids)]

    if dry_run:
        print_table(plans, ctx)
        return {"plans": plans}
    if preview:
        outs = []
        for p in plans:
            out = render_preview(p, ctx)
            status = "ok" if not p["errors"] else "WOULD SKIP: " + "; ".join(p["errors"])
            log.info("%s: preview %s (%s)", p["seg"]["id"], rel(out, ctx["root"]), status)
            outs.append(out)
        return {"previews": outs, "plans": plans}

    if plans:  # build the cached mask/ring PNGs once, before parallel jobs start
        add_circle(Graph(), plans[0]["seg_path"], plans[0]["seg"], 30, 1, cc, ctx["cache_dir"])
    with ThreadPoolExecutor(max_workers=max(1, jobs)) as pool:
        done = list(pool.map(lambda p: render_one(p, ctx, overwrite), plans))
    results = [(p["seg"], st, w) for p, (st, w) in zip(plans, done)]
    summary = write_render_manifest(ctx, results)
    log.info("summary: %s", json.dumps(summary))
    return {"results": results, "summary": summary}


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("ids", nargs="*", help="video ids = input file names without extension (default: all)")
    p.add_argument("--config", type=Path, default=Path(__file__).with_name("config.yaml"))
    p.add_argument("--preview", action="store_true",
                   help="render one PNG per video with safe zones drawn")
    p.add_argument("--dry-run", action="store_true", help="geometry checks only")
    p.add_argument("--jobs", type=int, default=1, help="parallel renders")
    p.add_argument("--overwrite", action="store_true", help="re-render up-to-date outputs")
    a = p.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)-7s %(message)s")
    try:
        res = run(a.config, a.ids, a.preview, a.dry_run, a.jobs, a.overwrite)
    except ComposeError as e:
        log.error("%s", e)
        return 2
    if "summary" in res and res["summary"][VARIANT]["failed"]:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
