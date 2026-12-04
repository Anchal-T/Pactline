// Pactline worker: the always-on incident, task and outbox ticks, as their own process beside the API.
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { connect } from "@pactline/db";
import { createRuntime } from "./runtime.js";
import { LOOP_NAMES, startLoops, type LoopName, type TickTargets } from "./supervisor.js";

if (process.env.NODE_ENV !== "production") {
  const envPath = fileURLToPath(new URL("../../../.env", import.meta.url));
  if (existsSync(envPath)) process.loadEnvFile(envPath);
}

const HEARTBEAT_FILE = process.env.WORKER_HEARTBEAT_FILE || "/tmp/pactline-worker.heartbeat";
const TICK_GRACE_MS = 180_000;
const SHUTDOWN_GRACE_MS = 20_000;
const MAX_TIMER_MS = 2_147_483_647;

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0 || value > MAX_TIMER_MS) {
    throw new Error(`${name} must be an integer from 1 to ${MAX_TIMER_MS} ms`);
  }
  return value;
}

const log = (message: string) => console.log(`[worker] ${message}`);

const idle: TickTargets = {
  tickIncidents: async () => undefined,
  tickTasks: async () => undefined,
  tickOutbox: async () => undefined,
};

const intervalMs: Record<LoopName, number> = {
  tickIncidents: positiveInt("TICK_INCIDENTS_MS", 5_000),
  tickTasks: positiveInt("TICK_TASKS_MS", 5_000),
  tickOutbox: positiveInt("TICK_OUTBOX_MS", 5_000),
};
const maxBackoffMs = positiveInt("TICK_MAX_BACKOFF_MS", 60_000);

for (const loop of LOOP_NAMES) rmSync(`${HEARTBEAT_FILE}.${loop}`, { force: true });

// Fail fast on a bad DATABASE_URL or an unreachable Neon endpoint: Docker restarts the container and the log says why.
const database = await connect({ max: 1 });
try {
  await database.pool.query("SELECT 1");
  log("database reachable");
} finally {
  await database.close();
}

const runtime = await createRuntime();
if (!runtime) log("WARNING: no runtime is wired (ANC-53); ticks are no-ops and nothing is processed");

const loops = startLoops(runtime ?? idle, {
  intervalMs,
  maxBackoffMs,
  onSettled: (loop, error, nextDelayMs) => {
    if (error !== null) console.error(`[worker] ${loop} failed:`, error);
    const heartbeat = `${HEARTBEAT_FILE}.${loop}`;
    const deadline = Math.ceil((Date.now() + nextDelayMs + TICK_GRACE_MS) / 1_000);
    try {
      writeFileSync(`${heartbeat}.tmp`, `${deadline}\n`);
      renameSync(`${heartbeat}.tmp`, heartbeat);
    } catch (err) {
      console.error(`[worker] cannot write heartbeat ${heartbeat}:`, err);
    }
  },
});
log(`loops running: ${Object.entries(intervalMs).map(([name, ms]) => `${name}=${ms}ms`).join(" ")}`);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log(`${signal} received, stopping loops`);
  const timedOut = Symbol("timeout");
  const outcome = await Promise.race([loops.stop(), new Promise((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS, timedOut))]);
  if (outcome === timedOut) log(`a tick did not finish within ${SHUTDOWN_GRACE_MS}ms; exiting anyway (leases expire on their own)`);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
