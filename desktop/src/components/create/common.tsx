import { useEffect, useState } from "react";
import type { Asset, AssetKind, CreateMode, Plan } from "../../api";
import { store } from "../MediaLibrary";

export type Lists = Partial<Record<AssetKind, Asset[]>>;

/** useState persisted to localStorage as JSON (per-viewer convenience only). */
export function useStored<T>(key: string, initial: T) {
  const [v, setV] = useState<T>(() => {
    try {
      return { ...initial, ...JSON.parse(store.get(key, "null") ?? "null") };
    } catch {
      return initial;
    }
  });
  useEffect(() => store.set(key, JSON.stringify(v)), [key, v]);
  return [v, setV] as const;
}

export function ModeSwitch({ mode, onChange }: { mode: CreateMode; onChange: (m: CreateMode) => void }) {
  return (
    <div className="mode-switch" role="tablist">
      {(
        [
          ["banner", "Banner", "Banner over the video for its whole length"],
          ["midroll", "Midroll", "An ad inserted into the video"],
        ] as const
      ).map(([m, label, hint]) => (
        <button key={m} role="tab" className={mode === m ? "on" : ""} onClick={() => onChange(m)} title={hint}>
          {label}
        </button>
      ))}
    </div>
  );
}

/** Midroll position checks done in the UI (the plan is computed for the default point). */
export function atIssues(plan: Plan | null, at: number | null) {
  const m = plan?.midroll;
  const D = plan?.input?.duration;
  if (!m || D == null || at == null) return { errors: [] as string[], warnings: [] as string[] };
  if (at < m.min_at || at > D - 0.5) {
    return { errors: [`Midroll position ${at.toFixed(1)}s must be between ${m.min_at.toFixed(1)}s and ${(D - 0.5).toFixed(1)}s`], warnings: [] };
  }
  if (at > D - m.tail_guard) return { errors: [], warnings: [`The midroll is in the last ${m.tail_guard}s of the video`] };
  if (at < m.window[0] || at > m.window[1]) {
    return { errors: [], warnings: [`The midroll is outside the recommended window (${m.window[0]}–${m.window[1]}s)`] };
  }
  return { errors: [], warnings: [] };
}

/** Plan errors about missing choices are shown as "missing" instead. */
export const realErrors = (plan: Plan | null) => (plan?.errors ?? []).filter((e) => !e.startsWith("choose a"));

export function Issues({ errors, warnings }: { errors: string[]; warnings: string[] }) {
  if (!errors.length && !warnings.length) return null;
  return (
    <div className="issues">
      {errors.map((e) => (
        <div key={e} className="issue bad">✕ {e}</div>
      ))}
      {warnings.map((w) => (
        <div key={w} className="issue warn">⚠ {w}</div>
      ))}
    </div>
  );
}

export function ProgressBar({ value }: { value: number }) {
  return (
    <div className="progress">
      <div style={{ width: `${Math.max(2, Math.min(100, value))}%` }} />
    </div>
  );
}
