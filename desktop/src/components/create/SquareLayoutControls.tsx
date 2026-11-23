import { DEFAULT_SQUARE, type PlanSquare, type SquareAspect, type SquareLayout } from "../../api";
import { NumberField } from "./BannerLayoutControls";

export type SquareGeo = { size: [number, number]; pos: [number, number]; crop: [number, number, number, number]; radius: number };

const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);
const evenFloor = (v: number) => Math.max(2, Math.floor(v / 2) * 2);

/** Custom width/height limits (create_video.SQUARE_SIZE_LIMITS). */
export const BOX_MIN = 32;
export const BOX_MAX = 3240;

export const ASPECTS: { key: SquareAspect; label: string; hint: string; ratio: [number, number] | null }[] = [
  { key: "1:1", label: "1:1", hint: "Square", ratio: [1, 1] },
  { key: "16:9", label: "16:9", hint: "Landscape", ratio: [16, 9] },
  { key: "3:4", label: "3:4", hint: "Portrait", ratio: [3, 4] },
  { key: "custom", label: "Custom", hint: "Set the width and height in px", ratio: null },
];

/** layout.square_size: the box fits in a `base` square (longer side = base), times scale %. */
function presetSize(base: number, ratio: [number, number], scale: number): [number, number] {
  const [aw, ah] = ratio;
  const long = (base * scale) / 100;
  return aw >= ah ? [even(long), even((long * ah) / aw)] : [even((long * aw) / ah), even(long)];
}

/** layout.box_crop: the largest area of the box's aspect inside the picture (cover). */
function boxCrop(content: number[], w: number, h: number, focusY: number): [number, number, number, number] {
  const [x0, y0, x1, y1] = content;
  const cw = x1 - x0;
  const ch = y1 - y0;
  const r = w / h;
  const [cropW, cropH] = cw / ch > r ? [Math.min(cw, evenFloor(ch * r)), ch] : [cw, Math.min(ch, evenFloor(cw / r))];
  return [cropW, cropH, x0 + Math.floor((cw - cropW) / 2), y0 + Math.round((ch - cropH) * Math.min(Math.max(focusY, 0), 1))];
}

export function boxSize(sq: PlanSquare, lay: SquareLayout): [number, number] {
  if (lay.aspect === "custom") return [even(lay.width ?? sq.base_size), even(lay.height ?? sq.base_size)];
  const ratio = ASPECTS.find((a) => a.key === lay.aspect)?.ratio ?? [1, 1];
  return presetSize(sq.base_size, ratio, lay.scale);
}

/** Same math as create_video.square_layout_geometry, so the preview follows the controls
 *  instantly. Computed from the config values in the plan, never from its last box. */
export function squareGeo(sq: PlanSquare, lay: SquareLayout, canvas: [number, number]): SquareGeo {
  const [W, H] = canvas;
  const [w, h] = boxSize(sq, lay);
  const bottom = lay.bottom ?? sq.default_bottom;
  // more than half the short side would be a pill already (layout.max_radius)
  const radius = Math.min(Math.max(0, Math.round(lay.radius ?? sq.default_radius ?? 0)), Math.floor(Math.min(w, h) / 2));
  return { size: [w, h], pos: [Math.round((W - w) / 2), H - bottom - h], crop: boxCrop(sq.content, w, h, sq.focus_y), radius };
}

type Props = {
  square: PlanSquare | null | undefined;
  canvas: [number, number] | undefined;
  value: SquareLayout;
  onChange: (v: SquareLayout) => void;
};

export default function SquareLayoutControls({ square, canvas, value, onChange }: Props) {
  if (!square || !canvas) {
    return (
      <section className="layout-box">
        <div className="section-label">Video box</div>
        <div className="muted small row"><span className="spinner" /> Measuring the video…</div>
      </section>
    );
  }
  const [W, H] = canvas;
  const geo = squareGeo(square, value, canvas);
  const [w, h] = geo.size;
  const bottom = H - (geo.pos[1] + h);
  const centredBottom = Math.round((H - h) / 2);
  const custom = value.aspect === "custom";
  const maxRadius = Math.floor(Math.min(w, h) / 2);
  const isDefault = value.aspect === "1:1" && value.scale === 100 && value.bottom == null && !value.radius;
  const setRadius = (r: number) => onChange({ ...value, radius: Math.max(0, Math.min(maxRadius, Math.round(r))) });
  // Typing the default bottom snaps back to "default", so the recipe stays default.
  const setBottom = (b: number) => onChange({ ...value, bottom: Math.round(b) === square.default_bottom ? null : Math.round(b) });
  // Size keeps the current bottom (the box grows upwards).
  const setScale = (s: number) => onChange({ ...value, scale: Math.round(Math.max(10, Math.min(300, s)) * 10) / 10 });
  const setDim = (k: "width" | "height", v: number) =>
    onChange({ ...value, width: w, height: h, [k]: even(Math.max(BOX_MIN, Math.min(BOX_MAX, v))) });
  const setAspect = (a: SquareAspect) =>
    // Custom starts from the current size, so switching doesn't make the box jump.
    onChange(a === "custom" ? { ...value, aspect: a, width: w, height: h } : { ...value, aspect: a });

  return (
    <section className="layout-box">
      <div className="row">
        <div className="section-label">Video box</div>
        <span className="spacer" />
        {!isDefault && <button className="link-btn" onClick={() => onChange(DEFAULT_SQUARE)}>Reset</button>}
      </div>

      <div className="fit-switch four" role="radiogroup" aria-label="Aspect ratio">
        {ASPECTS.map((a) => (
          <button
            key={a.key}
            role="radio"
            aria-checked={value.aspect === a.key}
            className={value.aspect === a.key ? "on" : ""}
            title={a.hint}
            onClick={() => setAspect(a.key)}
          >
            <AspectIcon ratio={a.ratio} />
            {a.label}
          </button>
        ))}
      </div>

      {custom ? (
        <>
          <label className="ctl">
            <span className="ctl-name">Width</span>
            <input type="range" min={100} max={W} step={2} value={Math.min(Math.max(w, 100), W)} onChange={(e) => setDim("width", Number(e.target.value))} />
            <span className="ctl-num">
              <NumberField value={w} min={BOX_MIN} max={BOX_MAX} onCommit={(v) => setDim("width", v)} label="Box width in px" />px
            </span>
          </label>
          <label className="ctl">
            <span className="ctl-name">Height</span>
            <input type="range" min={100} max={H} step={2} value={Math.min(Math.max(h, 100), H)} onChange={(e) => setDim("height", Number(e.target.value))} />
            <span className="ctl-num">
              <NumberField value={h} min={BOX_MIN} max={BOX_MAX} onCommit={(v) => setDim("height", v)} label="Box height in px" />px
            </span>
          </label>
        </>
      ) : (
        <label className="ctl">
          <span className="ctl-name">Size</span>
          <input type="range" min={20} max={200} step={1} value={value.scale} onChange={(e) => setScale(Number(e.target.value))} />
          <span className="ctl-num">
            <NumberField value={value.scale} min={10} max={300} decimals={1} onCommit={setScale} label="Box size in %" />%
          </span>
        </label>
      )}

      <label className="ctl">
        <span className="ctl-name">Corners</span>
        <input type="range" min={0} max={maxRadius} step={1} value={geo.radius} onChange={(e) => setRadius(Number(e.target.value))} />
        <span className="ctl-num">
          <NumberField value={geo.radius} min={0} max={maxRadius} onCommit={setRadius} label="Corner radius in px" />px
        </span>
      </label>

      <label className="ctl">
        <span className="ctl-name">Bottom</span>
        <input
          type="range"
          min={0}
          max={Math.max(0, H - h)}
          step={1}
          value={Math.max(0, Math.min(bottom, H - h))}
          onChange={(e) => setBottom(Number(e.target.value))}
        />
        <span className="ctl-num">
          <NumberField value={bottom} min={-H} max={H} onCommit={setBottom} label="Box bottom in px" />px
        </span>
      </label>
      <div className="row">
        <span className="muted small">
          Gap below the box, from the bottom of the frame (default {square.default_bottom}px). <span className="mono">{w}×{h}</span>px.
        </span>
        <span className="spacer" />
        <button className="btn sm" disabled={bottom === centredBottom} onClick={() => setBottom(centredBottom)} title="Centre vertically (keeps the size)">
          Center
        </button>
      </div>
    </section>
  );
}

/** Tiny diagram of the box's shape. */
function AspectIcon({ ratio }: { ratio: [number, number] | null }) {
  if (!ratio) {
    return (
      <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.3">
        <rect x="3" y="5" width="14" height="10" strokeDasharray="2 1.6" />
        <path d="M6 10h8M12 8l2 2-2 2M8 8l-2 2 2 2" />
      </svg>
    );
  }
  const [aw, ah] = ratio;
  const s = 16 / Math.max(aw, ah);
  const w = aw * s;
  const h = ah * s;
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden>
      <rect x={(20 - w) / 2} y={(20 - h) / 2} width={w} height={h} fill="currentColor" opacity="0.85" />
    </svg>
  );
}
