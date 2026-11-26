# Short videos pipeline

Turns short videos into vertical shorts (TikTok / Instagram Reels) with an embedded ad creative.

**Download (Windows):** get `Shorts-Pipeline-Setup-<version>.exe` from the [latest release](https://github.com/CharmedLesh/shrort-videos-with-adds-editor/releases/latest) and run it. It needs nothing else installed. The installer isn't code-signed, so if Windows shows "Windows protected your PC", click **More info → Run anyway**. How releases are built: [desktop/README.md](desktop/README.md#releasing-github-releases).

1. **`analyze.py`** writes metadata for every video in `input/`: duration, resolution, fps, audio, and where the **silences** are.
2. **`compose_banner.py`** renders the **banner version**: background + the video in a circle + the animated banner, 1080×1920 (see [Step 2](#step-2-banner-version)).
3. Midroll version: next step, not built yet. It will read the same metadata (silences are where a midroll can go).

`input/` holds **finished short videos only**, one clip per file. Nothing is cut. There is no minimum length. A video shorter than the banner gets a warning, because the banner never plays fully, but it is still rendered.

## Create video (hand-picked assets)

`create_video.py` makes one video from an explicitly chosen input + assets. The desktop app's **Create video** tab drives it.

Every video has a **format**, which sets how the input is shown (`create_video.FORMATS`):
- **circle**: the input in a circle over a background, which is required;
- **square**: the input fills a box (cover) over a background, which is required. The box is 1:1, 16:9 or 3:4 (fitting in a `compose.square.size` square, times a size %) or a custom width × height in px. It is horizontally centred, `bottom` px above the frame's bottom edge, with optionally rounded corners (`radius` px) (`compose.square`);
- **full**: the input fills the frame (`compose.full_frame.fit`: contain or cover), with no background.

Modes:

- **banner**: the input (in its format) + banner. This is the same ffmpeg graph and the same advertiser rules as step 2.
- **midroll**: the input (in its format). A midroll ad is inserted at `midroll_at`: the video pauses, the midroll plays full screen with its own audio, then the video continues.
  - Recommended points are the middle of each silence. Use those inside the `compose.midroll` window: `[9, 21]` s for videos of at least 20 s, otherwise `[0, duration - 3]`. Never use the last `tail_guard` seconds.
  - The default point is the longest silence in the window (`layout.midroll_point`).

```
python create_video.py plan < spec.json            # geometry, checks, midroll recommendations (JSON)
python create_video.py render --spec spec.json     # -> create.output_dir (output/videos/)
```

Output videos are **clean**: they carry no metadata tags (no comment or encoder tags) and no encoder signatures inside the streams (the x264 settings SEI, the AAC encoder's `Lavc…` data). Only the format's own structural fields remain: brand, track language `und`, generic handler names.

What each video was made from (the "recipe": mode, format, input/asset names, content fingerprints, layouts, `midroll_at`, date) is kept next to the videos in `output/videos/.recipes.json`. It is keyed by a content fingerprint of the video (size + first/last MiB), so renaming a video keeps its recipe. The app uses it for "already exists" and for "Made from" in the Output tab. A video copied out of the folder carries nothing.

`python create_video.py clean` cleans older outputs that still carry metadata. It moves their recipe into the index, copies the video stream as is and re-encodes the audio at the same bitrate (the AAC signature sits inside the audio frames). The file dates are kept.

## Repository contents

```
.
├── analyze.py             # step 1: probe + silence detection -> metadata
├── compose_banner.py      # step 2: render the banner version (ffmpeg)
├── create_video.py        # Create video tab: banner / midroll from hand-picked assets
├── layout.py              # geometry, safe zones, advertiser rule checks (pure functions)
├── config.yaml            # all thresholds and settings
├── assets/
│   ├── banner/            # banner .mov with alpha (the newest .mov is used)
│   └── backgrounds/       # looping background videos (.mp4) or images
├── input/                 # short videos (.mp4 .mov .mkv .webm)
├── output/
│   ├── manifest.json      # step 1: every analysed video
│   ├── metadata/<id>.json # step 1: one per video
│   ├── final/<id>/        # step 2: banner.mp4 + banner.json (midroll.* in step 3)
│   └── .cache/            # circle mask, banner bbox and black-bar measurements
└── tests/                 # pytest (generates its own test media)
```

## Requirements

- **ffmpeg** and **ffprobe** on `PATH`
- **Python 3.9+** with `numpy`, `pyyaml`, `Pillow`, `pytest` (tests)

```
pip install numpy pyyaml pillow pytest
```

## Quick start

```
python analyze.py
python compose_banner.py --dry-run
python compose_banner.py --jobs 2
```

## Step 1: metadata

```
python analyze.py                    # every video in input/
python analyze.py input/clip.mp4     # re-analyse just this one
python analyze.py --overwrite        # re-analyse everything
```

- The **id** of a video is its file name without extension (`input/clip_07.mp4` → `clip_07`). Two files with the same id (e.g. `a.mp4` and `a.mov`) stop the run.
- **Incremental.** Metadata newer than the video and `config.yaml` is reused. The manifest always lists **every** video in `input/`, even if you name only some, and metadata of videos removed from `input/` is deleted.
- Unreadable files are skipped with a warning and listed under `failed`.
- Silences come from ffmpeg `silencedetect`: quieter than `analysis.silence_noise_db` (−30 dB) for at least `analysis.silence_min_duration` (0.3 s). Touching silences are merged. A video without audio has `silences: []`.

`output/metadata/<id>.json`:

```json
{
  "id": "clip_07",
  "file": "input/clip_07.mp4",
  "duration": 24.52,
  "fps": 30,
  "width": 1280,
  "height": 720,
  "has_audio": true,
  "silences": [[3.12, 3.71], [17.4, 18.05]]
}
```

`output/manifest.json`: `{"summary": {"videos", "failed", "total_duration"}, "failed": [...], "videos": [<metadata>, ...]}`.

## Step 2: banner version

`compose_banner.py` turns every video into a 1080×1920 video:

```
┌──────────────────────┐
│   (platform top UI)  │
│     ┌──────────┐     │  banner: animated .mov with alpha, looped, always fully visible
│     └──────────┘     │
│     ╭──────────╮     │
│    │   VIDEO    │    │  video cropped to a circle (video-note style)
│     ╰──────────╯     │
│ (caption / username) │
└──────────────────────┘  looping decorative background, muted, scaled to cover
```

### Usage

```
python compose_banner.py --dry-run               # geometry/rule checks table, renders nothing
python compose_banner.py --preview clip_07     # one PNG at 1/3 of the duration
python compose_banner.py --jobs 2                # render everything
python compose_banner.py clip_07 --overwrite     # re-render specific videos
```

- **`--preview`** writes `output/final/<id>/banner_preview.png` with the UI safe zones as semi-transparent red rectangles and the banner bbox as a green outline. Use it to tune `compose.banner` / `compose.circle`.
- **Idempotent.** A video is skipped while its `banner.mp4` is newer than the video, the banner, the background and `config.yaml`. Use `--overwrite` to force a re-render.
- **Exit codes.** `0` = ok; `1` = some renders failed; `2` = configuration or input problem, such as a missing or empty manifest (run `analyze.py`), or a banner with no alpha and no chroma key.

### Inputs

- **`assets/banner/`**: the newest `.mov` is used, or set `compose.banner.path` to a file.
  - Only its video stream (`[N:v:0]`) is read. Other streams, such as data, audio or broken chapter references, are ignored.
  - Alpha is detected from the pixel format. A banner without alpha needs `compose.banner.chroma_key`; otherwise the run stops with a clear error.
- **`assets/backgrounds/`**: `.mp4/.mov/.mkv/.webm` (main case) or `.png/.jpg/.jpeg/.webp` (fallback).
  - The background must be **decorative**: a short, calm loop or a still. No gameplay or anything else that competes with the video for attention, because the advertiser bans extraneous attention-grabbing elements. This is a content guideline; the script does not check it.

### How it renders (one `filter_complex` per video)

1. **Background.** `layout.pick_background(id, files)` picks a file deterministically: the id seeds the start, and ids ending in a number (`clip_01`, `clip_02`) step through the sorted list, so neighbours differ when there are several files. Step 3 (midroll) will use the same function, so both versions of a video share a background.
   - **Video:** `-stream_loop -1`, then `fps` to the output rate, trimmed to the video. Only its video stream is used, so **its audio never reaches the output**. The start offset is 0, or a per-video seeded offset with `background.random_offset: true`.
   - **Image:** `-loop 1`, with an optional `motion: slow_zoom` (100 % → 108 %).
   - Either way it is scaled to **cover** 1080×1920, then the optional `blur` and `darken` (default 0.15) are applied.
2. **Circle.** The picture always **fills** the circle (like CSS `object-fit: cover`): aspect ratio is kept and the overflow is cropped.
   - Many clips have black bars burned into their 1280×720 frame (portrait phone videos, small 4:3 inserts). `cropdetect` finds the real picture area once per video. It runs over the whole clip (`reset=0`, so dark scenes can't shrink it), and the result is cached in `output/.cache/`. `bars_inset` px are shaved off the bar edges. Disable this with `circle.remove_black_bars: false`.
   - The largest square inside that area is cropped: centred horizontally, with its vertical position from `circle.focus_y`. It is then scaled to `circle.diameter`. Small pictures get upscaled and look soft, e.g. a 388×224 clip becomes a 220 px square stretched to 900 px.
   - `banner.json → render.circle` records `source_content` (the detected picture area) and `source_crop` (`[side, side, x, y]`).
   - It is masked with an anti-aliased circle PNG (cached in `output/.cache/`) via `alphamerge`, with an optional ring border.
   - It is placed at `circle.center`.
   - `compose_base()` builds this background + circle base; step 3 will reuse it.
3. **Banner.** The banner is looped (`-stream_loop -1`), resampled to the output fps and chroma-keyed if needed.
   - It is scaled to `banner.width` (aspect kept), converted to `rgba`, and overlaid with its centre at `banner.center`.
   - There are no fades or animation on top of it.
4. **Audio.** Only the video's own audio is used: AAC 128 kbps, 48 kHz, padded/trimmed to the video length. A video without audio gets a silent track (`anullsrc`). Every output stream is mapped explicitly with `-map`.
5. **Encode.** H.264 High, `yuv420p`, 1080×1920, fps = min(source, 30), CRF 20, `veryfast`, `+faststart`. The file is written to a temp name and moved into place only after the output checks pass.

### Advertiser rules (`layout.py`)

**Visible bbox.** This is the union of the banner's non-transparent pixels (alpha > `alpha_threshold`) over frames sampled at `sample_fps` across the whole animation, scaled to the rendered size. It is measured once and cached. For `gta1.mov`, the visible content covers only the middle of its 2000×1920 canvas: `[137, 295, 1796, 1545]`.

| Check | Rule | On failure |
|---|---|---|
| `banner_area_ok` | visible bbox ≥ `rules.min_banner_area_ratio` (1/6) of the frame | skipped |
| `banner_in_safe_zone` | visible bbox outside every UI zone | warning only ("banner intersects UI zone(s): …") |
| (frame) | visible bbox inside the frame | skipped ("banner bbox extends outside the frame") |
| `banner_full_cycle_ok` | video ≥ banner duration | warning only ("video Xs shorter than banner Ys (banner never plays fully)") |
| `circle_overlaps_ui` | list of UI zones the circle touches | warning only |
| `resolution_ok`, `duration_ok` | output 1080×1920, duration within ±0.05 s (ffprobe) | failed, file removed |

A video that fails a rule is never written. If an earlier run left a `banner.mp4` for it, that file is deleted.

**UI safe zones** (`compose.safe_zones`):
- A region is unsafe if it is inside a zone of *any* platform listed in `platforms`.
- `top` and `bottom` are full-width bands.
- `right` is the button column, from `right_from_y` (700) down to the bottom band.

**Default layout.** The task's suggested `banner.center: [540, 420]` puts the visible top of `gta1.mov` at y ≈ 133, inside Instagram's 200 px top band. So the defaults are:
- `banner.width: 946`, `banner.center: [540, 516]`: visible bbox `[131, 201, 917, 793]`, about 22.5 % of the frame. The top sits right at the 200 px limit, so a wider banner can only grow downwards.
- `circle.diameter: 1040` (20 px side margins), `circle.center: [540, 1341]`: the circle spans y 821–1861, 28 px below the banner, so the banner never covers the video.

The circle touches the bottom band and the right buttons. As in the reference examples, that is a warning only. Re-check with `--dry-run` / `--preview` whenever the banner file changes.

### Output

- `output/final/<id>/banner.mp4` and `banner.json`: the step 1 metadata plus a `render` block with `variant`, `background`, `background_type`, `background_offset`, `banner`, `banner_bbox`, `banner_area_ratio`, `circle`, `fps`, `checks` and `warnings`.
- `output/final/render_manifest.json`:
  - `videos`: `[{id, duration, variants: {banner: "ok" | "skipped: <reason>" | "failed: <reason>", midroll: "pending"}, warnings}]`. Existing `midroll` statuses are kept.
  - `summary`: rendered / skipped / failed counts and warning counts.

### Config: `compose`

| Key | Meaning |
|---|---|
| `output_dir`, `width`, `height`, `max_fps` | output location, frame size, fps cap |
| `encode` | `crf`, `preset`, `audio_bitrate`, `audio_rate` |
| `background` | `dir`, `darken` (0–1), `blur` (sigma), `random_offset` (seeded per video), `motion` (`none` / `slow_zoom`, images only) |
| `circle` | `diameter`, `center`, `focus_y`, `border_px`, `border_color`; black-bar removal: `remove_black_bars`, `bars_limit` (cropdetect threshold), `bars_inset`, `bars_min_area` |
| `banner` | `path`, `width` (of the whole .mov canvas), `center` (of the canvas), `chroma_key`, `alpha_threshold`, `sample_fps` |
| `rules` | `min_banner_area_ratio`, `duration_tolerance` |
| `safe_zones` | `platforms`, `right_from_y`, per-platform `top` / `bottom` / `right` |

### Tests

```
python -m pytest tests -q
```

The tests generate all their media with ffmpeg and numpy in a temp dir:
- an animated ProRes 4444 banner with an extra audio stream, plus a green-screen version;
- background videos with a loud 1 kHz sine, plus a non-9:16 one, and a background image;
- `testsrc2` input videos of 10 / 13 / 25 s, a silent 15 s one, and a 13 s solid-colour clip pillarboxed with black bars (it must fill the circle edge to edge).

They cover:
- step 1: silence parsing, metadata/manifest, incremental re-runs, broken and removed inputs;
- the layout and rule functions;
- output format and duration;
- that the background's audio never leaks (max volume ≤ −60 dB on the silent video) and that the input video's loudness is preserved;
- background looping;
- pixel checks on the circle, background and banner;
- the chroma-key path and the no-alpha error;
- rule-violation skipping, idempotency, and keeping the `midroll` status.
