"""Pipeline step 1: write metadata for every short video in input_dir.

For each video: probe it (duration, fps, resolution, audio) and detect silences.
Output: output/metadata/<id>.json per video (id = file name without extension) and
output/manifest.json listing every analysed video, which step 2 (compose_banner.py)
and step 3 (midroll) read.

Up-to-date metadata (newer than the video and config.yaml) is reused, so re-runs
only analyse new or changed videos. The manifest always covers all videos in
input_dir, even when only some are named on the command line.

Usage:
  python analyze.py                    # every video in input_dir
  python analyze.py input/clip.mp4     # (re)analyse just this one
  python analyze.py --overwrite        # re-analyse everything
"""
import argparse
import json
import logging
import re
import subprocess
import sys
from pathlib import Path

import yaml

log = logging.getLogger("analyze")


def probe(path):
    """dict(duration, fps, width, height, has_audio) or None if unreadable."""
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries",
             "stream=codec_type,width,height,avg_frame_rate,r_frame_rate:format=duration",
             "-of", "json", str(path)],
            capture_output=True, text=True, check=True).stdout
        info = json.loads(out)
        streams = info.get("streams", [])
        video = next(s for s in streams if s.get("codec_type") == "video")
        rate = video.get("avg_frame_rate")
        if not rate or rate == "0/0":
            rate = video["r_frame_rate"]
        num, den = rate.split("/")
        fps = float(num) / float(den)
        duration = float(info["format"]["duration"])
        if duration <= 0 or fps <= 0:
            return None
        return {"duration": round(duration, 3),
                "fps": int(round(fps)) if abs(fps - round(fps)) < 1e-3 else round(fps, 3),
                "width": int(video["width"]), "height": int(video["height"]),
                "has_audio": any(s.get("codec_type") == "audio" for s in streams)}
    except (subprocess.CalledProcessError, StopIteration, KeyError, ValueError,
            ZeroDivisionError, json.JSONDecodeError):
        return None


def parse_silences(stderr, duration, join_gap=0.05):
    """silencedetect output -> [[start, end], ...] in seconds, merged and clipped."""
    found, start = [], None
    for kind, val in re.findall(r"silence_(start|end): (-?[\d.]+)", stderr or ""):
        if kind == "start":
            start = max(0.0, float(val))
        elif start is not None:
            found.append([start, min(float(val), duration)])
            start = None
    if start is not None:  # silence runs until the end
        found.append([start, duration])
    merged = []
    for s, e in sorted(found):
        if merged and s - merged[-1][1] <= join_gap:
            merged[-1][1] = max(merged[-1][1], e)
        elif e > s:
            merged.append([s, e])
    return [[round(s, 3), round(e, 3)] for s, e in merged]


def detect_silences(path, duration, cfg):
    cmd = ["ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-map", "0:a:0",
           "-af", f"silencedetect=n={cfg['silence_noise_db']}dB:d={cfg['silence_min_duration']}",
           "-f", "null", "-"]
    err = subprocess.run(cmd, capture_output=True, text=True, errors="replace").stderr
    return parse_silences(err, duration)


def rel(path, root):
    try:
        return Path(path).resolve().relative_to(root).as_posix()
    except ValueError:
        return Path(path).resolve().as_posix()


def analyse(src, root, cfg):
    info = probe(src)
    if info is None:
        return None
    silences = detect_silences(src, info["duration"], cfg["analysis"]) if info["has_audio"] else []
    return {"id": src.stem, "file": rel(src, root), **info, "silences": silences}


def is_up_to_date(meta_path, src, config_path):
    if not meta_path.exists():
        return False
    newest = max(src.stat().st_mtime, config_path.stat().st_mtime)
    return meta_path.stat().st_mtime > newest


def run(config_path, videos=None, overwrite=False):
    config_path = Path(config_path).resolve()
    cfg = yaml.safe_load(config_path.read_text(encoding="utf-8"))
    root = config_path.parent
    in_dir, out_dir = root / cfg["input_dir"], root / cfg["output_dir"]
    meta_dir = out_dir / "metadata"
    meta_dir.mkdir(parents=True, exist_ok=True)
    exts = {e.lower() for e in cfg["extensions"]}

    inputs = sorted(f for f in in_dir.iterdir() if f.is_file() and f.suffix.lower() in exts) \
        if in_dir.exists() else []
    stems = {}
    for f in inputs:
        if f.stem in stems:
            raise SystemExit(f"two inputs share the id {f.stem!r}: {stems[f.stem].name}, "
                             f"{f.name}; rename one")
        stems[f.stem] = f
    wanted = {Path(v).resolve() for v in videos or []}
    for v in wanted:
        if v not in {f.resolve() for f in inputs}:
            log.warning("%s is not a video in %s, ignored", v, rel(in_dir, root))

    entries, failed = [], []
    for src in inputs:
        meta_path = meta_dir / f"{src.stem}.json"
        named = src.resolve() in wanted
        fresh = not overwrite and not named and is_up_to_date(meta_path, src, config_path)
        if fresh or (wanted and not named and meta_path.exists()):
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            log.info("%s: up to date", src.name)
        else:
            meta = analyse(src, root, cfg)
            if meta is None:
                log.warning("%s: cannot probe (broken or no video stream), skipping", src.name)
                meta_path.unlink(missing_ok=True)
                failed.append(rel(src, root))
                continue
            meta_path.write_text(json.dumps(meta, indent=2), encoding="utf-8")
            log.info("%s: %.1fs %dx%d @ %s fps, audio=%s, %d silences", src.name,
                     meta["duration"], meta["width"], meta["height"], meta["fps"],
                     meta["has_audio"], len(meta["silences"]))
        entries.append(meta)

    for stale in meta_dir.glob("*.json"):  # metadata of videos no longer in input_dir
        if stale.stem not in stems:
            stale.unlink()

    manifest = {
        "summary": {"videos": len(entries), "failed": len(failed),
                    "total_duration": round(sum(e["duration"] for e in entries), 3)},
        "failed": failed,
        "videos": entries,
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    log.info("summary: %s", json.dumps(manifest["summary"]))
    return manifest


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("videos", nargs="*", type=Path, help="re-analyse only these (default: new/changed)")
    p.add_argument("--config", type=Path, default=Path(__file__).with_name("config.yaml"))
    p.add_argument("--overwrite", action="store_true", help="re-analyse every video")
    a = p.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)-7s %(message)s")
    run(a.config, a.videos, a.overwrite)
    return 0


if __name__ == "__main__":
    sys.exit(main())
