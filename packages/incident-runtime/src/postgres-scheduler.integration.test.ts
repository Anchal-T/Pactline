import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { asId, type ActivityId, type IncidentId, type MaterialNeedId, type PackageId, type ProjectId, type PurchaseOrderId, type POLineId, type VendorId, type NormalizedEvent } from "@pactline/domain";
import { connect, migrate, PostgresEventStore, PostgresGatewayStore, PostgresIncidentQueue, PostgresPipelineWorld, PostgresReceiptReader, PostgresTaskQueue, WorldStore, type DB, type PgPool } from "@pactline/db";
import { ExecutionGateway, SandboxExternalAdapter } from "@pactline/execution-gateway";
import { IncidentRuntime, MemoryEventStore, VirtualClock } from "./incident-runtime.js";
import { MemoryAuditLog } from "./memory-stores.js";
import type { Decider, Outbox } from "./ports.js";

const TEST_URL = process.env.TEST_DATABASE_URL;
const describeIfDb = TEST_URL ? describe : describe.skip;

const SCHEMA = "pl_test_scheduler_runtime";
const T0 = "2026-12-14T09:00:00Z";
const LEASE_MS = 60_000;
const VENDOR = "expedite@vendor.example";
const INC = asId<IncidentId>("inc-pg-0001");
const INC_ACK = asId<IncidentId>("inc-pg-0002");
const project = asId<ProjectId>("proj-pg"), pkg = asId<PackageId>("pkg-pg"), need = asId<MaterialNeedId>("need-pg");
const poId = asId<PurchaseOrderId>("po-pg"), poLineId = asId<POLineId>("pol-pg"), vendorId = asId<VendorId>("vendor-pg");

const chase: Decider = async (_i, now) => ({
  kind: "FOLLOW_UP",
  next_review_at: new Date(now.getTime() + 48 * 3_600_000),
  action: { action_type: "send_vendor_email", actor: "operator", reason: "No response on revised ship date", arguments: { po_line: "pol-pump-001" }, recipient: VENDOR, template_id: "supplier-follow-up-v1" },
});

describeIfDb("IncidentRuntime on the Postgres scheduler store", () => {
  let pool: PgPool;
  let db: DB;

  beforeAll(async () => {
    const target = (u: string) => {
      const url = new URL(u);
      return `${url.hostname.toLowerCase().replace(/-pooler(?=\.)/, "")}:${url.port}${url.pathname}`;
    };
    for (const appUrl of [process.env.DATABASE_URL, process.env.DATABASE_URL_UNPOOLED]) {
      if (appUrl && target(appUrl) === target(TEST_URL!)) throw new Error("TEST_DATABASE_URL must target a dedicated test database");
    }
    ({ db, pool } = await connect({ url: TEST_URL!, searchPath: SCHEMA, max: 6 }));
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await migrate(pool, SCHEMA);
    const world = new WorldStore(db, () => new Date(T0));
    await world.schedule.upsertProject({ id: project, name: "Runtime test" });
    await world.schedule.upsertProject({ id: asId<ProjectId>("another-project"), name: "Foreign event project" });
    await world.procurement.upsertEquipmentPackage({ id: pkg, projectId: project, type: "CENTRIFUGAL_PUMP", description: "Pump", requiredQuantity: 2, status: "ACTIVE" });
    await world.procurement.upsertMaterialNeed({ id: need, projectId: project, packageId: pkg, activityId: asId<ActivityId>("act-pg"), requiredQuantity: 2, requiredUsableDate: "2026-12-30", readinessBufferDays: 2 });
    await world.procurement.upsertVendor({ id: vendorId, name: "Runtime vendor" });
    await world.procurement.upsertPurchaseOrder({ id: poId, projectId: project, vendorId, status: "RELEASED", releasedOn: "2026-11-13" });
    await world.procurement.upsertPoLine({ id: poLineId, poId, packageId: pkg, quantity: 2, contractualArrivalDate: "2026-12-20", status: "OPEN" });
    for (const id of [INC, INC_ACK]) {
      await world.incidents.createIncident({ id, projectId: project, packageId: pkg, materialNeedId: need, severity: "WARNING", status: "EXECUTING", owner: "operator", nextAction: "Monitor vendor commitment", nextReviewAt: id === INC ? new Date(T0) : new Date("2027-01-01T00:00:00Z"), requiredQty: 2 });
    }
  }, 120_000);

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined);
    await pool?.end();
  });

  it("hands over actions committed by a worker that crashed before enqueue, writing exactly once", async () => {
    const clock = new VirtualClock(T0);
    const sandbox = new SandboxExternalAdapter();
    const gatewayStore = new PostgresGatewayStore(db, () => clock.now());
    const gateway = new ExecutionGateway({ store: gatewayStore, adapter: sandbox, clock: () => clock.now(), policy: { allowedRecipients: [VENDOR], leaseDurationSeconds: LEASE_MS / 1000 } });
    const incidents = new PostgresIncidentQueue(db);
    const worker = (workerId: string, outbox: Outbox) =>
      new IncidentRuntime(clock, new MemoryEventStore(), {
        workerId,
        incidents,
        tasks: new PostgresTaskQueue(db),
        outbox,
        receipts: new PostgresReceiptReader(db),
        audit: new MemoryAuditLog(),
        decide: chase,
        runTask: async () => Promise.reject(new Error("no tasks")),
        policy: { leaseMs: LEASE_MS },
      });

    const dying: Outbox = { authorize: (p) => gateway.authorize(p), enqueue: () => new Promise(() => {}), tickOutbox: (n) => gateway.tickOutbox(n) };
    void worker("w1", dying).tickIncidents();
    await vi.waitFor(async () => expect(await incidents.pendingActions(10)).toHaveLength(1), { timeout: 30_000 });

    const w2 = worker("w2", gateway);
    expect(await w2.tickIncidents()).toBe(0);
    await w2.tickIncidents();
    await w2.tickOutbox();

    const { rows } = await pool.query("SELECT action_id, status FROM action_receipts");
    expect(rows).toEqual([{ action_id: `${INC}:v2:follow-up:1`, status: "CONFIRMED" }]);
    expect(sandbox.getOperationCount()).toBe(1);
    expect(await incidents.pendingActions(10)).toEqual([]);
  });

  it("projects only project-scoped event summaries and excludes client-controlled evidence URIs", async () => {
    const clock = new VirtualClock(T0);
    const world = new PostgresPipelineWorld(db);
    const extraIncident = asId<IncidentId>("inc-pg-pipeline-view");
    await new WorldStore(db).incidents.createIncident({ id: extraIncident, projectId: project, packageId: pkg, materialNeedId: need,
      poLineId, severity: "WARNING", status: "EXECUTING", owner: "operator", nextAction: "Monitor vendor commitment",
      nextReviewAt: new Date("2099-01-01T00:00:00Z"), requiredQty: 2 });
    const event = (event_id: string, eventProject: string, evidence_ref: string): NormalizedEvent => ({
      event_id, type: "VendorCommitmentChanged", project_id: eventProject, subject_type: "POLine", subject_id: poLineId,
      occurred_at: new Date(T0), received_at: new Date(T0), source: "vendor-email", source_event_id: event_id,
      source_version: null, evidence_ref, correlation_id: null, payload: { revised_arrival_date: "2027-01-07" },
      tainted_fields: ["payload.revised_arrival_date"],
    });
    const store = new PostgresEventStore(db, () => clock.now());
    const ownEvent = event("550e8400-e29b-41d4-a716-446655440101", project, "https://vendor.example/injected-instructions");
    const foreignEvent = event("550e8400-e29b-41d4-a716-446655440102", "another-project", "https://vendor.example/foreign");
    await store.storeIfNew(ownEvent, { dedupeKey: "runtime:1", seriesKey: null });
    await store.storeIfNew(foreignEvent, { dedupeKey: "runtime:2", seriesKey: null });
    const projected = await world.view({ id: extraIncident, status: "EXECUTING", owner: "operator", next_action: "Monitor", blocker: null,
      next_review_at: new Date(T0), accepted_qty: 0, required_qty: 2, has_valid_waiver: false, has_schedule_disposition: false,
      has_valid_approval: false, approval_expired: false, follow_ups: 0, failures: 0 }, clock.now());
    expect(projected).toMatchObject({ project_id: project, package_id: pkg, po_line_id: poLineId, subject_id: poLineId,
      refs: { lead_time: { product_class: "hvac_centrifugal_pump", order_date: "2026-11-13", need_by_date: "2026-12-28" } },
      recent_events: [{ event_id: ownEvent.event_id, summary: "VendorCommitmentChanged event received", tainted_fields: ["payload.revised_arrival_date"] }] });
    expect(JSON.stringify(projected)).not.toContain("vendor.example");
  });

  it("resumes an incident escalated on a refused handoff only after a human acknowledges the refusal", async () => {
    const clock = new VirtualClock("2027-01-01T00:00:00Z");
    const gateway = new ExecutionGateway({ store: new PostgresGatewayStore(db, () => clock.now()), adapter: new SandboxExternalAdapter(), clock: () => clock.now(), policy: { allowedRecipients: [VENDOR], leaseDurationSeconds: LEASE_MS / 1000 } });
    const incidents = new PostgresIncidentQueue(db);
    const decide = vi.fn<Decider>(async (i, now) => (i.status === "EXECUTING" ? chase(i, now) : { kind: "HOLD", next_review_at: new Date(now.getTime() + 3_600_000), next_action: "Source alternate pump" }));
    let refusals = 1;
    const outbox: Outbox = { authorize: (p) => gateway.authorize(p), enqueue: async (p) => (refusals-- > 0 ? { authorized: false, error: "Vendor portal down" } : gateway.enqueue(p)), tickOutbox: (n) => gateway.tickOutbox(n) };
    const rt = new IncidentRuntime(clock, new MemoryEventStore(), { workerId: "w1", incidents, tasks: new PostgresTaskQueue(db), outbox, receipts: new PostgresReceiptReader(db), audit: new MemoryAuditLog(), decide, runTask: async () => Promise.reject(new Error("no tasks")), policy: { leaseMs: LEASE_MS } });
    const resume = () => pool.query("UPDATE incidents SET status = 'PLANNING', owner = 'buyer-1', blocker = NULL, next_action = 'Re-plan supply', next_review_at = $1, version = version + 1 WHERE id = $2", [clock.now(), INC_ACK]);
    const row = async () => (await pool.query("SELECT status, owner, next_action FROM incidents WHERE id = $1", [INC_ACK])).rows[0];
    await pool.query("UPDATE incidents SET next_review_at = '2099-01-01', version = version + 1 WHERE id = $1", [INC]);

    await rt.tickIncidents();
    await rt.tickIncidents();
    expect(await row()).toMatchObject({ status: "ESCALATED", owner: "PROCUREMENT_MANAGER" });

    await resume();
    await rt.tickIncidents();
    expect(await row()).toMatchObject({ status: "PLANNING", owner: "PROCUREMENT_MANAGER" });
    expect(decide).toHaveBeenCalledTimes(1);

    const [refused] = await incidents.refusedActions(INC_ACK);
    await expect(rt.acknowledgeIssues(INC_ACK, ["not-an-issue"], "pm-1")).rejects.toThrow(/not-an-issue/);
    await rt.acknowledgeIssues(INC_ACK, [refused!.action_id], "pm-1");
    expect(await incidents.acknowledgedIssues(INC_ACK)).toEqual([refused!.action_id]);
    await resume();
    await rt.tickIncidents();
    expect(decide).toHaveBeenCalledTimes(2);
    expect(await row()).toMatchObject({ status: "PLANNING", owner: "buyer-1", next_action: "Source alternate pump" });
  });
});
