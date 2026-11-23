import { useEffect, useState } from "react";
import { api, fmtDuration, mediaUrl, type Asset } from "../../api";
import { stemOf } from "../MediaLibrary";

/** URL to show/play an asset (WebM preview copy when Chromium can't decode it); null = none. */
export function useAssetSrc(asset: Asset | null | undefined) {
  const direct = asset && (asset.type === "image" || asset.playable) ? mediaUrl(asset.path, asset.mtime) : null;
  const [converted, setConverted] = useState<{ path: string; src?: string; error?: string } | null>(null);
  useEffect(() => {
    if (!asset || direct) return;
    let alive = true;
    setConverted(null);
    api.assetPreview(asset.path).then((r) => {
      if (alive) setConverted({ path: asset.path, src: r.file ? mediaUrl(r.file) : undefined, error: r.error });
    });
    return () => {
      alive = false;
    };
  }, [asset?.path, asset?.mtime, direct]);
  if (!asset) return { src: null, converting: false };
  if (direct) return { src: direct, converting: false };
  const c = converted?.path === asset.path ? converted : null;
  return { src: c?.src ?? null, converting: !c, error: c?.error };
}

export function Thumb({ asset, checker }: { asset: Asset; checker?: boolean }) {
  const { src, converting, error } = useAssetSrc(asset);
  return (
    <div className={`thumb ${checker ? "checker" : ""}`}>
      {src ? (
        asset.type === "image" ? (
          <img src={src} alt="" draggable={false} />
        ) : (
          // #t= shows a still frame without playing
          <video src={`${src}#t=0.5`} muted preload="metadata" playsInline />
        )
      ) : converting ? (
        <span className="spinner" />
      ) : (
        <span className="muted small" title={error}>⚠</span>
      )}
    </div>
  );
}

type Props = {
  title: string;
  items: Asset[] | undefined;
  value: string | null;
  onChange: (path: string | null) => void;
  /** show a "None" choice (optional background in midroll mode) */
  noneLabel?: string;
  required?: boolean;
  checker?: boolean;
  emptyText: string;
  onManage: () => void;
};

export default function AssetPicker({ title, items, value, onChange, noneLabel, required, checker, emptyText, onManage }: Props) {
  const selected = items?.find((a) => a.path === value);
  return (
    <section className="picker">
      <header className="picker-head">
        <span className="picker-title">
          {title}
          {required && !value && <span className="req">required</span>}
        </span>
        <span className="picker-value" title={selected?.name}>
          {selected ? stemOf(selected.name) : value === null && noneLabel ? noneLabel : ""}
        </span>
      </header>
      {!items ? (
        <div className="picker-empty muted small">Loading…</div>
      ) : items.length === 0 && !noneLabel ? (
        <div className="picker-empty small">
          <span className="muted">{emptyText}</span>
          <button className="btn ghost sm" onClick={onManage}>Add in Assets</button>
        </div>
      ) : (
        <div className="picker-row">
          {noneLabel && (
            <button className={`pick none ${value === null ? "sel" : ""}`} onClick={() => onChange(null)}>
              <div className="thumb none-thumb">∅</div>
              <div className="pick-name">{noneLabel}</div>
            </button>
          )}
          {items.map((a) => (
            <button
              key={a.path}
              className={`pick ${a.path === value ? "sel" : ""}`}
              onClick={() => onChange(a.path === value && !required ? null : a.path)}
              title={a.name}
            >
              <Thumb asset={a} checker={checker} />
              {a.type === "video" && a.info?.duration != null && <span className="pick-dur">{fmtDuration(a.info.duration)}</span>}
              <div className="pick-name">{stemOf(a.name)}</div>
            </button>
          ))}
          {items.length === 0 && <div className="picker-empty muted small">{emptyText}</div>}
        </div>
      )}
    </section>
  );
}
