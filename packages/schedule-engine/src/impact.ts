import type { ActivityId, IncidentSeverity } from "@pactline/domain";
import { type ScheduleNetwork, type ScheduleResult, type StartNoEarlierThan, finishDate, solve } from "./cpm.js";
import { ScheduleError } from "./errors.js";

export interface DelayForecast {
  readonly activityId: ActivityId;
  /** Inclusive date the activity is now forecast to finish (e.g. revised vendor arrival). */
  readonly forecastFinishDate: string;
}

export interface ImpactOptions {
  /** Inclusive project must-finish-by date. Defaults to the baseline early finish. */
  readonly deadline?: string;
  /** Remaining float at or below this many workdays is a WARNING. Default 2. */
  readonly warningFloatWorkdays?: number;
  /**
   * Start-no-earlier-than dates applied to the projected schedule only (e.g. a need activity cannot start before its
   * arrival plus readiness buffer). The baseline is computed without them.
   */
  readonly projectedConstraints?: readonly StartNoEarlierThan[];
}

export interface ActivitySlip {
  readonly activityId: ActivityId;
  readonly baselineFinish: string;
  readonly projectedStart: string;
  readonly projectedFinish: string;
  readonly slipWorkdays: number;
}

export interface ImpactAnalysis {
  readonly impact: IncidentSeverity;
  readonly activityId: ActivityId;
  readonly baselineFinish: string;
  readonly projectedFinish: string;
  readonly slipWorkdays: number;
  /** Baseline late finish: the latest this activity can finish without breaching the deadline. */
  readonly latestAllowableFinish: string;
  readonly baselineFloatWorkdays: number;
  readonly floatConsumedWorkdays: number;
  /** Negative means the deadline is breached by that many workdays. */
  readonly remainingFloatWorkdays: number;
  /** Activities whose early finish moves later, in topological order. */
  readonly delayedActivities: readonly ActivitySlip[];
  readonly criticalPathAffected: boolean;
  readonly newlyCriticalActivityIds: readonly ActivityId[];
  readonly projectFinish: {
    readonly baseline: string;
    readonly projected: string;
    readonly slipWorkdays: number;
  };
  readonly projectedSchedule: ScheduleResult;
}

/**
 * Re-runs CPM with a forecast finish for one activity and classifies the impact
 * against the baseline late finish (the activity's need date):
 * NONE (no slip) | FLOAT_ABSORBED | WARNING (float nearly exhausted) | CRITICAL (deadline breached).
 */
export function analyzeDelay(
  network: ScheduleNetwork,
  delay: DelayForecast,
  options: ImpactOptions = {},
): ImpactAnalysis {
  const warningFloat = options.warningFloatWorkdays ?? 2;
  if (!Number.isInteger(warningFloat) || warningFloat < 0) {
    throw new ScheduleError("warningFloatWorkdays must be a non-negative integer");
  }
  const baseline = solve(network, { deadline: options.deadline });
  const projectedNetwork: ScheduleNetwork = options.projectedConstraints?.length
    ? { ...network, constraints: [...(network.constraints ?? []), ...options.projectedConstraints] }
    : network;
  const projected = solve(projectedNetwork, {
    deadline: options.deadline,
    forecastFinishes: [{ activityId: delay.activityId, date: delay.forecastFinishDate }],
  });
  const calendar = baseline.calendar;

  const base = baseline.timings.get(delay.activityId);
  const next = projected.timings.get(delay.activityId);
  if (!base || !next) throw new ScheduleError(`Unknown activity "${delay.activityId}"`);

  const slip = next.efx - base.efx;
  const remainingFloat = base.lfx - next.efx;

  // Activities held by projected constraints can slip with the delivery untouched; each is classified against its own
  // late finish and the worst result wins, so a moved need or completion is never reported as no impact.
  let impact = classify(slip, remainingFloat, warningFloat);
  let constrainedCriticalMoved = false;
  for (const constraint of options.projectedConstraints ?? []) {
    const constrainedBase = baseline.timings.get(constraint.activityId);
    const constrainedNext = projected.timings.get(constraint.activityId);
    if (!constrainedBase || !constrainedNext) throw new ScheduleError(`Unknown activity "${constraint.activityId}"`);
    const constrainedSlip = constrainedNext.efx - constrainedBase.efx;
    if (constrainedSlip <= 0) continue;
    impact = worse(impact, classify(constrainedSlip, constrainedBase.lfx - constrainedNext.efx, warningFloat));
    if (constrainedNext.critical) constrainedCriticalMoved = true;
  }

  const delayedActivities: ActivitySlip[] = [];
  const newlyCriticalActivityIds: ActivityId[] = [];
  for (const id of projected.order) {
    const before = baseline.timings.get(id)!;
    const after = projected.timings.get(id)!;
    if (after.efx > before.efx) {
      delayedActivities.push({
        activityId: id,
        baselineFinish: finishDate(calendar, before.es, before.efx),
        projectedStart: calendar.dateOf(after.es),
        projectedFinish: finishDate(calendar, after.es, after.efx),
        slipWorkdays: after.efx - before.efx,
      });
    }
    if (after.critical && !before.critical) newlyCriticalActivityIds.push(id);
  }

  const projectSlip = projected.projectFinishDay - baseline.projectFinishDay;

  return {
    impact,
    activityId: delay.activityId,
    baselineFinish: finishDate(calendar, base.es, base.efx),
    projectedFinish: finishDate(calendar, next.es, next.efx),
    slipWorkdays: Math.max(0, slip),
    latestAllowableFinish: finishDate(calendar, base.ls, base.lfx),
    baselineFloatWorkdays: base.float,
    floatConsumedWorkdays: Math.max(0, Math.min(slip, base.float)),
    remainingFloatWorkdays: remainingFloat,
    delayedActivities,
    criticalPathAffected: (slip > 0 && (next.critical || projectSlip > 0)) || constrainedCriticalMoved,
    newlyCriticalActivityIds,
    projectFinish: {
      baseline: baseline.result.projectFinish,
      projected: projected.result.projectFinish,
      slipWorkdays: projectSlip,
    },
    projectedSchedule: projected.result,
  };
}

function classify(slip: number, remainingFloat: number, warningFloat: number): IncidentSeverity {
  if (slip <= 0) return "NONE";
  if (remainingFloat < 0) return "CRITICAL";
  if (remainingFloat <= warningFloat) return "WARNING";
  return "FLOAT_ABSORBED";
}

const SEVERITY_RANK: Record<IncidentSeverity, number> = { NONE: 0, FLOAT_ABSORBED: 1, WARNING: 2, CRITICAL: 3 };

function worse(a: IncidentSeverity, b: IncidentSeverity): IncidentSeverity {
  return SEVERITY_RANK[b] > SEVERITY_RANK[a] ? b : a;
}
