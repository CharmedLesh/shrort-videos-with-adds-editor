import { useEffect, useRef, useState } from "react";
import { api, type BannerLayout, type CircleLayout, type FormatKey, type Preset, type SquareLayout } from "../../api";

type Props = {
  format: FormatKey;
  /** banner mode: the banner layout is part of the preset */
  hasBanner: boolean;
  circle: CircleLayout;
  square: SquareLayout;
  banner: BannerLayout;
  onApply: (p: { circle?: CircleLayout; square?: SquareLayout; banner?: BannerLayout }) => void;
};

/** Which setups a preset fits: the format, plus whether there is a banner to place. */
export const presetKind = (format: FormatKey, hasBanner: boolean) => `${format}${hasBanner ? "+banner" : ""}`;

const sameCircle = (a: CircleLayout | null, b: CircleLayout) =>
  !!a && a.scale === b.scale && (a.bottom ?? null) === (b.bottom ?? null) && (a.fit ?? "cover") === (b.fit ?? "cover");
const FIT_LABEL = { cover: "", contain: ", contain", contain_cut: ", contain (cut)" } as const;
const sameSquare = (a: SquareLayout | null | undefined, b: SquareLayout) =>
  !!a && a.aspect === b.aspect && (a.bottom ?? null) === (b.bottom ?? null) &&
  (a.radius ?? 0) === (b.radius ?? 0) &&
  (a.aspect === "custom" ? a.width === b.width && a.height === b.height : a.scale === b.scale);
export const describeSquare = (s: SquareLayout) =>
  `${s.aspect === "custom" ? `${s.width}×${s.height}px` : `${s.aspect} ${s.scale}%`}${s.bottom != null ? `, bottom ${s.bottom}px` : ""}${s.radius ? `, corners ${s.radius}px` : ""}`;
const sameBanner = (a: BannerLayout | null, b: BannerLayout) => !!a && a.scale === b.scale && (a.top ?? null) === (b.top ?? null);

function describe(p: Preset) {
  const parts: string[] = [];
  if (p.circle) parts.push(`Circle ${p.circle.scale}%${p.circle.bottom != null ? `, bottom ${p.circle.bottom}px` : ""}${FIT_LABEL[p.circle.fit ?? "cover"]}`);
  if (p.square) parts.push(`Box ${describeSquare(p.square)}`);
  if (p.banner) parts.push(`Banner ${p.banner.scale}%${p.banner.top != null ? `, top ${p.banner.top}px` : ""}`);
  return parts.join(" · ");
}

/** "Save as preset" + "Presets" for the positioning (circle and/or banner layout). */
export default function PresetBar({ format, hasBanner, circle, square, banner, onApply }: Props) {
  const usesCircle = format === "circle";
  const usesSquare = format === "square";
  const kind = presetKind(format, hasBanner);
  const [all, setAll] = useState<Preset[]>([]);
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const load = () => api.listPresets().then(setAll);
  useEffect(() => {
    load();
  }, []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2500);
    return () => clearTimeout(t);
  }, [toast]);

  if (!usesCircle && !usesSquare && !hasBanner) return null; // nothing to position (midroll, full frame)

  const presets = all.filter((p) => p.kind === kind);
  const isCurrent = (p: Preset) =>
    (!usesCircle || sameCircle(p.circle, circle)) && (!usesSquare || sameSquare(p.square, square)) && (!hasBanner || sameBanner(p.banner, banner));

  return (
    <div className="preset-bar">
      <button className="btn sm" onClick={() => setSaving(true)}>Save as preset</button>
      {presets.length > 0 && (
        <div className="preset-anchor">
          <button className={`btn sm ${open ? "on" : ""}`} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
            Presets <span className="count">{presets.length}</span> ▾
          </button>
          {open && (
            <PresetList
              presets={presets}
              isCurrent={isCurrent}
              onPick={(p) => {
                onApply({
                  circle: usesCircle ? p.circle ?? undefined : undefined,
                  square: usesSquare ? p.square ?? undefined : undefined,
                  banner: hasBanner ? p.banner ?? undefined : undefined,
                });
                setOpen(false);
                setToast(`Applied "${p.name}"`);
              }}
              onDelete={async (p) => {
                await api.deletePreset(p.id);
                await load();
              }}
              onClose={() => setOpen(false)}
            />
          )}
        </div>
      )}
      {toast && <span className="muted small preset-toast">{toast}</span>}
      {saving && (
        <SaveDialog
          what={[usesCircle && "circle", usesSquare && "video box", hasBanner && "banner layout"].filter(Boolean).join(" and ")}
          onCancel={() => setSaving(false)}
          onSave={async (name) => {
            const r = await api.savePreset({
              name,
              kind,
              format,
              circle: usesCircle ? circle : null,
              square: usesSquare ? square : null,
              banner: hasBanner ? banner : null,
            });
            if (!r.ok) return r.error ?? "Could not save.";
            await load();
            setSaving(false);
            setToast(`Saved "${r.preset!.name}"`);
            return null;
          }}
        />
      )}
    </div>
  );
}

function PresetList(props: {
  presets: Preset[];
  isCurrent: (p: Preset) => boolean;
  onPick: (p: Preset) => void;
  onDelete: (p: Preset) => void;
  onClose: () => void;
}) {
  const { presets, isCurrent, onPick, onDelete, onClose } = props;
  const ref = useRef<HTMLDivElement>(null);
  const [confirm, setConfirm] = useState<string | null>(null);

  // Close on a click outside or Escape.
  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (ref.current && !ref.current.parentElement!.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", down);
    window.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key);
    };
  }, [onClose]);

  return (
    <div className="preset-pop" ref={ref} role="listbox">
      {presets.map((p) => {
        const current = isCurrent(p);
        return (
          <div key={p.id} className={`preset-item ${current ? "current" : ""}`}>
            <button
              className="preset-main"
              role="option"
              aria-selected={current}
              aria-disabled={current}
              disabled={current}
              title={current ? "These settings are already applied" : `Apply "${p.name}"`}
              onClick={() => onPick(p)}
            >
              <span className="preset-name">
                {p.name}
                {current && <span className="preset-tag">In use</span>}
              </span>
              <span className="muted small">{describe(p)}</span>
            </button>
            {confirm === p.id ? (
              <span className="preset-confirm">
                <button className="link-btn bad-text" onClick={() => onDelete(p)}>Delete</button>
                <button className="link-btn" onClick={() => setConfirm(null)}>Keep</button>
              </span>
            ) : (
              <button className="icon-btn preset-del" title="Delete preset" onClick={() => setConfirm(p.id)}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />
                </svg>
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function SaveDialog({ what, onSave, onCancel }: { what: string; onSave: (name: string) => Promise<string | null>; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!name.trim()) {
      setError("Enter a name.");
      return;
    }
    setBusy(true);
    const err = await onSave(name.trim());
    setBusy(false);
    if (err) setError(err);
  };
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="preset-title">
        <h2 id="preset-title">Save as preset</h2>
        <p className="muted small">Saves the current {what} settings.</p>
        <input
          className={`input ${error ? "invalid" : ""}`}
          autoFocus
          placeholder="Preset name"
          value={name}
          maxLength={60}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") submit();
            if (e.key === "Escape") onCancel();
          }}
        />
        {error && <div className="bad-text small">{error}</div>}
        <div className="modal-actions">
          <button className="btn ghost" onClick={onCancel}>Cancel</button>
          <button className="btn primary" onClick={submit} disabled={busy}>Save</button>
        </div>
      </div>
    </div>
  );
}
