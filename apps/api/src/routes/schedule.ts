// GET /api/schedule/impact/:incidentId — schedule impact of a late delivery (checklist 4D).
// With DATABASE_URL: the project's BASELINE schedule and the incident's PO line and need, run through the schedule engine.
// Without: the same computation over the sandbox fixtures (SANDBOX_FIXTURE, ../schedule-fixture.ts).
// P(on-time) and the Monte Carlo percentiles come only from a recorded S1 delivery-risk result; otherwise they are null.
import { Hono } from "hono";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { getDb, incidents, materialNeeds, poLines, s1DriftReasons, ScheduleRepo, specialistTasks } from "@pactline/db";
import { DeliveryRiskResultSchema } from "@pactline/agent-workers";
import { asId, specialistResultSchema, type ActivityId, type ProjectId, type ScheduleRevisionId } from "@pactline/domain";
import {
  analyzeDelay, computeSchedule, ScheduleError, WorkCalendar, type ScheduleNetwork,
} from "@pactline/schedule-engine";
import { SANDBOX_AS_OF, SANDBOX_INCIDENT_ID } from "../recovery-fixture.js";
import { loadSandboxScheduleImpact } from "../schedule-fixture.js";
import { networkFromRows, selectDeliveryActivity, type NetworkRows } from "../schedule-network.js";

export const scheduleRoute = new Hono();

export type ImpactClass = "NONE" | "FLOAT_ABSORBED" | "WARNING" | "CRITICAL";

/** The S1 delivery-risk result that backs P(on-time). Only a recorded result (or the sandbox S1 run) is ever passed in. */
export interface S1Probability {
  task_id: string | null;
  generated_at: string;
  p_on_time: number | null;
  project_finish_p50: string | null;
  project_finish_p80: string | null;
  iterations: number;
}

export interface ScheduleImpactInputs {
  incidentId: string;
  source: ScheduleImpactView["source"];
  scheduleRevisionId: string;
  network: ScheduleNetwork;
  /** Activity names keyed by id, for display. */
  names: ReadonlyMap<string, string>;
  /** The activity that carries the vendor's arrival (a DELIVERY activity) and the arrival date now forecast for it. */
  delivery: { activityId: ActivityId; forecastArrival: string };
  /** The allocated material need: the activity that needs the equipment and the date it can be used. */
  need: { materialNeedId: string; activityId: ActivityId; requiredUsableDate: string; readinessBufferDays: number };
  s1: S1Probability | null;
  /** Why the latest recorded S1 result is outdated; its numbers are then withheld (s1 is null). */
  s1StaleReason?: string | null;
}

export interface AffectedActivityView {
  activity_id: string;
  name: string;
  baseline_start: string;
  baseline_finish: string;
  forecast_start: string;
  forecast_finish: string;
  slip_workdays: number;
  total_float_workdays: number;
  float_consumed_workdays: number;
  /** Critical after the delay is applied. */
  is_critical: boolean;
}

export interface ScheduleImpactView {
  incident_id: string;
  source: "RECORDED" | "SANDBOX_FIXTURE";
  schedule_revision_id: string;
  generated_at: string;
  impact: ImpactClass;
  delivery: { activity_id: string; activity_name: string; baseline_finish: string; forecast_finish: string };
  need: {
    material_need_id: string;
    activity_id: string;
    required_usable_date: string;
    readiness_buffer_days: number;
    forecast_usable_date: string;
    usable_date_met: boolean;
  };
  completion: { baseline: string; forecast: string; slip_workdays: number };
  critical_path: string[];
  affected_activities: AffectedActivityView[];
  /** Null when no S1 result is recorded for the incident. */
  p_on_time: number | null;
  /** Null when no S1 result is recorded for the incident. */
  monte_carlo: { task_id: string | null; generated_at: string; runs: number; p50_completion: string | null; p80_completion: string | null } | null;
  /** Set when the latest S1 result predates the current revisions or a reopen: p_on_time and monte_carlo are withheld. */
  s1_stale_reason: string | null;
}

/**
 * Pure: baseline vs with-delay schedule for one delivery forecast. The delivery activity's forecast finish is the
 * forecast arrival; the need's usable date is the arrival plus the readiness buffer on the schedule's calendar.
 * Throws ScheduleError when the network is invalid.
 */
export function buildScheduleImpactView(input: ScheduleImpactInputs, now: Date = new Date()): ScheduleImpactView {
  const { network } = input;
  assertForecastInHorizon(network.startDate, input.delivery.forecastArrival);
  const calendar = new WorkCalendar(network.calendar, network.startDate);
  // The need cannot start before its arrival plus readiness buffer. That applies to the forecast only; the baseline stays as planned.
  const usableDate = calendar.dateOf(calendar.indexOnOrAfter(input.delivery.forecastArrival) + input.need.readinessBufferDays);
  const baseline = computeSchedule(network);
  const analysis = analyzeDelay(
    network,
    { activityId: input.delivery.activityId, forecastFinishDate: input.delivery.forecastArrival },
    { projectedConstraints: [{ type: "START_NO_EARLIER_THAN", activityId: input.need.activityId, date: usableDate }] },
  );
  const projected = analysis.projectedSchedule;
  const name = (id: string) => input.names.get(id) ?? id;

  const affected: AffectedActivityView[] = analysis.delayedActivities.map((slip) => {
    const before = baseline.activities.get(slip.activityId)!;
    const after = projected.activities.get(slip.activityId)!;
    return {
      activity_id: slip.activityId,
      name: name(slip.activityId),
      baseline_start: before.earlyStart,
      baseline_finish: slip.baselineFinish,
      forecast_start: slip.projectedStart,
      forecast_finish: slip.projectedFinish,
      slip_workdays: slip.slipWorkdays,
      total_float_workdays: before.totalFloatWorkdays,
      float_consumed_workdays: Math.min(slip.slipWorkdays, Math.max(0, before.totalFloatWorkdays)),
      is_critical: after.critical,
    };
  });

  const deliveryBefore = baseline.activities.get(input.delivery.activityId)!;
  const s1 = input.s1;

  return {
    incident_id: input.incidentId,
    source: input.source,
    schedule_revision_id: input.scheduleRevisionId,
    generated_at: now.toISOString(),
    impact: analysis.impact,
    delivery: {
      activity_id: input.delivery.activityId,
      activity_name: name(input.delivery.activityId),
      baseline_finish: deliveryBefore.earlyFinish,
      forecast_finish: input.delivery.forecastArrival,
    },
    need: {
      material_need_id: input.need.materialNeedId,
      activity_id: input.need.activityId,
      required_usable_date: input.need.requiredUsableDate,
      readiness_buffer_days: input.need.readinessBufferDays,
      forecast_usable_date: usableDate,
      usable_date_met: usableDate <= input.need.requiredUsableDate,
    },
    completion: { baseline: analysis.projectFinish.baseline, forecast: analysis.projectFinish.projected, slip_workdays: analysis.projectFinish.slipWorkdays },
    critical_path: [...projected.criticalPath],
    affected_activities: affected,
    p_on_time: s1?.p_on_time ?? null,
    monte_carlo: s1 ? {
      task_id: s1.task_id, generated_at: s1.generated_at, runs: s1.iterations,
      p50_completion: s1.project_finish_p50, p80_completion: s1.project_finish_p80,
    } : null,
    s1_stale_reason: input.s1StaleReason ?? null,
  };
}

/** Furthest forecast arrival analysed, in calendar days after the schedule start. */
export const MAX_FORECAST_HORIZON_DAYS = 3_660;

/**
 * The calendar is walked day by day up to the arrival, so a vendor-supplied far-future date (e.g. 9999-12-31) would
 * block the event loop on every request. Such a date is not a schedulable forecast: refuse it before any scan.
 */
function assertForecastInHorizon(startDate: string, forecastArrival: string): void {
  const days = (Date.parse(`${forecastArrival}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000;
  if (!Number.isFinite(days)) throw new ScheduleError(`Forecast arrival "${forecastArrival}" is not a date`);
  if (days > MAX_FORECAST_HORIZON_DAYS) {
    throw new ScheduleError(
      `Forecast arrival ${forecastArrival} is more than ${MAX_FORECAST_HORIZON_DAYS} days after the schedule start ${startDate}`,
    );
  }
}

/** Schedule-engine failures are a property of the stored schedule, not a server fault. */
const analysisOrError = (build: () => ScheduleImpactView): ScheduleImpactView | { error: string } => {
  try {
    return build();
  } catch (error) {
    if (error instanceof ScheduleError) return { error: `The schedule could not be analysed: ${error.message}` };
    throw error;
  }
};

const S1_ROLE = "S1_DELIVERY_RISK";
const s1Schema = specialistResultSchema(DeliveryRiskResultSchema);

scheduleRoute.get("/impact/:incidentId", async (c) => {
  const incidentId = c.req.param("incidentId");

  if (!process.env.DATABASE_URL) {
    if (incidentId !== SANDBOX_INCIDENT_ID) return c.json({ error: "Schedule impact not found" }, 404);
    const inputs = await loadSandboxScheduleImpact();
    const built = analysisOrError(() => buildScheduleImpactView(inputs, SANDBOX_AS_OF));
    return "error" in built ? c.json(built, 422) : c.json(built);
  }

  const loaded = await recordedInputs(incidentId);
  if ("error" in loaded) return c.json({ error: loaded.error }, loaded.status);
  const built = analysisOrError(() => buildScheduleImpactView(loaded.inputs));
  return "error" in built ? c.json(built, 422) : c.json(built);
});

type Loaded = { inputs: ScheduleImpactInputs } | { error: string; status: 404 | 422 | 502 };

/** Reads the incident's PO line and need, and the project's BASELINE schedule revision (read-only). */
async function recordedInputs(incidentId: string): Promise<Loaded> {
  const db = getDb();
  const [row] = await db.select({
    projectId: incidents.projectId,
    poLineId: incidents.poLineId,
    materialNeedId: materialNeeds.id,
    needActivityId: materialNeeds.activityId,
    requiredUsableDate: materialNeeds.requiredUsableDate,
    readinessBufferDays: materialNeeds.readinessBufferDays,
    forecastArrival: poLines.currentForecastArrivalDate,
    contractualArrival: poLines.contractualArrivalDate,
  }).from(incidents)
    .innerJoin(materialNeeds, eq(materialNeeds.id, incidents.materialNeedId))
    .leftJoin(poLines, eq(poLines.id, incidents.poLineId))
    .where(eq(incidents.id, incidentId)).limit(1);
  if (!row) return { error: "Schedule impact not found", status: 404 };
  if (!row.poLineId) return { error: "The incident has no PO line to forecast", status: 404 };

  const repo = new ScheduleRepo(db);
  const revision = await repo.getScheduleRevision(asId<ProjectId>(row.projectId), "BASELINE");
  if (!revision) return { error: "No baseline schedule is recorded for this project", status: 404 };
  const activityRows = await repo.listActivities(asId<ScheduleRevisionId>(revision.id));
  const dependencyRows = await repo.listDependencies(asId<ScheduleRevisionId>(revision.id));

  const built = networkFromRows({
    startDate: revision.startDate,
    calendar: revision.calendar as NetworkRows["calendar"],
    constraints: revision.constraints as unknown[],
    activities: activityRows.map((a) => ({ activityId: a.activityId, durationWorkdays: a.durationWorkdays })),
    dependencies: dependencyRows.map((d) => ({ predecessorId: d.predecessorId, successorId: d.successorId, type: d.type, lagWorkdays: d.lagWorkdays })),
  });
  if ("error" in built) return { error: built.error, status: 422 };
  const network = built;

  const delivery = selectDeliveryActivity(activityRows.map((a) => ({ activityId: a.activityId, type: a.type })), dependencyRows, row.needActivityId);
  if (!delivery.ok) return { error: delivery.reason, status: 422 };

  // The forecast is the PO line's current arrival; the contractual date stands in only while no revision is recorded.
  const forecastArrival = row.forecastArrival ?? row.contractualArrival;
  if (!forecastArrival) return { error: "The PO line has no arrival date to forecast", status: 422 };
  const recorded = await recordedS1(incidentId);
  if (recorded === "UNREADABLE") return { error: "The recorded S1 delivery-risk result does not match the current schema", status: 502 };

  return {
    inputs: {
      incidentId,
      source: "RECORDED",
      scheduleRevisionId: revision.id,
      network,
      names: new Map(activityRows.map((a) => [a.activityId, a.name])),
      delivery: { activityId: asId<ActivityId>(delivery.activityId), forecastArrival },
      need: {
        materialNeedId: row.materialNeedId, activityId: asId<ActivityId>(row.needActivityId),
        requiredUsableDate: row.requiredUsableDate, readinessBufferDays: row.readinessBufferDays,
      },
      s1: recorded?.s1 ?? null,
      s1StaleReason: recorded?.staleReason ?? null,
    },
  };
}

/** The latest COMPLETED S1 delivery-risk result for the incident, or null. Never computed here. */
/**
 * The latest completed S1 result for the incident. An outdated one (pinned revisions drifted, or completed before the
 * latest reopen) keeps its reason but withholds its numbers, the same rule as the incident views.
 */
async function recordedS1(incidentId: string): Promise<{ s1: S1Probability | null; staleReason: string | null } | null | "UNREADABLE"> {
  const db = getDb();
  const [task] = await db.select({
    taskId: specialistTasks.taskId, completedAt: specialistTasks.completedAt, resultEnvelope: specialistTasks.resultEnvelope,
    pin: specialistTasks.statePin, pinSubjectId: specialistTasks.pinSubjectId,
  }).from(specialistTasks).where(and(
    eq(specialistTasks.incidentId, incidentId),
    eq(specialistTasks.role, S1_ROLE),
    eq(specialistTasks.status, "COMPLETED"),
    isNotNull(specialistTasks.resultEnvelope),
  )).orderBy(sql`${specialistTasks.completedAt} DESC NULLS LAST`, desc(specialistTasks.createdAt)).limit(1);
  if (!task) return null;

  const drift = await s1DriftReasons(db, [{
    incident_id: incidentId, pin: task.pin, pin_subject_id: task.pinSubjectId, completed_at: task.completedAt,
  }]);
  const staleReason = drift.get(incidentId) ?? null;
  if (staleReason) return { s1: null, staleReason };

  const parsed = s1Schema.safeParse(task.resultEnvelope);
  if (!parsed.success) return "UNREADABLE";
  const { result, generated_at } = parsed.data;
  return {
    s1: {
      task_id: task.taskId,
      generated_at,
      p_on_time: result.p_on_time,
      project_finish_p50: result.project_finish_p50,
      project_finish_p80: result.project_finish_p80,
      iterations: result.simulation.iterations,
    },
    staleReason: null,
  };
}
