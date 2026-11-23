import type { CircleFit, CircleLayout, Plan } from "../../api";
import { NumberField } from "./BannerLayoutControls";

type PlanCircle = NonNullable<Plan["circle"]>;
export type CircleGeo = { pos: [number, number]; diameter: number; center: [number, number]; fit: CircleFit };

const evenFloor = (v: number) => Math.max(2, Math.floor(v / 2) * 2);

/** Where the picture sits inside the circle (circle px) and which source area it shows
 *  (source px). Mirrors layout.circle_geometry. */
export function circleInner(c: PlanCircle, fit: CircleFit, d: number) {
  const [x0, y0, x1, y1] = c.content;
  const cw = x1 - x0;
  const ch = y1 - y0;
  if (fit === "cover") {
    const [side, , cx, cy] = c.crop;
    return { box: [0, 0, d, d], src: [cx, cy, side, side] };
  }
  const s = fit === "contain" ? d / Math.hypot(cw, ch) : d / Math.max(cw, ch);
  const w = Math.min(d, evenFloor(cw * s));
  const h = Math.min(d, evenFloor(ch * s));
  return { box: [(d - w) / 2, (d - h) / 2, w, h], src: [x0, y0, cw, ch] };
}

export const FITS: { key: CircleFit; label: string; hint: string }[] = [
  { key: "cover", label: "Cover", hint: "The video fills the circle (edges are cropped)" },
  { key: "contain", label: "Contain", hint: "The whole video inside the circle, black around it" },
  { key: "contain_cut", label: "Contain (cut)", hint: "The longer side spans the circle; its corners are cut, black gaps on the shorter sides" },
];

const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);

/** Same math as create_video.circle_layout_geometry, so the preview follows the controls
 *  instantly (the crop of the video inside the circle doesn't depend on the size).
 *  Always computed from the config values, never from the last plan's circle, which may
 *  still have been made with the previous layout. */
export function circleGeo(c: PlanCircle, lay: CircleLayout, canvas: [number, number]): CircleGeo {
  const [W, H] = canvas;
  const fit = lay.fit ?? "cover";
  if (lay.scale === 100 && lay.bottom == null) {
    const d = even(c.base_diameter);
    const [cx, cy] = c.default_center;
    return { pos: [Math.round(cx - d / 2), Math.round(cy - d / 2)], diameter: d, center: [cx, cy], fit };
  }
  const d = even((c.base_diameter * lay.scale) / 100);
  const bottom = lay.bottom ?? c.default_bottom;
  const cy = H - bottom - d / 2;
  return { pos: [Math.round(W / 2 - d / 2), Math.round(cy - d / 2)], diameter: d, center: [W / 2, cy], fit };
}

type Props = {
  circle: PlanCircle | null | undefined;
  canvas: [number, number] | undefined;
  value: CircleLayout;
  onChange: (v: CircleLayout) => void;
};

export default function CircleLayoutControls({ circle, canvas, value, onChange }: Props) {
  if (!circle || !canvas) {
    return (
      <section className="layout-box">
        <div className="section-label">Circle</div>
        <div className="muted small row"><span className="spinner" /> Measuring the video…</div>
      </section>
    );
  }
  const [, H] = canvas;
  const geo = circleGeo(circle, value, canvas);
  const bottom = H - (geo.pos[1] + geo.diameter);
  const centredBottom = Math.round((H - geo.diameter) / 2);
  const fit = value.fit ?? "cover";
  const isDefault = value.scale === 100 && value.bottom == null && fit === "cover";
  // Typing the default bottom snaps back to "default", so the recipe stays default.
  const setBottom = (b: number) => onChange({ ...value, bottom: Math.round(b) === circle.default_bottom ? null : Math.round(b) });
  // Size keeps the current bottom (the circle grows upwards).
  const setScale = (s: number) => onChange({ ...value, scale: Math.round(Math.max(10, Math.min(300, s)) * 10) / 10 });

  return (
    <section className="layout-box">
      <div className="row">
        <div className="section-label">Circle</div>
        <span className="spacer" />
        {!isDefault && (
          <button className="link-btn" onClick={() => onChange({ scale: 100, bottom: null, fit: "cover" })}>Reset</button>
        )}
      </div>

      <div className="fit-switch" role="radiogroup" aria-label="Video in the circle">
        {FITS.map((f) => (
          <button
            key={f.key}
            role="radio"
            aria-checked={fit === f.key}
            className={fit === f.key ? "on" : ""}
            title={f.hint}
            onClick={() => onChange({ ...value, fit: f.key })}
          >
            <FitIcon fit={f.key} />
            {f.label}
          </button>
        ))}
      </div>

      <label className="ctl">
        <span className="ctl-name">Size</span>
        <input type="range" min={20} max={200} step={1} value={value.scale} onChange={(e) => setScale(Number(e.target.value))} />
        <span className="ctl-num">
          <NumberField value={value.scale} min={10} max={300} decimals={1} onCommit={setScale} label="Circle size in %" />%
        </span>
      </label>

      <label className="ctl">
        <span className="ctl-name">Bottom</span>
        <input
          type="range"
          min={0}
          max={Math.max(0, H - geo.diameter)}
          step={1}
          value={Math.max(0, Math.min(bottom, H - geo.diameter))}
          onChange={(e) => setBottom(Number(e.target.value))}
        />
        <span className="ctl-num">
          <NumberField value={bottom} min={-H} max={H} onCommit={setBottom} label="Circle bottom in px" />px
        </span>
      </label>
      <div className="row">
        <span className="muted small">
          Gap below the circle, from the bottom of the frame (default {circle.default_bottom}px). {geo.diameter}px wide.
        </span>
        <span className="spacer" />
        <button
          className="btn sm"
          disabled={bottom === centredBottom}
          onClick={() => setBottom(centredBottom)}
          title="Centre vertically (keeps the size)"
        >
          Center
        </button>
      </div>
    </section>
  );
}

/** Tiny diagram: a landscape video in the circle for each fit. */
function FitIcon({ fit }: { fit: CircleFit }) {
  const id = `fit-clip-${fit}`;
  const video =
    fit === "cover" ? <rect x="-4" y="1" width="28" height="18" /> :
    fit === "contain" ? <rect x="2.8" y="5.2" width="14.4" height="9.6" /> :
    <rect x="1" y="4.4" width="18" height="11.2" />;
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden>
      <defs><clipPath id={id}><circle cx="10" cy="10" r="9" /></clipPath></defs>
      <circle cx="10" cy="10" r="9" fill="#000" stroke="currentColor" strokeWidth="1.2" />
      <g clipPath={`url(#${id})`} fill="currentColor" opacity="0.85">{video}</g>
    </svg>
  );
}
