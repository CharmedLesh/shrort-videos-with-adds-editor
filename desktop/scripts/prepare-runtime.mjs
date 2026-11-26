// Downloads the runtime the installer bundles, into desktop/vendor/ (once; cached):
//   vendor/python/   Python embeddable (Windows x64) + numpy, pyyaml, pillow
//   vendor/ffmpeg/   ffmpeg.exe + ffprobe.exe (+ their DLLs)
// The installed app uses these instead of anything on the user's PC.
//
//   node scripts/prepare-runtime.mjs            (run by `npm run dist`)
//   node scripts/prepare-runtime.mjs --force    (download again)
//
// Needs a Python with pip on PATH (or in $PYTHON) to fetch the packages' wheels;
// they are downloaded for the bundled Python's version, not the local one.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PYTHON_VERSION = "3.12.10";
const PY_TAG = "312"; // python312.zip / python312._pth
const PACKAGES = ["numpy", "pyyaml", "pillow"];
const FFMPEG_URL = "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-n9.0-latest-win64-gpl-shared-9.0.zip";
const PYTHON_URL = `https://www.python.org/ftp/python/${PYTHON_VERSION}/python-${PYTHON_VERSION}-embed-amd64.zip`;

const here = path.dirname(fileURLToPath(import.meta.url));
const vendor = path.resolve(here, "..", "vendor");
const downloads = path.join(vendor, ".downloads");
const force = process.argv.includes("--force");
const stamp = JSON.stringify({ PYTHON_VERSION, PACKAGES, FFMPEG_URL });
const stampFile = path.join(vendor, ".stamp.json");

if (process.platform !== "win32") {
  console.error("The bundled runtime is for Windows builds; run this on Windows.");
  process.exit(1);
}

async function download(url, file) {
  if (fs.existsSync(file) && !force) return file;
  console.log(`download ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const tmp = `${file}.part`;
  fs.writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
  fs.renameSync(tmp, file);
  return file;
}

const unzip = (zip, dir) => {
  fs.mkdirSync(dir, { recursive: true });
  // Windows' own bsdtar (reads zip); a GNU tar first on PATH (Git Bash) would not.
  const tar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  execFileSync(tar, ["-xf", zip, "-C", dir], { stdio: "inherit" });
};

async function preparePython() {
  const dir = path.join(vendor, "python");
  fs.rmSync(dir, { recursive: true, force: true });
  unzip(await download(PYTHON_URL, path.join(downloads, path.basename(PYTHON_URL))), dir);
  // Embedded Python takes sys.path only from this file (not from the script's folder):
  // add the site-packages and the pipeline scripts (resources/pipeline, next to python/).
  fs.writeFileSync(path.join(dir, `python${PY_TAG}._pth`),
    [`python${PY_TAG}.zip`, ".", "Lib\\site-packages", "..\\pipeline", ""].join("\r\n"));
  const target = path.join(dir, "Lib", "site-packages");
  const py = process.env.PYTHON || "python";
  console.log(`pip: ${PACKAGES.join(", ")} for Python ${PYTHON_VERSION}`);
  execFileSync(py, ["-m", "pip", "install", "--disable-pip-version-check", "--no-compile", "--target", target,
    "--platform", "win_amd64", "--python-version", PYTHON_VERSION.split(".").slice(0, 2).join("."),
    "--implementation", "cp", "--only-binary=:all:", ...PACKAGES], { stdio: "inherit" });
  fs.rmSync(path.join(target, "bin"), { recursive: true, force: true }); // console scripts (unused)
}

async function prepareFfmpeg() {
  const dir = path.join(vendor, "ffmpeg");
  const tmp = path.join(downloads, "ffmpeg");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
  unzip(await download(FFMPEG_URL, path.join(downloads, path.basename(FFMPEG_URL))), tmp);
  const bin = path.join(tmp, fs.readdirSync(tmp)[0], "bin");
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(bin)) {
    if (f === "ffplay.exe") continue; // not used
    fs.copyFileSync(path.join(bin, f), path.join(dir, f));
  }
  const license = path.join(tmp, fs.readdirSync(tmp)[0], "LICENSE.txt");
  if (fs.existsSync(license)) fs.copyFileSync(license, path.join(dir, "LICENSE.txt"));
  fs.rmSync(tmp, { recursive: true, force: true });
}

function verify() {
  const py = path.join(vendor, "python", "python.exe");
  const out = execFileSync(py, ["-c", "import sys, numpy, yaml, PIL; print(sys.version.split()[0], 'numpy', numpy.__version__, 'Pillow', PIL.__version__)"]).toString().trim();
  const ff = execFileSync(path.join(vendor, "ffmpeg", "ffmpeg.exe"), ["-hide_banner", "-version"]).toString().split(/\r?\n/)[0];
  execFileSync(path.join(vendor, "ffmpeg", "ffprobe.exe"), ["-hide_banner", "-version"]);
  console.log(`runtime ok: Python ${out} | ${ff}`);
}

fs.mkdirSync(downloads, { recursive: true });
const current = fs.existsSync(stampFile) && fs.readFileSync(stampFile, "utf8") === stamp
  && fs.existsSync(path.join(vendor, "python", "python.exe")) && fs.existsSync(path.join(vendor, "ffmpeg", "ffmpeg.exe"));
if (current && !force) {
  console.log("runtime already prepared (vendor/); --force to redo");
} else {
  await preparePython();
  await prepareFfmpeg();
  fs.writeFileSync(stampFile, stamp);
}
verify();
