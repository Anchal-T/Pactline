import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { failureLog, startLoops, type LoopName, type TickTargets } from "./supervisor.js";

const intervalMs: Record<LoopName, number> = { tickIncidents: 1_000, tickTasks: 1_000, tickOutbox: 1_000 };

function targets(overrides: Partial<TickTargets> = {}): TickTargets & Record<LoopName, ReturnType<typeof vi.fn>> {
  return {
    tickIncidents: vi.fn(async () => 0),
    tickTasks: vi.fn(async () => 0),
    tickOutbox: vi.fn(async () => undefined),
    ...overrides,
  } as TickTargets & Record<LoopName, ReturnType<typeof vi.fn>>;
}

describe("startLoops", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("runs every tick at once and again after each interval", async () => {
    const t = targets();
    const loops = startLoops(t, { intervalMs, maxBackoffMs: 8_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect([t.tickIncidents, t.tickTasks, t.tickOutbox].map((f) => f.mock.calls.length)).toEqual([1, 1, 1]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect([t.tickIncidents, t.tickTasks, t.tickOutbox].map((f) => f.mock.calls.length)).toEqual([3, 3, 3]);
    await loops.stop();
  });

  it("never overlaps a tick with itself, and a slow tick does not hold back the others", async () => {
    let running = 0;
    let overlapped = false;
    const t = targets({
      tickTasks: vi.fn(async () => {
        running++;
        overlapped ||= running > 1;
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        running--;
      }),
    });
    const loops = startLoops(t, { intervalMs, maxBackoffMs: 8_000 });
    await vi.advanceTimersByTimeAsync(4_500);
    expect(t.tickTasks).toHaveBeenCalledTimes(1);
    expect(t.tickIncidents.mock.calls.length).toBeGreaterThanOrEqual(4);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(overlapped).toBe(false);
    const stopping = loops.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    await stopping;
  });

  it("backs off exponentially up to the cap while a tick fails, then returns to its interval", async () => {
    let failing = true;
    const t = targets({
      tickOutbox: vi.fn(async () => {
        if (failing) throw new Error("neon unreachable");
      }),
    });
    const errors: unknown[] = [];
    const loops = startLoops(t, { intervalMs, maxBackoffMs: 4_000, onSettled: (loop, error) => loop === "tickOutbox" && error !== null && errors.push(error) });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.tickOutbox).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(t.tickOutbox).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.tickOutbox).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(t.tickOutbox).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(t.tickOutbox).toHaveBeenCalledTimes(4);
    expect(errors).toHaveLength(4);

    failing = false;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(t.tickOutbox).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.tickOutbox).toHaveBeenCalledTimes(6);
    await loops.stop();
  });

  it("keeps the other loops running when one fails", async () => {
    const t = targets({ tickIncidents: vi.fn(async () => { throw new Error("boom"); }) });
    const loops = startLoops(t, { intervalMs, maxBackoffMs: 8_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(t.tickTasks.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(t.tickOutbox.mock.calls.length).toBeGreaterThanOrEqual(3);
    await loops.stop();
  });

  it("reports progress only for settled loops, with their own next delay", async () => {
    let release!: () => void;
    const failure = new Error("database unavailable");
    const t = targets({
      tickTasks: vi.fn(() => new Promise<void>((resolve) => (release = resolve))),
      tickOutbox: vi.fn(async () => { throw failure; }),
    });
    const onSettled = vi.fn();
    const loops = startLoops(t, { intervalMs, maxBackoffMs: 4_000, onSettled });
    await vi.advanceTimersByTimeAsync(2_000);

    expect(onSettled).toHaveBeenCalledWith("tickIncidents", null, 1_000);
    expect(onSettled).toHaveBeenCalledWith("tickOutbox", failure, 2_000);
    expect(onSettled).toHaveBeenCalledWith("tickOutbox", failure, 4_000);
    expect(onSettled.mock.calls.some(([loop]) => loop === "tickTasks")).toBe(false);

    release();
    await loops.stop();
    expect(onSettled).toHaveBeenCalledWith("tickTasks", null, 1_000);
  });

  it("stop() waits for an in-flight tick, interrupts sleeping, and schedules nothing more", async () => {
    let release!: () => void;
    const t = targets({ tickTasks: vi.fn(() => new Promise<void>((resolve) => (release = resolve))) });
    const loops = startLoops(t, { intervalMs, maxBackoffMs: 8_000 });
    await vi.advanceTimersByTimeAsync(0);

    let stopped = false;
    const stopping = loops.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);

    release();
    await stopping;
    const calls = [t.tickIncidents, t.tickTasks, t.tickOutbox].map((f) => f.mock.calls.length);
    await vi.advanceTimersByTimeAsync(10_000);
    expect([t.tickIncidents, t.tickTasks, t.tickOutbox].map((f) => f.mock.calls.length)).toEqual(calls);
  });
});

describe("a database timeout in a tick", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const timeout = new Error("Query read timeout");
  const isTimeout = (error: unknown) => error === timeout;

  it("is logged with the loop name and retried on the next tick, without stopping the worker", async () => {
    const tickIncidents = vi.fn().mockRejectedValueOnce(timeout).mockResolvedValue(0);
    const t = targets({ tickIncidents });
    const logged: unknown[][] = [];
    const loops = startLoops(t, {
      intervalMs,
      maxBackoffMs: 8_000,
      onSettled: (loop, error, nextDelayMs) => {
        if (error !== null) logged.push(failureLog(loop, error, nextDelayMs, isTimeout));
      },
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(logged).toEqual([["[worker] tickIncidents timed out waiting for Postgres (Query read timeout); retrying in 2000ms"]]);
    expect(tickIncidents).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(tickIncidents).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(tickIncidents).toHaveBeenCalledTimes(3);
    expect(logged).toHaveLength(1);
    expect(t.tickTasks.mock.calls.length).toBeGreaterThanOrEqual(3);

    await loops.stop();
  });
});

describe("failureLog", () => {
  it("keeps the error object for a failure other than a timeout", () => {
    const error = new Error("duplicate key");
    expect(failureLog("tickOutbox", error, 4_000, () => false)).toEqual(["[worker] tickOutbox failed, retrying in 4000ms:", error]);
  });
});
