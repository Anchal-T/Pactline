import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  asId,
  type IncidentId,
  type MaterialNeedId,
  type PackageId,
  type POLineId,
  type ProjectId,
} from "@pactline/domain";
import {
  actionReceipts,
  approvals,
  connect,
  domainEvents,
  incidentAuditEvents,
  incidentDecisionRecords,
  migrate,
  seed,
  specialistTasks,
  WorldStore,
  type DB,
  type PgPool,
} from "@pactline/db";
import { loadFeed } from "../src/routes/agent-activity.js";

const TEST_URL = process.env.TEST_DATABASE_URL;
const SCHEMA = `pl_test_api_agent_activity_${process.pid}_${randomBytes(4).toString("hex")}`;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const describeIfDb = TEST_URL ? describe : describe.skip;

const ids = {
  project: asId<ProjectId>("proj-hvac-demo-001"),
  package: asId<PackageId>("pkg-pump-anchor-001"),
  need: asId<MaterialNeedId>("need-pump-anchor-001"),
  poLine: asId<POLineId>("pol-pump-001"),
  incident: asId<IncidentId>("inc-agent-activity-feed"),
  event: "550e8400-e29b-41d4-a716-446655440021",
  task: "550e8400-e29b-41d4-a716-446655440022",
  receipt: "550e8400-e29b-41d4-a716-446655440023",
  audit: "550e8400-e29b-41d4-a716-446655440024",
  decision: "decision-agent-activity-feed",
  approval: "approval-agent-activity-feed",
};

const times = {
  event: new Date("2026-12-05T10:05:00.000Z"),
  taskCreated: new Date("2026-12-05T10:02:00.000Z"),
  taskCompleted: new Date("2026-12-05T10:04:00.000Z"),
  decision: new Date("2026-12-05T10:03:00.000Z"),
  receipt: new Date("2026-12-05T10:02:00.000Z"),
  grant: new Date("2026-12-05T10:01:00.000Z"),
  audit: new Date("2026-12-05T10:00:00.000Z"),
  incidentCreated: new Date("2026-12-01T10:00:00.000Z"),
};

function databaseTarget(raw: string): string {
  const url = new URL(raw);
  const host = url.hostname.toLowerCase().replace(/-pooler(?=\.)/, "");
  return `${host}:${url.port || "5432"}${url.pathname}`;
}

describeIfDb("agent activity feed against Postgres", () => {
  let db: DB;
  let pool: PgPool;
  let close: () => Promise<void>;

  beforeAll(async () => {
    for (const appUrl of [process.env.DATABASE_URL, process.env.DATABASE_URL_UNPOOLED]) {
      if (appUrl && databaseTarget(appUrl) === databaseTarget(TEST_URL!)) {
        throw new Error("TEST_DATABASE_URL must target a dedicated test database");
      }
    }

    ({ db, pool, close } = await connect({ url: TEST_URL!, searchPath: SCHEMA, max: 5 }));
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await migrate(pool, SCHEMA);
    await seed(db, ROOT);

    await db.insert(domainEvents).values({
      eventId: ids.event,
      type: "VendorCommitmentChanged",
      projectId: ids.project,
      subjectType: "POLine",
      subjectId: ids.poLine,
      occurredAt: new Date("2026-12-05T10:04:00.000Z"),
      receivedAt: times.event,
      source: "sandbox-vendor-email",
      sourceEventId: "activity-feed-event-v1",
      evidenceRef: "sandbox://activity-feed/event",
      payload: {},
      taintedFields: [],
      triggerPending: false,
      createdAt: times.event,
    });

    const world = new WorldStore(db, () => times.incidentCreated);
    await world.incidents.createIncident({
      id: ids.incident,
      projectId: ids.project,
      packageId: ids.package,
      materialNeedId: ids.need,
      poLineId: ids.poLine,
      triggerEventId: ids.event,
      severity: "WARNING",
      status: "INVESTIGATING",
      owner: "activity-test",
      nextAction: "Review the recorded activity",
      nextReviewAt: new Date("2027-01-01T00:00:00.000Z"),
      requiredQty: 2,
    });

    await db.insert(specialistTasks).values({
      taskId: ids.task,
      incidentId: ids.incident,
      projectId: ids.project,
      role: "S1_DELIVERY_RISK",
      objective: "Assess the recorded delivery risk",
      inputPayload: {},
      statePin: {},
      status: "COMPLETED",
      resultEnvelope: { model_usage: [] },
      createdAt: times.taskCreated,
      completedAt: times.taskCompleted,
    });

    await db.insert(incidentDecisionRecords).values({
      recordId: ids.decision,
      incidentId: ids.incident,
      kind: "PLAN",
      body: { plan_id: "plan-agent-activity" },
      recordedAt: times.decision,
    });

    await db.insert(actionReceipts).values({
      receiptId: ids.receipt,
      actionId: "action-agent-activity",
      idempotencyKey: "idem-agent-activity",
      status: "CONFIRMED",
      actionType: "SEND_VENDOR_EMAIL",
      actionClass: "EXTERNAL_WRITE",
      incidentId: ids.incident,
      subjectId: ids.poLine,
      actor: "operator-1",
      reason: "Request the confirmed delivery date",
      arguments: {},
      createdAt: times.receipt,
    });

    await db.insert(approvals).values({
      id: ids.approval,
      incidentId: ids.incident,
      scope: "update_po",
      subjectId: ids.poLine,
      outcome: "GRANTED",
      grantedBy: "pm-1",
      grantedRole: "PROJECT_MANAGER",
      grantedAt: times.grant,
      expiresAt: new Date("2026-12-06T10:01:00.000Z"),
    });

    await db.insert(incidentAuditEvents).values({
      id: ids.audit,
      incidentId: ids.incident,
      eventType: "STATUS_TRANSITION",
      fromStatus: "DETECTED",
      toStatus: "INVESTIGATING",
      actor: "operator-1",
      reason: "Begin investigation",
      occurredAt: times.audit,
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined);
    await close?.();
  });

  it("reads all recorded sources with database timestamps and their incident ids", async () => {
    const { entries } = await loadFeed(db, { limit: 50 });
    const byId = new Map(entries.map((entry) => [entry.id, entry]));

    const expected = [
      { id: `evt-${ids.event}`, at: times.event.toISOString() },
      { id: `task-${ids.task}`, at: times.taskCompleted.toISOString() },
      { id: `dec-${ids.decision}`, at: times.decision.toISOString() },
      { id: `rcpt-${ids.receipt}`, at: times.receipt.toISOString() },
      { id: `appr-${ids.approval}`, at: times.grant.toISOString() },
      { id: `aud-${ids.audit}`, at: times.audit.toISOString() },
    ];
    for (const row of expected) {
      expect(byId.get(row.id)).toMatchObject({ at: row.at, incident_id: ids.incident });
    }
    expect(entries.every((entry) => entry.incident_id === ids.incident)).toBe(true);
  });
});
