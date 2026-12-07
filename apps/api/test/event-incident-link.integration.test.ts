import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closeDefaultPool, connect, MIGRATIONS_DIR, migrate, PostgresEventStore, seed, type DB, type PgPool } from "@pactline/db";
import { EventNormalizer } from "@pactline/domain";
import { IncidentRuntime, RealClock } from "@pactline/incident-runtime";
import { demoManifest } from "@pactline/incident-runtime/demo-replay";
import { createApp } from "../src/app.js";

/*
 * ANC-98: ingest state-independent manifest events through the authenticated API and verify their stored incident
 * links in Postgres. The manifest combines independent scenarios, so lifecycle-sensitive approval and receipt events
 * are recorded through the runtime without replaying them as though they shared one approval/recovery state.
 * Migration 0012's backfill must reproduce the same links for rows stored before it.
 */

const TEST_URL = process.env.TEST_DATABASE_URL;
const SCHEMA = "pl_test_api_event_incident_link";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const EVENTS = join(ROOT, "data", "fixtures", "demo-events");
const BASE = "http://pactline.test";
const TOKEN = "event-incident-link-internal-token";

const fixture = (file: string) => {
  const { fixture: _expectations, _note, ...event } = JSON.parse(readFileSync(join(EVENTS, file), "utf8"));
  return event as Record<string, unknown> & { event_id: string; received_at: string; subject_id: string; type: string };
};

/** Every manifest file once in receipt order. */
const loadOrder = () =>
  [...new Set(Object.values(demoManifest(EVENTS)).flatMap((path) => path.events))]
    .sort((a, b) => Date.parse(fixture(a).received_at) - Date.parse(fixture(b).received_at) || (a < b ? -1 : 1));

describe.runIf(TEST_URL)("event incident links through the API and runtime on Postgres (ANC-98)", () => {
  let pool: PgPool;
  let db: DB;
  let close: () => Promise<void>;
  const savedEnv = { ...process.env };
  const app = createApp();
  const headers = {
    "x-pactline-internal-token": TOKEN,
    "x-actor-id": "sandbox-demo-loader",
    "x-actor-role": "PROCUREMENT_MANAGER",
    "content-type": "application/json",
  };
  const ingest = (event: Record<string, unknown>) =>
    app.request(`${BASE}/api/events/ingest`, { method: "POST", headers, body: JSON.stringify(event) });
  const storeAndLinkWithoutLifecycle = async (raw: Record<string, unknown>) => {
    const normalized = EventNormalizer.normalize(raw);
    if (!normalized.success || !normalized.event) throw new Error(normalized.error ?? "Fixture normalization failed");
    return db.transaction(async (tx) => {
      const clock = new RealClock();
      const runtime = new IncidentRuntime(clock, new PostgresEventStore(tx as unknown as DB, () => clock.now()));
      return runtime.ingestEvent(normalized.event!);
    });
  };
  const links = async () =>
    Object.fromEntries((await pool.query<{ event_id: string; incident_id: string | null }>("SELECT event_id, incident_id FROM domain_events")).rows.map((r) => [r.event_id, r.incident_id]));
  const openedBy = async (file: string) =>
    (await pool.query<{ id: string }>("SELECT id FROM incidents WHERE trigger_event_id = $1", [fixture(file).event_id])).rows.map((r) => r.id);

  beforeAll(async () => {
    process.env.PACTLINE_AUTH_SECRET = "event-incident-link-secret";
    process.env.PACTLINE_INTERNAL_TOKEN = TOKEN;
    process.env.DATABASE_URL = TEST_URL!;
    process.env.PGOPTIONS = `-c search_path=${SCHEMA},public`;
    ({ db, pool, close } = await connect({ url: TEST_URL!, searchPath: SCHEMA, max: 4 }));
  }, 60_000);

  beforeEach(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await migrate(pool, SCHEMA);
    await seed(db, ROOT);
    const order = loadOrder();
    expect(order[0]).toBe("01-vendor-delay.json");
    const lifecycleEvents = new Set(["ApprovalGranted", "ShipmentReceived", "InspectionCompleted"]);
    for (const file of order) {
      const event = fixture(file);
      if (lifecycleEvents.has(event.type) || file === "08-second-delay.json") {
        // These fixture paths need different approval/recovery seeds; keep this test focused on link persistence.
        const result = await storeAndLinkWithoutLifecycle(event);
        expect([file, result.success]).toEqual([file, true]);
      } else {
        const response = await ingest(event);
        const expectedStatus = file === "11-out-of-order.json" ? 200 : 202;
        expect([file, response.status]).toEqual([file, expectedStatus]);
      }
    }
  }, 180_000);

  afterAll(async () => {
    await closeDefaultPool();
    await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined);
    await close?.();
    process.env = savedEnv;
  });

  it("links events addressed to the fixture incident id to the incident ingest opened, and every event in the agent log", async () => {
    const [pump] = await openedBy("01-vendor-delay.json");
    const [anchor] = await openedBy("10-float-absorbed.json");
    expect(pump).toBeDefined();
    expect(pump).not.toBe("inc-demo-pump-001");
    expect(anchor).toBeDefined();

    const stored = await links();
    expect(Object.keys(stored)).toHaveLength(14);
    for (const file of loadOrder().filter((f) => f !== "11-out-of-order.json")) {
      const event = fixture(file);
      expect([file, stored[event.event_id]]).toEqual([file, event.subject_id === "pol-pump-anchor-001" ? anchor : pump]);
    }

    const viewer = { "x-pactline-internal-token": TOKEN, "x-actor-id": "viewer-1", "x-actor-role": "VIEWER" };
    const feed = await (await app.request(`${BASE}/api/agents/activity?type=EVENT_RECEIVED&limit=100`, { headers: viewer })).json() as { activity: Array<{ ref: string; incident_id: string | null }> };
    expect(feed.activity).toHaveLength(14);
    expect(feed.activity.filter((e) => e.incident_id === null)).toEqual([]);

    const forPump = await (await app.request(`${BASE}/api/agents/activity?type=EVENT_RECEIVED&limit=100&incident_id=${encodeURIComponent(pump!)}`, { headers: viewer })).json() as { activity: Array<{ ref: string }> };
    const addressed = ["02a-vendor-silence.json", "02b-vendor-silence-escalation.json", "03a-offer-a.json", "03b-offer-b.json", "03c-offer-c.json", "03d-offer-expired.json", "04-technical-approval.json", "05-commercial-approval.json"];
    expect(forPump.activity.map((e) => e.ref)).toEqual(expect.arrayContaining(addressed.map((f) => fixture(f).event_id)));
    expect(forPump.activity.map((e) => e.ref)).not.toContain(fixture("10-float-absorbed.json").event_id);
  }, 120_000);

  it("leaves an event it cannot place unlinked, in the store and in the agent log", async () => {
    const stray = {
      ...fixture("02a-vendor-silence.json"),
      event_id: "0b8f2c1e-7d3a-4c55-9a61-2f0e8b7d4a10",
      subject_id: "inc-not-opened-by-ingest",
      source_event_id: "pump-follow-up-stray",
      correlation_id: "inc-demo-pump-001",
      payload: { awaiting_supplier_reply: true },
    };
    expect((await ingest(stray)).status).toBe(202);
    expect((await links())[stray.event_id]).toBeNull();
  }, 60_000);

  it("backfills the same links for rows stored before migration 0012", async () => {
    const before = await links();
    await pool.query("UPDATE domain_events SET incident_id = NULL");
    const migration = readFileSync(join(MIGRATIONS_DIR, "0012_event_incident_link.sql"), "utf8").split("--> statement-breakpoint");
    await pool.query(migration.at(-1)!);
    expect(await links()).toEqual(before);
  }, 60_000);
});
