import { useCallback, useEffect, useState } from "react";
import { api, type AssetKind } from "../../api";
import type { CreateJob } from "../../useCreateJob";
import { store } from "../MediaLibrary";
import BatchCreate from "./BatchCreate";
import SingleCreate from "./SingleCreate";
import type { Lists } from "./common";

const KINDS: AssetKind[] = ["input", "backgrounds", "banners", "midrolls", "output"];

type Props = {
  job: CreateJob;
  busy: boolean;
  onOpenOutput: (path: string) => void;
  onManageAssets: () => void;
};

export default function CreateView(props: Props) {
  const [sub, setSub] = useState<"single" | "batch">(() => (store.get("create.sub", "single") === "batch" ? "batch" : "single"));
  const [lists, setLists] = useState<Lists>({});

  const load = useCallback(async () => {
    const all = await Promise.all(KINDS.map((k) => api.listAssets(k)));
    setLists(Object.fromEntries(all.map((l) => [l.kind, l.items])));
  }, []);

  useEffect(() => {
    load();
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [load]);
  useEffect(() => store.set("create.sub", sub), [sub]);
  // New outputs appear once a job finishes.
  useEffect(() => {
    if (!props.job.running) load();
  }, [props.job.running]);

  return (
    <div className="create">
      <div className="toolbar">
        <div>
          <h1>Create video</h1>
          <div className="muted small">Pick an input and assets, preview the result, then create it. Finished videos go to Output.</div>
        </div>
      </div>
      <div className="subtabs">
        {(
          [
            ["single", "Single video"],
            ["batch", "Batch of videos"],
          ] as const
        ).map(([k, label]) => (
          <button key={k} className={`subtab ${sub === k ? "active" : ""}`} onClick={() => setSub(k)}>
            {label}
          </button>
        ))}
      </div>
      {sub === "single" ? <SingleCreate lists={lists} {...props} /> : <BatchCreate lists={lists} {...props} />}
    </div>
  );
}
