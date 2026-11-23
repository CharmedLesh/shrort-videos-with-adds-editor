import { useEffect, useMemo, useRef, useState } from "react";
import { api, DEFAULT_CIRCLE, DEFAULT_LAYOUT, DEFAULT_SQUARE, type SquareLayout, fmtDuration, type Asset, type BannerLayout, type CircleLayout, type FormatKey, type Platform, type CreateItem, type CreateMode, type Plan } from "../../api";
import type { CreateJob, ItemStatus } from "../../useCreateJob";
import { stemOf } from "../MediaLibrary";
import AssetPicker, { Thumb } from "./AssetPicker";
import ComposePreview from "./ComposePreview";
import BannerLayoutControls, { bannerGeo } from "./BannerLayoutControls";
import { DEFAULT_FORMATS, formatDef, FormatPicker } from "./formats";
import CircleLayoutControls, { circleGeo } from "./CircleLayoutControls";
import SquareLayoutControls, { squareGeo } from "./SquareLayoutControls";
import PresetBar from "./PresetBar";
import { Issues, ModeSwitch, ProgressBar, realErrors, useStored, type Lists } from "./common";

type Props = {
  lists: Lists;
  job: CreateJob;
  busy: boolean;
  onOpenOutput: (path: string) => void;
  onManageAssets: () => void;
};

type Setup = {
  mode: CreateMode;
  background: string | null;
  banner: string | null;
  midroll: string | null;
  selected: string[];
  bannerLayout: BannerLayout;
  circleLayout: CircleLayout;
  squareLayout?: SquareLayout;
  highlight: boolean;
  /** chosen format, remembered per mode */
  formats: Record<CreateMode, FormatKey>;
  zones: Partial<Record<Platform, boolean>>;
};

type Row = {
  asset: Asset;
  plan?: Plan;
  key?: string | null;
  existing?: { path: string; name: string }[];
  job?: ItemStatus | null;
  state: "checking" | "error" | "exists" | "new" | "queued" | "rendering" | "done" | "failed";
  reason?: string;
};

export default function BatchCreate({ lists, job, busy, onOpenOutput, onManageAssets }: Props) {
  const [setup, setSetup] = useStored<Setup>("create.batch", {
    mode: "banner", background: null, banner: null, midroll: null, selected: [], bannerLayout: DEFAULT_LAYOUT, circleLayout: DEFAULT_CIRCLE, highlight: false, zones: {}, formats: DEFAULT_FORMATS,
  });
  const [focus, setFocus] = useState<string | null>(null);
  const [plans, setPlans] = useState<Record<string, Plan>>({});
  const [checks, setChecks] = useState<Record<string, { key: string | null; existing: { path: string; name: string }[] }>>({});
  const [planning, setPlanning] = useState(false);
  const set = (patch: Partial<Setup>) => setSetup((s) => ({ ...s, ...patch }));

  const find = (kind: keyof Lists, p: string | null) => (p ? lists[kind]?.find((a) => a.path === p) ?? null : null);
  const format = formatDef(setup.formats?.[setup.mode], setup.mode);
  // Only formats with a background use one; the picked background is kept for later.
  const background = format.background ? find("backgrounds", setup.background) : null;
  const banner = find("banners", setup.banner);
  const midroll = find("midrolls", setup.midroll);
  const mode = setup.mode;
  const inputs = lists.input ?? [];
  const selected = new Set(setup.selected.filter((p) => inputs.some((a) => a.path === p)));

  const missing = [
    format.background && !background && "a background",
    mode === "banner" && !banner && "a banner",
    mode === "midroll" && !midroll && "a midroll",
  ].filter(Boolean) as string[];

  const itemFor = (a: Asset, at: number | null = null): CreateItem => ({
    mode,
    format: format.key,
    input: a.path,
    background: background?.path ?? null,
    banner: mode === "banner" ? banner?.path ?? null : null,
    midroll: mode === "midroll" ? midroll?.path ?? null : null,
    midroll_at: at,
    banner_layout: mode === "banner" ? setup.bannerLayout : null,
    circle_layout: format.key === "circle" ? setup.circleLayout : null,
    square_layout: format.key === "square" ? setup.squareLayout ?? DEFAULT_SQUARE : null,
  });

  // Plan every input with this setup (statuses on every card; cached after the first run).
  // What is being made (mode, format, files) vs. only where things sit (layouts).
  const structureKey = JSON.stringify([mode, format.key, background?.path, background?.mtime, banner?.path, banner?.mtime,
    midroll?.path, midroll?.mtime, inputs.map((a) => [a.path, a.mtime])]);
  const setupKey = JSON.stringify([structureKey,
    mode === "banner" ? setup.bannerLayout : null, format.key === "circle" ? setup.circleLayout : null,
    format.key === "square" ? setup.squareLayout ?? DEFAULT_SQUARE : null]);
  const req = useRef(0);
  const lastStructure = useRef(structureKey);
  useEffect(() => {
    // A layout-only change keeps the previous results on screen while re-checking: the
    // controls need the measured banner/circle and must not flip to "Measuring…" while
    // you drag. Anything else (mode, format, files) starts from scratch.
    if (lastStructure.current !== structureKey) {
      lastStructure.current = structureKey;
      setPlans({});
      setChecks({});
    }
    if (!inputs.length) return;
    const id = ++req.current;
    setPlanning(true);
    const t = setTimeout(async () => {
      const r = await api.planCreate(inputs.map((a) => itemFor(a)));
      if (id !== req.current) return;
      const next: Record<string, Plan> = {};
      inputs.forEach((a, i) => (next[a.path] = r.items?.[i] ?? { mode, errors: [r.error ?? "plan failed"], warnings: [] }));
      setPlans(next);
      setPlanning(false);
    }, 250);
    return () => clearTimeout(t);
  }, [setupKey]);

  // Which ones exist already (recipe = this setup + the recommended midroll point).
  useEffect(() => {
    if (planning || missing.length || !Object.keys(plans).length) return;
    let alive = true;
    const list = inputs.filter((a) => plans[a.path] && !realErrors(plans[a.path]).length);
    api.checkCreate(list.map((a) => itemFor(a, plans[a.path].midroll?.default_at ?? null))).then((r) => {
      if (!alive) return;
      const next: Record<string, { key: string | null; existing: { path: string; name: string }[] }> = {};
      list.forEach((a, i) => (next[a.path] = r[i]));
      setChecks(next);
    });
    return () => {
      alive = false;
    };
  }, [plans, planning, job.running, lists.output]);

  const rows: Row[] = inputs.map((a) => {
    const plan = plans[a.path];
    const c = checks[a.path];
    const js = job.statusFor(c?.key);
    const row: Row = { asset: a, plan, key: c?.key, existing: c?.existing, job: js, state: "checking" };
    if (js) row.state = js.status;
    else if (!plan || planning) row.state = "checking";
    else if (realErrors(plan).length) Object.assign(row, { state: "error", reason: realErrors(plan)[0] });
    else if (missing.length) row.state = "new";
    else if (!c) row.state = "checking";
    else if (c.existing.length) row.state = "exists";
    else row.state = "new";
    return row;
  });

  const chosen = rows.filter((r) => selected.has(r.asset.path));
  const toCreate = chosen.filter((r) => r.state === "new");
  const skipped = chosen.filter((r) => r.state === "exists" || r.state === "done");
  const blocked = chosen.filter((r) => r.state === "error");
  const running = chosen.filter((r) => r.state === "rendering" || r.state === "queued");
  const finished = chosen.filter((r) => r.job && (r.job.status === "done" || r.job.status === "failed"));
  const overall = running.length + finished.length
    ? (finished.length * 100 + running.reduce((s, r) => s + (r.job?.pct ?? 0), 0)) / (running.length + finished.length)
    : 0;

  const focusRow = rows.find((r) => r.asset.path === focus) ?? chosen[0] ?? rows[0];
  // The banner geometry is the same for every input; take it from any plan that has it.
  const layoutPlan = focusRow?.plan?.banner ? focusRow.plan : Object.values(plans).find((p) => p.banner);
  // The circle's size/position is the same for every input (only the crop differs).
  const circlePlan = focusRow?.plan?.circle ? focusRow.plan : Object.values(plans).find((p) => p.circle);
  // Same for the video box (square format).
  const squarePlan = focusRow?.plan?.square ? focusRow.plan : Object.values(plans).find((p) => p.square);
  const toggle = (p: string) => {
    const next = new Set(selected);
    next.has(p) ? next.delete(p) : next.add(p);
    set({ selected: [...next] });
  };
  // Per-video "shorter than the banner" warnings are summarised in one line.
  const warnings = useMemo(() => {
    const w = new Set<string>();
    const short: string[] = [];
    chosen.forEach((r) =>
      r.plan?.warnings.forEach((x) => (isShortWarning(x) ? short.push(stemOf(r.asset.name)) : w.add(x))),
    );
    const out = [...w];
    if (short.length === 1) out.unshift(`${short[0]} is shorter than the banner (the banner never plays fully)`);
    else if (short.length > 1) out.unshift(`${short.length} videos are shorter than the banner (it never plays fully): ${short.join(", ")}`);
    return out;
  }, [chosen.map((r) => r.plan).join(), chosen.length]);

  return (
    <div className="create-layout">
      <aside className="setup">
        <ModeSwitch mode={mode} onChange={(m) => set({ mode: m })} />
        <FormatPicker value={format.key} onChange={(k) => set({ formats: { ...DEFAULT_FORMATS, ...setup.formats, [mode]: k } })} />
        {format.background && (
        <AssetPicker
          title="Background"
          items={lists.backgrounds}
          value={setup.background}
          onChange={(p) => set({ background: p })}
          required
          emptyText="No backgrounds."
          onManage={onManageAssets}
        />
        )}
        {mode === "banner" ? (
          <AssetPicker title="Banner" items={lists.banners} value={setup.banner} onChange={(p) => set({ banner: p })} required checker emptyText="No banners." onManage={onManageAssets} />
        ) : (
          <AssetPicker title="Midroll" items={lists.midrolls} value={setup.midroll} onChange={(p) => set({ midroll: p })} required emptyText="No midrolls yet." onManage={onManageAssets} />
        )}
        {mode === "midroll" && <p className="muted small hint">Each video gets the midroll at its recommended point (the best silence in the window).</p>}

        <section className="picker grow">
          <header className="picker-head">
            <span className="picker-title">
              Input videos <span className="muted">({selected.size}/{inputs.length})</span>
            </span>
            <span className="spacer" />
            <button className="link-btn" onClick={() => set({ selected: inputs.map((a) => a.path) })}>All</button>
            <button className="link-btn" onClick={() => set({ selected: rows.filter((r) => r.state === "new").map((r) => r.asset.path) })}>New only</button>
            <button className="link-btn" onClick={() => set({ selected: [] })}>None</button>
          </header>
          <div className="batch-grid">
            {rows.map((r) => (
              <button
                key={r.asset.path}
                className={`bcard ${selected.has(r.asset.path) ? "sel" : ""} ${focusRow?.asset.path === r.asset.path ? "focus" : ""}`}
                onClick={() => {
                  toggle(r.asset.path);
                  setFocus(r.asset.path);
                }}
                title={r.reason ?? r.asset.name}
              >
                <Thumb asset={r.asset} />
                <span className="bcheck">{selected.has(r.asset.path) ? "✓" : ""}</span>
                <span className={`bstate ${r.state}`}>{stateLabel(r)}</span>
                {(r.state === "rendering" || r.state === "queued") && <ProgressBar value={r.job?.pct ?? 0} />}
                <div className="pick-name">{stemOf(r.asset.name)}</div>
              </button>
            ))}
          </div>
        </section>
      </aside>

      <section className="preview-col">
        {focusRow ? (
          <>
            <div className="preview-caption small muted">
              Preview: <b className="text">{stemOf(focusRow.asset.name)}</b> · click a video to preview it
            </div>
            <ComposePreview
              plan={missing.length ? null : focusRow.plan ?? null}
              loading={planning}
              input={focusRow.asset}
              background={background}
              banner={banner}
              midroll={midroll}
              at={focusRow.plan?.midroll?.default_at ?? null}
              resetKey={`${focusRow.asset.path}|${mode}|${format.key}`}
              bannerGeo={focusRow.plan?.banner ? bannerGeo(focusRow.plan.banner, setup.bannerLayout) : null}
              circleGeo={focusRow.plan?.circle && focusRow.plan.canvas ? circleGeo(focusRow.plan.circle, setup.circleLayout ?? DEFAULT_CIRCLE, focusRow.plan.canvas) : null}
              squareGeo={focusRow.plan?.square && focusRow.plan.canvas ? squareGeo(focusRow.plan.square, setup.squareLayout ?? DEFAULT_SQUARE, focusRow.plan.canvas) : null}
              highlightBanner={mode === "banner" && setup.highlight}
              zones={mode === "banner" && banner ? setup.zones : undefined}
            />
          </>
        ) : (
          <div className="empty">No input videos.</div>
        )}
      </section>

      <aside className="summary">
        <h2>Batch</h2>
        <dl className="facts">
          <dt>Type</dt>
          <dd>{mode === "banner" ? "Banner" : "Midroll"}</dd>
          <dt>Format</dt>
          <dd>{format.label}</dd>
          {format.background && (
            <>
              <dt>Background</dt>
              <dd className="ellipsis">{background ? stemOf(background.name) : <span className="muted">—</span>}</dd>
            </>
          )}
          <dt>{mode === "banner" ? "Banner" : "Midroll"}</dt>
          <dd className="ellipsis">{(mode === "banner" ? banner : midroll) ? stemOf((mode === "banner" ? banner : midroll)!.name) : <span className="muted">—</span>}</dd>
          <dt>Selected</dt>
          <dd>{chosen.length} video{chosen.length === 1 ? "" : "s"}</dd>
        </dl>

        <PresetBar
          format={format.key}
          hasBanner={mode === "banner"}
          circle={setup.circleLayout ?? DEFAULT_CIRCLE}
          banner={setup.bannerLayout}
          square={setup.squareLayout ?? DEFAULT_SQUARE}
          onApply={(p) => set({ ...(p.circle && { circleLayout: p.circle }), ...(p.square && { squareLayout: p.square }), ...(p.banner && { bannerLayout: p.banner }) })}
        />

        {format.key === "circle" && (
          <CircleLayoutControls
            circle={circlePlan?.circle}
            canvas={circlePlan?.canvas}
            value={setup.circleLayout ?? DEFAULT_CIRCLE}
            onChange={(v) => set({ circleLayout: v })}
          />
        )}

        {format.key === "square" && (
          <SquareLayoutControls
            square={squarePlan?.square}
            canvas={squarePlan?.canvas}
            value={setup.squareLayout ?? DEFAULT_SQUARE}
            onChange={(v) => set({ squareLayout: v })}
          />
        )}

        {mode === "banner" && banner && (
          <BannerLayoutControls
            banner={layoutPlan?.banner}
            canvas={layoutPlan?.canvas}
            value={setup.bannerLayout}
            onChange={(v) => set({ bannerLayout: v })}
            highlight={setup.highlight}
            onHighlight={(v) => set({ highlight: v })}
            zones={setup.zones}
            onZones={(v) => set({ zones: v })}
          />
        )}

        {missing.length > 0 && <div className="notice">Choose {missing.join(", ")}.</div>}
        {!missing.length && chosen.length === 0 && <div className="notice">Select the input videos to create.</div>}
        {planning && <div className="muted small row"><span className="spinner" /> Checking videos…</div>}

        {!missing.length && chosen.length > 0 && !planning && (
          <div className="batch-counts">
            <div><b>{toCreate.length}</b> to create</div>
            {skipped.length > 0 && <div className="muted"><b>{skipped.length}</b> already exist, skipped</div>}
            {blocked.length > 0 && (
              <div className="bad-text" title={blocked.map((r) => `${stemOf(r.asset.name)}: ${r.reason}`).join("\n")}>
                <b>{blocked.length}</b> can't be created
              </div>
            )}
          </div>
        )}
        {blocked.length > 0 && (
          <div className="issues">
            {blocked.slice(0, 4).map((r) => (
              <div key={r.asset.path} className="issue bad">✕ {stemOf(r.asset.name)}: {r.reason}</div>
            ))}
            {blocked.length > 4 && <div className="muted small">and {blocked.length - 4} more</div>}
          </div>
        )}
        <Issues errors={[]} warnings={warnings} />

        <div className="summary-foot">
          {running.length > 0 && (
            <div className="rendering">
              <div className="row small">
                <span className="spinner" /> Creating {finished.length + 1} of {finished.length + running.length}…
                <span className="spacer" />
                <span className="mono">{Math.round(overall)}%</span>
              </div>
              <ProgressBar value={overall} />
            </div>
          )}
          {!running.length && finished.length > 0 && (
            <div className="notice ok">
              Done: {finished.filter((r) => r.job?.status === "done").length} created
              {finished.some((r) => r.job?.status === "failed") && `, ${finished.filter((r) => r.job?.status === "failed").length} failed`}.
              {finished.find((r) => r.job?.path) && (
                <button className="btn sm" style={{ marginLeft: 8 }} onClick={() => onOpenOutput(finished.find((r) => r.job?.path)!.job!.path!)}>
                  Open in Output
                </button>
              )}
            </div>
          )}
          {focusRow?.existing?.length ? (
            <div className="muted small">
              {stemOf(focusRow.asset.name)} exists as{" "}
              <button className="link-btn" onClick={() => onOpenOutput(focusRow.existing![0].path)}>{stemOf(focusRow.existing[0].name)}</button>
            </div>
          ) : null}
          {toCreate.length > 0 && !running.length && (
            <button
              className="btn primary big"
              disabled={busy}
              title={busy ? "Another job is running" : undefined}
              onClick={() => job.start(toCreate.map((r) => itemFor(r.asset, r.plan?.midroll?.default_at ?? null)))}
            >
              Create {toCreate.length} video{toCreate.length === 1 ? "" : "s"}
            </button>
          )}
        </div>
      </aside>
    </div>
  );
}

const isShortWarning = (w: string) => w.includes("shorter than banner");

function stateLabel(r: Row) {
  switch (r.state) {
    case "checking": return "…";
    case "error": return "can't create";
    case "exists": return "exists";
    case "new":
      if (!r.plan?.input) return "new";
      return `${r.plan.warnings.some(isShortWarning) ? "⚠ " : ""}${fmtDuration(r.plan.input.duration)}`;
    case "queued": return "queued";
    case "rendering": return `${Math.round(r.job?.pct ?? 0)}%`;
    case "done": return "created";
    case "failed": return "failed";
  }
}
