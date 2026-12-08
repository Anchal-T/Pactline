#!/usr/bin/env tsx
// Loads every sandbox demo fixture event into a running Pactline API, in receipt order, through the same
// authenticated ingest route the deployed backend uses. Rows persist: run it only against a branch meant to hold demo
// data. A running worker then reviews the incidents and records the agent activity.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { demoManifest } from "../packages/incident-runtime/src/demo-replay.js";

const directory = join(process.cwd(), "data", "fixtures", "demo-events");

export function demoLoadOrder(manifest: Record<string, { events: string[] }>, receivedAt: (file: string) => number): string[] {
  const files = [...new Set(Object.values(manifest).flatMap((path) => path.events))];
  return files.sort((a, b) => receivedAt(a) - receivedAt(b) || (a < b ? -1 : a > b ? 1 : 0));
}

async function main(): Promise<void> {
  const api = process.env.PACTLINE_API_URL;
  const token = process.env.PACTLINE_INTERNAL_TOKEN;
  if (!api || !token) throw new Error("Set PACTLINE_API_URL and PACTLINE_INTERNAL_TOKEN");

  const read = (file: string) => JSON.parse(readFileSync(join(directory, file), "utf8")) as Record<string, unknown>;
  const order = demoLoadOrder(demoManifest(directory), (file) => Date.parse(String(read(file).received_at)));
  let failures = 0;
  for (const file of order) {
    const response = await fetch(new URL("/api/events/ingest", api), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pactline-internal-token": token,
        "x-actor-id": "sandbox-demo-loader",
        "x-actor-role": "PROCUREMENT_MANAGER",
      },
      body: JSON.stringify(read(file)),
    });
    const body = (await response.json()) as { duplicate?: boolean; out_of_order?: boolean; error?: string; details?: string };
    const outcome = body.out_of_order ? "out_of_order" : body.duplicate ? "duplicate" : response.ok ? "stored" : "failed";
    if (outcome === "failed") failures += 1;
    console.log(`${file} • ${response.status} • ${outcome}${body.error ? ` • ${body.error}: ${body.details ?? ""}` : ""}`);
  }
  if (failures > 0) throw new Error(`${failures} event(s) failed to load`);
}

if (process.argv[1]?.endsWith("load-demo-events.ts")) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
