"""Step 1 (analyze.py): probing, silence detection, manifest, incremental re-runs."""
import json
import os
import time

import yaml

import analyze
from conftest import BASE_CFG, ff


def test_parse_silences_merges_and_clips():
    err = ("silence_start: -0.01\nsilence_end: 1.2\n"
           "silence_start: 1.22\nsilence_end: 2.0\n"   # touching -> merged
           "silence_start: 7.5\n")                      # runs to the end
    assert analyze.parse_silences(err, 9.0) == [[0.0, 2.0], [7.5, 9.0]]
    assert analyze.parse_silences("", 5.0) == []


def make_project(tmp_path):
    inp = tmp_path / "input"
    inp.mkdir()
    # 8 s tone with a silent gap 3-5 s
    ff("-f", "lavfi", "-i", "testsrc2=s=320x240:r=25:d=8",
       "-f", "lavfi", "-i", "sine=f=440:r=48000:d=8,volume='if(between(t,3,5),0,1)':eval=frame",
       "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
       "-shortest", inp / "clip_a.mp4")
    ff("-f", "lavfi", "-i", "testsrc2=s=320x240:r=25:d=4", "-c:v", "libx264",
       "-preset", "ultrafast", "-pix_fmt", "yuv420p", inp / "clip_b.mp4")
    (inp / "broken.mp4").write_bytes(b"not a video")
    (inp / "notes.txt").write_text("ignored")
    cfg = tmp_path / "config.yaml"
    cfg.write_text(yaml.safe_dump(BASE_CFG), encoding="utf-8")
    return cfg


def test_metadata_and_manifest(tmp_path):
    cfg = make_project(tmp_path)
    m = analyze.run(cfg)
    assert m["summary"] == {"videos": 2, "failed": 1, "total_duration": m["summary"]["total_duration"]}
    assert m["failed"] == ["input/broken.mp4"]
    a, b = m["videos"]
    assert a["id"] == "clip_a" and a["file"] == "input/clip_a.mp4"
    assert (a["width"], a["height"], a["fps"], a["has_audio"]) == (320, 240, 25, True)
    assert abs(a["duration"] - 8) < 0.1
    assert len(a["silences"]) == 1
    s, e = a["silences"][0]
    assert abs(s - 3) < 0.15 and abs(e - 5) < 0.15
    assert b["has_audio"] is False and b["silences"] == []
    on_disk = json.loads((tmp_path / "output/metadata/clip_a.json").read_text("utf-8"))
    assert on_disk == a
    assert json.loads((tmp_path / "output/manifest.json").read_text("utf-8")) == m


def test_rerun_reuses_metadata_and_drops_removed_inputs(tmp_path, caplog):
    cfg = make_project(tmp_path)
    analyze.run(cfg)
    meta = tmp_path / "output/metadata/clip_a.json"
    before = meta.stat().st_mtime
    time.sleep(0.05)
    caplog.set_level("INFO")
    m = analyze.run(cfg)
    assert meta.stat().st_mtime == before and "clip_a.mp4: up to date" in caplog.text
    # a named video is re-analysed, the manifest still lists every video
    m = analyze.run(cfg, [tmp_path / "input/clip_a.mp4"])
    assert meta.stat().st_mtime > before and len(m["videos"]) == 2
    os.remove(tmp_path / "input/clip_b.mp4")
    m = analyze.run(cfg)
    assert [v["id"] for v in m["videos"]] == ["clip_a"]
    assert not (tmp_path / "output/metadata/clip_b.json").exists()
