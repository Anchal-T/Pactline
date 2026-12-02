import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, fulfillmentAllocations, materialNeeds, migrate, poLines, ScheduleRepo, seed, type DbHandle } from "@pactline/db";
import { asId, type ActivityId, type ProjectId, type ScheduleRevisionId } from "@pactline/domain";
import { eq } from "drizzle-orm";
import { loadDeliveryRiskSnapshot } from "./world-source.js";

const testUrl = process.env.TEST_DATABASE_URL;
const schema = "pl_s1_" + randomUUID().replaceAll("-", "");
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const projectId = asId<ProjectId>("proj-hvac-demo-001");
const foreignProjectId = asId<ProjectId>("proj-s1-foreign");
const install = asId<ActivityId>("act-pump-installation");
const stage = asId<ActivityId>("act-stage");
const packageId = "pkg-pump-chw-001";
const poLineId = "pol-pump-001";
const scope = { po_line_id: poLineId, schedule_rev: "s1-snapshot-older" };

describe.skipIf(!testUrl)("delivery risk WorldStore queries on Postgres", () => {
  let admin: DbHandle | undefined;
  let handle: DbHandle;

  beforeAll(async () => {
    admin = await connect({ url: testUrl, max: 1 });
    await migrate(admin.pool, schema);
    handle = await connect({ url: testUrl, searchPath: schema, max: 2 });
    const { db } = handle;
    await seed(db, root);
    await db.update(poLines).set({ currentForecastArrivalDate: "2026-12-31", version: 4 }).where(eq(poLines.id, poLineId));
    await db.insert(poLines).values({
      id: "pol-s1-unrelated", poId: "po-pump-001", packageId, quantity: "1",
      contractualArrivalDate: "2026-12-28", status: "OPEN",
    });
    await db.insert(materialNeeds).values(["need-s1-released", "need-s1-unrelated"].map((id) => ({
      id, projectId, packageId, activityId: install, requiredQuantity: "1", requiredUsableDate: "2026-12-31", readinessBufferDays: 0,
    })));
    await db.insert(fulfillmentAllocations).values([
      { id: "alloc-s1-released", poLineId, materialNeedId: "need-s1-released", quantity: "1", status: "RELEASED" },
      { id: "alloc-s1-unrelated", poLineId: "pol-s1-unrelated", materialNeedId: "need-s1-unrelated", quantity: "1", status: "ACTIVE" },
    ]);

    const schedule = new ScheduleRepo(db);
    await schedule.upsertProject({ id: foreignProjectId, name: "Synthetic unrelated project" });
    async function revision(id: string, project: ProjectId, number: number, duration: number, lagWorkdays: number) {
      await schedule.createScheduleRevision({
        id: asId<ScheduleRevisionId>(id), projectId: project, revision: number, kind: "CURRENT",
        startDate: "2026-12-07", calendar: { workingWeekdays: ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"], holidays: [] },
        activities: [{ activityId: install, name: "Install", type: "INSTALLATION", durationWorkdays: duration },
          { activityId: stage, name: "Stage", type: "TASK", durationWorkdays: 1 }],
        dependencies: [{ predecessorId: stage, successorId: install, type: "FS", lagWorkdays }],
      });
    }
    await revision(scope.schedule_rev, projectId, 40, 2, 1);
    await revision("s1-snapshot-latest", projectId, 41, 7, 3);
    await revision("s1-snapshot-foreign", foreignProjectId, 40, 9, 0);
  }, 120_000);

  afterAll(async () => {
    await handle?.close();
    if (!admin) return;
    try {
      await admin.pool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    } finally {
      await admin.close();
    }
  }, 120_000);

  it("joins the requested PO line to active needs and the exact schedule revision", async () => {
    const snapshot = await loadDeliveryRiskSnapshot(scope, handle.db);
    expect(snapshot).toMatchObject({
      poLineVersion: 4,
      forecastArrivalDate: "2026-12-31",
      needs: [{ id: "need-pump-chw-001", activityId: install, requiredUsableDate: "2026-12-30", readinessBufferDays: 2 }],
      network: {
        activities: [{ id: install, durationWorkdays: 2 }, { id: stage, durationWorkdays: 1 }],
        dependencies: [{ predecessorId: stage, successorId: install, lagWorkdays: 1 }],
      },
    });
    const latest = await loadDeliveryRiskSnapshot({ ...scope, schedule_rev: "s1-snapshot-latest" }, handle.db);
    expect(latest?.network?.activities.find((activity) => activity.id === install)?.durationWorkdays).toBe(7);
    expect(latest?.network?.dependencies[0]?.lagWorkdays).toBe(3);
  });

  it("rejects missing POs and revisions belonging to another project", async () => {
    await expect(loadDeliveryRiskSnapshot({ ...scope, po_line_id: "missing" }, handle.db)).resolves.toBeNull();
    await expect(loadDeliveryRiskSnapshot({ ...scope, schedule_rev: "missing" }, handle.db)).resolves.toBeNull();
    await expect(loadDeliveryRiskSnapshot({ ...scope, schedule_rev: "s1-snapshot-foreign" }, handle.db)).resolves.toBeNull();
  });
});
