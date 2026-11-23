import { useEffect, useMemo, useRef, useState } from "react";
import { api, DEFAULT_CIRCLE, DEFAULT_LAYOUT, DEFAULT_SQUARE, type SquareLayout, fmtDuration, type BannerLayout, type CircleLayout, type FormatKey, type Platform, type CreateItem, type CreateMode, type Plan } from "../../api";
import type { CreateJob } from "../../useCreateJob";
import { stemOf } from "../MediaLibrary";
import AssetPicker from "./AssetPicker";
import ComposePreview from "./ComposePreview";
import BannerLayoutControls, { bannerGeo } from "./BannerLayoutControls";
import { DEFAULT_FORMATS, formatDef, FormatPicker } from "./formats";
import CircleLayoutControls, { circleGeo } from "./CircleLayoutControls";
import SquareLayoutControls, { squareGeo } from "./SquareLayoutControls";
import PresetBar from "./PresetBar";
import { atIssues, Issues, ModeSwitch, ProgressBar, realErrors, useStored, type Lists } from "./common";

type Props = {
  lists: Lists;
  job: CreateJob;
  busy: boolean;
  onOpenOutput: (path: string) => void;
  onManageAssets: () => void;
};

type Setup = {
  mode: CreateMode;
  input: string | null;
  background: string | null;
  banner: string | null;
  midroll: string | null;
  bannerLayout: BannerLayout;
  circleLayout: CircleLayout;
  squareLayout?: SquareLayout;
  highlight: boolean;
  /** chosen format, remembered per mode */
  formats: Record<CreateMode, FormatKey>;
  zones: Partial<Record<Platform, boolean>>;
};

export default function SingleCreate({ lists, job, busy, onOpenOutput, onManageAssets }: Props) {
  const [setup, setSetup] = useStored<Setup>("create.single", {
    mode: "banner", input: null, background: null, banner: null, midroll: null, bannerLayout: DEFAULT_LAYOUT, circleLayout: DEFAULT_CIRCLE, highlight: false, zones: {}, formats: DEFAULT_FORMATS,
  });
  const [at, setAt] = useState<number | null>(null); // null = recommended default
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [check, setCheck] = useState<{ key: string | null; existing: { path: string; name: string }[] } | null>(null);
  const set = (patch: Partial<Setup>) => setSetup((s) => ({ ...s, ...patch }));

  // Selections that no longer exist on disk count as "not selected".
  const find = (kind: keyof Lists, p: string | null) => (p ? lists[kind]?.find((a) => a.path === p) ?? null : null);
  const input = find("input", setup.input);
  const format = formatDef(setup.formats?.[setup.mode], setup.mode);
  // Only formats with a background use one; the picked background is kept for later.
  const background = format.background ? find("backgrounds", setup.background) : null;
  const banner = find("banners", setup.banner);
  const midroll = find("midrolls", setup.midroll);
  const mode = setup.mode;

  const item: CreateItem | null = useMemo(
    () =>
      input
        ? {
            mode,
            format: format.key,
            input: input.path,
            background: background?.path ?? null,
            banner: mode === "banner" ? banner?.path ?? null : null,
            midroll: mode === "midroll" ? midroll?.path ?? null : null,
            midroll_at: null,
            banner_layout: mode === "banner" ? setup.bannerLayout : null,
            circle_layout: format.key === "circle" ? setup.circleLayout : null,
            square_layout: format.key === "square" ? setup.squareLayout ?? DEFAULT_SQUARE : null,
          }
        : null,
    [mode, format.key, input?.path, input?.mtime, background?.path, background?.mtime, banner?.path, banner?.mtime, midroll?.path, midroll?.mtime,
      JSON.stringify(setup.bannerLayout), JSON.stringify(setup.circleLayout), JSON.stringify(setup.squareLayout)],
  );

  // A different input or midroll -> back to the recommended position.
  useEffect(() => setAt(null), [input?.path, midroll?.path, mode]);

  // Plan (geometry + checks) from create_video.py whenever the setup changes.
  const req = useRef(0);
  useEffect(() => {
    if (!item) {
      setPlan(null);
      return;
    }
    const id = ++req.current;
    setPlanning(true);
    const t = setTimeout(async () => {
      const r = await api.planCreate([item]);
      if (id !== req.current) return;
      setPlan(r.items?.[0] ?? { mode: item.mode, errors: [r.error ?? "plan failed"], warnings: [] });
      setPlanning(false);
    }, 250);
    return () => clearTimeout(t);
  }, [item]);

  const effAt = plan?.midroll ? (at ?? plan.midroll.default_at) : null;
  const missing = [
    !input && "an input video",
    format.background && !background && "a background",
    mode === "banner" && !banner && "a banner",
    mode === "midroll" && !midroll && "a midroll",
  ].filter(Boolean) as string[];
  const ai = atIssues(plan, effAt);
  const errors = plan && !planning ? [...realErrors(plan), ...ai.errors] : [];
  const warnings = plan && !planning ? [...plan.warnings, ...ai.warnings] : [];
  const planFits = !!plan && plan.mode === mode && (!plan.format || plan.format === format.key);
  const complete = !!item && !missing.length && planFits && !planning;
  const finalItem: CreateItem | null = complete ? { ...item!, midroll_at: effAt } : null;

  // Does a video with exactly this recipe exist already?
  const finalKey = JSON.stringify(finalItem);
  useEffect(() => {
    setCheck(null);
    if (!finalItem) return;
    let alive = true;
    api.checkCreate([finalItem]).then((r) => alive && setCheck(r[0]));
    return () => {
      alive = false;
    };
  }, [finalKey, job.running, lists.output]);

  const st = job.statusFor(check?.key);
  const existing = check?.existing ?? [];
  const canCreate = complete && !errors.length && !!check?.key && !existing.length && !busy && st?.status !== "rendering" && st?.status !== "queued";

  return (
    <div className="create-layout">
      <aside className="setup">
        <ModeSwitch mode={mode} onChange={(m) => set({ mode: m })} />
        <FormatPicker value={format.key} onChange={(k) => set({ formats: { ...DEFAULT_FORMATS, ...setup.formats, [mode]: k } })} />
        <AssetPicker title="Input video" items={lists.input} value={setup.input} onChange={(p) => set({ input: p })} required emptyText="No input videos." onManage={onManageAssets} />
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
        {mode === "midroll" && (
          <p className="muted small hint">The midroll plays full screen, then the video continues.</p>
        )}
      </aside>

      <section className="preview-col">
        <ComposePreview
          plan={planFits ? plan : null}
          loading={planning}
          input={input}
          background={background}
          banner={banner}
          midroll={midroll}
          at={effAt}
          onAtChange={(v) => setAt(v)}
          resetKey={`${input?.path}|${mode}|${format.key}`}
          bannerGeo={plan?.banner ? bannerGeo(plan.banner, setup.bannerLayout) : null}
          circleGeo={plan?.circle && plan.canvas ? circleGeo(plan.circle, setup.circleLayout ?? DEFAULT_CIRCLE, plan.canvas) : null}
          squareGeo={plan?.square && plan.canvas ? squareGeo(plan.square, setup.squareLayout ?? DEFAULT_SQUARE, plan.canvas) : null}
          highlightBanner={mode === "banner" && setup.highlight}
              zones={mode === "banner" && banner ? setup.zones : undefined}
        />
      </section>

      <aside className="summary">
        <h2>Summary</h2>
        <dl className="facts">
          <dt>Type</dt>
          <dd>{mode === "banner" ? "Banner" : "Midroll"}</dd>
          <dt>Input</dt>
          <dd className="ellipsis" title={input?.name}>
            {input ? `${stemOf(input.name)}` : <span className="muted">—</span>}
            {input?.info?.duration != null && <span className="muted"> · {fmtDuration(input.info.duration)}</span>}
          </dd>
          <dt>Format</dt>
          <dd>{format.label}</dd>
          {format.background && (
            <>
              <dt>Background</dt>
              <dd className="ellipsis">{background ? stemOf(background.name) : <span className="muted">—</span>}</dd>
            </>
          )}
          {mode === "banner" ? (
            <>
              <dt>Banner</dt>
              <dd className="ellipsis">{banner ? stemOf(banner.name) : <span className="muted">—</span>}</dd>
            </>
          ) : (
            <>
              <dt>Midroll</dt>
              <dd className="ellipsis">{midroll ? stemOf(midroll.name) : <span className="muted">—</span>}</dd>
              <dt>Inserted at</dt>
              <dd className="mono">
                {effAt != null ? `${effAt.toFixed(1)}s` : "—"}
                {plan?.midroll && at != null && Math.abs(at - plan.midroll.default_at) > 0.05 && (
                  <button className="link-btn" onClick={() => setAt(null)}>reset</button>
                )}
              </dd>
            </>
          )}
          {plan?.duration != null && !planning && (
            <>
              <dt>Length</dt>
              <dd className="mono">{fmtDuration(plan.duration)}</dd>
            </>
          )}
        </dl>

        <PresetBar
          format={format.key}
          hasBanner={mode === "banner"}
          circle={setup.circleLayout ?? DEFAULT_CIRCLE}
          banner={setup.bannerLayout}
          square={setup.squareLayout ?? DEFAULT_SQUARE}
          onApply={(p) => set({ ...(p.circle && { circleLayout: p.circle }), ...(p.square && { squareLayout: p.square }), ...(p.banner && { bannerLayout: p.banner }) })}
        />

        {format.key === "circle" && input && (
          <CircleLayoutControls
            circle={planFits ? plan?.circle : null}
            canvas={plan?.canvas}
            value={setup.circleLayout ?? DEFAULT_CIRCLE}
            onChange={(v) => set({ circleLayout: v })}
          />
        )}

        {format.key === "square" && input && (
          <SquareLayoutControls
            square={planFits ? plan?.square : null}
            canvas={plan?.canvas}
            value={setup.squareLayout ?? DEFAULT_SQUARE}
            onChange={(v) => set({ squareLayout: v })}
          />
        )}

        {mode === "banner" && banner && (
          <BannerLayoutControls
            banner={plan?.mode === "banner" ? plan.banner : null}
            canvas={plan?.canvas}
            value={setup.bannerLayout}
            onChange={(v) => set({ bannerLayout: v })}
            highlight={setup.highlight}
            onHighlight={(v) => set({ highlight: v })}
            zones={setup.zones}
            onZones={(v) => set({ zones: v })}
          />
        )}

        {missing.length > 0 && <div className="notice">Choose {missing.join(", ")}.</div>}
        {planning && <div className="muted small row"><span className="spinner" /> Checking…</div>}
        <Issues errors={errors} warnings={warnings} />

        <div className="summary-foot">
          {st?.status === "rendering" || st?.status === "queued" ? (
            <div className="rendering">
              <div className="row small">
                <span className="spinner" /> Creating… <span className="spacer" />
                <span className="mono">{Math.round(st.pct ?? 0)}%</span>
              </div>
              <ProgressBar value={st.pct ?? 0} />
            </div>
          ) : st?.status === "failed" ? (
            <div className="notice bad">Failed: {st.error}</div>
          ) : null}

          {existing.length > 0 ? (
            <div className={`notice ${st?.status === "done" ? "ok" : ""}`}>
              <div>{st?.status === "done" ? "Created." : "This video already exists."}</div>
              {existing.map((e) => (
                <div key={e.path} className="row">
                  <span className="ellipsis mono small" title={e.name}>{stemOf(e.name)}</span>
                  <span className="spacer" />
                  <button className="btn sm" onClick={() => onOpenOutput(e.path)}>Open in Output</button>
                </div>
              ))}
            </div>
          ) : (
            canCreate && (
              <button className="btn primary big" onClick={() => finalItem && job.start([finalItem])}>
                Create video
              </button>
            )
          )}
          {complete && !errors.length && !existing.length && busy && st?.status !== "rendering" && (
            <div className="muted small">Another job is running; wait for it to finish.</div>
          )}
        </div>
      </aside>
    </div>
  );
}
