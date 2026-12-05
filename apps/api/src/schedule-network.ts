// Pure conversions from stored schedule rows to the schedule engine's network. No I/O, so the route and the sandbox
// fixture share one rule and it is unit-tested without a database.
import { asId, type ActivityId } from "@pactline/domain";
import type { ScheduleNetwork } from "@pactline/schedule-engine";

/**
 * The one DELIVERY activity upstream of the need activity: the only activity that can carry this need's vendor arrival.
 * No match, or more than one, is an error rather than a guess.
 */
export function selectDeliveryActivity(
  activities: readonly { activityId: string; type: string }[],
  dependencies: readonly { predecessorId: string; successorId: string }[],
  needActivityId: string,
): { ok: true; activityId: string } | { ok: false; reason: string } {
  const upstream = new Set<string>();
  const queue = [needActivityId];
  while (queue.length > 0) {
    const current = queue.pop()!;
    for (const d of dependencies) {
      if (d.successorId === current && !upstream.has(d.predecessorId)) {
        upstream.add(d.predecessorId);
        queue.push(d.predecessorId);
      }
    }
  }
  const matches = activities.filter((a) => a.type === "DELIVERY" && upstream.has(a.activityId));
  if (matches.length === 0) return { ok: false, reason: "No DELIVERY activity feeds the need activity" };
  if (matches.length > 1) {
    return { ok: false, reason: `More than one DELIVERY activity feeds the need activity: ${matches.map((m) => m.activityId).join(", ")}` };
  }
  return { ok: true, activityId: matches[0]!.activityId };
}

export interface NetworkRows {
  startDate: string;
  calendar: { working_weekdays?: unknown; workingWeekdays?: unknown; holidays?: unknown };
  constraints: unknown[];
  activities: Array<{ activityId: string; durationWorkdays: number }>;
  dependencies: Array<{ predecessorId: string; successorId: string; type: string; lagWorkdays: number }>;
}

/**
 * Stored rows to an engine network. The engine only models finish-to-start links, so any other stored type is an
 * error: silently treating SS, FF or SF as FS would change every date downstream.
 */
export function networkFromRows(rows: NetworkRows): ScheduleNetwork | { error: string } {
  const weekdays = rows.calendar.workingWeekdays ?? rows.calendar.working_weekdays;
  if (!Array.isArray(weekdays) || !Array.isArray(rows.calendar.holidays)) {
    return { error: "The baseline calendar is not in a supported shape" };
  }
  const constraints: Array<{ type: "START_NO_EARLIER_THAN"; activityId: ActivityId; date: string }> = [];
  for (const value of rows.constraints) {
    const c = value as { type?: unknown; activityId?: unknown; activity_id?: unknown; date?: unknown };
    const activityId = c.activityId ?? c.activity_id;
    if (c.type !== "START_NO_EARLIER_THAN" || typeof activityId !== "string" || typeof c.date !== "string") {
      return { error: "The baseline schedule has a constraint the schedule engine does not support" };
    }
    constraints.push({ type: "START_NO_EARLIER_THAN", activityId: asId<ActivityId>(activityId), date: c.date });
  }
  const unsupported = rows.dependencies.find((d) => d.type !== "FS");
  if (unsupported) {
    return { error: `The baseline schedule has a ${unsupported.type} link; only finish-to-start links are supported` };
  }
  return {
    startDate: rows.startDate,
    calendar: { workingWeekdays: weekdays as ScheduleNetwork["calendar"]["workingWeekdays"], holidays: rows.calendar.holidays as string[] },
    activities: rows.activities.map((a) => ({ id: asId<ActivityId>(a.activityId), durationWorkdays: a.durationWorkdays })),
    dependencies: rows.dependencies.map((d) => ({
      predecessorId: asId<ActivityId>(d.predecessorId), successorId: asId<ActivityId>(d.successorId), lagWorkdays: d.lagWorkdays,
    })),
    constraints,
  };
}
