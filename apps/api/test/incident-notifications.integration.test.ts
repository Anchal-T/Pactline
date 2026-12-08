import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { asId, type IncidentId, type MaterialNeedId, type PackageId, type ProjectId } from "@pactline/domain";
import {
  connect,
  incidents,
  migrate,
  seed,
  WorldStore,
  type DB,
  type PgPool,
  type PgPoolClient,
} from "@pactline/db";
import { INCIDENT_CHANGE_CHANNEL } from "../src/ws/incidents.js";

const TEST_URL = process.env.TEST_DATABASE_URL;
const SCHEMA = `pl_test_api_incident_notifications_${process.pid}_${randomBytes(4).toString("hex")}`;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const PROJECT = asId<ProjectId>("proj-hvac-demo-001");
const PACKAGE = asId<PackageId>("pkg-pump-anchor-001");
const NEED = asId<MaterialNeedId>("need-pump-anchor-001");
const INCIDENT = asId<IncidentId>("inc-notification-test");
const describeIfDb = TEST_URL ? describe : describe.skip;

describeIfDb("incident notifications on Postgres", () => {
  let db: DB;
  let pool: PgPool;
  let close: () => Promise<void>;
  let listener: PgPoolClient | undefined;

  const nextChange = (incidentId: string) => new Promise<{ type: string; incidentId: string }>((resolve, reject) => {
    if (!listener) return reject(new Error("Postgres notification listener is not connected"));
    const timer = setTimeout(() => {
      listener?.removeListener("notification", onNotification);
      reject(new Error("Timed out waiting for an incident change notification"));
    }, 10_000);
    const onNotification = (message: { channel: string; payload?: string }) => {
      if (message.channel !== INCIDENT_CHANGE_CHANNEL || !message.payload) return;
      const change = JSON.parse(message.payload) as { type: string; incidentId: string };
      if (change.incidentId !== incidentId) return;
      clearTimeout(timer);
      listener?.removeListener("notification", onNotification);
      resolve(change);
    };
    listener.on("notification", onNotification);
  });

  beforeAll(async () => {
    ({ db, pool, close } = await connect({ url: TEST_URL!, searchPath: SCHEMA, max: 5 }));
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await migrate(pool, SCHEMA);
    await seed(db, ROOT);
    listener = await pool.connect();
    await listener.query(`LISTEN ${INCIDENT_CHANGE_CHANNEL}`);
  }, 120_000);

  afterAll(async () => {
    await listener?.query(`UNLISTEN ${INCIDENT_CHANGE_CHANNEL}`).catch(() => undefined);
    listener?.release();
    await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined);
    await close?.();
  });

  it("notifies after incident creation, updates, and deletion commit", async () => {
    const createdChange = nextChange(INCIDENT);
    await new WorldStore(db).incidents.createIncident({
      id: INCIDENT,
      projectId: PROJECT,
      packageId: PACKAGE,
      materialNeedId: NEED,
      severity: "WARNING",
      status: "DETECTED",
      owner: "notification-test",
      nextAction: "Review the incident",
      nextReviewAt: new Date("2026-12-07T12:00:00.000Z"),
      requiredQty: 1,
    });
    expect(await createdChange).toEqual({ type: "incident_created", incidentId: INCIDENT });

    const updatedChange = nextChange(INCIDENT);
    await db.update(incidents).set({ status: "INVESTIGATING" }).where(eq(incidents.id, INCIDENT));
    expect(await updatedChange).toEqual({ type: "incident_updated", incidentId: INCIDENT });

    const deletedChange = nextChange(INCIDENT);
    await db.delete(incidents).where(eq(incidents.id, INCIDENT));
    expect(await deletedChange).toEqual({ type: "incident_deleted", incidentId: INCIDENT });
  }, 30_000);
});
