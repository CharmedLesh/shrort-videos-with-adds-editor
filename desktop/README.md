# Shorts Pipeline: desktop app

Electron + React (Vite, TypeScript) app for making vertical shorts from the Python scripts in the parent folder.
The app runs `create_video.py` as a child process. Tabs: **Create video**, **Output**, **Input**, **Assets**, **Config**, **Settings**.

## Run

```
cd desktop
npm install
npm run dev      # Vite dev server with React hot reload + Electron window
npm start        # production build (dist/) + Electron
```

Restart `npm run dev` after editing anything in `electron/` (main/preload are not hot-reloaded).

Requirements are the same as the pipeline: Python with `numpy pyyaml pillow`, and `ffmpeg`/`ffprobe` on PATH.
The **Settings** tab checks all of them and lets you pick another Python (e.g. a venv's `python.exe`).

## Windows installer

```
cd desktop
npm run dist       # -> release/Shorts-Pipeline-Setup-<version>.exe  (about 200 MB)
npm run dist:dir   # same, unpacked only (release/win-unpacked/), quicker for testing
```

The installed app needs nothing else on the PC. It brings:

| In the install folder (`resources/`) | From |
|---|---|
| `pipeline/`: `create_video.py`, `compose_banner.py`, `layout.py`, `analyze.py`, and `config.yaml` as the default config | the repo root, copied at build time |
| `python/`: embedded Python 3.12 with numpy, pyyaml, pillow | `vendor/python`, downloaded by `scripts/prepare-runtime.mjs` |
| `ffmpeg/`: ffmpeg.exe, ffprobe.exe + DLLs (BtbN GPL build) | `vendor/ffmpeg`, same script |

- **Runtime download:** `npm run dist` runs `scripts/prepare-runtime.mjs` first. It downloads the runtime once into `desktop/vendor/` (git-ignored), and `--force` redoes it. It needs a local Python with pip to fetch the wheels for Python 3.12. Versions and URLs are at the top of the script.
- **Working folder:** the installed app keeps it in `Documents\Shorts Pipeline`. It holds input, assets, output, `config.yaml` and `presets.json`. It is created on first launch with the default config and empty folders, and it survives updates and uninstalls. Settings → Working folder changes it, and the `SHORTS_PIPELINE_HOME` environment variable overrides the default.
- **Settings:** the installed app's settings are kept apart from dev's (`settings-installed.json` in the user data folder). Its Python defaults to the bundled one; Settings can point to another, and "Use bundled" switches back.
- **How it runs the scripts:** `main.cjs` puts `resources/ffmpeg` first on PATH and runs `python resources/pipeline/create_video.py … --config <working folder>/config.yaml`. In dev nothing changes: the scripts and working folder are the repo, and Python/ffmpeg come from PATH.
- **Version:** the installer's version is `version` in `package.json`.
- **Signing:** builds are not code-signed, so Windows SmartScreen shows "Windows protected your PC" on first run → **More info → Run anyway**.

### Releasing (GitHub Releases)

`.github/workflows/release.yml` builds the installer on a Windows runner and attaches it to a GitHub Release, which anyone can download from the repo's **Releases** page.

```
# 1. bump "version" in desktop/package.json, e.g. 0.2.0, and commit it
# 2. tag that commit and push the tag:
git tag v0.2.0
git push origin v0.2.0
```

- The tag must be `v` + the `package.json` version, or the build fails.
- The workflow runs `npm ci`, `prepare-runtime.mjs` (Python and ffmpeg downloads are cached between runs), `vite build` and `electron-builder --win`, then `gh release create` with auto-generated notes.
- **Actions → Release → Run workflow** builds the installer without releasing it, and you download it from the run's artifacts. Use it to test a build.
- To publish an installer you built locally: `gh release create v0.1.0 release/Shorts-Pipeline-Setup-0.1.0.exe --generate-notes`.

## How it fits together

```
React UI (src/)  ──window.api──▶  preload.cjs  ──IPC──▶  main.cjs  ──spawn──▶  python create_video.py
       ▲                                                    │
       └── job:start / job:log / job:event / job:exit ◀─────┘   (stdout/stderr line by line; "@@" lines are progress events)
```

| File | Role |
|---|---|
| `electron/main.cjs` | window, settings, project check, job runner (`job:cancel` kills the process tree incl. ffmpeg), `config.yaml` editing, `media://` protocol for local media (with Range/seek support) |
| `electron/preload.cjs` | the `window.api` bridge (context isolation on, no Node in the renderer) |
| `src/api.ts` | TypeScript types for `window.api` and the data shapes |
| `src/useJob.ts` | hook: current job, streamed log lines (log panel), cancel |
| `electron/assets.cjs` | asset folders: list + ffprobe, add (dialog or drag & drop), rename, delete (to Recycle Bin), "use this banner", WebM preview copies for files Chromium can't play |
| `src/components/MediaLibrary.tsx` | shared folder-backed media grid for the **Input**, **Output** and **Assets** tabs: detail panel, volume, add / rename / delete |
| `src/components/ConfigView.tsx` | `config.yaml` editor (YAML is validated before saving, Ctrl+S) |
| `src/components/SettingsView.tsx` | project folder, Python path, environment check |

Only one job runs at a time. Lists reload after every job and whenever the window regains focus.

`analyze.py` and `compose_banner.py` (the original batch pipeline) still work from the command line. The app doesn't use them any more. `create_video.py` reuses their code and reads `analyze.py`'s metadata when it is current.

### Create video / Output

- **Create video → Single video**: pick the mode (Banner / Midroll), the **format** (Circle = video in a circle over a background, Square = video in a box over a background, Full frame = no background), the input and the assets.
  - Formats live in `src/components/create/formats.tsx` and `create_video.FORMATS`. Add new ones in both.
  - **Circle** box (circle format): size in % of `compose.circle.diameter` and the gap below the circle in px. It is always horizontally centred, resizing keeps the bottom, and **Center** centres it vertically. The fit sets how the video fills the circle: **Cover** (fills it), **Contain** (the whole video on black) or **Contain (cut)** (the longer side spans the diameter, so the corners are cut). It is `compose.circle.fit` in the config, `layout.circle_geometry` in code.
  - **Banner layout** box (banner mode): size in % and the visible top edge in px, plus preview-only overlays (banner borders, Instagram / TikTok UI zones).
  - **Video box** (square format): the aspect ratio **1:1**, **16:9** or **3:4** with a size in % (the box fits in a `compose.square.size` square, its longer side = that size), or **Custom** with the width and height in px. The bottom gap and **Center** work like the circle's. **Corners** rounds the box's corners (radius in px, 0 = sharp, at most half the shorter side; `compose.square.radius` is the default). The video always fills the box (cover). Code: `create_video.square_layout_geometry`, `layout.square_size` / `box_crop`; the app mirrors it in `SquareLayoutControls.tsx`.
  - **Presets** (Save as preset / Presets) store the circle and/or banner layout in `presets.json` next to `config.yaml`. Each preset has a kind (`circle+banner`, `circle`, `square+banner`, `square`, `full+banner`), and only presets of the current kind are listed; the one matching the current settings is shown as "In use".
  - Changed layouts are part of the recipe, so a moved or resized circle or banner is a new video. Defaults add nothing, so older videos still match.
  - The live preview uses the exact geometry from `create_video.py plan`; the final file is rendered by ffmpeg.
  - Midroll mode has a timeline that shows the recommended window, the silences (recommended points) and the end to avoid. Drag the marker or click a recommendation.
  - **Create** is hidden when a video with the same recipe already exists; "Open in Output" jumps to it.
- **Batch of videos**: one setup for many inputs. Every input is planned and checked, so cards show "exists", "can't create" or "new". Only new ones are rendered, each midroll at its recommended point.
- **Output**: `create.output_dir` (`output/videos/`). The details list what each video was made from.

| File | Role |
|---|---|
| `electron/create.cjs` | `create:plan` (runs `create_video.py plan`), `create:check` (content fingerprints → recipe key → existing outputs), `create:run` (render job) |
| `src/useCreateJob.ts` | app-level progress of the current render (`@@` events from the script) |
| `src/components/create/*` | Create video tab: pickers, `ComposePreview` (synchronized layers + midroll timeline), Single / Batch |

### Assets

Folders come from `config.yaml`: `compose.background.dir`, the folder of `compose.banner.path`, `compose.midroll.dir`
(`assets/midrolls`) and `create.output_dir` (Output tab). Banners list only `.mov` files, because that is all the pipeline reads.
In Create video you pick the banner yourself. (The command-line `compose_banner.py` still uses the newest `.mov` in the folder.)

Chromium can't play ProRes (the banner) and some other codecs. For those, the app makes a small VP9 WebM copy
(alpha kept) in `%APPDATA%/shorts-pipeline-desktop/previews/`. The original is never changed.

Settings (project folder, Python, jobs) are stored in `%APPDATA%/shorts-pipeline-desktop/settings.json`.
