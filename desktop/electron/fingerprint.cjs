// Content fingerprint of a file: sha1 of its size + first and last MiB (20 hex chars).
// Survives renames and copies, changes when the content changes. Must stay identical to
// create_video.fingerprint (Python), which keys the output recipes (.recipes.json) by it.
const crypto = require("node:crypto");
const fsp = require("node:fs/promises");
const path = require("node:path");

const CHUNK = 1024 * 1024;
const cache = new Map();

async function fingerprint(file) {
  const st = await fsp.stat(file);
  const ck = `${file}|${st.size}|${st.mtimeMs}`;
  if (cache.has(ck)) return cache.get(ck);
  const h = crypto.createHash("sha1").update(String(st.size));
  const fh = await fsp.open(file, "r");
  try {
    const head = Buffer.alloc(Math.min(CHUNK, st.size));
    await fh.read(head, 0, head.length, 0);
    h.update(head);
    if (st.size > CHUNK) {
      const tail = Buffer.alloc(Math.min(CHUNK, st.size - CHUNK));
      await fh.read(tail, 0, tail.length, st.size - tail.length);
      h.update(tail);
    }
  } finally {
    await fh.close();
  }
  const fp = h.digest("hex").slice(0, 20);
  cache.set(ck, fp);
  return fp;
}

/** {fingerprint: recipe} from <output dir>/.recipes.json (written by create_video.py). */
async function readRecipes(dir) {
  try {
    const data = JSON.parse(await fsp.readFile(path.join(dir, ".recipes.json"), "utf8"));
    return data && typeof data.recipes === "object" ? data.recipes : {};
  } catch {
    return {};
  }
}

module.exports = { fingerprint, readRecipes };
