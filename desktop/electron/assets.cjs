// Assets tab backend: list / probe / add / delete media in the asset folders, and make
// browser-playable preview copies of files Chromium can't decode (e.g. ProRes banners).
const { dialog, shell } = require("electron");
const { execFile, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { fingerprint, readRecipes } = require("./fingerprint.cjs");

const VIDEO_EXTS = [".mp4", ".mov", ".mkv", ".webm", ".m4v"];
const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".webp"];

// Which files each kind accepts. Must match what the Python pipeline reads:
// backgrounds = videos or images (layout.media_kind), banners = .mov only (resolve_banner).
const KINDS = {
  backgrounds: { exts: [...VIDEO_EXTS, ...IMAGE_EXTS], label: "Backgrounds" },
  banners: { exts: [".mov"], label: "Banners" },
  midrolls: { exts: VIDEO_EXTS, label: "Midrolls" },
  // input_dir: the short videos analyze.py / compose_banner.py process (extensions from config.yaml).
  input: { exts: VIDEO_EXTS, label: "Input videos" },
  // create.output_dir: videos made in the "Create video" tab (create_video.py)
  output: { exts: [".mp4"], label: "Output videos" },
};

// Chromium plays these natively; anything else gets a VP9/Opus WebM preview copy.
const PLAYABLE_CONTAINERS = [".mp4", ".m4v", ".mov", ".webm"];
const PLAYABLE_VCODECS = new Set(["h264", "vp8", "vp9", "av1"]);
const PLAYABLE_PIXFMTS = new Set(["yuv420p", "yuvj420p", "yuva420p"]);
const PLAYABLE_ACODECS = new Set(["aac", "mp3", "opus", "vorbis", "flac"]);

// Same rule as compose_banner.has_alpha.
const hasAlpha = (pixFmt) => !!pixFmt && pixFmt.includes("a") && !pixFmt.startsWith("pal");

/** Registers the assets:* IPC handlers; returns { list, dirFor } for other modules. */
function register(ipcMain, ctx) {
  // ctx: { getRoot(), readConfig(), getWin(), previewDir }
  const probeCache = new Map();
  const pending = new Map();
  let queue = Promise.resolve();

  function dirs(cfg) {
    const root = ctx.getRoot();
    const c = cfg.compose || {};
    const bannerPath = path.resolve(root, c.banner?.path || "assets/banner");
    let bannerPinned = null;
    try { if (fs.statSync(bannerPath).isFile()) bannerPinned = bannerPath; } catch {}
    return {
      backgrounds: path.resolve(root, c.background?.dir || "assets/backgrounds"),
      banners: bannerPinned ? path.dirname(bannerPinned) : bannerPath,
      midrolls: path.resolve(root, c.midroll?.dir || "assets/midrolls"),
      input: path.resolve(root, cfg.input_dir || "input"),
      output: path.resolve(root, cfg.create?.output_dir || "output/videos"),
      inputExts: (cfg.extensions || VIDEO_EXTS).map((e) => String(e).toLowerCase()),
      bannerPinned,
    };
  }

  async function dirFor(kind) {
    if (!KINDS[kind]) throw new Error(`unknown asset kind: ${kind}`);
    const { parsed } = await ctx.readConfig();
    const d = dirs(parsed);
    return { dir: d[kind], exts: kind === "input" ? d.inputExts : KINDS[kind].exts };
  }

  function assertIn(dir, file) {
    const rel = path.relative(dir, path.resolve(file));
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("file is outside the asset folder");
  }

  function ffprobe(file) {
    return new Promise((resolve) => {
      execFile("ffprobe", [
        "-v", "error", "-of", "json",
        "-show_entries",
        "format=format_name,format_long_name,duration,bit_rate:" +
          "stream=codec_type,codec_name,codec_long_name,profile,width,height,pix_fmt,avg_frame_rate,channels,sample_rate",
        file,
      ], { windowsHide: true, timeout: 20000 }, (err, stdout) => {
        if (err) return resolve(null);
        try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
      });
    });
  }

  async function describe(file, stat) {
    const key = `${file}|${stat.mtimeMs}|${stat.size}`;
    if (probeCache.has(key)) return probeCache.get(key);
    const ext = path.extname(file).toLowerCase();
    const type = IMAGE_EXTS.includes(ext) ? "image" : "video";
    const raw = await ffprobe(file);
    let info = null;
    let playable = type === "image";
    if (raw) {
      const v = (raw.streams || []).find((s) => s.codec_type === "video");
      const a = (raw.streams || []).find((s) => s.codec_type === "audio");
      const [n, d] = String(v?.avg_frame_rate || "0/1").split("/").map(Number);
      const duration = Number(raw.format?.duration);
      info = {
        container: raw.format?.format_long_name || raw.format?.format_name || ext.slice(1),
        duration: type === "video" && Number.isFinite(duration) ? duration : null,
        bitRate: Number(raw.format?.bit_rate) || null,
        width: v?.width ?? null,
        height: v?.height ?? null,
        fps: d ? Math.round((n / d) * 100) / 100 : null,
        videoCodec: v ? [v.codec_name, v.profile].filter(Boolean).join(" ") : null,
        videoCodecLong: v?.codec_long_name ?? null,
        pixFmt: v?.pix_fmt ?? null,
        alpha: hasAlpha(v?.pix_fmt),
        audio: a ? { codec: a.codec_name, channels: a.channels ?? null, sampleRate: Number(a.sample_rate) || null } : null,
      };
      if (type === "video") {
        playable = PLAYABLE_CONTAINERS.includes(ext) && PLAYABLE_VCODECS.has(v?.codec_name)
          && PLAYABLE_PIXFMTS.has(v?.pix_fmt) && (!a || PLAYABLE_ACODECS.has(a.codec_name));
      }
    }
    const out = { type, info, playable };
    probeCache.set(key, out);
    return out;
  }

  async function list(kind) {
    const { dir, exts } = await dirFor(kind);
    let names = [];
    let exists = true;
    try { names = await fsp.readdir(dir); } catch { exists = false; }
    const items = [];
    for (const name of names) {
      if (!exts.includes(path.extname(name).toLowerCase())) continue;
      const file = path.join(dir, name);
      const stat = await fsp.stat(file).catch(() => null);
      if (!stat?.isFile()) continue;
      items.push({ name, path: file, size: stat.size, mtime: stat.mtimeMs, ...(await describe(file, stat)) });
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    if (kind === "output") {
      // What each video was made from: .recipes.json next to the videos, keyed by content
      // fingerprint (the videos themselves carry no metadata), so renames keep it.
      const recipes = await readRecipes(dir);
      for (const it of items) it.recipe = recipes[await fingerprint(it.path)] ?? null;
    }
    return { kind, dir, exists, exts, items };
  }

  async function uniqueDest(dir, name, byStem) {
    const ext = path.extname(name);
    const stem = name.slice(0, -ext.length || undefined);
    // Input videos are identified by stem (clip.mp4 -> "clip"), and analyze.py refuses two
    // files with the same stem, so there a clash on the stem alone counts.
    const taken = new Set((await fsp.readdir(dir)).map((f) => (byStem ? path.parse(f).name : f).toLowerCase()));
    const key = (s, e) => (byStem ? s : s + e).toLowerCase();
    let candidate = stem;
    for (let i = 2; taken.has(key(candidate, ext)); i++) candidate = `${stem} (${i})`;
    return path.join(dir, candidate + ext);
  }

  async function addPaths(kind, files) {
    const { dir, exts } = await dirFor(kind);
    await fsp.mkdir(dir, { recursive: true });
    const added = [], rejected = [];
    for (const f of files) {
      if (!exts.includes(path.extname(f).toLowerCase())) { rejected.push(path.basename(f)); continue; }
      const dest = await uniqueDest(dir, path.basename(f), kind === "input");
      await fsp.copyFile(f, dest);
      added.push(path.basename(dest));
    }
    return { added, rejected };
  }

  function transcode(src, out, alpha) {
    return new Promise((resolve, reject) => {
      const tmp = `${out}.part.webm`;
      const args = [
        "-v", "error", "-y", "-i", src,
        "-map", "0:v:0", "-map", "0:a:0?",
        "-vf", "scale='min(720,iw)':-2",
        "-c:v", "libvpx-vp9", "-pix_fmt", alpha ? "yuva420p" : "yuv420p",
        "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1", "-b:v", "0", "-crf", "34",
        ...(alpha ? ["-auto-alt-ref", "0"] : []),
        "-c:a", "libopus", "-b:a", "96k",
        tmp,
      ];
      const p = spawn("ffmpeg", args, { windowsHide: true });
      let err = "";
      p.stderr.on("data", (d) => { err += d; });
      p.on("error", reject);
      p.on("close", async (code) => {
        if (code !== 0) {
          await fsp.rm(tmp, { force: true });
          return reject(new Error(err.trim().split(/\r?\n/).slice(-3).join(" ") || `ffmpeg exit ${code}`));
        }
        await fsp.rename(tmp, out);
        resolve(out);
      });
    });
  }

  async function preview(file) {
    const stat = await fsp.stat(file);
    const d = await describe(file, stat);
    if (d.playable) return { file };
    const key = crypto.createHash("sha1").update(`${file}|${stat.mtimeMs}|${stat.size}`).digest("hex").slice(0, 20);
    const out = path.join(ctx.previewDir, `${key}.webm`);
    if (fs.existsSync(out)) return { file: out, converted: true };
    if (!pending.has(key)) {
      await fsp.mkdir(ctx.previewDir, { recursive: true });
      // One ffmpeg conversion at a time; previews are small and this keeps the UI responsive.
      const job = queue.then(() => transcode(file, out, d.info?.alpha));
      queue = job.catch(() => {});
      pending.set(key, job);
      job.finally(() => pending.delete(key)).catch(() => {});
    }
    await pending.get(key);
    return { file: out, converted: true };
  }

  ipcMain.handle("assets:list", (_e, kind) => list(kind));

  ipcMain.handle("assets:add", async (_e, kind) => {
    const { exts } = await dirFor(kind);
    const r = await dialog.showOpenDialog(ctx.getWin(), {
      title: `Add ${KINDS[kind].label.toLowerCase()}`,
      properties: ["openFile", "multiSelections"],
      filters: [{ name: KINDS[kind].label, extensions: exts.map((e) => e.slice(1)) }],
    });
    if (r.canceled) return { added: [], rejected: [] };
    return addPaths(kind, r.filePaths);
  });

  ipcMain.handle("assets:addPaths", (_e, kind, files) => addPaths(kind, files));

  ipcMain.handle("assets:delete", async (_e, kind, file) => {
    const { dir } = await dirFor(kind);
    assertIn(dir, file);
    const r = await dialog.showMessageBox(ctx.getWin(), {
      type: "warning",
      buttons: ["Move to Recycle Bin", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      title: "Delete asset",
      message: `Delete "${path.basename(file)}"?`,
      detail: "The file is moved to the Recycle Bin, so you can restore it.",
    });
    if (r.response !== 0) return { deleted: false };
    await shell.trashItem(file);
    return { deleted: true };
  });

  // Several files at once (checkboxes in the media tabs): one confirmation for all.
  ipcMain.handle("assets:deleteMany", async (_e, kind, files) => {
    const { dir } = await dirFor(kind);
    files = [...new Set(files)];
    files.forEach((f) => assertIn(dir, f));
    if (!files.length) return { deleted: [], failed: [] };
    const names = files.map((f) => path.basename(f));
    const r = await dialog.showMessageBox(ctx.getWin(), {
      type: "warning",
      buttons: ["Move to Recycle Bin", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      title: "Delete files",
      message: files.length === 1 ? `Delete "${names[0]}"?` : `Delete ${files.length} files?`,
      detail: (files.length > 1 ? names.slice(0, 8).join("\n") + (names.length > 8 ? `\n…and ${names.length - 8} more` : "") + "\n\n" : "")
        + "They are moved to the Recycle Bin, so you can restore them.",
    });
    if (r.response !== 0) return { deleted: [], failed: [], cancelled: true };
    const deleted = [], failed = [];
    for (const f of files) {
      try {
        await shell.trashItem(f);
        deleted.push(f);
      } catch (e) {
        failed.push({ file: f, error: e.message });
      }
    }
    return { deleted, failed };
  });

  // Rename keeps the extension; only the name before it changes.
  ipcMain.handle("assets:rename", async (_e, kind, file, newStem) => {
    const { dir } = await dirFor(kind);
    assertIn(dir, file);
    const stem = String(newStem ?? "").trim();
    const ext = path.extname(file);
    const oldStem = path.basename(file, ext);
    if (stem === oldStem) return { file };
    if (!stem) return { error: "The name can't be empty." };
    if (/[<>:"/\\|?*\u0000-\u001f]/.test(stem)) return { error: "The name can't contain < > : \" / \\ | ? *" };
    if (/[. ]$/.test(stem)) return { error: "The name can't end with a dot or a space." };
    if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem)) return { error: `"${stem}" is a reserved name on Windows.` };
    if (Buffer.byteLength(stem + ext) > 240) return { error: "The name is too long." };
    // Input videos are identified by their stem, so clip.mp4 and clip.mov would clash in analyze.py.
    const self = path.basename(file).toLowerCase();
    const clash = (await fsp.readdir(dir)).find((f) => f.toLowerCase() !== self && (kind === "input"
      ? path.parse(f).name.toLowerCase() === stem.toLowerCase()
      : f.toLowerCase() === (stem + ext).toLowerCase()));
    if (clash) return { error: `"${clash}" already exists.` };
    const dest = path.join(dir, stem + ext);
    try {
      await fsp.rename(file, dest);
    } catch (e) {
      return { error: e.code === "EBUSY" || e.code === "EPERM" ? "The file is in use (is a render running?)." : e.message };
    }
    return { file: dest };
  });

  ipcMain.handle("assets:preview", async (_e, file) => {
    try { return await preview(file); } catch (e) { return { error: e.message }; }
  });

  ipcMain.handle("assets:openDir", async (_e, kind) => {
    const { dir } = await dirFor(kind);
    await fsp.mkdir(dir, { recursive: true });
    return shell.openPath(dir);
  });

  return { list, dirFor };
}

module.exports = { register };
