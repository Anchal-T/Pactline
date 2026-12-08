/** The three ticks of IncidentRuntime that need a clock-driven loop (ingestEvent is driven by incoming events). */
export interface TickTargets {
  tickIncidents(): Promise<unknown>;
  tickTasks(): Promise<unknown>;
  tickOutbox(): Promise<unknown>;
}

export type LoopName = keyof TickTargets;

export const LOOP_NAMES = ["tickIncidents", "tickTasks", "tickOutbox"] as const satisfies readonly LoopName[];

export interface LoopOptions {
  intervalMs: Record<LoopName, number>;
  /** Upper bound on the wait after consecutive failures. Never shorter than the loop's own interval. */
  maxBackoffMs: number;
  /** Called after each attempt with any error and the delay before the next tick. Must not throw. */
  onSettled?: (loop: LoopName, error: unknown, nextDelayMs: number) => void;
}

export interface RunningLoops {
  /** Stops scheduling new ticks and resolves once every in-flight tick has settled. */
  stop(): Promise<void>;
}

/**
 * Log arguments for a failed tick, naming the loop and when it runs again. A database timeout is a single line: the
 * stack adds nothing, and the next tick gets a fresh connection.
 */
export function failureLog(loop: LoopName, error: unknown, nextDelayMs: number, isTimeout: (error: unknown) => boolean): unknown[] {
  const retry = `retrying in ${nextDelayMs}ms`;
  if (isTimeout(error)) return [`[worker] ${loop} timed out waiting for Postgres (${error instanceof Error ? error.message : String(error)}); ${retry}`];
  return [`[worker] ${loop} failed, ${retry}:`, error];
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/**
 * One sequential loop per tick, so a tick never overlaps itself and a slow or failing tick does not hold back the
 * others. A failing tick backs off exponentially; the first success returns it to its interval. Leases, retries and
 * idempotency live in the runtime and Postgres, so a loop that dies or runs twice is safe.
 */
export function startLoops(targets: TickTargets, { intervalMs, maxBackoffMs, onSettled }: LoopOptions): RunningLoops {
  const stopping = new AbortController();
  const runs = LOOP_NAMES.map(async (name) => {
    let failures = 0;
    while (!stopping.signal.aborted) {
      let error: unknown = null;
      try {
        await targets[name]();
        failures = 0;
      } catch (err) {
        error = err ?? new Error("tick failed");
        failures++;
      }
      const base = intervalMs[name];
      const wait = failures === 0 ? base : Math.min(base * 2 ** Math.min(failures, 20), Math.max(maxBackoffMs, base));
      onSettled?.(name, error, wait);
      await sleep(wait, stopping.signal);
    }
  });
  return {
    async stop() {
      stopping.abort();
      await Promise.all(runs);
    },
  };
}
