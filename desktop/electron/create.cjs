// "Create video" backend: plan (geometry + checks from create_video.py), duplicate
// detection (recipe keys in output/videos/.recipes.json), and starting render jobs.
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { fingerprint } = require("./fingerprint.cjs");

/** {scale, bottom[, fit]} or null for the default circle (100 %, default bottom, cover). */
function normalCircle(l) {
  if (!l) return null;
  const scale = Math.round(Number(l.scale ?? 100) * 10) / 10;
  const bottom = l.bottom == null ? null : Math.round(Number(l.bottom));
  const fit = l.fit && l.fit !== "cover" ? l.fit : null;
  if (scale === 100 && bottom == null && !fit) return null;
  return fit ? { scale, bottom, fit } : { scale, bottom };
}

/** {aspect, scale|width+height, bottom[, radius]} or null for the default box (1:1, 100 %,
 *  default bottom, sharp corners). */
function normalSquare(l) {
  if (!l) return null;
  const aspect = l.aspect || "1:1";
  const bottom = l.bottom == null ? null : Math.round(Number(l.bottom));
  const radius = Math.max(0, Math.round(Number(l.radius ?? 0)));
  const r = radius ? { radius } : {};
  if (aspect === "custom") {
    const even = (v) => Math.round(Number(v) / 2) * 2;
    return { aspect, width: even(l.width), height: even(l.height), bottom, ...r };
  }
  const scale = Math.round(Number(l.scale ?? 100) * 10) / 10;
  if (aspect === "1:1" && scale === 100 && bottom == null && !radius) return null;
  return { aspect, scale, bottom, ...r };
}

/** create_video.FORMATS: does the format use a background? */
const FORMAT_USES_BG = { circle: true, square: true, full: false };
/** Formats that existed before formats were part of the key (told apart by the background). */
const LEGACY_FORMATS = ["circle", "full"];

/** {scale, top} or null for the default layout (100 %, default top). */
function normalLayout(l) {
  if (!l) return null;
  const scale = Math.round(Number(l.scale ?? 100) * 10) / 10;
  const top = l.top == null ? null : Math.round(Number(l.top));
  return scale === 100 && top == null ? null : { scale, top };
}

function register(ipcMain, ctx) {
  // ctx: { getSettings(), scriptArgs(file, args), pythonEnv(), assets: { list }, startJob({script, args}), tmpDir }
  const ref = async (file) => (file ? { name: path.basename(file), fp: await fingerprint(file) } : null);

  /** What makes two videos "the same": mode + the exact files + midroll position. */
  async function recipeFor(item) {
    const midroll = item.mode === "midroll";
    const format = item.format || (item.mode === "banner" || item.background ? "circle" : "full");
    const r = {
      format,
      input: await ref(item.input),
      background: FORMAT_USES_BG[format] === false ? null : await ref(item.background),
      banner: midroll ? null : await ref(item.banner),
      midroll: midroll ? await ref(item.midroll) : null,
    };
    const at = midroll && item.midroll_at != null ? Math.round(item.midroll_at * 10) / 10 : null;
    const parts = [item.mode, r.input?.fp, r.background?.fp ?? null, r.banner?.fp ?? null, r.midroll?.fp ?? null, at];
    // A moved/resized banner is a different video. The default layout adds nothing to the
    // key, so videos made before layout overrides existed still match.
    const lay = !midroll ? normalLayout(item.banner_layout) : null;
    if (lay) parts.push(lay);
    // circle/full are already told apart by the background (required vs. none), so they
    // add nothing and older videos keep matching; any future format is part of the key.
    if (!LEGACY_FORMATS.includes(format)) parts.push({ format });
    // Same for a moved/resized circle (circle format only).
    const circle = format === "circle" ? normalCircle(item.circle_layout) : null;
    if (circle) parts.push({ circle });
    const square = format === "square" ? normalSquare(item.square_layout) : null;
    if (square) parts.push({ square });
    const key = crypto.createHash("sha1").update(JSON.stringify(parts)).digest("hex").slice(0, 20);
    return { key, ...r, banner_layout: lay, circle_layout: circle, square_layout: square };
  }

  async function existingByKey() {
    const out = await ctx.assets.list("output");
    const map = new Map();
    for (const it of out.items) {
      const k = it.recipe?.key;
      if (!k) continue;
      if (!map.has(k)) map.set(k, []);
      map.get(k).push({ path: it.path, name: it.name });
    }
    return map;
  }

  function runPlan(items) {
    const s = ctx.getSettings();
    return new Promise((resolve) => {
      const p = spawn(s.python, ctx.scriptArgs("create_video.py", ["plan"]), {
        cwd: s.root,
        windowsHide: true,
        env: ctx.pythonEnv(),
      });
      let out = "", err = "";
      p.stdout.setEncoding("utf8").on("data", (d) => { out += d; });
      p.stderr.setEncoding("utf8").on("data", (d) => { err += d; });
      p.on("error", (e) => resolve({ error: `Could not start ${s.python}: ${e.message}` }));
      p.on("close", (code) => {
        try {
          const r = JSON.parse(out.trim().split(/\r?\n/).pop() || "{}");
          resolve(r.error || r.items ? r : { error: `plan failed (exit ${code}): ${err.trim().slice(-400)}` });
        } catch {
          resolve({ error: `plan failed (exit ${code}): ${err.trim().slice(-400)}` });
        }
      });
      p.stdin.end(JSON.stringify({ items }));
    });
  }

  ipcMain.handle("create:plan", (_e, items) => runPlan(items));

  // For each item: its recipe key and any outputs already made from the same recipe.
  ipcMain.handle("create:check", async (_e, items) => {
    const existing = await existingByKey();
    return Promise.all(items.map(async (item) => {
      try {
        const r = await recipeFor(item);
        return { key: r.key, existing: existing.get(r.key) ?? [] };
      } catch (e) {
        return { key: null, existing: [], error: e.message };
      }
    }));
  });

  // Renders the items (already de-duplicated by the UI; checked again here).
  ipcMain.handle("create:run", async (_e, items) => {
    const existing = await existingByKey();
    const todo = [];
    for (const item of items) {
      const recipe = await recipeFor(item);
      if (existing.has(recipe.key)) continue;
      existing.set(recipe.key, []); // same recipe twice in one batch -> once
      todo.push({ ...item, recipe });
    }
    if (!todo.length) return { jobId: null, count: 0 };
    await fsp.mkdir(ctx.tmpDir, { recursive: true });
    const spec = path.join(ctx.tmpDir, `create-${Date.now()}.json`);
    await fsp.writeFile(spec, JSON.stringify({ items: todo }), "utf8");
    // Old spec files are only useful for debugging; keep the last few.
    const old = (await fsp.readdir(ctx.tmpDir)).filter((f) => f.startsWith("create-")).sort().slice(0, -10);
    for (const f of old) fs.rmSync(path.join(ctx.tmpDir, f), { force: true });
    const jobId = ctx.startJob({ script: "create", args: ["render", "--spec", spec] });
    return { jobId, count: todo.length, items: todo.map((t) => ({ input: t.input, key: t.recipe.key })) };
  });
}

module.exports = { register };
