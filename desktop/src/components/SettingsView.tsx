import { useEffect, useState } from "react";
import { api, type Settings } from "../api";

type Env = Awaited<ReturnType<typeof api.checkEnv>>;

export default function SettingsView({ settings, onChange }: { settings: Settings; onChange: (s: Settings) => void }) {
  const [python, setPython] = useState(settings.python);
  const [env, setEnv] = useState<Env | null>(null);
  const [checking, setChecking] = useState(false);

  const check = async () => {
    setChecking(true);
    setEnv(await api.checkEnv());
    setChecking(false);
  };

  useEffect(() => {
    check();
  }, [settings.python]);

  return (
    <div className="settings">
      <h1>Settings</h1>

      <div className="field">
        <label>Project folder (contains create_video.py and config.yaml)</label>
        <div className="row">
          <input className="input mono" value={settings.root} readOnly />
          <button className="btn" onClick={async () => onChange(await api.chooseRoot())}>
            Change…
          </button>
        </div>
      </div>

      <div className="field">
        <label>Python executable (a venv path works too, e.g. C:\project\.venv\Scripts\python.exe)</label>
        <div className="row">
          <input className="input mono" value={python} onChange={(e) => setPython(e.target.value)} />
          <button
            className="btn"
            disabled={python === settings.python || !python.trim()}
            onClick={async () => onChange(await api.setSettings({ python: python.trim() }))}
          >
            Save
          </button>
        </div>
      </div>

      <div className="field">
        <div className="row">
          <label style={{ margin: 0 }}>Environment</label>
          <span className="spacer" />
          <button className="btn ghost sm" onClick={check} disabled={checking}>
            {checking ? "Checking…" : "Re-check"}
          </button>
        </div>
        <table className="env">
          <tbody>
            {env &&
              ([
                ["Python", env.python],
                ["Python packages", env.modules],
                ["ffmpeg", env.ffmpeg],
                ["ffprobe", env.ffprobe],
              ] as const).map(([name, c]) => (
                <tr key={name}>
                  <td>{name}</td>
                  <td>
                    <span className={`pill ${c.ok ? "ok" : "bad"}`}>{c.ok ? "ok" : "missing"}</span>
                  </td>
                  <td className="mono small">{c.out}</td>
                </tr>
              ))}
          </tbody>
        </table>
        {env && !env.modules.ok && (
          <p className="muted small">
            Install with: <code>{settings.python} -m pip install numpy pyyaml pillow</code>
          </p>
        )}
      </div>
    </div>
  );
}
