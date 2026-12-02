import { and, asc, eq } from "drizzle-orm";
import { asId, type ActivityId, type MaterialNeedId, type POLineId, type ScheduleRevisionId, type SourceRef } from "@pactline/domain";
import { getDb, type DB } from "@pactline/db";
import { activities, dependencies, equipmentPackages, fulfillmentAllocations, materialNeeds, poLines, purchaseOrders, scheduleRevisions } from "@pactline/db";
import { WorkCalendar, type ActivityDistribution, type ScheduleNetwork } from "@pactline/schedule-engine";
import type { DeliveryRiskInput, DeliveryRiskSnapshot } from "./index.js";

/** Load only world facts that belong to the requested PO, its allocated needs, and exact schedule revision. */
export async function loadDeliveryRiskSnapshot(input: DeliveryRiskInput, database?: DB): Promise<DeliveryRiskSnapshot | null> {
  const db = database ?? getDb();
  return db.transaction(async (tx) => {
    const poLineId = asId<POLineId>(input.po_line_id);
    const [row] = await tx.select({
      lineId: poLines.id,
      packageId: poLines.packageId,
      forecast: poLines.currentForecastArrivalDate,
      version: poLines.version,
      projectId: purchaseOrders.projectId,
      revisionId: scheduleRevisions.id,
      startDate: scheduleRevisions.startDate,
      calendar: scheduleRevisions.calendar,
      constraints: scheduleRevisions.constraints,
      scheduleProjectId: scheduleRevisions.projectId,
      packageProjectId: equipmentPackages.projectId,
    }).from(poLines)
      .innerJoin(purchaseOrders, eq(purchaseOrders.id, poLines.poId))
      .innerJoin(equipmentPackages, eq(equipmentPackages.id, poLines.packageId))
      .innerJoin(scheduleRevisions, and(eq(scheduleRevisions.projectId, purchaseOrders.projectId), eq(scheduleRevisions.id, input.schedule_rev)))
      .where(eq(poLines.id, poLineId)).limit(1);

    if (!row || row.projectId !== row.scheduleProjectId || row.projectId !== row.packageProjectId) return null;

    const allocations = await tx.select({ needId: materialNeeds.id, activityId: materialNeeds.activityId, usableDate: materialNeeds.requiredUsableDate, buffer: materialNeeds.readinessBufferDays })
      .from(fulfillmentAllocations).innerJoin(materialNeeds, eq(materialNeeds.id, fulfillmentAllocations.materialNeedId))
      .where(and(eq(fulfillmentAllocations.poLineId, poLineId), eq(fulfillmentAllocations.status, "ACTIVE"), eq(materialNeeds.projectId, row.projectId), eq(materialNeeds.packageId, row.packageId))).orderBy(asc(materialNeeds.id));
    const activityRows = await tx.select().from(activities).where(eq(activities.scheduleRevisionId, asId<ScheduleRevisionId>(row.revisionId))).orderBy(asc(activities.activityId));
    const dependencyRows = await tx.select().from(dependencies).where(eq(dependencies.scheduleRevisionId, row.revisionId)).orderBy(asc(dependencies.predecessorId), asc(dependencies.successorId));

    const needs = [...new Map(allocations.map((need) => [need.needId, need])).values()].map((need) => ({
      id: asId<MaterialNeedId>(need.needId), activityId: asId<ActivityId>(need.activityId),
      requiredUsableDate: need.usableDate, readinessBufferDays: need.buffer,
    }));
    const ids = new Set(activityRows.map((activity) => activity.activityId));
    const ref = (id: string, table: string, path: string, title: string): SourceRef => ({
      ref_id: `delivery-risk:${id}:${path}`, kind: "derived", uri: `postgres://pactline/${table}/${id}`,
      title, retrieved_at: new Date().toISOString(), locator: { json_path: path }, excerpt: "", trust_tier: "derived",
    });
    const evidence: SourceRef[] = [
      ref(row.lineId, "po_lines", "current_forecast_arrival_date", "PO line forecast arrival"),
      ref(row.revisionId, "schedule_revisions", "activities", "Schedule activity rows"),
      ...needs.map((need) => ref(need.id, "material_needs", "required_usable_date", "Allocated material need")),
    ];
    const distributions: ActivityDistribution[] = [];
    let distributionIssue: string | undefined;
    for (const activity of activityRows) {
      const md = activity.metadata as Record<string, unknown>;
      const raw = md.duration_distribution ?? md.durationDistribution;
      if (raw && typeof raw === "object") {
        const dist = raw as Record<string, unknown>;
        const optimistic = Number(dist.optimistic ?? dist.min), mostLikely = Number(dist.mostLikely ?? dist.mode), pessimistic = Number(dist.pessimistic ?? dist.max);
        const type = dist.type ?? "TRIANGULAR";
        if (!["PERT", "TRIANGULAR", "DETERMINISTIC"].includes(String(type)) || ![optimistic, mostLikely, pessimistic].every((n) => Number.isFinite(n) && n >= 0) || optimistic > mostLikely || mostLikely > pessimistic) {
          distributionIssue = "Schedule contains malformed activity duration distribution metadata";
          continue;
        }
        distributions.push({ activityId: asId<ActivityId>(activity.activityId), type: type as ActivityDistribution["type"], optimistic, mostLikely, pessimistic });
      }
    }

    let network: ScheduleNetwork | null = null;
    let scheduleIssue: string | undefined = distributionIssue;
    try {
      const calendar = row.calendar as { workingWeekdays?: unknown; holidays?: unknown; working_weekdays?: unknown };
      const weekdays = calendar.workingWeekdays ?? calendar.working_weekdays;
      if (!Array.isArray(weekdays) || !Array.isArray(calendar.holidays)) throw new Error("Unsupported stored calendar shape");
      const normalizedCalendar = { workingWeekdays: weekdays, holidays: calendar.holidays } as ConstructorParameters<typeof WorkCalendar>[0];
      new WorkCalendar(normalizedCalendar, row.startDate);
      if (dependencyRows.some((d) => d.type !== "FS")) throw new Error("Schedule contains dependency links not supported by the deterministic delivery risk engine");
      if (needs.some((n) => !ids.has(n.activityId))) throw new Error("Allocated material need references an activity outside the requested schedule revision");
      const rawConstraints = row.constraints as unknown[];
      const constraints = rawConstraints.map((value) => {
        if (!value || typeof value !== "object") throw new Error("Schedule contains an unsupported constraint");
        const c = value as Record<string, unknown>;
        const activityId = c.activityId ?? c.activity_id;
        if (c.type !== "START_NO_EARLIER_THAN" || typeof activityId !== "string" || typeof c.date !== "string" || !ids.has(activityId)) throw new Error("Schedule contains an unsupported or mismatched start constraint");
        return { type: "START_NO_EARLIER_THAN" as const, activityId: asId<ActivityId>(activityId), date: c.date };
      });
      network = {
        startDate: row.startDate, calendar: normalizedCalendar,
        activities: activityRows.map((a) => ({ id: asId<ActivityId>(a.activityId), durationWorkdays: a.durationWorkdays })),
        dependencies: dependencyRows.map((d) => ({ predecessorId: asId<ActivityId>(d.predecessorId), successorId: asId<ActivityId>(d.successorId), lagWorkdays: d.lagWorkdays })),
        constraints,
      };
    } catch (error) {
      scheduleIssue = error instanceof Error ? error.message : "Stored schedule could not be interpreted";
    }
    return {
      network, poLineVersion: row.version, needs, evidence,
      forecastArrivalDate: row.forecast,
      ...(scheduleIssue ? { scheduleIssue } : {}),
      ...(distributions.length ? { activityDistributions: distributions } : {}),
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
