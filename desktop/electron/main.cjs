// Electron main process: owns the window, runs the Python pipeline scripts as child
// processes and streams their output to the React UI over IPC.
const { app, BrowserWindow, ipcMain, dialog, shell, protocol } = require("electron");
const { spawn, execFile } = require("node:child_process");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { Readable } = require("node:stream");
const YAML = require("yaml");
const crypto = require("node:crypto");
const assets = require("./assets.cjs");
const create = require("./create.cjs");

const DEV_URL = process.env.VITE_DEV_SERVER_URL;
const SCRIPTS = { create: "create_video.py" };
const MIME = {
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
};

// media://file/<encoded absolute path> lets the renderer play local videos/images
// (with Range support so <video> can seek). Must be registered before app is ready.
protocol.registerSchemesAsPrivileged([
  { scheme: "media", privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } },
]);

/** @type {BrowserWindow | null} */
let win = null;

// ---------- runtime: dev (scripts in the repo) vs. installed (bundled) ----------
//
// Installed, the app brings everything (see package.json "build" / scripts/prepare-runtime.mjs):
//   resources/pipeline/  the Python scripts + the default config.yaml
//   resources/python/    embedded Python with numpy, pyyaml, pillow
//   resources/ffmpeg/    ffmpeg.exe, ffprobe.exe
// and keeps its working folder (input, assets, output, config.yaml, presets) in
// Documents\Shorts Pipeline. In dev the scripts and the working folder are the repo.
const PACKAGED = app.isPackaged;
const RES = process.resourcesPath;
const bundledPython = () => path.join(RES, "python", process.platform === "win32" ? "python.exe" : "bin/python3");
if (PACKAGED) {
  // ffmpeg/ffprobe for everything: Python's subprocesses and the app's own probes.
  process.env.PATH = `${path.join(RES, "ffmpeg")}${path.delimiter}${process.env.PATH ?? ""}`;
}
/** Where the .py files are. */
const scriptsDir = () => (PACKAGED ? path.join(RES, "pipeline") : settings.root);
/** python <script> ... --config <working folder>/config.yaml (outputs go next to it). */
const scriptArgs = (file, args = []) => [path.join(scriptsDir(), file), ...args, "--config", path.join(settings.root, "config.yaml")];
const pythonEnv = () => ({
  ...process.env,
  // UTF-8 everywhere: input file names contain Cyrillic and emoji.
  PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1",
  ...(PACKAGED && { PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1" }),
});

/** Folders + default config.yaml for a working folder that doesn't have them yet. */
function ensureWorkspace(root) {
  if (!PACKAGED || !root) return;
  for (const d of ["input", "assets/backgrounds", "assets/banner", "assets/midrolls", "output/videos"]) {
    fs.mkdirSync(path.join(root, d), { recursive: true });
  }
  const cfg = path.join(root, "config.yaml");
  if (!fs.existsSync(cfg)) fs.copyFileSync(path.join(RES, "pipeline", "config.yaml"), cfg);
}

// ---------- settings (persisted in the user data folder) ----------

// Dev and the installed app share the user data folder; keep their settings apart.
const settingsFile = () => path.join(app.getPath("userData"), PACKAGED ? "settings-installed.json" : "settings.json");

function defaultRoot() {
  if (PACKAGED) return process.env.SHORTS_PIPELINE_HOME || path.join(app.getPath("documents"), "Shorts Pipeline");
  // In dev the app lives in <project>/desktop, so the scripts are one level up.
  const guess = path.resolve(__dirname, "..", "..");
  return fs.existsSync(path.join(guess, SCRIPTS.create)) ? guess : "";
}

function loadSettings() {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(settingsFile(), "utf8")); } catch {}
  return {
    root: s.root || defaultRoot(),
    python: s.python || (PACKAGED ? bundledPython() : process.platform === "win32" ? "python" : "python3"),
  };
}

let settings = null;

function saveSettings(patch) {
  settings = { ...settings, ...patch };
  if (PACKAGED && !settings.python) settings.python = bundledPython();
  // The bundled Python is stored as "default" (not its path), so it survives the app
  // being installed somewhere else.
  const stored = { ...settings, python: PACKAGED && settings.python === bundledPython() ? undefined : settings.python };
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(stored, null, 2));
  return publicSettings();
}

/** What the UI gets: the settings + whether this is the installed app. */
const publicSettings = () => ({ ...settings, packaged: PACKAGED, bundledPython: PACKAGED ? bundledPython() : null });

// ---------- helpers ----------

const exists = (p) => fsp.access(p).then(() => true, () => false);

function isInside(dir, p) {
  const rel = path.relative(dir, path.resolve(p));
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}
const insideRoot = (p) => isInside(settings.root, p);
const previewDir = () => path.join(app.getPath("userData"), "previews");

async function readConfig() {
  const file = path.join(settings.root, "config.yaml");
  const text = await fsp.readFile(file, "utf8");
  return { file, text, parsed: YAML.parse(text) || {} };
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15000, windowsHide: true, ...opts }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: (stdout || stderr || (err && err.message) || "").trim() }));
  });
}

// ---------- presets ----------

const presetsFile = () => path.join(settings.root, "presets.json");

async function readPresets() {
  try {
    const data = JSON.parse(await fsp.readFile(presetsFile(), "utf8"));
    return Array.isArray(data?.presets) ? data.presets : [];
  } catch {
    return [];
  }
}

async function writePresets(presets) {
  const tmp = `${presetsFile()}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify({ version: 1, presets }, null, 2), "utf8");
  await fsp.rename(tmp, presetsFile());
}

// ---------- project check ----------

async function loadProject() {
  try {
    ensureWorkspace(settings.root);
  } catch (e) {
    return { ok: false, error: `Could not set up ${settings.root}: ${e.message}`, root: settings.root };
  }
  const ok = settings.root
    && (await exists(path.join(scriptsDir(), SCRIPTS.create)))
    && (await exists(path.join(settings.root, "config.yaml")));
  return ok
    ? { ok: true, root: settings.root }
    : {
        ok: false,
        error: PACKAGED ? "Working folder not set, or it has no config.yaml" : "Project folder not set, or it has no create_video.py / config.yaml",
        root: settings.root,
      };
}

// ---------- running Python scripts ----------

/** @type {{ id: number, proc: import('child_process').ChildProcess } | null} */
let job = null;
let jobSeq = 0;

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function startJob({ script, args = [] }) {
  if (job) throw new Error("Another job is already running");
  const file = SCRIPTS[script];
  if (!file) throw new Error(`Unknown script: ${script}`);
  const id = ++jobSeq;
  const fullArgs = ["-u", ...scriptArgs(file, args)];
  const proc = spawn(settings.python, fullArgs, {
    cwd: settings.root,
    windowsHide: true,
    env: pythonEnv(),
  });
  job = { id, proc };
  send("job:start", { id, script, cmd: [settings.python, ...fullArgs].join(" "), startedAt: Date.now() });

  // Lines starting with "@@" are JSON progress events for the UI, not log text.
  const emitLine = (name, line) => {
    if (line.startsWith("@@")) {
      try { return send("job:event", { id, script, event: JSON.parse(line.slice(2)) }); } catch {}
    }
    send("job:log", { id, stream: name, line });
  };
  for (const [stream, name] of [[proc.stdout, "stdout"], [proc.stderr, "stderr"]]) {
    let buf = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const line of lines) emitLine(name, line);
    });
    stream.on("end", () => { if (buf) emitLine(name, buf); });
  }
  const finish = (code, error) => {
    if (job?.id !== id) return;
    job = null;
    send("job:exit", { id, code, error, endedAt: Date.now() });
  };
  proc.on("error", (e) => finish(-1, `Could not start ${settings.python}: ${e.message}`));
  proc.on("close", (code) => finish(code));
  return id;
}

function cancelJob() {
  if (!job) return false;
  const pid = job.proc.pid;
  // Kill the whole tree: compose_banner.py spawns ffmpeg children.
  if (process.platform === "win32") spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
  else job.proc.kill("SIGTERM");
  return true;
}

// ---------- IPC ----------

function registerIpc() {
  ipcMain.handle("settings:get", () => publicSettings());
  ipcMain.handle("settings:set", (_e, patch) => saveSettings(patch));
  ipcMain.handle("settings:chooseRoot", async () => {
    const r = await dialog.showOpenDialog(win, {
      properties: ["openDirectory", "createDirectory"],
      title: PACKAGED ? "Working folder (input, assets, output, config.yaml)" : "Pipeline project folder",
    });
    if (r.canceled || !r.filePaths[0]) return publicSettings();
    return saveSettings({ root: r.filePaths[0] });
  });

  ipcMain.handle("project:load", () => loadProject().catch((e) => ({ ok: false, error: e.message, root: settings.root })));

  ipcMain.handle("config:read", async () => {
    const { file, text } = await readConfig();
    return { file, text };
  });
  ipcMain.handle("config:write", async (_e, text) => {
    try { YAML.parse(text); } catch (e) { return { ok: false, error: e.message }; }
    await fsp.writeFile(path.join(settings.root, "config.yaml"), text, "utf8");
    return { ok: true };
  });

  // Layout presets (Create video): presets.json next to config.yaml.
  ipcMain.handle("presets:list", () => readPresets());
  ipcMain.handle("presets:save", async (_e, preset) => {
    const name = String(preset?.name ?? "").trim();
    if (!name) return { ok: false, error: "Enter a name." };
    if (name.length > 60) return { ok: false, error: "Use at most 60 characters." };
    const all = await readPresets();
    if (all.some((p) => p.kind === preset.kind && p.name.toLowerCase() === name.toLowerCase())) {
      return { ok: false, error: `A preset called "${name}" already exists for this setup.` };
    }
    const saved = {
      id: crypto.randomUUID(),
      name,
      kind: String(preset.kind),
      format: preset.format,
      circle: preset.circle ?? null,
      square: preset.square ?? null,
      banner: preset.banner ?? null,
      created: new Date().toISOString(),
    };
    await writePresets([...all, saved]);
    return { ok: true, preset: saved };
  });
  ipcMain.handle("presets:delete", async (_e, id) => {
    await writePresets((await readPresets()).filter((p) => p.id !== id));
    return { ok: true };
  });

  ipcMain.handle("env:check", async () => {
    const py = settings.python;
    const [python, modules, ffmpeg, ffprobe] = await Promise.all([
      run(py, ["--version"]),
      run(py, ["-c", "import numpy, yaml, PIL; print('numpy, pyyaml, Pillow OK')"], { env: pythonEnv() }),
      run("ffmpeg", ["-hide_banner", "-version"]),
      run("ffprobe", ["-hide_banner", "-version"]),
    ]);
    const first = (r) => ({ ok: r.ok, out: r.out.split(/\r?\n/)[0] });
    return { python: first(python), modules: first(modules), ffmpeg: first(ffmpeg), ffprobe: first(ffprobe) };
  });

  ipcMain.handle("job:run", (_e, req) => startJob(req));
  ipcMain.handle("job:cancel", () => cancelJob());
  ipcMain.handle("job:active", () => (job ? job.id : null));

  const assetsApi = assets.register(ipcMain, {
    getRoot: () => settings.root,
    readConfig,
    getWin: () => win,
    previewDir: previewDir(),
  });
  create.register(ipcMain, {
    getSettings: () => settings,
    scriptArgs,
    pythonEnv,
    assets: assetsApi,
    startJob,
    tmpDir: path.join(app.getPath("userData"), "jobs"),
  });

  ipcMain.handle("shell:open", (_e, p) =>
    insideRoot(p) || path.resolve(p) === path.resolve(settings.root) ? shell.openPath(p) : "outside project");
  ipcMain.handle("shell:reveal", (_e, p) => { if (insideRoot(p)) shell.showItemInFolder(p); });
}

// ---------- media:// protocol ----------

function registerMediaProtocol() {
  protocol.handle("media", async (req) => {
    const file = decodeURIComponent(new URL(req.url).pathname.slice(1));
    if (!insideRoot(file) && !isInside(previewDir(), file)) return new Response("forbidden", { status: 403 });
    let stat;
    try { stat = await fsp.stat(file); } catch { return new Response("not found", { status: 404 }); }
    const type = MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
    const size = stat.size;
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.get("range") || "");
    if (!m || (!m[1] && !m[2])) {
      return new Response(Readable.toWeb(fs.createReadStream(file)), {
        headers: { "Content-Type": type, "Content-Length": String(size), "Accept-Ranges": "bytes" },
      });
    }
    let start, end;
    if (m[1]) { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1; }
    else { start = Math.max(0, size - Number(m[2])); end = size - 1; }
    if (start >= size || start > end) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    }
    return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), {
      status: 206,
      headers: {
        "Content-Type": type,
        "Content-Length": String(end - start + 1),
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Accept-Ranges": "bytes",
      },
    });
  });
}

// ---------- window ----------

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: "#111317",
    title: "Shorts Pipeline",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (DEV_URL) win.loadURL(DEV_URL);
  else win.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  win.on("closed", () => { win = null; });
}

app.whenReady().then(() => {
  settings = loadSettings();
  registerMediaProtocol();
  registerIpc();
  createWindow();
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on("window-all-closed", () => {
  cancelJob();
  if (process.platform !== "darwin") app.quit();
});
