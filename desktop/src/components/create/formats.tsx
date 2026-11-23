import type { CreateMode, FormatKey } from "../../api";

/**
 * How the input video is shown in the 1080x1920 frame. Mirrors create_video.FORMATS;
 * to add a format, add it here and there (plan_item / build_graph).
 */
export type FormatDef = {
  key: FormatKey;
  label: string;
  hint: string;
  /** needs a background picked in Assets → Backgrounds */
  background: boolean;
  /** tiny diagram of the layout */
  icon: React.ReactNode;
};

export const FORMATS: FormatDef[] = [
  {
    key: "circle",
    label: "Circle",
    hint: "The video in a circle over a background",
    background: true,
    icon: (
      <svg viewBox="0 0 18 32" width="18" height="32" aria-hidden>
        <rect x="0.5" y="0.5" width="17" height="31" rx="2" fill="currentColor" opacity="0.18" stroke="currentColor" />
        <circle cx="9" cy="20" r="6.5" fill="currentColor" />
      </svg>
    ),
  },
  {
    key: "square",
    label: "Square",
    hint: "The video in a box (1:1, 16:9, 3:4 or custom) over a background",
    background: true,
    icon: (
      <svg viewBox="0 0 18 32" width="18" height="32" aria-hidden>
        <rect x="0.5" y="0.5" width="17" height="31" rx="2" fill="currentColor" opacity="0.18" stroke="currentColor" />
        <rect x="2.5" y="14" width="13" height="13" fill="currentColor" />
      </svg>
    ),
  },
  {
    key: "full",
    label: "Full frame",
    hint: "The video fills the frame, no background",
    background: false,
    icon: (
      <svg viewBox="0 0 18 32" width="18" height="32" aria-hidden>
        <rect x="0.5" y="0.5" width="17" height="31" rx="2" fill="currentColor" stroke="currentColor" />
      </svg>
    ),
  },
];

/** What each mode did before formats existed. */
export const DEFAULT_FORMATS: Record<CreateMode, FormatKey> = { banner: "circle", midroll: "full" };

export const formatDef = (key: FormatKey | undefined, mode: CreateMode) =>
  FORMATS.find((f) => f.key === key) ?? FORMATS.find((f) => f.key === DEFAULT_FORMATS[mode])!;

export function FormatPicker({ value, onChange }: { value: FormatKey; onChange: (f: FormatKey) => void }) {
  return (
    <section className="picker">
      <header className="picker-head">
        <span className="picker-title">Format</span>
      </header>
      <div className="format-grid" role="radiogroup" aria-label="Format">
        {FORMATS.map((f) => (
          <button
            key={f.key}
            role="radio"
            aria-checked={value === f.key}
            className={`format-card ${value === f.key ? "sel" : ""}`}
            onClick={() => onChange(f.key)}
            title={f.hint}
          >
            <span className="format-icon">{f.icon}</span>
            <span className="format-text">
              <b>{f.label}</b>
              <span className="muted small">{f.hint}</span>
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}
