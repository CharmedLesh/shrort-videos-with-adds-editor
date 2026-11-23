import { useCallback, useEffect, useState } from "react";
import { api, type Project, type Settings } from "./api";
import { useJob } from "./useJob";
import ConfigView from "./components/ConfigView";
import MediaLibrary, { ASSET_KINDS, INPUT_KINDS, OUTPUT_KINDS } from "./components/MediaLibrary";
import CreateView from "./components/create/CreateView";
import { useCreateJob } from "./useCreateJob";
import SettingsView from "./components/SettingsView";
import LogPanel from "./components/LogPanel";

type Tab = "create" | "output" | "input" | "assets" | "config" | "settings";

const TABS: [Tab, string][] = [
  ["create", "Create video"],
  ["output", "Output"],
  ["input", "Input"],
  ["assets", "Assets"],
  ["config", "Config"],
  ["settings", "Settings"],
];

export default function App() {
  const [tab, setTab] = useState<Tab>("create");
  const [project, setProject] = useState<Project | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [logOpen, setLogOpen] = useState(false);

  const reload = useCallback(async () => setProject(await api.loadProject()), []);
  const job = useJob();
  const createJob = useCreateJob();
  const [outputFocus, setOutputFocus] = useState<string | null>(null);

  const go = (t: Tab) => {
    setTab(t);
    if (t !== "output") setOutputFocus(null);
  };
  const openOutput = (path: string) => {
    go("output");
    setOutputFocus(path);
  };

  useEffect(() => {
    api.getSettings().then(setSettings);
    reload();
    const onFocus = () => reload();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [reload]);

  // Show the log for pipeline jobs; Create video shows its own progress.
  useEffect(() => {
    if (job.running && job.job?.script !== "create") setLogOpen(true);
  }, [job.running]);

  const updateSettings = async (s: Settings) => {
    setSettings(s);
    await reload();
  };

  return (
    <div className="app">
      <nav className="sidebar">
        <div className="brand">
          <span className="brand-mark" />
          Shorts Pipeline
        </div>
        {TABS.map(([t, label]) => (
          <button key={t} className={`nav-item ${tab === t ? "active" : ""}`} onClick={() => go(t)}>
            {label}
            {t === "create" && createJob.running && <span className="nav-dot" title="Creating videos…" />}
          </button>
        ))}
        <div className="sidebar-foot">
          {job.running ? (
            <span className="pill running">● running {job.job?.script}</span>
          ) : (
            <span className="pill idle">idle</span>
          )}
        </div>
      </nav>

      <main className="main">
        <div className="content">
          {project && !project.ok && tab !== "settings" ? (
            <div className="empty">
              <h2>Project not found</h2>
              <p>{project.error}</p>
              <p className="muted">{project.root || "(no folder selected)"}</p>
              <button className="btn primary" onClick={async () => updateSettings(await api.chooseRoot())}>
                Choose project folder…
              </button>
            </div>
          ) : tab === "create" ? (
            <CreateView job={createJob} busy={job.running} onOpenOutput={openOutput} onManageAssets={() => go("assets")} />
          ) : tab === "output" ? (
            <MediaLibrary key="output" title="Output" kinds={OUTPUT_KINDS} storageKey="output" canAdd={false} focusPath={outputFocus} />
          ) : tab === "input" ? (
            <MediaLibrary key="input" title="Input" kinds={INPUT_KINDS} storageKey="input" />
          ) : tab === "assets" ? (
            <MediaLibrary key="assets" title="Assets" kinds={ASSET_KINDS} storageKey="assets" />
          ) : tab === "config" ? (
            <ConfigView disabled={job.running} />
          ) : (
            settings && <SettingsView settings={settings} onChange={updateSettings} />
          )}
        </div>
        <LogPanel job={job} open={logOpen} onToggle={() => setLogOpen((o) => !o)} />
      </main>
    </div>
  );
}
