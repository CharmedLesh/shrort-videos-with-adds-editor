import { useCallback, useEffect, useRef, useState } from "react";
import { api, type CreateEvent, type CreateItem } from "./api";

export type ItemStatus = { status: "queued" | "rendering" | "done" | "failed"; pct?: number; path?: string; error?: string };

type State = {
  jobId: number | null;
  /** items in the order create_video.py renders them (index = event index) */
  items: { input: string; key: string }[];
  status: Record<number, ItemStatus>;
  running: boolean;
};

const EMPTY: State = { jobId: null, items: [], status: {}, running: false };

/** App-level tracker for the current "Create video" render job (survives tab switches). */
export function useCreateJob() {
  const [state, setState] = useState<State>(EMPTY);
  const jobRef = useRef<number | null>(null);
  // Events can arrive before runCreate() resolves; keep them per job until we know its id.
  const early = useRef(new Map<number, CreateEvent[]>());

  const apply = (status: Record<number, ItemStatus>, e: CreateEvent) => {
    const prev = status[e.index] ?? { status: "queued" as const };
    if (e.type === "progress") return { ...status, [e.index]: { ...prev, status: "rendering" as const, pct: e.pct } };
    return { ...status, [e.index]: { ...prev, status: e.status ?? prev.status, path: e.path, error: e.error, pct: e.status === "done" ? 100 : prev.pct } };
  };

  useEffect(() => {
    const offEvent = api.onJobEvent(({ id, script, event }) => {
      if (script !== "create") return;
      if (id !== jobRef.current) {
        const list = early.current.get(id) ?? [];
        list.push(event);
        early.current.set(id, list);
        return;
      }
      setState((s) => ({ ...s, status: apply(s.status, event) }));
    });
    const offExit = api.onJobExit(({ id }) => {
      if (id === jobRef.current) setState((s) => ({ ...s, running: false }));
      early.current.delete(id);
    });
    return () => {
      offEvent();
      offExit();
    };
  }, []);

  const start = useCallback(async (items: CreateItem[]) => {
    const r = await api.runCreate(items);
    if (r.jobId == null) return r;
    jobRef.current = r.jobId;
    let status: Record<number, ItemStatus> = {};
    for (const e of early.current.get(r.jobId) ?? []) status = apply(status, e);
    early.current.delete(r.jobId);
    setState({ jobId: r.jobId, items: r.items ?? [], status, running: true });
    return r;
  }, []);

  /** Status of the item with this recipe key in the current/last job, if any. */
  const statusFor = useCallback(
    (key: string | null | undefined): ItemStatus | null => {
      if (!key) return null;
      const i = state.items.findIndex((it) => it.key === key);
      if (i < 0) return null;
      return state.status[i] ?? (state.running ? { status: "queued" } : null);
    },
    [state],
  );

  return { ...state, start, statusFor };
}

export type CreateJob = ReturnType<typeof useCreateJob>;
