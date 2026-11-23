import { useEffect, useRef } from "react";
import type { useJob } from "../useJob";

type Props = { job: ReturnType<typeof useJob>; open: boolean; onToggle: () => void };

const levelClass = (line: string) =>
  /^(ERROR|CRITICAL)\b/.test(line) ? "lvl-error" : /^WARNING\b/.test(line) ? "lvl-warn" : "";

export default function LogPanel({ job, open, onToggle }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [job.lines, open]);

  const exit = job.last?.exit;
  const status = job.running
    ? "running"
    : exit
      ? exit.code === 0 ? "ok" : `exit ${exit.code}`
      : "";

  return (
    <section className={`log ${open ? "open" : ""}`}>
      <header className="log-head">
        <button className="log-toggle" onClick={onToggle}>
          {open ? "▾" : "▸"} Output
        </button>
        {status && <span className={`pill ${job.running ? "running" : exit?.code === 0 ? "ok" : "bad"}`}>{status}</span>}
        <span className="spacer" />
        {job.running && (
          <button className="btn danger sm" onClick={job.cancel}>
            Cancel
          </button>
        )}
        <button className="btn ghost sm" onClick={job.clear} disabled={job.running}>
          Clear
        </button>
      </header>
      {open && (
        <div
          className="log-body"
          ref={ref}
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
        >
          {job.lines.length === 0 && <div className="muted">Output of the Python scripts appears here.</div>}
          {job.lines.map((l, i) => (
            <div key={i} className={`log-line ${l.stream} ${levelClass(l.line)}`}>
              {l.line || " "}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
