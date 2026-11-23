import { useCallback, useEffect, useRef, useState } from "react";
import { api, type JobExit, type JobStart, type Script } from "./api";

export type LogLine = { stream: "stdout" | "stderr" | "system"; line: string };
const MAX_LINES = 5000;

/** Tracks the single running Python job and its streamed output. */
export function useJob(onExit?: (e: JobExit) => void) {
  const [job, setJob] = useState<JobStart | null>(null);
  const [last, setLast] = useState<{ start: JobStart; exit: JobExit } | null>(null);
  const [lines, setLines] = useState<LogLine[]>([]);
  const jobRef = useRef<JobStart | null>(null);
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;

  useEffect(() => {
    const push = (l: LogLine) =>
      setLines((prev) => (prev.length >= MAX_LINES ? [...prev.slice(-MAX_LINES + 1), l] : [...prev, l]));
    const offs = [
      api.onJobStart((s) => {
        jobRef.current = s;
        setJob(s);
        setLines([{ stream: "system", line: `$ ${s.cmd}` }]);
      }),
      api.onJobLog((l) => push({ stream: l.stream, line: l.line })),
      api.onJobExit((e) => {
        const start = jobRef.current;
        const secs = start ? ((e.endedAt - start.startedAt) / 1000).toFixed(1) : "?";
        if (e.error) push({ stream: "stderr", line: e.error });
        push({ stream: "system", line: `exit code ${e.code} after ${secs}s` });
        if (start) setLast({ start, exit: e });
        jobRef.current = null;
        setJob(null);
        onExitRef.current?.(e);
      }),
    ];
    return () => offs.forEach((off) => off());
  }, []);

  const run = useCallback(async (script: Script, args: string[] = []) => {
    try {
      await api.runJob({ script, args });
    } catch (e) {
      setLines((p) => [...p, { stream: "stderr", line: String((e as Error).message ?? e) }]);
    }
  }, []);

  const cancel = useCallback(() => api.cancelJob(), []);
  const clear = useCallback(() => setLines([]), []);

  return { job, last, lines, run, cancel, clear, running: job !== null };
}
