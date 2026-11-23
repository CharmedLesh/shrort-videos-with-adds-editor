import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { fmtDuration, type Asset, type Plan, type Platform } from "../../api";
import { store, VolumeControl } from "../MediaLibrary";
import { useAssetSrc } from "./AssetPicker";
import type { BannerGeo } from "./BannerLayoutControls";
import { circleInner, type CircleGeo } from "./CircleLayoutControls";
import type { SquareGeo } from "./SquareLayoutControls";

/**
 * Live preview of a composition, laid out with the exact geometry create_video.py
 * computes (plan). Input + midroll carry the sound; background and banner loop muted.
 *
 * Midroll mode has a virtual timeline: [input 0..at] [midroll 0..M] [input at..D].
 */
type Props = {
  plan: Plan | null;
  loading: boolean;
  input: Asset | null;
  background: Asset | null;
  banner: Asset | null;
  midroll: Asset | null;
  /** effective midroll position (s, input time) */
  at: number | null;
  onAtChange?: (at: number) => void;
  /** where the preview starts over (e.g. the input path) */
  resetKey: string;
  /** banner placement while the user edits it (instant; the plan catches up) */
  bannerGeo?: BannerGeo | null;
  /** draw a thin outline around the banner's visible area (preview only) */
  highlightBanner?: boolean;
  /** circle placement while the user edits it (instant; the plan catches up) */
  circleGeo?: CircleGeo | null;
  /** video box placement (square format) while the user edits it */
  squareGeo?: SquareGeo | null;
  /** platforms whose UI zones to draw (preview only) */
  zones?: Partial<Record<Platform, boolean>>;
};

type Zone = { key: string; name: string; label: string; rect: [number, number, number, number]; tone: "instagram" | "tiktok" | "both" };
const ZONE_LABEL: Record<string, string> = { top_bar: "top", bottom_bar: "bottom", right_buttons: "buttons" };
/** The size that defines the zone (as in compose.safe_zones): bar height, or column width. */
const zoneSize = (name: string, r: number[]) => `${name === "right_buttons" ? r[2] - r[0] : r[3] - r[1]}px`;

/** One platform: its own zones. Both: per zone type, the area covering both platforms
 *  (the larger band / column), i.e. what a video for both must keep clear. */
function zonesToDraw(plan: Plan, on: Partial<Record<Platform, boolean>> | undefined): Zone[] {
  const all = plan.ui_zones ?? {};
  const platforms = (["instagram", "tiktok"] as Platform[]).filter((p) => on?.[p] && all[p]?.length);
  if (platforms.length === 1) {
    const p = platforms[0];
    const name = p === "instagram" ? "Instagram" : "TikTok";
    return all[p]!.map((z) => ({ key: `${p}-${z.name}`, name: z.name, label: `${name} ${ZONE_LABEL[z.name] ?? z.name} ${zoneSize(z.name, z.rect)}`, rect: z.rect, tone: p }));
  }
  if (platforms.length === 2) {
    const byName = new Map<string, [number, number, number, number]>();
    for (const p of platforms) {
      for (const z of all[p]!) {
        const r = byName.get(z.name);
        byName.set(z.name, r ? [Math.min(r[0], z.rect[0]), Math.min(r[1], z.rect[1]), Math.max(r[2], z.rect[2]), Math.max(r[3], z.rect[3])] : [...z.rect]);
      }
    }
    return [...byName].map(([name, rect]) => ({ key: `both-${name}`, name, label: `Both ${ZONE_LABEL[name] ?? name} ${zoneSize(name, rect)}`, rect, tone: "both" }));
  }
  return [];
}

type Phase = "pre" | "mid" | "post";
const pct = (v: number, of: number) => `${(v / of) * 100}%`;

export default function ComposePreview(props: Props) {
  const { plan, loading, at, onAtChange, resetKey } = props;
  const ok = !!plan?.input && !!plan.canvas;
  const midroll = plan?.mode === "midroll" && plan.midroll ? plan.midroll : null;
  const D = plan?.input?.duration ?? 0;
  const M = midroll?.duration ?? 0;
  const A = midroll ? Math.min(Math.max(at ?? midroll.default_at, 0), D) : 0;
  const total = midroll ? D + M : D;

  const src = {
    input: useAssetSrc(props.input).src,
    background: useAssetSrc(plan?.background ? props.background : null).src,
    banner: useAssetSrc(plan?.mode === "banner" && plan.banner ? props.banner : null).src,
    midroll: useAssetSrc(midroll ? props.midroll : null).src,
  };

  const inputEl = useRef<HTMLVideoElement>(null);
  const midEl = useRef<HTMLVideoElement>(null);
  const bgEl = useRef<HTMLVideoElement>(null);
  const bannerEl = useRef<HTMLVideoElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  const [playing, setPlaying] = useState(false);
  const [vt, setVt] = useState(0);
  const [scale, setScale] = useState(0.3);
  const [volume, setVolume] = useState(() => Number(store.get("assets.volume", "0.7")));
  const [muted, setMuted] = useState(false);
  const s = useRef({ playing: false, vt: 0, phase: "pre" as Phase, lastSync: 0 });
  // Latest timing values for the animation loop and event handlers.
  const t = useRef({ D, M, A, total, midroll: !!midroll, bgDur: plan?.background?.duration ?? 0, bgOffset: plan?.background?.offset ?? 0 });
  t.current = { D, M, A, total, midroll: !!midroll, bgDur: plan?.background?.duration ?? 0, bgOffset: plan?.background?.offset ?? 0 };

  useEffect(() => store.set("assets.volume", String(volume)), [volume]);
  useEffect(() => {
    for (const el of [inputEl.current, midEl.current]) {
      if (!el) continue;
      el.volume = volume;
      el.muted = muted;
    }
  });

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setScale(el.clientWidth / (plan?.canvas?.[0] ?? 1080)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ok, plan?.canvas?.[0]]);

  const phaseFor = (v: number): Phase => (!t.current.midroll ? "pre" : v < t.current.A ? "pre" : v < t.current.A + t.current.M ? "mid" : "post");
  const inputTime = (v: number, ph: Phase) => (ph === "pre" ? v : ph === "mid" ? t.current.A : v - t.current.M);

  const syncLoops = (it: number) => {
    const bg = bgEl.current;
    const { bgDur, bgOffset } = t.current;
    if (bg && bgDur > 0) bg.currentTime = (bgOffset + it) % bgDur;
    const b = bannerEl.current;
    if (b && b.duration > 0) b.currentTime = it % b.duration;
  };

  const pauseAll = () => [inputEl, midEl, bgEl, bannerEl].forEach((r) => r.current?.pause());

  const startPhase = (ph: Phase) => {
    const play = (el: HTMLVideoElement | null) => el?.play().catch(() => {});
    if (ph === "mid") play(midEl.current);
    else [inputEl.current, bgEl.current, bannerEl.current].forEach(play);
  };

  /** Jump to virtual time v; keep playing if `play`. */
  const seek = useCallback((v: number, play = s.current.playing) => {
    v = Math.max(0, Math.min(v, t.current.total));
    const ph = phaseFor(v);
    pauseAll();
    s.current.phase = ph;
    s.current.vt = v;
    const it = inputTime(v, ph);
    if (inputEl.current) inputEl.current.currentTime = Math.min(it, Math.max(0, t.current.D - 0.01));
    if (midEl.current) midEl.current.currentTime = ph === "mid" ? v - t.current.A : 0;
    syncLoops(it);
    setVt(v);
    s.current.playing = play;
    setPlaying(play);
    if (play) startPhase(ph);
  }, []);

  const toggle = () => {
    if (s.current.playing) {
      pauseAll();
      s.current.playing = false;
      setPlaying(false);
    } else {
      seek(s.current.vt >= t.current.total - 0.05 ? 0 : s.current.vt, true);
    }
  };

  // The animation loop: advance the virtual clock and switch input <-> midroll.
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    const tick = (now: number) => {
      const st = s.current;
      const { A, M, D, total } = t.current;
      const inp = inputEl.current;
      const mid = midEl.current;
      if (st.phase === "mid") {
        if (mid) st.vt = A + mid.currentTime;
        if (!mid || mid.ended || mid.currentTime >= M - 0.04) {
          mid?.pause();
          st.phase = "post";
          if (inp) inp.currentTime = A;
          syncLoops(A);
          startPhase("post");
        }
      } else if (inp) {
        const it = inp.currentTime;
        st.vt = st.phase === "pre" ? it : it + M;
        if (t.current.midroll && st.phase === "pre" && it >= A) {
          [inp, bgEl.current, bannerEl.current].forEach((e) => e?.pause());
          st.phase = "mid";
          st.vt = A;
          if (mid) mid.currentTime = 0;
          startPhase("mid");
        } else if (inp.ended || it >= D - 0.03) {
          pauseAll();
          st.playing = false;
          st.vt = total;
          setPlaying(false);
        } else if (now - st.lastSync > 1000) {
          // keep the looping layers in step with the input (they drift after loops)
          st.lastSync = now;
          const b = bannerEl.current;
          if (b && b.duration > 0 && Math.abs(b.currentTime - (it % b.duration)) > 0.25) b.currentTime = it % b.duration;
        }
      }
      setVt(st.vt);
      if (st.playing) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  // New input (or mode): start over, paused, resting at 1 s: banners animate in, so
  // frame 0 often shows nothing yet.
  useEffect(() => {
    seek(Math.min(1, t.current.total / 2), false);
  }, [resetKey, plan?.mode, ok]);

  // Moving the midroll: show the moment just before it (paused).
  const lastA = useRef(A);
  useEffect(() => {
    if (!midroll || Math.abs(lastA.current - A) < 0.05) return;
    lastA.current = A;
    const id = setTimeout(() => seek(Math.max(0, A - 1.5), false), 250);
    return () => clearTimeout(id);
  }, [A, !!midroll]);

  // Re-apply the clock when a layer (re)loads its source.
  const onLoaded = () => seek(s.current.vt, s.current.playing);

  if (!ok) {
    return (
      <div className="compose">
        <div className="compose-stage-wrap">
          <div className="compose-stage empty-stage">
            {loading ? <span className="spinner" /> : <span className="muted small">{plan?.errors?.[0] ?? "Choose an input video to see the preview"}</span>}
          </div>
        </div>
      </div>
    );
  }

  const [W, H] = plan!.canvas!;
  const inp = plan!.input!;
  const circle = plan!.circle ? { ...plan!.circle, ...(props.circleGeo ?? {}) } : null;
  const square = !circle && plan!.square ? { ...plan!.square, ...(props.squareGeo ?? {}) } : null;
  const bg = plan!.background;
  const banner = plan!.mode === "banner" && plan!.banner ? { ...plan!.banner, ...(props.bannerGeo ?? {}) } : null;
  const phase = phaseFor(vt);
  const fit = plan!.fit ?? "contain";
  // the picture inside the circle: cover fills it, contain fits a box on black
  // the video box: its crop (source area [w, h, x, y]) fills the box (cover)
  const inner = circle
    ? circleInner(circle, circle.fit ?? "cover", circle.diameter)
    : square
      ? { box: [0, 0, square.size[0], square.size[1]], src: [square.crop[2], square.crop[3], square.crop[0], square.crop[1]] }
      : null;
  const inputVideo = (
    <video
      ref={inputEl}
      src={src.input ?? undefined}
      playsInline
      preload="auto"
      onLoadedMetadata={onLoaded}
      style={
        inner
          ? {
              // the source area inner.src fills the box exactly
              position: "absolute",
              width: pct(inp.width, inner.src[2]),
              height: pct(inp.height, inner.src[3]),
              left: pct(-inner.src[0], inner.src[2]),
              top: pct(-inner.src[1], inner.src[3]),
              maxWidth: "none",
            }
          : { position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: fit }
      }
    />
  );

  return (
    <div className="compose">
      <div className="compose-stage-wrap">
        <div className="compose-stage" ref={stageRef} style={{ aspectRatio: `${W} / ${H}` }} onClick={toggle}>
          {bg && (
            <div className="layer" style={{ filter: bg.blur ? `blur(${bg.blur * scale}px)` : undefined }}>
              {bg.kind === "image" ? (
                <img src={src.background ?? undefined} alt="" className="cover" />
              ) : (
                <video ref={bgEl} src={src.background ?? undefined} className="cover" muted loop playsInline preload="auto" onLoadedMetadata={onLoaded} />
              )}
              {bg.darken > 0 && <div className="layer" style={{ background: `rgba(0,0,0,${bg.darken})` }} />}
            </div>
          )}
          {circle ? (
            <div
              className="circle"
              style={{ left: pct(circle.pos[0], W), top: pct(circle.pos[1], H), width: pct(circle.diameter, W), height: pct(circle.diameter, H) }}
            >
              <div
                style={{
                  position: "absolute",
                  overflow: "hidden",
                  left: pct(inner!.box[0], circle.diameter),
                  top: pct(inner!.box[1], circle.diameter),
                  width: pct(inner!.box[2], circle.diameter),
                  height: pct(inner!.box[3], circle.diameter),
                }}
              >
                {inputVideo}
              </div>
            </div>
          ) : square ? (
            <div
              className="vbox"
              style={{
                left: pct(square.pos[0], W),
                top: pct(square.pos[1], H),
                width: pct(square.size[0], W),
                height: pct(square.size[1], H),
                // px of the 1080 px frame, as % of the box's own width / height
                borderRadius: square.radius ? `${pct(square.radius, square.size[0])} / ${pct(square.radius, square.size[1])}` : undefined,
              }}
            >
              {inputVideo}
            </div>
          ) : (
            <div className="layer" style={{ background: "#000" }}>{inputVideo}</div>
          )}
          {banner && (
            <video
              ref={bannerEl}
              src={src.banner ?? undefined}
              muted
              loop
              playsInline
              preload="auto"
              onLoadedMetadata={onLoaded}
              style={{ position: "absolute", left: pct(banner.pos[0], W), top: pct(banner.pos[1], H), width: pct(banner.size[0], W), height: pct(banner.size[1], H), objectFit: "fill" }}
            />
          )}
          {zonesToDraw(plan!, props.zones).map((z) => (
            // Preview only: never part of the rendered video.
            <div
              key={z.key}
              className={`ui-zone ${z.tone} ${z.name}`}
              style={{ left: pct(z.rect[0], W), top: pct(z.rect[1], H), width: pct(z.rect[2] - z.rect[0], W), height: pct(z.rect[3] - z.rect[1], H) }}
            >
              <span>{z.label}</span>
            </div>
          ))}
          {banner && props.highlightBanner && (
            // Preview only: never part of the rendered video.
            <div
              className="banner-outline"
              style={{
                left: pct(banner.bbox[0], W),
                top: pct(banner.bbox[1], H),
                width: pct(banner.bbox[2] - banner.bbox[0], W),
                height: pct(banner.bbox[3] - banner.bbox[1], H),
              }}
            >
              <span className="mono">{banner.bbox[2] - banner.bbox[0]}×{banner.bbox[3] - banner.bbox[1]}</span>
            </div>
          )}
          {midroll && (
            <div className="layer" style={{ background: "#000", visibility: phase === "mid" ? "visible" : "hidden" }}>
              <video ref={midEl} src={src.midroll ?? undefined} playsInline preload="auto" onLoadedMetadata={onLoaded} style={{ width: "100%", height: "100%", objectFit: plan!.midroll_fit ?? fit }} />
              <span className="ad-tag">Midroll</span>
            </div>
          )}
          {!playing && (
            <div className="play-overlay">
              <svg width="44" height="44" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
            </div>
          )}
          {loading && <div className="stage-loading"><span className="spinner" /></div>}
        </div>
      </div>

      <div className="transport">
        <button className="icon-btn" onClick={toggle} aria-label={playing ? "Pause" : "Play"}>
          {playing ? (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h4v14H6zM14 5h4v14h-4z" /></svg>
          ) : (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
          )}
        </button>
        <span className="mono small time">
          {fmtDuration(vt)} / {fmtDuration(total)}
        </span>
        {midroll && phase === "mid" && <span className="pill running">midroll playing</span>}
        <span className="spacer" />
        <VolumeControl volume={volume} muted={muted} onVolume={setVolume} onMuted={setMuted} />
      </div>

      {midroll ? (
        <MidrollTimeline
          duration={D}
          midroll={midroll}
          at={A}
          silences={inp.silences}
          playhead={inputTime(vt, phase)}
          inMidroll={phase === "mid"}
          onSeek={(it) => seek(it < A ? it : it + M)}
          onAtChange={onAtChange}
        />
      ) : (
        <SimpleTimeline duration={total} value={vt} onSeek={(v) => seek(v)} />
      )}
    </div>
  );
}

function useTrack(duration: number) {
  const ref = useRef<HTMLDivElement>(null);
  const toTime = (clientX: number) => {
    const r = ref.current!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * duration;
  };
  return { ref, toTime };
}

function SimpleTimeline({ duration, value, onSeek }: { duration: number; value: number; onSeek: (t: number) => void }) {
  const { ref, toTime } = useTrack(duration);
  return (
    <div className="timeline">
      <div
        className="track"
        ref={ref}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          onSeek(toTime(e.clientX));
        }}
        onPointerMove={(e) => e.buttons === 1 && onSeek(toTime(e.clientX))}
      >
        <div className="track-fill" style={{ width: pct(value, duration || 1) }} />
        <div className="playhead" style={{ left: pct(value, duration || 1) }} />
      </div>
    </div>
  );
}

type TimelineProps = {
  duration: number;
  midroll: NonNullable<Plan["midroll"]>;
  at: number;
  silences: [number, number][];
  playhead: number;
  inMidroll: boolean;
  onSeek: (inputTime: number) => void;
  onAtChange?: (at: number) => void;
};

/** Input-time axis: recommended window, silences (recommended spots), tail guard,
 *  the draggable midroll marker and the playhead. */
function MidrollTimeline({ duration: D, midroll, at, silences, playhead, inMidroll, onSeek, onAtChange }: TimelineProps) {
  const { ref, toTime } = useTrack(D);
  const [drag, setDrag] = useState<number | null>(null);
  const editable = !!onAtChange;
  const shown = drag ?? at;
  const [wa, wb] = midroll.window;
  const lo = midroll.min_at;
  const hi = Math.max(lo, D - 0.5);

  const snap = (v: number) => {
    const r = ref.current!.getBoundingClientRect();
    const px = 8 * (D / r.width); // snap within 8 px of a recommendation
    const near = midroll.candidates.find((c) => Math.abs(c.at - v) <= px);
    return Math.round(Math.max(lo, Math.min(hi, near ? near.at : v)) * 10) / 10;
  };

  return (
    <div className="timeline midroll-tl">
      <div className="tl-scale mono">
        <span>0:00</span>
        <span>{fmtDuration(D)}</span>
      </div>
      <div
        className="track tall"
        ref={ref}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          onSeek(toTime(e.clientX));
        }}
        onPointerMove={(e) => e.buttons === 1 && drag === null && onSeek(toTime(e.clientX))}
      >
        <div className="tl-window" style={{ left: pct(wa, D), width: pct(Math.max(0, wb - wa), D) }} title={`Recommended window ${wa}–${wb}s`} />
        <div className="tl-guard" style={{ left: pct(D - midroll.tail_guard, D), width: pct(midroll.tail_guard, D) }} title={`Last ${midroll.tail_guard}s: avoid`} />
        {silences.map(([a, b]) => (
          <div key={a} className="tl-silence" style={{ left: pct(a, D), width: pct(Math.max(b - a, D / 400), D) }} />
        ))}
        {midroll.candidates.map((c) => (
          <button
            key={c.at}
            className={`tl-cand ${c.in_window ? "in" : ""}`}
            style={{ left: pct(c.at, D) }}
            title={`Silence ${c.silence[0].toFixed(1)}–${c.silence[1].toFixed(1)}s${c.in_window ? " (recommended)" : ""}`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => onAtChange?.(c.at)}
            disabled={!editable}
          />
        ))}
        <div className="playhead" style={{ left: pct(playhead, D) }} />
        <div
          className={`tl-marker ${editable ? "editable" : ""} ${inMidroll ? "live" : ""}`}
          style={{ left: pct(shown, D) }}
          onPointerDown={(e) => {
            if (!editable) return;
            e.stopPropagation();
            e.currentTarget.setPointerCapture(e.pointerId);
            setDrag(snap(toTime(e.clientX)));
          }}
          onPointerMove={(e) => drag !== null && setDrag(snap(toTime(e.clientX)))}
          onPointerUp={() => {
            if (drag !== null) onAtChange?.(drag);
            setDrag(null);
          }}
          title={editable ? "Drag to move the midroll" : "Midroll position (automatic)"}
        >
          <span className="tl-marker-label mono">▶ {shown.toFixed(1)}s</span>
        </div>
      </div>
      <div className="tl-legend small">
        <span><i className="sw window" /> recommended window</span>
        <span><i className="sw silence" /> silence</span>
        <span><i className="sw guard" /> avoid (end)</span>
        <span className="spacer" />
        {editable && midroll.candidates.length > 0 && (
          <span className="tl-chips">
            Recommended:
            {midroll.candidates
              .filter((c) => c.in_window)
              .slice(0, 6)
              .map((c) => (
                <button key={c.at} className={`chip ${Math.abs(c.at - at) < 0.05 ? "on" : ""}`} onClick={() => onAtChange?.(c.at)}>
                  {c.at.toFixed(1)}s
                </button>
              ))}
            {!midroll.candidates.some((c) => c.in_window) && <span className="muted"> no silences in the window</span>}
          </span>
        )}
      </div>
    </div>
  );
}
