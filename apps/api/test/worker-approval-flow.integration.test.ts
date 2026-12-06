import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asId, type IncidentId, type MaterialNeedId, type POLineId, type PackageId, type ProjectId, type ReceiptId } from "@pactline/domain";
import { closeDefaultPool, connect, migrate, seed, WorldStore, type DB, type PgPool } from "@pactline/db";
import { SandboxExternalAdapter } from "@pactline/execution-gateway";
import { VirtualClock } from "@pactline/incident-runtime";
import { createPostgresIncidentRuntime } from "@pactline/incident-runtime/postgres";
import { createApp } from "../src/app.js";
import { issueSession } from "../src/auth.js";

/*
 * The worker's approval requests, the human queue and the reopen path, driven through the real API routes, the
 * production worker composition and the seeded demo world on Postgres. Specialists are the registered live ones.
 */

const TEST_URL = process.env.TEST_DATABASE_URL;
const SCHEMA = "pl_test_api_worker_flow";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const EVENTS = join(ROOT, "data", "fixtures", "demo-events");
const HOUR = 3_600_000;
const PROJECT = "proj-hvac-demo-001";
const BASE = "http://pactline.test";
const USAGE = { model: "scripted", tokens_in: 0, tokens_out: 0, usd: 0, ms: 0 };

type Role = "ENGINEER_OF_RECORD" | "PROJECT_MANAGER" | "VIEWER";
type Runtime = ReturnType<typeof createPostgresIncidentRuntime>["runtime"];
type Operator = NonNullable<Parameters<typeof createPostgresIncidentRuntime>[0]["operator"]>;

const fixture = (file: string) => {
  const { fixture: _expectations, _note, ...event } = JSON.parse(readFileSync(join(EVENTS, file), "utf8"));
  return event;
};

describe.runIf(TEST_URL)("worker approval requests through the API on Postgres", () => {
  let pool: PgPool;
  let db: DB;
  let close: () => Promise<void>;
  const savedEnv = { ...process.env };
  const app = createApp();
  const clock = new VirtualClock(new Date());
  let runtime: Runtime;

  const headers = (role: Role) => ({
    Authorization: `Bearer ${issueSession({ actor: `${role.toLowerCase()}-1`, role }).token}`,
    "Content-Type": "application/json",
  });
  const get = (path: string, role: Role = "VIEWER") => app.request(`${BASE}${path}`, { headers: headers(role) });
  const post = (path: string, body: unknown, role: Role) =>
    app.request(`${BASE}${path}`, { method: "POST", headers: headers(role), body: JSON.stringify(body) });
  const ingest = (file: string) => post("/api/events/ingest", fixture(file), "ENGINEER_OF_RECORD");
  const decide = (approvalId: string, role: Role, decision: "APPROVE" | "REJECT" = "APPROVE") =>
    post(`/api/approvals/${encodeURIComponent(approvalId)}/decide`, { decision, reason: "reviewed" }, role);

  const statuses = async () =>
    Object.fromEntries((await pool.query("SELECT id, status FROM incidents")).rows.map((r) => [r.id, r.status])) as Record<string, string>;
  const approvalsOf = async (incidentId: string) =>
    (await pool.query("SELECT * FROM approvals WHERE incident_id = $1 ORDER BY created_at", [incidentId])).rows;
  const onlyIncident = async () => Object.keys(await statuses())[0]!;

  async function openIncident(id: string, poLine: string, need: string, pkg: string, status: "DETECTED" | "AWAITING_APPROVAL" | "MITIGATED" = "DETECTED") {
    await new WorldStore(db, () => clock.now()).incidents.createIncident({
      id: id as IncidentId, projectId: PROJECT as ProjectId, packageId: pkg as PackageId, materialNeedId: need as MaterialNeedId,
      poLineId: poLine as POLineId, severity: "CRITICAL", status, owner: "PROCUREMENT_MANAGER",
      nextAction: "Triage the delay", nextReviewAt: clock.now(), requiredQty: 1,
    });
  }

  async function drive(until: () => Promise<boolean>, rounds = 25) {
    for (let round = 0; round < rounds; round++) {
      if (await until()) return;
      await runtime.tickIncidents();
      await runtime.tickTasks();
      await runtime.tickTasks();
      clock.advance(3 * HOUR);
    }
    throw new Error(`Condition not reached: ${JSON.stringify(await statuses())}`);
  }
  const reach = (status: string, ids?: string[]) => async () => {
    const all = await statuses();
    return (ids ?? Object.keys(all)).length > 0 && (ids ?? Object.keys(all)).every((id) => all[id] === status);
  };

  const buildRuntime = (operator?: Operator) => {
    runtime = createPostgresIncidentRuntime({ db, clock, workerId: "api-flow", adapter: new SandboxExternalAdapter(), ...(operator ? { operator } : {}) }).runtime;
  };

  beforeAll(async () => {
    process.env.PACTLINE_AUTH_SECRET = "worker-approval-flow-secret";
    process.env.DATABASE_URL = TEST_URL!;
    process.env.PGOPTIONS = `-c search_path=${SCHEMA},public`;
    ({ db, pool, close } = await connect({ url: TEST_URL!, searchPath: SCHEMA, max: 6 }));
  }, 60_000);

  beforeEach(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await migrate(pool, SCHEMA);
    await seed(db, ROOT);
    buildRuntime();
  }, 120_000);

  afterEach(() => { clock.advance(0); });

  afterAll(async () => {
    await closeDefaultPool();
    await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined);
    await close?.();
    process.env = savedEnv;
  });

  it("puts each worker plan request in the human queue and lets one decision advance only its own incident", async () => {
    expect((await ingest("01-vendor-delay.json")).status).toBe(202);
    const a = await onlyIncident();
    await openIncident("inc-other-line", "pol-pump-tie-in-001", "need-pump-tie-in-001", "pkg-pump-tie-in-001");
    await drive(reach("AWAITING_APPROVAL"));
    await openIncident("inc-same-line", "pol-pump-001", "need-pump-anchor-001", "pkg-pump-anchor-001", "AWAITING_APPROVAL");

    const queue = await (await get("/api/approvals?status=PENDING,REQUEST_INFO")).json() as { approvals: Array<Record<string, any>> };
    expect(queue.approvals.map((x) => x.incident_id).sort()).toEqual([a, "inc-other-line"].sort());
    for (const item of queue.approvals) {
      expect(item).toMatchObject({ type: "PLAN_APPROVAL", request_type: "SUBSTITUTE_PRODUCT", status: "PENDING", required_role: "ENGINEER_OF_RECORD", action_class: "DRAFT" });
      expect(item.pinned_revisions.plan).toMatch(/^plan-/);
    }

    const [mine] = await approvalsOf(a);
    const foreign = { ...mine, id: "foreign-grant", scope: "accept_waiver", decision: "APPROVED", outcome: "GRANTED", action_class: "BINDING", granted_role: "PROJECT_MANAGER", granted_at: new Date(clock.now().getTime() - 1000) };
    const [other] = await approvalsOf("inc-other-line");
    await pool.query(
      `INSERT INTO approvals (id, incident_id, scope, subject_id, decision, outcome, required_role, granted_role, granted_at, action_class,
         requirement_rev, config_rev, offer_rev, plan_rev, schedule_rev, expires_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,now(),now())`,
      ["foreign-grant", "inc-other-line", foreign.scope, other.subject_id, "APPROVED", "GRANTED", "PROJECT_MANAGER", "PROJECT_MANAGER", foreign.granted_at, "BINDING",
        other.requirement_rev, other.config_rev, other.offer_rev, other.plan_rev, other.schedule_rev, new Date(clock.now().getTime() + 24 * HOUR)],
    );

    expect((await decide(mine.id, "PROJECT_MANAGER")).status).toBe(403);
    expect((await decide(mine.id, "ENGINEER_OF_RECORD")).status).toBe(200);
    await runtime.tickIncidents();
    await runtime.tickIncidents();
    await runtime.tickIncidents();

    expect(await statuses()).toEqual({ [a]: "EXECUTING", "inc-other-line": "AWAITING_APPROVAL", "inc-same-line": "AWAITING_APPROVAL" });
  }, 60_000);

  it("shows the plan the worker committed on the incident detail", async () => {
    await ingest("01-vendor-delay.json");
    const a = await onlyIncident();
    await drive(reach("AWAITING_APPROVAL"));
    const detail = await (await get(`/api/incidents/${a}`)).json() as { current_plan: { plan_id: string; steps: unknown[] } | null };
    expect(detail.current_plan?.plan_id).toMatch(/^plan-/);
    expect(detail.current_plan?.steps.length).toBeGreaterThan(0);
  }, 60_000);

  it("dispatches fresh specialist tasks when a mitigated incident is reopened and ignores the earlier assessment", async () => {
    await ingest("01-vendor-delay.json");
    const a = await onlyIncident();
    await drive(reach("AWAITING_APPROVAL"));
    const [approval] = await approvalsOf(a);
    expect((await decide(approval.id, "ENGINEER_OF_RECORD")).status).toBe(200);
    await drive(reach("EXECUTING"));
    await pool.query("UPDATE incidents SET status = 'MITIGATED', next_review_at = $2, version = version + 1 WHERE id = $1", [a, new Date(clock.now().getTime() + 30 * 24 * HOUR)]);
    const earlier = (await pool.query("SELECT task_id FROM specialist_tasks")).rows.map((r) => r.task_id);
    expect(earlier.length).toBeGreaterThan(0);

    expect((await ingest("08-second-delay.json")).status).toBe(202);
    expect((await statuses())[a]).toBe("INVESTIGATING");
    const { rows: [revisions] } = await pool.query("SELECT plan_rev FROM subject_revisions WHERE subject_id = 'pol-pump-001'");
    expect(revisions.plan_rev).toMatch(/^reopen:/);

    await runtime.tickIncidents();
    expect((await statuses())[a]).toBe("INVESTIGATING");
    const fresh = (await pool.query("SELECT role, state_pin FROM specialist_tasks WHERE incident_id = $1 AND task_id <> ALL($2::uuid[])", [a, earlier])).rows;
    expect(fresh.map((t) => t.role).sort()).toEqual(["S1_DELIVERY_RISK", "S2_INVESTIGATION"]);
    for (const task of fresh) expect(task.state_pin.plan_rev).toBe(revisions.plan_rev);

    await drive(reach("PLANNING", [a]));
  }, 60_000);

  it("records later partial receipts while the incident is already verifying", async () => {
    const incidentId = "inc-multiple-receipts";
    const poLineId = "pol-pump-anchor-001";
    await openIncident(incidentId, poLineId, "need-pump-anchor-001", "pkg-pump-anchor-001", "MITIGATED");

    const shipment = (eventId: string, receiptId: string) => {
      const occurredAt = clock.now().toISOString();
      return {
        event_id: eventId,
        type: "ShipmentReceived",
        project_id: PROJECT,
        subject_type: "POLine",
        subject_id: poLineId,
        occurred_at: occurredAt,
        received_at: occurredAt,
        source: "sandbox-goods-receipt",
        source_event_id: `${receiptId}-v1`,
        evidence_ref: `sandbox://receipts/${receiptId}`,
        correlation_id: incidentId,
        payload: {
          receipt_id: receiptId,
          po_line_id: poLineId,
          quantity: 1,
          shipped_qty: 1,
          received_qty: 1,
          accepted_qty: 0,
        },
      };
    };

    expect((await post("/api/events/ingest", shipment("550e8400-e29b-41d4-a716-446655440011", "receipt-part-1"), "ENGINEER_OF_RECORD")).status).toBe(202);
    expect((await new WorldStore(db).incidents.getIncident(asId<IncidentId>(incidentId)))?.status).toBe("VERIFYING");

    expect((await post("/api/events/ingest", shipment("550e8400-e29b-41d4-a716-446655440012", "receipt-part-2"), "ENGINEER_OF_RECORD")).status).toBe(202);

    const world = new WorldStore(db);
    const receipts = await Promise.all([
      world.procurement.getReceipt(asId<ReceiptId>("receipt-part-1")),
      world.procurement.getReceipt(asId<ReceiptId>("receipt-part-2")),
    ]);
    expect(receipts.every(Boolean)).toBe(true);
    expect((await world.incidents.getIncident(asId<IncidentId>(incidentId)))?.status).toBe("VERIFYING");
    const { rows } = await pool.query(
      "SELECT id FROM incident_audit_events WHERE incident_id = $1 AND to_status = 'VERIFYING'",
      [incidentId],
    );
    expect(rows).toHaveLength(1);
  }, 60_000);

  describe("with an operator that chooses its own approval scope and role", () => {
    const script = (scope: string, role: string): Operator => ({
      invoker: async (_system, prompt) => {
        const snapshot = JSON.parse(prompt.split("<WORLD_SNAPSHOT>\n")[1]!.split("\n</WORLD_SNAPSHOT>")[0]!);
        const base = { reason: "scripted", next_action: "scripted", next_review_hours: 2, parallel_specialists: [] as string[], proposed_actions: [] };
        const decision = (() => {
          switch (snapshot.incident.status) {
            case "DETECTED": return { ...base, action_kind: "TRANSITION", next_status: "INVESTIGATING", parallel_specialists: ["S1_DELIVERY_RISK"] };
            case "INVESTIGATING": return { ...base, action_kind: "TRANSITION", next_status: "PLANNING" };
            case "PLANNING": return { ...base, action_kind: "TRANSITION", next_status: "AWAITING_APPROVAL", approval_request: { scope, required_role: role, rationale: "Review the plan", ttl_hours: 24, evidence_refs: [] } };
            case "AWAITING_APPROVAL": return snapshot.approval_id ? { ...base, action_kind: "TRANSITION", next_status: "EXECUTING" } : { ...base, action_kind: "HOLD" };
            default: return { ...base, action_kind: "HOLD" };
          }
        })();
        return { result: decision as never, usage: USAGE };
      },
    });

    it("queues a request for the role and scope the operator chose, decidable only by that role", async () => {
      buildRuntime(script("approve_recovery_plan", "PROJECT_MANAGER"));
      await ingest("01-vendor-delay.json");
      const incident = await onlyIncident();
      await drive(reach("AWAITING_APPROVAL"));

      const [request] = await approvalsOf(incident);
      expect(request).toMatchObject({ scope: "operator_plan_approval:approve_recovery_plan", required_role: "PROJECT_MANAGER", action_class: "DRAFT", outcome: "PENDING" });
      expect((await decide(request.id, "ENGINEER_OF_RECORD")).status).toBe(403);
      expect((await decide(request.id, "PROJECT_MANAGER")).status).toBe(200);
      await drive(reach("EXECUTING"));
    }, 60_000);

    it("treats a request no human can decide as a failed review instead of wedging the incident", async () => {
      buildRuntime(script("approve_recovery_plan", "OPERATOR"));
      await ingest("01-vendor-delay.json");
      const incident = await onlyIncident();
      await drive(reach("PLANNING"));

      clock.advance(3 * HOUR);
      await expect(runtime.tickIncidents()).resolves.toBe(1);
      const { rows: [row] } = await pool.query("SELECT status, review_failures FROM incidents WHERE id = $1", [incident]);
      expect(row).toMatchObject({ status: "PLANNING", review_failures: 1 });
      expect(await approvalsOf(incident)).toEqual([]);
    }, 60_000);
  });
});
