import { and, eq, isNull } from "drizzle-orm";
import type { DB } from "./client.js";
import * as t from "./schema/index.js";

/**
 * Seed sample incidents for dashboard testing.
 * Run after main seed to ensure packages and needs exist.
 */
export async function seedIncidents(db: DB, projectId: string): Promise<number> {
  const sampleIncidents = [
    {
      id: "inc-demo-001",
      projectId,
      packageId: "pkg-pump-chw-001",
      materialNeedId: "need-pump-chw-001",
      poLineId: "pol-pump-001",
      severity: "CRITICAL",
      status: "INVESTIGATING",
      requiredQty: "2",
      owner: "operator",
      nextAction: "Awaiting vendor response on revised delivery date",
      nextReviewAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000), // 2 days from now
    },
    {
      id: "inc-demo-002",
      projectId,
      packageId: "pkg-pump-anchor-001",
      materialNeedId: "need-pump-anchor-001",
      severity: "WARNING",
      status: "PLANNING",
      requiredQty: "2",
      owner: "operator",
      nextAction: "Evaluating alternative suppliers",
      nextReviewAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days from now
    },
    {
      id: "inc-demo-003",
      projectId,
      packageId: "pkg-pump-tie-in-001",
      materialNeedId: "need-pump-tie-in-001",
      severity: "FLOAT_ABSORBED",
      status: "MITIGATED",
      requiredQty: "1",
      owner: "operator",
      nextAction: "Monitoring supplier production",
      nextReviewAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000), // 14 days from now
    },
  ];

  let inserted = 0;

  for (const inc of sampleIncidents) {
    const result = await db
      .insert(t.incidents)
      .values(inc)
      .onConflictDoNothing()
      .returning({ id: t.incidents.id });

    if (result.length === 0 && inc.poLineId) {
      await db.update(t.incidents)
        .set({ poLineId: inc.poLineId })
        .where(and(eq(t.incidents.id, inc.id), isNull(t.incidents.poLineId)));
    }

    if (result.length > 0) {
      inserted++;

      // Add initial audit event
      await db.insert(t.incidentAuditEvents).values({
        incidentId: inc.id,
        eventType: "INCIDENT_CREATED",
        actor: "system",
        reason: "Initial incident creation during demo seed",
        occurredAt: new Date(),
      });

      // Add a status change event if not DETECTED
      if (inc.status !== "DETECTED") {
        await db.insert(t.incidentAuditEvents).values({
          incidentId: inc.id,
          eventType: "STATUS_CHANGED",
          fromStatus: "DETECTED",
          toStatus: inc.status,
          actor: inc.owner,
          reason: `Status updated to ${inc.status} during investigation`,
          occurredAt: new Date(Date.now() - 60 * 60 * 1000), // 1 hour ago
        });
      }
    }
  }

  return inserted;
}
