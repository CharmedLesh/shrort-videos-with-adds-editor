import { useCallback, useEffect, useRef, useState } from "react";
import { describeSquare } from "./create/PresetBar";
import { api, fmtDuration, mediaUrl, type Asset, type AssetKind, type AssetList } from "../api";

export type KindDef = { key: AssetKind; label: string; singular: string; hint: string };

export const ASSET_KINDS: KindDef[] = [
  { key: "backgrounds", label: "Backgrounds", singular: "background", hint: "Decorative loops or stills behind the circle. One is picked per video." },
  { key: "banners", label: "Banners", singular: "banner", hint: "Animated .mov with alpha, placed over the video." },
  { key: "midrolls", label: "Midrolls", singular: "midroll", hint: "Short ad videos for the midroll version (next pipeline step)." },
];

export const OUTPUT_KINDS: KindDef[] = [
  { key: "output", label: "Output videos", singular: "video", hint: "Videos made in Create video. Each file remembers the input and assets it was made from." },
];

export const INPUT_KINDS: KindDef[] = [
  { key: "input", label: "Input videos", singular: "video", hint: "Short videos the pipeline turns into shorts." },
];

// Per-viewer conveniences; storage may be unavailable, so never depend on it.
export const store = {
  get(key: string, fallback: string) {
    try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
  },
  set(key: string, value: string) {
    try { localStorage.setItem(key, value); } catch {}
  },
};

type Props = {
  title: string;
  kinds: KindDef[];
  storageKey: string;
  /** false hides "Add" and drag & drop (the Output tab) */
  canAdd?: boolean;
  /** select this file when it changes (e.g. "Open in Output" from Create video) */
  focusPath?: string | null;
};

/** Folder-backed media grid with sub-tabs (one per kind), detail panel, add/delete and volume. */
export default function MediaLibrary({ title, kinds: KINDS, storageKey, canAdd = true, focusPath }: Props) {
  const [kind, setKind] = useState<AssetKind>(() => {
    const saved = store.get(`${storageKey}.kind`, KINDS[0].key) as AssetKind;
    return KINDS.some((k) => k.key === saved) ? saved : KINDS[0].key;
  });
  const [lists, setLists] = useState<Partial<Record<AssetKind, AssetList>>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [volume, setVolume] = useState(() => Number(store.get("assets.volume", "0.7")));
  const [muted, setMuted] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const dragDepth = useRef(0);

  const load = useCallback(async (k: AssetKind) => {
    const l = await api.listAssets(k);
    setLists((prev) => ({ ...prev, [k]: l }));
    return l;
  }, []);

  // Load all three so the sub-tab counts are right, then keep them fresh on focus.
  useEffect(() => {
    KINDS.forEach((k) => load(k.key));
    const onFocus = () => KINDS.forEach((k) => load(k.key));
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [load, KINDS]);

  useEffect(() => store.set(`${storageKey}.kind`, kind), [kind, storageKey]);
  useEffect(() => store.set("assets.volume", String(volume)), [volume]);
  useEffect(() => setSelected(null), [kind]);

  // Checkbox selection (for deleting several files), separate from the open detail panel.
  const [checked, setChecked] = useState<Set<string>>(new Set());
  useEffect(() => setChecked(new Set()), [kind]);
  const items = lists[kind]?.items;
  useEffect(() => {
    // forget files that are gone (deleted/renamed outside)
    if (items) setChecked((prev) => new Set([...prev].filter((p) => items.some((a) => a.path === p))));
  }, [items]);
  const toggleCheck = (p: string) =>
    setChecked((prev) => {
      const next = new Set(prev);
      next.has(p) ? next.delete(p) : next.add(p);
      return next;
    });
  useEffect(() => {
    if (focusPath) {
      setSelected(focusPath);
      load(kind);
    }
  }, [focusPath]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setSelected(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  const list = lists[kind];
  const meta = KINDS.find((k) => k.key === kind)!;
  const asset = list?.items.find((a) => a.path === selected) ?? null;

  const report = (r: { added: string[]; rejected: string[] }) => {
    if (!r.added.length && !r.rejected.length) return;
    setToast(
      [r.added.length && `Added ${r.added.length} file(s)`, r.rejected.length && `ignored ${r.rejected.length} (wrong type)`]
        .filter(Boolean)
        .join(", "),
    );
  };

  const add = async () => {
    const r = await api.addAssets(kind);
    report(r);
    const l = await load(kind);
    if (r.added.length === 1) setSelected(l.items.find((a) => a.name === r.added[0])?.path ?? null);
  };

  const remove = async (a: Asset) => {
    const r = await api.deleteAsset(kind, a.path);
    if (r.deleted) {
      setSelected(null);
      setToast(`Moved "${a.name}" to the Recycle Bin`);
      await load(kind);
    }
  };

  const removeChecked = async () => {
    const files = [...checked];
    const r = await api.deleteAssets(kind, files);
    if (r.cancelled) return;
    if (selected && r.deleted.includes(selected)) setSelected(null);
    setChecked(new Set(r.failed.map((f) => f.file)));
    setToast(
      `Moved ${r.deleted.length} file${r.deleted.length === 1 ? "" : "s"} to the Recycle Bin` +
        (r.failed.length ? `; ${r.failed.length} could not be deleted (in use?)` : ""),
    );
    await load(kind);
  };

  const rename = async (a: Asset, name: string) => {
    const r = await api.renameAsset(kind, a.path, name);
    if (r.error) {
      setToast(`Not renamed: ${r.error}`);
      return false;
    }
    if (r.file && r.file !== a.path) {
      setSelected(r.file);
      await load(kind);
    }
    return true;
  };

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
    if (!paths.length) return;
    report(await api.addAssetPaths(kind, paths));
    await load(kind);
  };

  return (
    <div
      className="assets"
      onDragEnter={(e) => {
        if (!canAdd || ![...e.dataTransfer.types].includes("Files")) return;
        dragDepth.current++;
        setDragging(true);
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (!dragDepth.current) setDragging(false);
      }}
      onDragOver={(e) => canAdd && e.preventDefault()}
      onDrop={(e) => canAdd && onDrop(e)}
    >
      <div className="toolbar">
        <div>
          <h1>{title}</h1>
          <div className="muted small">{meta.hint}</div>
        </div>
        <span className="spacer" />
        <VolumeControl volume={volume} muted={muted} onVolume={setVolume} onMuted={setMuted} />
        <button className="btn ghost" onClick={() => api.openAssetDir(kind)}>
          Open folder
        </button>
        {canAdd && (
          <button className="btn primary" onClick={add}>
            + Add {meta.singular}
          </button>
        )}
      </div>

      <div className="subtabs">
        {KINDS.length === 1 ? (
          <span className="subtab active">
            {meta.label}
            <span className="count">{list?.items.length ?? "…"}</span>
          </span>
        ) : KINDS.map((k) => (
          <button key={k.key} className={`subtab ${kind === k.key ? "active" : ""}`} onClick={() => setKind(k.key)}>
            {k.label}
            <span className="count">{lists[k.key]?.items.length ?? "…"}</span>
          </button>
        ))}
        <span className="spacer" />
        {checked.size > 0 ? (
          <div className="select-bar">
            <span className="small">{checked.size} selected</span>
            {list && checked.size < list.items.length && (
              <button className="btn ghost sm" onClick={() => setChecked(new Set(list.items.map((a) => a.path)))}>
                Select all
              </button>
            )}
            <button className="btn ghost sm" onClick={() => setChecked(new Set())}>Clear</button>
            <button className="btn danger sm" onClick={removeChecked}>Delete ({checked.size})</button>
          </div>
        ) : (
          list && <span className="muted small mono path" title={list.dir}>{list.dir}</span>
        )}
      </div>

      <div className="split">
        <div className="asset-grid-wrap">
          {!list ? (
            <div className="empty">Loading…</div>
          ) : list.items.length === 0 ? (
            <div className="empty">
              <h2>No {meta.label.toLowerCase()} yet</h2>
              <p>
                {canAdd ? (
                  <>
                    {list.exists ? "The folder is empty." : "The folder doesn't exist yet; it is created when you add a file."}
                    <br />
                    Accepted: {list.exts.join(" ")}. You can also drag files here.
                  </>
                ) : (
                  "Videos you create in the Create video tab appear here."
                )}
              </p>
              {canAdd && (
                <button className="btn primary" onClick={add}>
                  + Add {meta.singular}
                </button>
              )}
            </div>
          ) : (
            <div className="asset-grid">
              {list.items.map((a) => (
                <div key={`${a.path}${a.mtime}`} className={`tile-wrap ${checked.has(a.path) ? "checked" : ""}`}>
                  <AssetTile
                    asset={a}
                    checker={kind === "banners"}
                    selected={a.path === selected}
                    onClick={() => setSelected(a.path === selected ? null : a.path)}
                  />
                  <label className="tile-check" title={checked.has(a.path) ? "Unselect" : "Select"}>
                    <input
                      type="checkbox"
                      checked={checked.has(a.path)}
                      onChange={() => toggleCheck(a.path)}
                      aria-label={`Select ${a.name}`}
                    />
                  </label>
                </div>
              ))}
            </div>
          )}
        </div>

        {asset && (
          <AssetDetail
            key={`${asset.path}${asset.mtime}`}
            asset={asset}
            onRename={(name) => rename(asset, name)}
            kind={kind}
            volume={volume}
            muted={muted}
            onVolume={setVolume}
            onMuted={setMuted}
            onClose={() => setSelected(null)}
            onDelete={() => remove(asset)}
          />
        )}
      </div>

      {dragging && (
        <div className="drop-overlay">
          <div>
            Drop to add to <b>{meta.label}</b>
            <div className="muted small">{list?.exts.join(" ")}</div>
          </div>
        </div>
      )}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

export function VolumeControl(props: { volume: number; muted: boolean; onVolume: (v: number) => void; onMuted: (m: boolean) => void }) {
  const { volume, muted, onVolume, onMuted } = props;
  const silent = muted || volume === 0;
  return (
    <div className="volume" title="Volume of the selected video">
      <button className="icon-btn" onClick={() => onMuted(!muted)} aria-label={silent ? "Unmute" : "Mute"}>
        <SpeakerIcon level={silent ? 0 : volume < 0.5 ? 1 : 2} />
      </button>
      <input
        type="range"
        min={0}
        max={1}
        step={0.01}
        value={muted ? 0 : volume}
        style={{ "--fill": `${(muted ? 0 : volume) * 100}%` } as React.CSSProperties}
        onChange={(e) => {
          onVolume(Number(e.target.value));
          if (muted) onMuted(false);
        }}
      />
      <span className="mono small vol-num">{Math.round((muted ? 0 : volume) * 100)}%</span>
    </div>
  );
}

export function SpeakerIcon({ level }: { level: 0 | 1 | 2 }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M11 5 6 9H2v6h4l5 4V5z" fill="currentColor" />
      {level === 0 && <path d="m23 9-6 6M17 9l6 6" />}
      {level >= 1 && <path d="M15.5 8.5a5 5 0 0 1 0 7" />}
      {level >= 2 && <path d="M19 5a10 10 0 0 1 0 14" />}
    </svg>
  );
}

/** Resolves the URL to play: the file itself, or a WebM preview copy made by ffmpeg. */
export function usePlayableSrc(asset: Asset) {
  const [state, setState] = useState<{ src?: string; error?: string; converting?: boolean }>(() =>
    asset.type === "image" || asset.playable ? { src: mediaUrl(asset.path, asset.mtime) } : { converting: true },
  );
  useEffect(() => {
    if (asset.type === "image" || asset.playable) return;
    let alive = true;
    api.assetPreview(asset.path).then((r) => {
      if (!alive) return;
      setState(r.file ? { src: mediaUrl(r.file) } : { error: r.error ?? "preview failed" });
    });
    return () => {
      alive = false;
    };
  }, [asset.path, asset.mtime, asset.playable, asset.type]);
  return state;
}

type MediaProps = {
  asset: Asset;
  src: string;
  tile?: boolean;
  volume?: number;
  muted?: boolean;
  /** player's own volume/mute control changed -> keep the app slider in sync */
  onVolumeChange?: (volume: number, muted: boolean) => void;
};

function Media({ asset, src, tile, volume, muted, onVolumeChange }: MediaProps) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const v = ref.current;
    if (!v || tile) return;
    v.volume = volume ?? 1;
    v.muted = !!muted;
  }, [volume, muted, tile]);

  if (asset.type === "image") return <img src={src} alt={asset.name} draggable={false} />;
  return tile ? (
    <video ref={ref} src={src} autoPlay muted loop playsInline preload="metadata" />
  ) : (
    <video
      ref={ref}
      src={src}
      autoPlay
      loop
      controls
      playsInline
      controlsList="nodownload"
      disablePictureInPicture
      onVolumeChange={(e) => onVolumeChange?.(e.currentTarget.volume, e.currentTarget.muted)}
    />
  );
}

function AssetTile({ asset, checker, selected, onClick }: { asset: Asset; checker: boolean; selected: boolean; onClick: () => void }) {
  const { src, error, converting } = usePlayableSrc(asset);
  const i = asset.info;
  return (
    <button className={`tile ${selected ? "sel" : ""}`} onClick={onClick} title={asset.name}>
      <div className={`tile-media ${checker ? "checker" : ""}`}>
        {src ? (
          <Media asset={asset} src={src} tile />
        ) : (
          <div className="tile-msg">{converting ? <><span className="spinner" />Preparing preview…</> : `⚠ ${error}`}</div>
        )}
        {asset.type === "video" && i?.duration != null && <span className="tag dur-tag">{fmtDuration(i.duration)}</span>}
        {selected && asset.type === "video" && (
          <span className="tag sound-tag">
            <SpeakerIcon level={2} />
          </span>
        )}
      </div>
      <div className="tile-name">{stemOf(asset.name)}</div>
      <div className="tile-sub muted small">
        {[i?.width && `${i.width}×${i.height}`, asset.type === "image" ? "image" : i?.videoCodec?.split(" ")[0], fmtSize(asset.size)]
          .filter(Boolean)
          .join(" · ")}
      </div>
    </button>
  );
}

function AssetDetail(props: {
  asset: Asset;
  kind: AssetKind;
  volume: number;
  muted: boolean;
  onClose: () => void;
  onDelete: () => void;
  onVolume: (v: number) => void;
  onMuted: (m: boolean) => void;
  onRename: (name: string) => Promise<boolean>;
}) {
  const { asset: a, kind, volume, muted, onClose, onDelete, onRename, onVolume, onMuted } = props;
  const { src, error, converting } = usePlayableSrc(a);
  const i = a.info;
  const ext = a.name.split(".").pop()?.toUpperCase();

  const rows: [string, React.ReactNode][] = [
    ["Format", <>{ext} <span className="muted">· {i?.container ?? "unknown"}</span></>],
    ["Resolution", i?.width ? `${i.width} × ${i.height}${aspect(i.width, i.height!)}` : "—"],
  ];
  if (a.type === "video") {
    rows.push(
      ["Duration", i?.duration != null ? `${fmtDuration(i.duration)} (${i.duration.toFixed(2)} s)` : "—"],
      ["Frame rate", i?.fps ? `${i.fps} fps` : "—"],
      ["Video", <span title={i?.videoCodecLong ?? ""}>{i?.videoCodec ?? "—"}{i?.pixFmt && <span className="muted"> · {i.pixFmt}</span>}</span>],
      ["Alpha", i?.alpha ? <span className="ok-text">yes (transparent)</span> : "no"],
      ["Audio", i?.audio ? `${i.audio.codec}${i.audio.channels ? `, ${i.audio.channels === 1 ? "mono" : i.audio.channels === 2 ? "stereo" : `${i.audio.channels} ch`}` : ""}${i.audio.sampleRate ? `, ${i.audio.sampleRate / 1000} kHz` : ""}` : <span className="muted">none</span>],
    );
    if (i?.bitRate) rows.push(["Bitrate", `${(i.bitRate / 1e6).toFixed(1)} Mb/s`]);
  }
  rows.push(["Size", fmtSize(a.size)], ["Modified", new Date(a.mtime).toLocaleString()]);
  const r = a.recipe;
  const recipeRows: [string, React.ReactNode][] = r
    ? [
        ["Type", r.mode === "midroll" ? `Midroll at ${fmtDuration(r.midroll_at ?? 0)}` : "Banner"],
        ["Format", { circle: "Circle", square: "Square", full: "Full frame" }[r.format ?? (r.background ? "circle" : "full")] ?? r.format],
        ...(r.format === "square"
          ? ([["Video box", r.square_layout ? describeSquare(r.square_layout) : "1:1 100%"]] as [string, React.ReactNode][])
          : []),
        ...((r.format ?? (r.background ? "circle" : "full")) === "circle"
          ? ([["Circle", r.circle_layout
              ? `${r.circle_layout.scale}%${r.circle_layout.bottom != null ? `, bottom ${r.circle_layout.bottom}px` : ""}${r.circle_layout.fit && r.circle_layout.fit !== "cover" ? `, ${r.circle_layout.fit === "contain" ? "contain" : "contain (cut)"}` : ""}`
              : "default"]] as [string, React.ReactNode][])
          : []),
        ["Input", r.input?.name ?? "—"],
        ["Background", r.background?.name ?? <span className="muted">none</span>],
        r.mode === "midroll" ? ["Midroll", r.midroll?.name ?? "—"] : ["Banner", r.banner?.name ?? "—"],
        ...(r.mode === "banner"
          ? ([["Banner layout", r.banner_layout
              ? `${r.banner_layout.scale}%${r.banner_layout.top != null ? `, top ${r.banner_layout.top}px` : ""}`
              : "default"]] as [string, React.ReactNode][])
          : []),
        ["Created", r.created ? new Date(r.created).toLocaleString() : "—"],
      ]
    : [];

  return (
    <aside className="detail">
      <header className="detail-head">
        <EditableName name={stemOf(a.name)} onSubmit={onRename} />
        <button className="btn ghost sm" onClick={onClose} title="Close (Esc)">✕</button>
      </header>

      <div className={`stage ${kind === "banners" ? "checker" : ""}`}>
        {src ? (
          <Media
            asset={a}
            src={src}
            volume={volume}
            muted={muted}
            onVolumeChange={(v, m) => {
              onVolume(v);
              onMuted(m);
            }}
          />
        ) : (
          <div className="tile-msg">{converting ? <><span className="spinner" />Preparing preview…</> : `⚠ ${error}`}</div>
        )}
      </div>
      {!a.playable && a.type === "video" && (
        <div className="muted small">
          Playing a lightweight WebM copy: Chromium can't decode {i?.videoCodec?.split(" ")[0] ?? "this codec"} directly. The original file is untouched.
        </div>
      )}
      {kind === "backgrounds" && a.type === "video" && i?.audio && (
        <div className="muted small">The pipeline never uses a background's audio.</div>
      )}

      <dl className="facts">
        {rows.map(([k, v]) => (
          <div key={k} style={{ display: "contents" }}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>

      {recipeRows.length > 0 && (
        <>
          <div className="section-label">Made from</div>
          <dl className="facts">
            {recipeRows.map(([k, v]) => (
              <div key={k} style={{ display: "contents" }}>
                <dt>{k}</dt>
                <dd className="ellipsis" title={typeof v === "string" ? v : undefined}>{v}</dd>
              </div>
            ))}
          </dl>
          <div className="muted small">Names as they were when the video was made.</div>
        </>
      )}

      <div className="detail-actions">
        <button className="btn ghost sm" onClick={() => api.reveal(a.path)}>Show in folder</button>
        <span className="spacer" />
        <button className="btn danger" onClick={onDelete}>Delete</button>
      </div>
    </aside>
  );
}

export const stemOf = (name: string) => name.replace(/\.[^.]+$/, "");

/** Click to edit; Enter or clicking away saves, Escape cancels. */
function EditableName({ name, onSubmit }: { name: string; onSubmit: (name: string) => Promise<boolean> }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);
  const [saving, setSaving] = useState(false);
  const done = useRef(false); // Enter triggers blur too; submit only once

  useEffect(() => setValue(name), [name]);

  const start = () => {
    done.current = false;
    setValue(name);
    setEditing(true);
  };

  const commit = async () => {
    if (done.current) return;
    done.current = true;
    const next = value.trim();
    if (!next || next === name) {
      setEditing(false);
      setValue(name);
      return;
    }
    setSaving(true);
    const ok = await onSubmit(next);
    setSaving(false);
    setEditing(false);
    if (!ok) setValue(name);
  };

  if (!editing) {
    return (
      <button className="detail-title name-btn" onClick={start} title="Click to rename">
        <span className="name-text">{name}</span>
        <svg className="pencil" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
        </svg>
      </button>
    );
  }
  return (
    <input
      className="input name-input"
      value={value}
      autoFocus
      disabled={saving}
      spellCheck={false}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        e.stopPropagation(); // keep Escape from closing the panel
        if (e.key === "Enter") commit();
        if (e.key === "Escape") {
          done.current = true;
          setValue(name);
          setEditing(false);
        }
      }}
    />
  );
}

export function fmtSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function aspect(w: number, h: number) {
  const known: [number, string][] = [[9 / 16, "9:16"], [16 / 9, "16:9"], [1, "1:1"], [4 / 5, "4:5"], [3 / 4, "3:4"], [4 / 3, "4:3"]];
  const hit = known.find(([r]) => Math.abs(w / h - r) < 0.01);
  return hit ? ` (${hit[1]})` : "";
}
