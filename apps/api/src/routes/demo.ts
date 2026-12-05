import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { IncidentRuntime, MemoryEventStore } from "@pactline/incident-runtime";
import { demoManifest, loadDemoReplay, replayDemoStep } from "@pactline/incident-runtime/demo-replay";

const bundledFixtures = new URL("../data/fixtures/demo-events/", import.meta.url);
const sourceFixtures = new URL("../../../../data/fixtures/demo-events/", import.meta.url);
const directory = fileURLToPath(existsSync(bundledFixtures) ? bundledFixtures : sourceFixtures);

export const demoRoute = new Hono();

demoRoute.get("/replay", async (c) => {
  const path = c.req.query("path") ?? "recovery";
  c.header("Cache-Control", "no-store");
  try {
    const manifest = demoManifest(directory);
    if (!Object.hasOwn(manifest, path)) return c.json({ error: "Unknown demo replay path" }, 404);

    const { steps } = loadDemoReplay(directory, path, manifest[path]!);
    let now = new Date(0);
    const runtime = new IncidentRuntime({ now: () => now }, new MemoryEventStore());
    const frames = [];
    for (const step of steps) {
      now = step.event.received_at;
      frames.push(await replayDemoStep(runtime, step));
    }
    return c.json({ synthetic: true, paths: Object.keys(manifest), path, frames });
  } catch (error) {
    console.error("Demo fixture replay failed", error);
    return c.json({ error: "Demo replay is unavailable" }, 500);
  }
});
