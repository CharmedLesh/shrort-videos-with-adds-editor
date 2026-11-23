"""Shared fixtures: every test asset is generated here with ffmpeg / numpy (no third-party content)."""
import json
import re
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest
import yaml
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import analyze  # noqa: E402

FPS = 30
# Test banner: 400x300 canvas, a 300x210 red box moving right 10 px/s for 3 s.
BANNER_CANVAS = (400, 300)
BANNER_BOX = (300, 210)
BANNER_DUR = 3.0
BG_IMAGE_RGB = (40, 160, 90)


def ff(*args):
    subprocess.run(["ffmpeg", "-hide_banner", "-v", "error", "-y", *map(str, args)],
                   check=True, capture_output=True)


def banner_frames(green=False):
    w, h = BANNER_CANVAS
    bw, bh = BANNER_BOX
    frames = []
    for n in range(int(BANNER_DUR * FPS)):
        x = int(round(20 + 10 * n / FPS))
        f = np.zeros((h, w, 4), np.uint8)
        if green:
            f[..., 1], f[..., 3] = 255, 255
        f[45:45 + bh, x:x + bw] = (230, 20, 20, 255)
        frames.append(f if not green else f[..., :3])
    return np.stack(frames)


def write_banner(path, green=False):
    frames = banner_frames(green)
    w, h = BANNER_CANVAS
    pix = "rgb24" if green else "rgba"
    venc = (["-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "12"] if green else
            ["-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le"])
    cmd = ["ffmpeg", "-hide_banner", "-v", "error", "-y",
           "-f", "rawvideo", "-pix_fmt", pix, "-s", f"{w}x{h}", "-r", str(FPS), "-i", "-",
           "-f", "lavfi", "-i", f"sine=f=1000:r=48000:d={BANNER_DUR}",  # extra non-video stream
           "-map", "0:v", "-map", "1:a", *venc, "-c:a", "pcm_s16le", str(path)]
    subprocess.run(cmd, input=frames.tobytes(), check=True, capture_output=True)


# 300x600 solid blue picture with black bars burned into a 1280x720 frame
BARRED_RGB = (48, 128, 240)
BARRED_SRC = (f"color=c=0x3080F0:s=300x600:r={FPS}:d={{d}},"
              "pad=1280:720:490:60:black")


def write_segment(path, duration, audio=True, barred=False):
    src = (BARRED_SRC.format(d=duration) if barred
           else f"testsrc2=s=1280x720:r={FPS}:d={duration}")
    args = ["-f", "lavfi", "-i", src]
    if audio:
        args += ["-f", "lavfi", "-i", f"sine=f=440:r=48000:d={duration}"]
    args += ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]
    args += ["-c:a", "aac", "-b:a", "128k"] if audio else ["-an"]
    ff(*args, path)


SEGMENTS = [("t_001", 10, True), ("t_002", 13, True), ("t_003", 25, True),
            ("t_004", 15, False), ("t_005", 13, True)]  # t_005: burned-in black bars


BASE_CFG = {"input_dir": "input", "output_dir": "output", "extensions": [".mp4"],
            "analysis": {"silence_noise_db": -30, "silence_min_duration": 0.3}}


def compose_cfg(out_dir, bg_dir, banner_path, **over):
    c = {
        "output_dir": out_dir, "width": 1080, "height": 1920,
        "max_fps": 30,
        "encode": {"crf": 20, "preset": "veryfast", "audio_bitrate": "128k",
                   "audio_rate": 48000},
        "background": {"dir": bg_dir, "darken": 0.15, "blur": 0, "random_offset": False,
                       "motion": "none"},
        "circle": {"diameter": 900, "center": [540, 1200], "focus_y": 0.5,
                   "border_px": 0, "border_color": "0xFFFFFF"},
        # canvas 400x300 -> 960x720 at (60, 110); visible box union -> [108, 218, 900, 722]
        "banner": {"path": banner_path, "width": 960, "center": [540, 470], "chroma_key": None,
                   "alpha_threshold": 10, "sample_fps": 10},
        "rules": {"min_banner_area_ratio": 0.1667, "duration_tolerance": 0.05},
        "safe_zones": {"platforms": ["tiktok", "instagram"], "right_from_y": 700,
                       "tiktok": {"top": 130, "bottom": 420, "right": 140},
                       "instagram": {"top": 200, "bottom": 440, "right": 130}},
    }
    for k, v in over.items():
        if isinstance(v, dict):
            c[k].update(v)
        else:
            c[k] = v
    return c


@pytest.fixture(scope="session")
def project(tmp_path_factory):
    root = tmp_path_factory.mktemp("project")
    a = root / "assets"
    for d in ("banner", "banner_green", "bg_video", "bg_wide", "bg_image", "bg_multi"):
        (a / d).mkdir(parents=True)
    write_banner(a / "banner" / "alpha.mov")
    write_banner(a / "banner_green" / "green.mov", green=True)
    loud = "sine=f=1000:r=48000:d=2,volume=6"
    ff("-f", "lavfi", "-i", f"color=c=0x2060A0:s=1080x1920:r={FPS}:d=2,hue=H=t*1.5",
       "-f", "lavfi", "-i", loud, "-c:v", "libx264", "-preset", "ultrafast",
       "-pix_fmt", "yuv420p", "-c:a", "aac", a / "bg_video" / "loop.mp4")
    ff("-f", "lavfi", "-i", f"color=c=0xA06020:s=1280x720:r={FPS}:d=2,hue=H=t",
       "-f", "lavfi", "-i", loud, "-c:v", "libx264", "-preset", "ultrafast",
       "-pix_fmt", "yuv420p", "-c:a", "aac", a / "bg_wide" / "wide.mp4")
    Image.new("RGB", (800, 600), BG_IMAGE_RGB).save(a / "bg_image" / "solid.png")
    for n in range(3):
        Image.new("RGB", (64, 64), (n * 80, 0, 0)).save(a / "bg_multi" / f"b{n}.png")

    inp = root / "input"
    inp.mkdir()
    for sid, dur, audio in SEGMENTS:
        write_segment(inp / f"{sid}.mp4", dur, audio, barred=(sid == "t_005"))

    def config(name, **compose):
        p = root / f"{name}.yaml"
        p.write_text(yaml.safe_dump({**BASE_CFG, "compose": compose}), encoding="utf-8")
        return p

    cfgs = {
        "video": config("video", **compose_cfg("output/final_video", "assets/bg_video",
                                               "assets/banner/alpha.mov")),
        "image": config("image", **compose_cfg("output/final_image", "assets/bg_image",
                                               "assets/banner",
                                               background={"darken": 0})),
        "wide": config("wide", **compose_cfg("output/final_wide", "assets/bg_wide",
                                             "assets/banner/alpha.mov")),
        "green": config("green", **compose_cfg(
            "output/final_green", "assets/bg_image", "assets/banner_green/green.mov",
            banner={"chroma_key": {"color": "0x00FF00", "similarity": 0.25,
                                   "blend": 0.05}})),
        "green_nokey": config("green_nokey", **compose_cfg(
            "output/final_nokey", "assets/bg_image", "assets/banner_green/green.mov")),
    }
    analyze.run(cfgs["video"])  # step 1 writes output/manifest.json for every config
    return {"root": root, "cfg": cfgs}


# ---------------------------------------------------------------- helpers

def ffprobe_streams(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                          "stream=codec_type,codec_name,profile,width,height,pix_fmt:"
                          "format=duration", "-of", "json", str(path)],
                         capture_output=True, text=True, check=True).stdout
    return json.loads(out)


def volume(path):
    """(mean_volume, max_volume) in dB via volumedetect."""
    err = subprocess.run(["ffmpeg", "-hide_banner", "-i", str(path), "-map", "0:a:0",
                          "-af", "volumedetect", "-f", "null", "-"],
                         capture_output=True, text=True, errors="replace").stderr

    def val(name):
        m = re.search(name + r": (-?[\d.]+|-inf) dB", err)
        assert m, err[-500:]
        return float("-inf") if m.group(1) == "-inf" else float(m.group(1))
    return val("mean_volume"), val("max_volume")


def frame_at(path, t):
    out = subprocess.run(["ffmpeg", "-v", "error", "-ss", str(t), "-i", str(path),
                          "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                         capture_output=True, check=True).stdout
    return np.frombuffer(out, np.uint8).reshape(1920, 1080, 3).astype(np.int16)
