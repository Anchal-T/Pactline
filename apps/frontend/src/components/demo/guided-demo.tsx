"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowCounterClockwise, CaretLeft, CaretRight, Pause, Play } from "@phosphor-icons/react";
import { ApiError, apiGet } from "@/lib/api";

type ReplayFrame = {
  file: string;
  eventType: string;
  occurredAt: string;
  receivedAt: string;
  outcome: "stored" | "duplicate" | "out_of_order";
  annotation: string;
};

type Replay = { synthetic: true; paths: string[]; path: string; frames: ReplayFrame[] };
const PACE_MS = [1000, 3000, 6000] as const;

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function simulatedSpan(frames: ReplayFrame[]) {
  if (frames.length === 0) return null;
  if (frames.length === 1) return "Single event";
  const first = new Date(frames[0]!.receivedAt).valueOf();
  const last = new Date(frames.at(-1)!.receivedAt).valueOf();
  const days = Math.max(0, Math.round((last - first) / 86_400_000));
  return `${days} simulated ${days === 1 ? "day" : "days"}`;
}

export function GuidedDemo() {
  const [path, setPath] = useState("recovery");
  const [replay, setReplay] = useState<Replay | null>(null);
  const [cursor, setCursor] = useState(0);
  const [pace, setPace] = useState<(typeof PACE_MS)[number]>(3000);
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async (selectedPath: string) => {
    setPath(selectedPath);
    setLoading(true);
    setPlaying(false);
    setError("");
    try {
      const result = await apiGet<Replay>(`/api/demo/replay?path=${encodeURIComponent(selectedPath)}`);
      if (result.synthetic !== true || !Array.isArray(result.frames) || !Array.isArray(result.paths)) throw new Error("Replay response did not identify a synthetic fixture.");
      setReplay(result);
      setPath(result.path);
      setCursor(0);
    } catch (cause) {
      setReplay(null);
      setError(cause instanceof ApiError && cause.status === 401
        ? "Your session expired. Sign in again to continue."
        : "The demo replay is temporarily unavailable.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load("recovery"); }, [load]);
  const frameCount = replay?.frames.length ?? 0;
  useEffect(() => {
    if (!playing || cursor >= frameCount - 1) return;
    const timer = window.setTimeout(() => {
      setCursor(cursor + 1);
      if (cursor + 1 === frameCount - 1) setPlaying(false);
    }, pace);
    return () => window.clearTimeout(timer);
  }, [playing, pace, frameCount, cursor]);

  const frames = replay?.frames ?? [];
  const activeFrame = frames[cursor];
  const span = useMemo(() => simulatedSpan(frames), [frames]);
  const reset = () => { setPlaying(false); setCursor(0); };
  const step = (delta: number) => {
    setPlaying(false);
    setCursor((current) => Math.min(Math.max(0, current + delta), Math.max(0, frames.length - 1)));
  };

  return (
    <section className="grid gap-5" aria-label="Synthetic event replay">
      <div className="rounded-[1.5rem] border border-gold-line bg-gold-soft p-4 sm:flex sm:items-start sm:gap-3 sm:p-5">
        <span className="mt-0.5 inline-flex shrink-0 rounded-full border border-gold-line px-2.5 py-1 font-mono text-xs text-ink-2">Synthetic data</span>
        <p className="mt-3 text-sm leading-6 text-ink-2 sm:mt-0">This walkthrough runs in an isolated sandbox. The ingress badge reports what the replay observed. The annotation describes the fixture’s intended outcome.</p>
      </div>

      <div className="bezel">
        <div className="bezel-core grid gap-5 p-5 sm:p-7">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              {span && <p className="t-mono text-ink-3">{span}</p>}
              <h2 className="mt-1 font-display text-3xl font-normal tracking-tight text-ink">Follow the recovery timeline</h2>
            </div>
            <label className="grid gap-1 text-xs text-ink-3">Scenario
              <select value={path} onChange={(event) => void load(event.target.value)} disabled={loading || !replay} className="h-10 min-w-44 rounded-full border border-line-strong bg-surface px-4 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring">
                {(replay?.paths ?? [path]).map((item) => <option key={item} value={item}>{item.replaceAll("-", " ")}</option>)}
              </select>
            </label>
          </div>

          <div className="grid gap-3 rounded-[1.25rem] border border-line bg-surface/75 p-4 sm:grid-cols-[1fr_auto] sm:items-center sm:p-5">
            <div aria-live="polite" className="min-w-0">
              <p className="t-mono text-ink-3">Simulated time · {activeFrame ? formatDate(activeFrame.receivedAt) : "—"}</p>
              <p className="mt-1 text-sm text-ink-2">{loading ? "Loading fixture replay…" : activeFrame ? `Frame ${cursor + 1} of ${frames.length}` : error ? "Replay unavailable" : "No frames in this fixture"}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="mr-1 flex items-center gap-2 text-xs text-ink-3">Seconds per event
                <select value={pace} onChange={(event) => setPace(Number(event.target.value) as (typeof PACE_MS)[number])} className="h-9 rounded-full border border-line-strong bg-surface px-3 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  <option value={1000}>1</option><option value={3000}>3</option><option value={6000}>6</option>
                </select>
              </label>
              <button type="button" onClick={() => {
                if (!playing && cursor === frameCount - 1) setCursor(0);
                setPlaying(!playing);
              }} disabled={loading || frames.length < 2} className="press inline-flex h-10 items-center gap-2 rounded-full bg-brand px-4 text-sm font-medium text-brand-ink disabled:opacity-45">
                {playing ? <Pause size={16} weight="fill" /> : <Play size={16} weight="fill" />}{playing ? "Pause" : "Play"}
              </button>
              <button type="button" onClick={reset} disabled={loading || frames.length === 0} className="press inline-flex h-10 items-center gap-2 rounded-full border border-line-strong px-4 text-sm text-ink disabled:opacity-45"><ArrowCounterClockwise size={16} />Reset</button>
              <button type="button" aria-label="Previous event" onClick={() => step(-1)} disabled={loading || cursor === 0} className="press grid size-10 place-items-center rounded-full border border-line-strong text-ink disabled:opacity-45"><CaretLeft size={18} /></button>
              <button type="button" aria-label="Next event" onClick={() => step(1)} disabled={loading || cursor >= frames.length - 1} className="press grid size-10 place-items-center rounded-full border border-line-strong text-ink disabled:opacity-45"><CaretRight size={18} /></button>
            </div>
          </div>

          {error && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--fail)]/30 bg-[var(--fail)]/5 p-4">
              <p role="alert" className="text-sm text-ink">{error}</p>
              <button type="button" onClick={() => void load(path)} className="press inline-flex h-10 items-center gap-2 rounded-full border border-line-strong px-4 text-sm text-ink focus-visible:ring-2 focus-visible:ring-ring">
                <ArrowCounterClockwise size={16} />Retry replay
              </button>
            </div>
          )}

          <ol className="grid gap-3" aria-label="Replay events">
            {frames.slice(0, cursor + 1).map((frame, index) => {
              const current = index === cursor;
              return (
                <li key={`${frame.file}-${index}`} aria-current={current ? "step" : undefined} className={`rounded-[1.25rem] border p-4 transition-colors sm:p-5 ${current ? "border-brand/45 bg-brand-soft" : "border-line bg-surface/45"}`}>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex items-start gap-3">
                      <span className={`grid size-8 shrink-0 place-items-center rounded-full font-mono text-xs ${current ? "bg-brand text-brand-ink" : "bg-surface-2 text-ink-2"}`}>{String(index + 1).padStart(2, "0")}</span>
                      <div className="min-w-0">
                        <p className="font-medium text-ink">{frame.eventType.replaceAll("_", " ")}</p>
                        <p className="mt-1 break-all font-mono text-[0.7rem] text-ink-3">{frame.file}</p>
                      </div>
                    </div>
                    <span className="rounded-full border border-line-strong px-3 py-1 font-mono text-xs text-ink-2">Ingress · {frame.outcome.replaceAll("_", " ")}</span>
                  </div>
                  <p className="mt-4 max-w-[48rem] text-sm leading-6 text-ink-2">{frame.annotation}</p>
                  <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 font-mono text-[0.7rem] text-ink-3"><span>Occurred {formatDate(frame.occurredAt)}</span><span>Received {formatDate(frame.receivedAt)}</span></div>
                </li>
              );
            })}
          </ol>
          {!loading && !error && frames.length === 0 && <p className="rounded-2xl border border-line p-5 text-sm text-ink-2">This synthetic fixture has no replay frames.</p>}
          <p className="text-xs leading-5 text-ink-3">Each step advances one recorded event. The timestamps show fixture time, so days of simulated procurement activity pass in seconds. Source: <span className="font-mono">data/fixtures/demo-events</span>.</p>
        </div>
      </div>
    </section>
  );
}
