// Types for the bridge exposed by electron/preload.cjs.

export type Settings = {
  root: string;
  python: string;
  /** installed app (bundled Python/ffmpeg, working folder in Documents) vs. dev */
  packaged?: boolean;
  bundledPython?: string | null;
};

export type Project = { ok: true; root: string } | { ok: false; error: string; root: string };

export type Script = "create";
export type JobStart = { id: number; script: Script; cmd: string; startedAt: number };
export type JobLog = { id: number; stream: "stdout" | "stderr"; line: string };
export type JobExit = { id: number; code: number | null; error?: string; endedAt: number };
type Check = { ok: boolean; out: string };

export type AssetKind = "backgrounds" | "banners" | "midrolls" | "input" | "output";

export type FileRef = { name: string; fp: string };

/** What an output was made from: output/videos/.recipes.json, by content fingerprint. */
export type Recipe = {
  key: string;
  mode: CreateMode;
  format?: FormatKey;
  input: FileRef | null;
  background: FileRef | null;
  banner: FileRef | null;
  midroll: FileRef | null;
  midroll_at: number | null;
  banner_layout?: BannerLayout | null;
  circle_layout?: CircleLayout | null;
  square_layout?: SquareLayout | null;
  created: string;
};

/** User override of the banner placement: size in % of compose.banner.width, and the
 *  visible top edge in output px (null = the default from config). */
export type BannerLayout = { scale: number; top: number | null };
export const DEFAULT_LAYOUT: BannerLayout = { scale: 100, top: null };

/** User override of the circle (circle format): size in % of compose.circle.diameter, and
 *  the gap between its bottom edge and the frame bottom in px (null = default). */
export type CircleLayout = { scale: number; bottom: number | null; fit?: CircleFit };
export const DEFAULT_CIRCLE: CircleLayout = { scale: 100, bottom: null, fit: "cover" };
/** How the video fills the circle: cover (fills it), contain (whole video inside, black
 *  around), contain_cut (longer side = diameter, corners clipped). */
export type CircleFit = "cover" | "contain" | "contain_cut";

/** The box of the square format: a preset aspect ratio (fits in a compose.square.size
 *  square, times `scale` %) or custom `width` x `height` px; `bottom` = gap below it
 *  (null = default). Always horizontally centred; the video fills it (cover). */
export type SquareAspect = "1:1" | "16:9" | "3:4" | "custom";
/** `radius`: rounded corners in px (0 / missing = sharp). */
export type SquareLayout = { aspect: SquareAspect; scale: number; bottom: number | null; width?: number; height?: number; radius?: number };
export const DEFAULT_SQUARE: SquareLayout = { aspect: "1:1", scale: 100, bottom: null, radius: 0 };

/** A saved positioning setup. `kind` says which setups it fits, e.g. "circle+banner",
 *  "circle" (midroll in a circle) or "full+banner". */
export type Preset = {
  id: string;
  name: string;
  kind: string;
  format: FormatKey;
  circle: CircleLayout | null;
  square?: SquareLayout | null;
  banner: BannerLayout | null;
  created: string;
};

export type CreateMode = "banner" | "midroll";
/** How the input is shown: in a circle over a background, or filling the frame. */
export type FormatKey = "circle" | "square" | "full";

export type CreateItem = {
  mode: CreateMode;
  input: string;
  background: string | null;
  banner: string | null;
  midroll: string | null;
  midroll_at?: number | null;
  banner_layout?: BannerLayout | null;
  circle_layout?: CircleLayout | null;
  square_layout?: SquareLayout | null;
  format?: FormatKey;
};

export type MidrollCandidate = { at: number; silence: [number, number]; in_window: boolean };

/** create_video.py plan output: exact geometry, rule checks, midroll recommendations. */
export type Plan = {
  mode: CreateMode;
  format?: FormatKey;
  midroll_fit?: "contain" | "cover";
  errors: string[];
  warnings: string[];
  input?: { id: string; file: string; duration: number; fps: number; width: number; height: number; has_audio: boolean; silences: [number, number][] };
  fps?: number;
  canvas?: [number, number];
  duration?: number;
  fit?: "contain" | "cover";
  background?: { file: string; kind: "video" | "image"; duration: number | null; offset: number; darken: number; blur: number; motion: string } | null;
  banner?: PlanBanner | null;
  circle?: {
    crop: [number, number, number, number]; diameter: number; pos: [number, number]; center: [number, number]; content: number[];
    fit: CircleFit; inner: [number, number] | null;
    /** for live layout editing in the app */
    base_diameter: number; default_bottom: number; default_center: [number, number]; scale: number; bottom: number;
  } | null;
  square?: PlanSquare | null;
  /** each platform's UI zones (compose.safe_zones), for the preview overlays */
  ui_zones?: Partial<Record<Platform, { name: string; rect: [number, number, number, number] }[]>>;
  midroll?: {
    file: string; duration: number; width: number; height: number; has_audio: boolean;
    at: number; default_at: number; window: [number, number]; candidates: MidrollCandidate[];
    tail_guard: number; min_at: number;
  } | null;
};

export type Platform = "instagram" | "tiktok";

export type PlanSquare = {
  size: [number, number]; pos: [number, number]; rect: [number, number, number, number];
  /** source area shown in the box: [w, h, x, y] */
  crop: [number, number, number, number]; content: [number, number, number, number];
  aspect: SquareAspect; scale: number; bottom: number; radius: number;
  /** for live layout editing in the app */
  base_size: number; default_bottom: number; focus_y: number; default_radius: number;
};

export type PlanBanner = {
  file: string;
  size: [number, number];
  pos: [number, number];
  bbox: number[];
  duration: number;
  area_ratio: number;
  /** for live layout editing in the app */
  src_size: [number, number];
  visible_src: number[];
  base_width: number;
  center_x: number;
  default_top: number;
  scale: number;
  top: number;
  min_area_ratio: number;
};

export type CreateEvent = { type: "item" | "progress"; index: number; status?: "rendering" | "done" | "failed"; pct?: number; path?: string; error?: string };

export type Asset = {
  name: string;
  path: string;
  size: number;
  mtime: number;
  type: "video" | "image";
  /** false = Chromium can't decode it (e.g. ProRes); use assetPreview() for a WebM copy */
  playable: boolean;
  /** outputs made by create_video.py */
  recipe: Recipe | null;
  info: {
    container: string;
    duration: number | null;
    bitRate: number | null;
    width: number | null;
    height: number | null;
    fps: number | null;
    videoCodec: string | null;
    videoCodecLong: string | null;
    pixFmt: string | null;
    alpha: boolean;
    audio: { codec: string; channels: number | null; sampleRate: number | null } | null;
  } | null;
};

export type AssetList = {
  kind: AssetKind;
  dir: string;
  exists: boolean;
  exts: string[];
  items: Asset[];
};

type Api = {
  getSettings(): Promise<Settings>;
  setSettings(patch: Partial<Settings>): Promise<Settings>;
  chooseRoot(): Promise<Settings>;
  loadProject(): Promise<Project>;
  readConfig(): Promise<{ file: string; text: string }>;
  writeConfig(text: string): Promise<{ ok: boolean; error?: string }>;
  checkEnv(): Promise<{ python: Check; modules: Check; ffmpeg: Check; ffprobe: Check }>;
  runJob(req: { script: Script; args?: string[] }): Promise<number>;
  cancelJob(): Promise<boolean>;
  activeJob(): Promise<number | null>;
  onJobStart(cb: (e: JobStart) => void): () => void;
  onJobLog(cb: (e: JobLog) => void): () => void;
  onJobExit(cb: (e: JobExit) => void): () => void;
  onJobEvent(cb: (e: { id: number; script: Script; event: CreateEvent }) => void): () => void;
  listPresets(): Promise<Preset[]>;
  savePreset(p: Omit<Preset, "id" | "created">): Promise<{ ok: boolean; error?: string; preset?: Preset }>;
  deletePreset(id: string): Promise<{ ok: boolean }>;
  planCreate(items: CreateItem[]): Promise<{ items?: Plan[]; error?: string }>;
  checkCreate(items: CreateItem[]): Promise<{ key: string | null; existing: { path: string; name: string }[]; error?: string }[]>;
  runCreate(items: CreateItem[]): Promise<{ jobId: number | null; count: number; items?: { input: string; key: string }[] }>;
  listAssets(kind: AssetKind): Promise<AssetList>;
  addAssets(kind: AssetKind): Promise<{ added: string[]; rejected: string[] }>;
  addAssetPaths(kind: AssetKind, paths: string[]): Promise<{ added: string[]; rejected: string[] }>;
  deleteAsset(kind: AssetKind, file: string): Promise<{ deleted: boolean }>;
  deleteAssets(kind: AssetKind, files: string[]): Promise<{ deleted: string[]; failed: { file: string; error: string }[]; cancelled?: boolean }>;
  /** `name` is the new name without extension; returns the new path or a user-facing error. */
  renameAsset(kind: AssetKind, file: string, name: string): Promise<{ file?: string; error?: string }>;
  assetPreview(file: string): Promise<{ file?: string; converted?: boolean; error?: string }>;
  openAssetDir(kind: AssetKind): Promise<string>;
  pathForFile(file: File): string;
  openPath(p: string): Promise<string>;
  reveal(p: string): Promise<void>;
};

declare global {
  interface Window { api: Api }
}

export const api = window.api;

/** URL for a local file served by the media:// protocol; `v` busts the cache after re-renders. */
export const mediaUrl = (file: string, v?: number | null) =>
  `media://file/${encodeURIComponent(file)}${v ? `?v=${Math.round(v)}` : ""}`;

export const fmtDuration = (s: number) => {
  const m = Math.floor(s / 60);
  const sec = s - m * 60;
  return m ? `${m}:${sec.toFixed(1).padStart(4, "0")}` : `${sec.toFixed(1)}s`;
};
