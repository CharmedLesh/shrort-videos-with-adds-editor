"""Layout: geometry, safe zones and advertiser rule checks.

Pure functions only (no ffmpeg / file I/O), shared by compose_banner.py (step 2)
and the midroll step (3). Rectangles are [x0, y0, x1, y1] in output pixels,
half-open (x1/y1 exclusive), so touching edges do not count as intersecting.
"""
import math
import hashlib
import re

import numpy as np

VIDEO_EXTS = {".mp4", ".mov", ".mkv", ".webm", ".m4v"}
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp"}


# ------------------------------------------------------------ determinism

def _seed(*parts):
    """Stable integer from strings (Python's hash() is salted per process)."""
    digest = hashlib.sha256("|".join(map(str, parts)).encode("utf-8")).hexdigest()
    return int(digest[:16], 16)


def split_id(segment_id):
    """'clip_004' -> ('clip', 4). Ids without a numeric suffix -> (id, 0)."""
    m = re.match(r"^(.*)_(\d+)$", segment_id)
    return (m.group(1), int(m.group(2))) if m else (segment_id, 0)


def pick_background(segment_id, files):
    """Deterministic background for a video (same result for every variant/run).

    The id (minus a trailing _NNN) picks a seeded starting file, then the number walks
    through the sorted list, so consecutive clip_001, clip_002, ... never share a
    background when there are at least two files.
    """
    if not files:
        return None
    files = sorted(files, key=lambda f: str(f).lower())
    stem, number = split_id(segment_id)
    return files[(_seed("background", stem) + number) % len(files)]


def background_offset(segment_id, bg_duration, enabled):
    """Seeded start offset (s) into a looping background video; 0 when disabled."""
    if not enabled or not bg_duration or bg_duration <= 0:
        return 0.0
    frac = (_seed("offset", segment_id) % 10_000) / 10_000
    return round(frac * bg_duration, 3)


def media_kind(path):
    ext = str(path).lower()
    ext = ext[ext.rfind("."):] if "." in ext else ""
    if ext in VIDEO_EXTS:
        return "video"
    if ext in IMAGE_EXTS:
        return "image"
    return None


def output_fps(source_fps, max_fps):
    return min(float(source_fps), float(max_fps))


# -------------------------------------------------------------- rectangles

def rect_area(r):
    return max(0, r[2] - r[0]) * max(0, r[3] - r[1])


def intersects(a, b):
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


def clip_rect(r, width, height):
    return [max(0, r[0]), max(0, r[1]), min(width, r[2]), min(height, r[3])]


def circle_intersects_rect(center, radius, rect):
    """True if the open disc intersects the (half-open) rectangle."""
    cx, cy = center
    nx = min(max(cx, rect[0]), rect[2])
    ny = min(max(cy, rect[1]), rect[3])
    return (nx - cx) ** 2 + (ny - cy) ** 2 < radius ** 2 and rect_area(rect) > 0


# -------------------------------------------------------------- safe zones

def ui_zones(sz_cfg, width, height):
    """[(name, platform, rect)] for every enabled platform.

    top/bottom are full-width bands; right is the like/comment/share column from
    y = right_from_y down to the bottom band.
    """
    zones = []
    y_from = sz_cfg.get("right_from_y", 700)
    for platform in sz_cfg.get("platforms", []):
        z = sz_cfg[platform]
        if z.get("top"):
            zones.append(("top_bar", platform, [0, 0, width, z["top"]]))
        if z.get("bottom"):
            zones.append(("bottom_bar", platform, [0, height - z["bottom"], width, height]))
        if z.get("right"):
            zones.append(("right_buttons", platform,
                          [width - z["right"], y_from, width, height - z.get("bottom", 0)]))
    return zones


def rect_zone_hits(rect, zones):
    return sorted({name for name, _, z in zones if intersects(rect, z)})


def circle_zone_hits(center, diameter, zones):
    return sorted({name for name, _, z in zones
                   if circle_intersects_rect(center, diameter / 2, z)})


# ------------------------------------------------------------------ banner

def alpha_bbox(alpha, threshold):
    """[x0, y0, x1, y1] of pixels with alpha > threshold, or None if none."""
    mask = np.asarray(alpha) > threshold
    if not mask.any():
        return None
    ys = np.flatnonzero(mask.any(axis=1))
    xs = np.flatnonzero(mask.any(axis=0))
    return [int(xs[0]), int(ys[0]), int(xs[-1]) + 1, int(ys[-1]) + 1]


def union_bbox(boxes):
    boxes = [b for b in boxes if b]
    if not boxes:
        return None
    return [min(b[0] for b in boxes), min(b[1] for b in boxes),
            max(b[2] for b in boxes), max(b[3] for b in boxes)]


def even(v):
    """Nearest even int, halves rounded up (like the app's Math.round, so its live preview
    matches to the pixel; Python's round() would send 585 -> 584)."""
    return max(2, int(math.floor(v / 2.0 + 0.5)) * 2)


def banner_geometry(src_size, visible_bbox, width, center):
    """Place a banner scaled to `width` (aspect kept) with its centre at `center`.

    Returns dict(size=[w, h], pos=[x, y], bbox=[...]) where bbox is the visible
    (non-transparent) area in output coordinates.
    """
    sw, sh = src_size
    w = even(width)
    h = even(width * sh / sw)
    x = int(round(center[0] - w / 2))
    y = int(round(center[1] - h / 2))
    sx, sy = w / sw, h / sh
    vb = visible_bbox or [0, 0, sw, sh]
    bbox = [x + int(np.floor(vb[0] * sx)), y + int(np.floor(vb[1] * sy)),
            x + int(np.ceil(vb[2] * sx)), y + int(np.ceil(vb[3] * sy))]
    return {"size": [w, h], "pos": [x, y], "bbox": bbox}


def banner_center_for_top(src_size, visible_bbox, width, center_x, top):
    """Centre that puts the banner's *visible* top edge at `top` (output px) when it is
    scaled to `width`; for banner_geometry(). Inverse of its bbox[1]."""
    sw, sh = src_size
    h = even(width * sh / sw)
    vb = visible_bbox or [0, 0, sw, sh]
    y = int(top) - int(np.floor(vb[1] * (h / sh)))
    return [center_x, y + h / 2]


def parse_cropdetect(stderr):
    """Last `crop=w:h:x:y` reported by ffmpeg's cropdetect -> [x0, y0, x1, y1] or None.

    With cropdetect reset=0 the last report is the union over the whole clip.
    """
    found = re.findall(r"crop=(\d+):(\d+):(\d+):(\d+)", stderr or "")
    if not found:
        return None
    w, h, x, y = map(int, found[-1])
    return [x, y, x + w, y + h] if w > 0 and h > 0 else None


def content_rect(detected, src_w, src_h, min_area_ratio=0.02, inset=0):
    """Picture area without burned-in black bars, sanitised.

    Falls back to the full frame when nothing (or an implausibly small area) was
    detected. `inset` shaves a few px off each detected side to drop soft bar edges.
    """
    full = [0, 0, src_w, src_h]
    if not detected:
        return full
    r = clip_rect(detected, src_w, src_h)
    if rect_area(r) < min_area_ratio * src_w * src_h:
        return full
    x0, y0, x1, y1 = r
    if inset:  # only shave sides that are not already the frame edge
        x0 += inset if x0 > 0 else 0
        y0 += inset if y0 > 0 else 0
        x1 -= inset if x1 < src_w else 0
        y1 -= inset if y1 < src_h else 0
    return [x0, y0, x1, y1] if x1 - x0 >= 16 and y1 - y0 >= 16 else full


CIRCLE_FITS = ("cover", "contain", "contain_cut")


def even_floor(v):
    return max(2, int(v) // 2 * 2)


def circle_geometry(src_w, src_h, diameter, center, focus_y, content=None, fit="cover"):
    """How the video's picture goes into the circle + where the circle goes.

    `content` is the picture area without burned-in black bars (default: the whole frame).
    fit:
      cover        the largest square inside `content` (centred horizontally, vertical
                   position from focus_y) scaled to the diameter: fills the circle
                   (object-fit: cover). -> "crop" = [side, side, x, y]
      contain      the whole picture inside the circle (its diagonal = the diameter),
                   black around it. -> "inner" = scaled [w, h], centred
      contain_cut  the picture's longer side = the diameter: the circle clips its
                   corners, black gaps along the shorter side. -> "inner"
    """
    if fit not in CIRCLE_FITS:
        raise ValueError(f"unknown circle fit {fit!r}")
    x0, y0, x1, y1 = content or [0, 0, src_w, src_h]
    cw, ch = x1 - x0, y1 - y0
    side = min(cw, ch)
    crop_x = x0 + (cw - side) // 2
    crop_y = y0 + int(round((ch - side) * min(max(focus_y, 0.0), 1.0)))
    d = even(diameter)
    inner = None
    if fit != "cover":
        s = d / (cw ** 2 + ch ** 2) ** 0.5 if fit == "contain" else d / max(cw, ch)
        inner = [min(d, even_floor(cw * s)), min(d, even_floor(ch * s))]
    return {"crop": [side, side, crop_x, crop_y], "diameter": d, "fit": fit, "inner": inner,
            "pos": [int(round(center[0] - d / 2)), int(round(center[1] - d / 2))],
            "center": list(center), "content": [x0, y0, x1, y1]}


SQUARE_ASPECTS = {"1:1": (1, 1), "16:9": (16, 9), "3:4": (3, 4)}


def square_size(base, aspect, scale=100):
    """Box size for a preset aspect: the box fits in a `base` square (its longer side =
    base), times scale %. Even px."""
    aw, ah = SQUARE_ASPECTS[aspect]
    long_side = base * scale / 100
    if aw >= ah:
        return [even(long_side), even(long_side * ah / aw)]
    return [even(long_side * aw / ah), even(long_side)]


def box_crop(content, box_w, box_h, focus_y):
    """The largest area of the box's aspect inside `content` (object-fit: cover), centred
    horizontally, vertical position from focus_y. -> [w, h, x, y] (source px)."""
    x0, y0, x1, y1 = content
    cw, ch = x1 - x0, y1 - y0
    r = box_w / box_h
    if cw / ch > r:
        w, h = min(cw, even_floor(ch * r)), ch
    else:
        w, h = cw, min(ch, even_floor(cw / r))
    x = x0 + (cw - w) // 2
    y = y0 + int(round((ch - h) * min(max(focus_y, 0.0), 1.0)))
    return [w, h, x, y]


def max_radius(w, h):
    return min(w, h) // 2


def rounded_rect_mask(w, h, radius, supersample=4):
    """uint8 alpha mask (h x w): 255 inside a rectangle with rounded corners of `radius`
    px, anti-aliased corner edges. Only the corners are supersampled."""
    r = max(0, min(int(radius), max_radius(w, h)))
    out = np.full((h, w), 255, np.uint8)
    if r == 0:
        return out
    n = r * supersample
    yy, xx = np.ogrid[:n, :n]
    # top-left corner: the arc's centre is at (r, r) in px
    c = n - 0.5
    inside = ((c - xx) ** 2 + (c - yy) ** 2 <= n ** 2).astype(np.float32)
    corner = np.round(inside.reshape(r, supersample, r, supersample).mean(axis=(1, 3)) * 255).astype(np.uint8)
    out[:r, :r] = corner
    out[:r, w - r:] = corner[:, ::-1]
    out[h - r:, :r] = corner[::-1, :]
    out[h - r:, w - r:] = corner[::-1, ::-1]
    return out


def circle_mask(diameter, supersample=4):
    """uint8 alpha mask: 255 inside the circle, anti-aliased edge, 0 outside."""
    n = diameter * supersample
    c = (n - 1) / 2
    yy, xx = np.ogrid[:n, :n]
    inside = ((xx - c) ** 2 + (yy - c) ** 2 <= (n / 2) ** 2).astype(np.float32)
    small = inside.reshape(diameter, supersample, diameter, supersample).mean(axis=(1, 3))
    return np.round(small * 255).astype(np.uint8)


def ring_rgba(diameter, border_px, color_hex):
    """RGBA ring of width border_px just outside a circle of `diameter`.

    The array is (diameter + 2*border_px) square and is centred on the circle.
    """
    outer = circle_mask(diameter + 2 * border_px).astype(np.int16)
    inner = np.zeros_like(outer)
    inner[border_px:border_px + diameter, border_px:border_px + diameter] = circle_mask(diameter)
    alpha = np.clip(outer - inner, 0, 255).astype(np.uint8)
    rgb = int(str(color_hex).replace("0x", "").replace("#", ""), 16)
    out = np.zeros(alpha.shape + (4,), np.uint8)
    out[..., 0], out[..., 1], out[..., 2] = (rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255
    out[..., 3] = alpha
    return out


# ------------------------------------------------------------------- rules

def full_cycle_ok(segment_duration, banner_duration):
    return segment_duration + 1e-6 >= banner_duration


def geometry_checks(banner_bbox, circle, banner_duration, segment_duration, cfg):
    """Pre-render checks. Returns (checks, errors, warnings)."""
    W, H = cfg["width"], cfg["height"]
    zones = ui_zones(cfg["safe_zones"], W, H)
    visible = clip_rect(banner_bbox, W, H)
    ratio = rect_area(visible) / float(W * H)
    hits = rect_zone_hits(banner_bbox, zones)
    out_of_frame = visible != list(banner_bbox)
    checks = {
        "banner_area_ok": ratio >= cfg["rules"]["min_banner_area_ratio"],
        "banner_in_safe_zone": not hits and not out_of_frame,
        "banner_full_cycle_ok": full_cycle_ok(segment_duration, banner_duration),
        # no circle (full-frame format): nothing to check
        "circle_overlaps_ui": circle_zone_hits(circle["center"], circle["diameter"], zones) if circle else [],
    }
    errors, warnings = [], []
    if not checks["banner_area_ok"]:
        errors.append(f"banner_area {ratio:.3f} < {cfg['rules']['min_banner_area_ratio']}")
    if hits:  # allowed, but the platform UI will cover part of the banner
        warnings.append("banner intersects UI zone(s): " + ", ".join(hits))
    if out_of_frame:
        errors.append("banner bbox extends outside the frame")
    if not checks["banner_full_cycle_ok"]:  # allowed, but worth knowing
        warnings.append(f"video {segment_duration:.2f}s shorter than banner "
                        f"{banner_duration:.2f}s (banner never plays fully)")
    if checks["circle_overlaps_ui"]:
        warnings.append("circle overlaps UI: " + ", ".join(checks["circle_overlaps_ui"]))
    return checks, round(ratio, 4), errors, warnings


def output_checks(info, width, height, duration, tolerance):
    """Post-render checks on ffprobe info dict(width, height, duration)."""
    return {
        "resolution_ok": bool(info) and info.get("width") == width
        and info.get("height") == height,
        "duration_ok": bool(info) and abs(info.get("duration", -1e9) - duration) <= tolerance,
    }


def select_segments(segments, ids):
    """The segments to render (all, or only `ids`), in manifest order."""
    wanted = set(ids or [])
    return [seg for seg in segments if not wanted or seg["id"] in wanted]


# ------------------------------------------------------------ midroll placement

def midroll_window(duration, cfg):
    """Preferred insertion range [a, b] (s): [window] for long videos, else [0, end].

    Never inside the last `tail_guard` seconds. cfg = compose.midroll.
    """
    end = max(0.0, duration - float(cfg.get("tail_guard", 3)))
    if duration < float(cfg.get("long_from", 20)):
        return [0.0, round(end, 3)]
    a, b = cfg.get("window", [9, 21])
    return [float(min(a, end)), round(min(float(b), end), 3)]


def midroll_candidates(duration, silences, cfg):
    """Recommended insertion points: the middle of each silence, outside the tail
    guard and after `min_at`. Returns [{"at", "silence": [s, e], "in_window"}]."""
    lo = float(cfg.get("min_at", 1))
    hi = duration - float(cfg.get("tail_guard", 3))
    wa, wb = midroll_window(duration, cfg)
    out = []
    for s, e in silences or []:
        at = round((s + e) / 2, 1)
        if lo <= at <= hi:
            out.append({"at": at, "silence": [s, e], "in_window": wa <= at <= wb})
    return out


def midroll_point(duration, silences, cfg):
    """Default insertion point: the longest in-window silence, else the window middle."""
    inside = [c for c in midroll_candidates(duration, silences, cfg) if c["in_window"]]
    if inside:
        best = max(inside, key=lambda c: (c["silence"][1] - c["silence"][0], -c["at"]))
        return best["at"]
    wa, wb = midroll_window(duration, cfg)
    lo = float(cfg.get("min_at", 1))
    return round(max(lo, min((wa + wb) / 2, max(lo, duration - 0.5))), 1)
