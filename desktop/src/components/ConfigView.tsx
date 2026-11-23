import { useEffect, useState } from "react";
import { api } from "../api";

export default function ConfigView({ disabled }: { disabled: boolean }) {
  const [file, setFile] = useState("");
  const [saved, setSaved] = useState("");
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = async () => {
    const c = await api.readConfig();
    setFile(c.file);
    setSaved(c.text);
    setText(c.text);
    setMsg(null);
  };

  useEffect(() => {
    load();
  }, []);

  const dirty = text !== saved;

  const save = async () => {
    const r = await api.writeConfig(text);
    if (r.ok) {
      setSaved(text);
      setMsg({ ok: true, text: "Saved. Outputs older than config.yaml will be re-rendered on the next run." });
    } else {
      setMsg({ ok: false, text: `Not saved, invalid YAML: ${r.error}` });
    }
  };

  return (
    <div className="config">
      <div className="toolbar">
        <div>
          <h1>Config</h1>
          <div className="muted mono small">{file}</div>
        </div>
        <span className="spacer" />
        <button className="btn ghost" onClick={load} disabled={!dirty}>
          Revert
        </button>
        <button className="btn primary" onClick={save} disabled={!dirty || disabled} title={disabled ? "A job is running" : ""}>
          Save
        </button>
      </div>
      {msg && <div className={`notice ${msg.ok ? "ok" : "bad"}`}>{msg.text}</div>}
      <textarea
        className="editor mono"
        spellCheck={false}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === "s") {
            e.preventDefault();
            if (dirty && !disabled) save();
          }
        }}
      />
    </div>
  );
}
