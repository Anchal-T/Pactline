#!/usr/bin/env tsx
import { join } from "node:path";
import { IncidentRuntime, MemoryEventStore } from "../packages/incident-runtime/src/index.js";
import { demoManifest, loadDemoReplay, replayDemoStep } from "../packages/incident-runtime/src/demo-replay.js";

const eventsDir = join(process.cwd(), "data", "fixtures", "demo-events");

async function replay(path: string, scenario: ReturnType<typeof demoManifest>[string], databaseUrl?: string): Promise<void> {
  const { seed, steps } = loadDemoReplay(eventsDir, path, scenario);
  let now = new Date(0);
  const clock = () => now;
  const persistent = databaseUrl
    ? await (await import("./persistent-demo-replay.js")).openPersistentDemo(databaseUrl, process.cwd(), clock)
    : undefined;
  const runtime = new IncidentRuntime({ now: clock }, persistent?.events ?? new MemoryEventStore());
  const storedIds: string[] = [];
  console.log(`\n${path}`);
  if (seed) console.log(`  Seed: ${seed.incident_id} • ${seed.status} • ${seed.accepted_qty} accepted`);

  try {
    for (const [index, step] of steps.entries()) {
      now = step.event.received_at;
      persistent?.validate(step.event);
      if (index === 0 && seed) await persistent?.startRecovery(seed);
      const frame = await replayDemoStep(runtime, step);
      if (frame.outcome === "stored") {
        storedIds.push(step.event.event_id);
        await persistent?.apply(step.event);
      }
      console.log(`  ${frame.file} • ${frame.eventType} • ${frame.outcome}`);
    }
    if (persistent) await persistent.verify(path, storedIds);
    console.log(`  ${storedIds.length} event(s) stored`);
  } finally {
    await persistent?.close();
  }
}

async function main(): Promise<void> {
  const manifest = demoManifest(eventsDir);
  const paths = Object.keys(manifest);
  const args = process.argv.slice(2);
  const usePostgres = args.includes("--postgres");
  const databaseUrl = usePostgres ? process.env.PACTLINE_DEMO_DATABASE_URL : undefined;
  if (usePostgres && !databaseUrl) {
    throw new Error("--postgres requires PACTLINE_DEMO_DATABASE_URL for a disposable PostgreSQL database");
  }
  const requested = args.find((arg) => arg !== "--postgres") ?? "recovery";
  const selected = requested === "all" ? paths : paths.filter((path) => path === requested);
  if (selected.length === 0) throw new Error(`Unknown replay path "${requested}". Choose all, ${paths.join(", ")}.`);

  for (const path of selected) await replay(path, manifest[path]!, databaseUrl);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
