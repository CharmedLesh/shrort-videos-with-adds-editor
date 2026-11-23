import { useEffect, useRef, useState } from "react";
import type { BannerLayout, PlanBanner, Platform } from "../../api";

export type BannerGeo = { pos: [number, number]; size: [number, number]; bbox: [number, number, number, number] };

const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);

/** Same math as create_video.banner_layout_geometry (layout.banner_geometry +
 *  banner_center_for_top), so the preview follows the controls instantly; the plan
 *  from Python re-checks the rules a moment later. */
export function bannerGeo(b: PlanBanner, lay: BannerLayout): BannerGeo {
  const [sw, sh] = b.src_size;
  const vb = b.visible_src;
  const width = (b.base_width * lay.scale) / 100;
  const w = even(width);
  const h = even((width * sh) / sw);
  const sx = w / sw;
  const sy = h / sh;
  const top = lay.top ?? b.default_top;
  const x = Math.round(b.center_x - w / 2);
  const y = Math.round(top) - Math.floor(vb[1] * sy);
  return {
    pos: [x, y],
    size: [w, h],
    bbox: [x + Math.floor(vb[0] * sx), y + Math.floor(vb[1] * sy), x + Math.ceil(vb[2] * sx), y + Math.ceil(vb[3] * sy)],
  };
}

/** Visible share of the frame, like layout.geometry_checks (bbox clipped to the frame). */
export function areaRatio(bbox: number[], W: number, H: number) {
  const w = Math.max(0, Math.min(W, bbox[2]) - Math.max(0, bbox[0]));
  const h = Math.max(0, Math.min(H, bbox[3]) - Math.max(0, bbox[1]));
  return (w * h) / (W * H);
}

type Props = {
  banner: PlanBanner | null | undefined;
  canvas: [number, number] | undefined;
  value: BannerLayout;
  onChange: (v: BannerLayout) => void;
  highlight: boolean;
  onHighlight: (v: boolean) => void;
  zones: Partial<Record<Platform, boolean>>;
  onZones: (v: Partial<Record<Platform, boolean>>) => void;
};

export default function BannerLayoutControls({ banner, canvas, value, onChange, highlight, onHighlight, zones, onZones }: Props) {
  if (!banner || !canvas) {
    return (
      <section className="layout-box">
        <div className="section-label">Banner layout</div>
        <div className="muted small row"><span className="spinner" /> Measuring the banner…</div>
      </section>
    );
  }
  const [W, H] = canvas;
  const geo = bannerGeo(banner, value);
  const ratio = areaRatio(geo.bbox, W, H);
  const ok = ratio >= banner.min_area_ratio;
  const top = value.top ?? banner.default_top;
  const isDefault = value.scale === 100 && value.top == null;
  // Snap back to "default" when the user types the default top, so the recipe stays default.
  const setTop = (t: number) => onChange({ ...value, top: Math.round(t) === banner.default_top ? null : Math.round(t) });
  const setScale = (s: number) => onChange({ ...value, scale: Math.round(Math.max(5, Math.min(500, s)) * 10) / 10 });

  return (
    <section className="layout-box">
      <div className="row">
        <div className="section-label">Banner layout</div>
        <span className="spacer" />
        {!isDefault && (
          <button className="link-btn" onClick={() => onChange({ scale: 100, top: null })}>Reset</button>
        )}
      </div>

      <label className="ctl">
        <span className="ctl-name">Size</span>
        <input type="range" min={25} max={250} step={1} value={value.scale} onChange={(e) => setScale(Number(e.target.value))} />
        <span className="ctl-num">
          <NumberField value={value.scale} min={5} max={500} decimals={1} onCommit={setScale} label="Banner size in %" />
          %
        </span>
      </label>

      <label className="ctl">
        <span className="ctl-name">Top</span>
        <input type="range" min={0} max={H - 100} step={1} value={top} onChange={(e) => setTop(Number(e.target.value))} />
        <span className="ctl-num">
          <NumberField value={top} min={-H} max={H} onCommit={setTop} label="Banner top in px" />
          px
        </span>
      </label>
      <div className="muted small">
        Top = the visible banner's top edge, from the top of the frame (default {banner.default_top}px).
      </div>

      <div className={`area ${ok ? "ok-text" : "bad-text"}`}>
        Visible area {(ratio * 100).toFixed(1)}%
        <span className="muted"> · needs ≥ {(banner.min_area_ratio * 100).toFixed(1)}%</span>
      </div>

      <label className="check">
        <input type="checkbox" checked={highlight} onChange={(e) => onHighlight(e.target.checked)} />
        Highlight banner borders
      </label>
      <label className="check">
        <input type="checkbox" checked={!!zones.instagram} onChange={(e) => onZones({ ...zones, instagram: e.target.checked })} />
        <i className="zone-swatch instagram" /> Highlight Instagram UI zones
      </label>
      <label className="check">
        <input type="checkbox" checked={!!zones.tiktok} onChange={(e) => onZones({ ...zones, tiktok: e.target.checked })} />
        <i className="zone-swatch tiktok" /> Highlight TikTok UI zones
      </label>
      {zones.instagram && zones.tiktok && (
        <div className="muted small">
          <i className="zone-swatch both" /> Gray = the zones of both platforms combined. Keep the banner out of them to use one video on both.
        </div>
      )}
    </section>
  );
}

type FieldProps = {
  value: number;
  min: number;
  max: number;
  decimals?: number;
  label: string;
  onCommit: (v: number) => void;
};

/**
 * Number input that lets you type freely: what you type is a draft. A valid draft is
 * applied after a short pause (live preview); Enter / leaving the field applies it,
 * clamped to [min, max]; Escape restores the value from before editing.
 * Arrow up/down step by 1 (Shift: 10).
 */
export function NumberField({ value, min, max, decimals = 0, label, onCommit }: FieldProps) {
  const [draft, setDraft] = useState<string | null>(null); // null = not editing
  const before = useRef(value);
  const cancelled = useRef(false); // Escape: the blur that follows must not apply the draft
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const f = 10 ** decimals;
  const round = (n: number) => Math.round(n * f) / f;
  const clamp = (n: number) => Math.min(max, Math.max(min, n));
  const parse = (t: string) => {
    const n = Number(t.trim().replace(",", "."));
    return t.trim() !== "" && Number.isFinite(n) ? round(n) : null;
  };
  const n = draft == null ? value : parse(draft);
  const invalid = draft != null && (n == null || n < min || n > max);

  const finish = () => {
    clearTimeout(timer.current);
    if (draft != null && !cancelled.current) {
      const v = parse(draft);
      onCommit(v == null ? before.current : clamp(v)); // empty or garbage -> back to the old value
    }
    setDraft(null);
  };

  return (
    <input
      className={`input num ${invalid ? "invalid" : ""}`}
      type="text"
      inputMode="decimal"
      aria-label={label}
      title={`${min} to ${max}`}
      value={draft ?? String(value)}
      onFocus={(e) => {
        before.current = value;
        cancelled.current = false;
        e.currentTarget.select();
      }}
      onChange={(e) => {
        const t = e.target.value;
        setDraft(t);
        clearTimeout(timer.current);
        const v = parse(t);
        if (v != null && v >= min && v <= max) timer.current = setTimeout(() => onCommit(v), 500);
      }}
      onBlur={finish}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        else if (e.key === "Escape") {
          clearTimeout(timer.current);
          cancelled.current = true;
          setDraft(null);
          onCommit(before.current);
          e.currentTarget.blur();
        } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          e.preventDefault();
          const step = (e.shiftKey ? 10 : 1) * (e.key === "ArrowUp" ? 1 : -1);
          const v = clamp(round((n ?? value) + step));
          clearTimeout(timer.current);
          setDraft(String(v));
          onCommit(v);
        }
      }}
    />
  );
}
