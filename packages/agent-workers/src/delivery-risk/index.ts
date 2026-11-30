import { asId, type ActivityId, type MaterialNeedId } from "@pactline/domain";
import type { SourceRef, SpecialistResult } from "@pactline/domain";
import { idempotencyKey as makeIdempotencyKey } from "@pactline/domain/server";
import { runMonteCarloSimulation, solve, type ActivityDistribution, type ScheduleNetwork } from "@pactline/schedule-engine";
import { z } from "zod";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => {
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.valueOf()) && d.toISOString().slice(0, 10) === s;
}, "Expected a valid UTC ISO date");
const activityOverride = z.object({ activity_id: z.string().min(1), duration_workdays: z.number().int().nonnegative() }).strict();
const activityConstraint = z.object({ activity_id: z.string().min(1), start_no_earlier_than: isoDate }).strict();
const dependencyOverride = z.object({
  predecessor_activity_id: z.string().min(1), successor_activity_id: z.string().min(1),
  action: z.enum(["ADD", "REMOVE"]), lag_workdays: z.number().int().min(0).max(365).optional(),
}).strict();
const recoveryOption = z.object({
  id: z.string().min(1), label: z.string().min(1), kind: z.enum(["EXPEDITE", "SUBSTITUTE", "RESEQUENCE"]),
  forecast_arrival_date: isoDate.optional(),
  activity_overrides: z.array(activityOverride).optional(),
  activity_constraints: z.array(activityConstraint).optional(),
  dependency_overrides: z.array(dependencyOverride).max(20).optional(),
}).strict();

export const DeliveryRiskInputSchema = z.object({
  po_line_id: z.string().min(1),
  schedule_rev: z.string().min(1),
  revised_forecast_date: isoDate.nullable().optional(),
  recovery_options: z.array(recoveryOption).max(20).optional(),
  seed: z.number().int().nonnegative().optional(),
  iterations: z.number().int().min(1).max(10_000).optional(),
  target_date: isoDate.optional(),
}).strict();
export type DeliveryRiskInput = z.infer<typeof DeliveryRiskInputSchema>;

const impactClass = z.enum(["NONE", "FLOAT_ABSORBED", "WARNING", "CRITICAL"]);
const probability = z.number().min(0).max(1);
export const DeliveryRiskResultSchema = z.object({
  po_line_id: z.string(), forecast_arrival_date: isoDate.nullable(),
  needs: z.array(z.object({
    material_need_id: z.string(), activity_id: z.string(), required_usable_date: isoDate,
    forecast_usable_date: isoDate, usable_date_p50: isoDate, usable_date_p80: isoDate,
    probability_meet_need: probability, impact_class: impactClass,
    float_workdays: z.number().int(), float_consumed_workdays: z.number().int().nonnegative(),
  }).strict()),
  activities: z.array(z.object({ activity_id: z.string(), criticality_index: probability }).strict()),
  project_finish_p50: isoDate.nullable(), project_finish_p80: isoDate.nullable(), target_date: isoDate.nullable(), p_on_time: probability.nullable(),
  affected_activities: z.array(z.object({ activity_id: z.string(), baseline_start: isoDate, projected_start: isoDate, criticality_index: probability }).strict()),
  recovery_scenarios: z.array(z.object({ id: z.string(), label: z.string(), p_on_time: probability,
    delta_p_on_time: z.number().min(-1).max(1), project_finish_p50: isoDate, project_finish_p80: isoDate }).strict()),
  simulation: z.object({ seed: z.number().int().nonnegative(), iterations: z.number().int().nonnegative(), elapsed_ms: z.number().nonnegative() }).strict(),
}).strict();
export type DeliveryRiskResult = z.infer<typeof DeliveryRiskResultSchema>;

export interface DeliveryRiskSnapshot {
  readonly network: ScheduleNetwork | null;
  readonly poLineVersion: number;
  readonly needs: readonly { id: MaterialNeedId; activityId: ActivityId; requiredUsableDate: string; readinessBufferDays: number }[];
  readonly evidence: readonly SourceRef[];
  readonly forecastArrivalDate: string | null;
  readonly scheduleIssue?: string;
  readonly activityDistributions?: readonly ActivityDistribution[];
  readonly projectTargetDate?: string;
}

const VERSION = "1.0.0";
const seededDefault = 0;
const defaultIterations = 5_000;

/** Read-only CPM and seeded Monte Carlo analysis. It never infers procurement uncertainty from a point forecast. */
export function assessDeliveryRisk(
  rawInput: DeliveryRiskInput,
  snapshot: DeliveryRiskSnapshot | null,
  now: () => Date = () => new Date(),
): SpecialistResult<DeliveryRiskResult> {
  const input = DeliveryRiskInputSchema.parse(rawInput);
  const started = performance.now();
  const generatedAt = now().toISOString();
  const evidence = snapshot?.evidence ? [...snapshot.evidence] : [];
  if (input.revised_forecast_date !== undefined && input.revised_forecast_date !== null) {
    evidence.push({ ref_id: "delivery-risk:request-input:revised-forecast-date", kind: "derived",
      uri: "urn:pactline:delivery-risk:request-input", title: "Caller-provided revised forecast date",
      retrieved_at: generatedAt, locator: { json_path: "$.revised_forecast_date" }, excerpt: "", trust_tier: "derived" });
  }
  const hashSnapshot = snapshot ? { ...snapshot, evidence: snapshot.evidence.map(({ retrieved_at: _readTime, ...ref }) => ref) } : null;
  const idempotencyKey = makeIdempotencyKey({ specialist: "delivery_risk", version: VERSION, input: { input, snapshot: hashSnapshot } });
  const runId = makeRunId(idempotencyKey, generatedAt);
  const pin = { schedule_rev: input.schedule_rev, ...(snapshot ? { po_line_ver: snapshot.poLineVersion } : {}) };

  const abstain = (reason: string): SpecialistResult<DeliveryRiskResult> => envelope({
    input, evidence, idempotencyKey, runId, generatedAt, pin, status: "ABSTAINED",
    result: emptyResult(input, input.revised_forecast_date === undefined ? snapshot?.forecastArrivalDate ?? null : input.revised_forecast_date, elapsed()),
    reason,
  });
  if (!snapshot) return abstain("No authoritative schedule and procurement snapshot was available.");
  if (input.revised_forecast_date === null) return abstain("The caller explicitly marked the arrival forecast unknown.");
  if (snapshot.scheduleIssue) return outOfDomain(snapshot.scheduleIssue);
  if (!snapshot.network || snapshot.needs.length === 0) return abstain("The snapshot has no usable schedule network or linked material needs.");

  const arrivalDate = input.revised_forecast_date ?? snapshot.forecastArrivalDate;
  if (!arrivalDate) return abstain("No current or revised arrival date is supported by the snapshot.");
  try {
    const network = snapshot.network;
    const unconstrainedBaseline = solve(network);
    const targetDate = input.target_date ?? snapshot.projectTargetDate ?? unconstrainedBaseline.result.projectFinish;
    const baseline = solve(network, { deadline: targetDate });
    const calendar = baseline.calendar;
    const baseConstraints = [...(network.constraints ?? [])];
    const usableByNeed = new Map<string, string>();
    for (const need of snapshot.needs) {
      if (!baseline.timings.has(need.activityId)) throw new Error(`Need ${need.id} references unknown activity ${need.activityId}`);
      if (!Number.isInteger(need.readinessBufferDays) || need.readinessBufferDays < 0) throw new Error(`Need ${need.id} has invalid readiness buffer`);
      const usable = calendar.dateOf(calendar.indexOnOrAfter(arrivalDate) + need.readinessBufferDays);
      usableByNeed.set(need.id, usable);
      baseConstraints.push({ type: "START_NO_EARLIER_THAN", activityId: need.activityId, date: usable });
    }
    const forecastNetwork = { ...network, constraints: baseConstraints };
    const projectedSchedule = solve(forecastNetwork);
    const iterations = input.iterations ?? defaultIterations;
    const seed = input.seed ?? seededDefault;
    const mcOptions = { seed, iterations, targetDate, activityDistributions: samplingDistributions(network, snapshot.activityDistributions) };
    const forecastStats = runMonteCarloSimulation(forecastNetwork, mcOptions);
    const needResults = snapshot.needs.map((need) => {
      const usableDate = usableByNeed.get(need.id)!;
      const before = baseline.timings.get(need.activityId)!;
      const projectedStart = Math.max(before.es, calendar.indexOnOrAfter(usableDate));
      const startSlip = projectedStart - before.es;
      const remainingFloat = before.ls - projectedStart;
      const impactClass: "NONE" | "FLOAT_ABSORBED" | "WARNING" | "CRITICAL" = startSlip === 0 ? "NONE" : remainingFloat < 0 ? "CRITICAL" : remainingFloat <= 2 ? "WARNING" : "FLOAT_ABSORBED";
      return {
        material_need_id: need.id, activity_id: need.activityId, required_usable_date: need.requiredUsableDate,
        forecast_usable_date: usableDate, usable_date_p50: usableDate, usable_date_p80: usableDate,
        // A point date carries no probability model: this is the supported binary date check.
        probability_meet_need: usableDate <= need.requiredUsableDate ? 1 : 0,
        impact_class: impactClass, float_workdays: before.float,
        float_consumed_workdays: Math.max(0, Math.min(startSlip, before.float)),
      };
    });
    const activities = [...baseline.result.activities.keys()].map((id) => ({ activity_id: id, criticality_index: forecastStats.criticalityIndex.get(id) ?? 0 }));
    const recoveryScenarios = (input.recovery_options ?? []).map((option) => {
      const scenarioArrival = option.forecast_arrival_date ?? arrivalDate;
      const constraints = [...(network.constraints ?? [])];
      for (const need of snapshot.needs) {
        constraints.push({ type: "START_NO_EARLIER_THAN", activityId: need.activityId,
          date: calendar.dateOf(calendar.indexOnOrAfter(scenarioArrival) + need.readinessBufferDays) });
      }
      for (const c of option.activity_constraints ?? []) constraints.push({ type: "START_NO_EARLIER_THAN", activityId: asId<ActivityId>(c.activity_id), date: c.start_no_earlier_than });
      const overrides = new Map((option.activity_overrides ?? []).map((o) => [asId<ActivityId>(o.activity_id), o.duration_workdays]));
      for (const activityId of overrides.keys()) if (!network.activities.some((activity) => activity.id === activityId)) throw new Error(`Recovery option ${option.id} references unknown activity ${activityId}`);
      let dependencies = [...network.dependencies];
      for (const edit of option.dependency_overrides ?? []) {
        const predecessorId = asId<ActivityId>(edit.predecessor_activity_id);
        const successorId = asId<ActivityId>(edit.successor_activity_id);
        if (!network.activities.some((activity) => activity.id === predecessorId) || !network.activities.some((activity) => activity.id === successorId)) {
          throw new Error(`Recovery option ${option.id} references an unknown dependency activity`);
        }
        const matches = dependencies.some((d) => d.predecessorId === predecessorId && d.successorId === successorId);
        if (edit.action === "REMOVE") {
          if (!matches) throw new Error(`Recovery option ${option.id} cannot remove a dependency that is not present`);
          dependencies = dependencies.filter((d) => d.predecessorId !== predecessorId || d.successorId !== successorId);
        } else {
          if (matches) throw new Error(`Recovery option ${option.id} cannot add a dependency that is already present`);
          dependencies.push({ predecessorId, successorId, lagWorkdays: edit.lag_workdays ?? 0 });
        }
      }
      const scenarioNetwork: ScheduleNetwork = {
        ...network,
        activities: network.activities.map((a) => ({ ...a, durationWorkdays: overrides.get(a.id) ?? a.durationWorkdays })),
        constraints, dependencies,
      };
      const stats = runMonteCarloSimulation(scenarioNetwork, {
        ...mcOptions,
        activityDistributions: samplingDistributions(scenarioNetwork, snapshot.activityDistributions, overrides),
      });
      return { id: option.id, label: option.label, p_on_time: stats.pMeetTargetDate,
        delta_p_on_time: stats.pMeetTargetDate - forecastStats.pMeetTargetDate,
        project_finish_p50: stats.projectFinishP50, project_finish_p80: stats.projectFinishP80 };
    });
    const elapsedMs = elapsed();
    const computed: DeliveryRiskResult = {
      po_line_id: input.po_line_id, forecast_arrival_date: arrivalDate, needs: needResults, activities,
      project_finish_p50: forecastStats.projectFinishP50, project_finish_p80: forecastStats.projectFinishP80,
      target_date: targetDate,
      affected_activities: projectedSchedule.order.flatMap((activityId) => {
        const original = baseline.timings.get(activityId)!;
        const projected = projectedSchedule.timings.get(activityId)!;
        return projected.es > original.es ? [{ activity_id: activityId, baseline_start: baseline.calendar.dateOf(original.es),
          projected_start: baseline.calendar.dateOf(projected.es), criticality_index: forecastStats.criticalityIndex.get(activityId) ?? 0 }] : [];
      }),
      p_on_time: forecastStats.pMeetTargetDate, recovery_scenarios: recoveryScenarios,
      simulation: { seed, iterations: forecastStats.iterations, elapsed_ms: elapsedMs },
    };
    const suppliedIds = new Set((snapshot.activityDistributions ?? []).map((d) => d.activityId));
    const durationCoverage = network.activities.length === 0 ? 0 : network.activities.filter((a) => suppliedIds.has(a.id)).length / network.activities.length;
    const findings = needResults.map((need) => ({
      finding_id: `delivery-risk:${need.material_need_id}:${need.impact_class.toLowerCase()}`,
      type: "risk" as const,
      severity: need.impact_class === "CRITICAL" ? "BLOCKER" as const : need.impact_class === "WARNING" ? "MAJOR" as const : need.impact_class === "FLOAT_ABSORBED" ? "MINOR" as const : "INFO" as const,
      code: `S1.NEED.${need.impact_class}`,
      message: `The forecast usable date is ${need.forecast_usable_date}. The need date is ${need.required_usable_date}. Schedule impact is ${need.impact_class}.`,
      subject: { type: "po_line" as const, id: `pl:po_line:${input.po_line_id.replace(/[^A-Za-z0-9._~-]/g, "-")}` },
      evidence: evidence.map((e) => e.ref_id), rule_id: "S1.CPM.NEED_DATE", deterministic: true,
    }));
    return envelope({ input, evidence, idempotencyKey, runId, generatedAt, pin, status: "OK", result: DeliveryRiskResultSchema.parse(computed), findings,
      assumptions: ["Activity durations without supplied distributions use PERT defaults with ±20% bounds rounded outward to whole workdays.", "The analysis treats the supplied arrival date as a point forecast. The per-need probability is 1 when the usable date meets the need date and 0 when it misses."],
      confidence: { method: "evidence_coverage", tier: durationCoverage === 1 ? "PROBABLE" : "POSSIBLE", score: 0.5 + 0.5 * durationCoverage,
        evidence_coverage: durationCoverage, reason: `${Math.round(durationCoverage * network.activities.length)} of ${network.activities.length} activity durations use supplied distributions. Other positive durations use the PERT defaults. The arrival date is modeled as a point forecast.` } });
  } catch (error) {
    return outOfDomain(error instanceof Error ? error.message : "Schedule computation failed.");
  }

  function outOfDomain(reason: string): SpecialistResult<DeliveryRiskResult> {
    const due = new Date(new Date(generatedAt).valueOf() + 86_400_000).toISOString();
    return envelope({ input, evidence, idempotencyKey, runId, generatedAt, pin, status: "ABSTAINED",
      result: emptyResult(input, null, elapsed()), reason,
      handoff: { reason_code: "OUT_OF_DOMAIN", question: "Can a project scheduler repair or confirm this schedule input?",
        options: [{ id: "review_schedule", label: "Review schedule", effect: "Correct the schedule issue and rerun delivery risk." }],
        required_role: "PROJECT_MANAGER", due_by: due, blocking: true, context_refs: evidence.map((e) => e.ref_id) } });
  }

  function elapsed(): number {
    return Math.max(0, performance.now() - started);
  }
}

function samplingDistributions(network: ScheduleNetwork, supplied?: readonly ActivityDistribution[], overrides = new Map<ActivityId, number>()): ActivityDistribution[] {
  const suppliedById = new Map((supplied ?? []).map((d) => [d.activityId, d]));
  return network.activities.map((activity) => {
    const override = overrides.get(activity.id);
    if (override !== undefined) return { activityId: activity.id, type: "DETERMINISTIC", optimistic: override, mostLikely: override, pessimistic: override };
    const known = suppliedById.get(activity.id);
    if (known) return known;
    const duration = activity.durationWorkdays;
    if (duration === 0) return { activityId: activity.id, type: "DETERMINISTIC", optimistic: 0, mostLikely: 0, pessimistic: 0 };
    // Docs specify PERT/triangular defaults when no schedule distribution exists; ±20% is the engine convention.
    return { activityId: activity.id, type: "PERT", optimistic: Math.max(1, Math.floor(duration * 0.8)), mostLikely: duration, pessimistic: Math.ceil(duration * 1.2) };
  });
}

function emptyResult(input: DeliveryRiskInput, arrival: string | null, elapsed: number): DeliveryRiskResult {
  return { po_line_id: input.po_line_id, forecast_arrival_date: arrival, needs: [], activities: [],
    project_finish_p50: null, project_finish_p80: null, target_date: input.target_date ?? null, p_on_time: null, affected_activities: [], recovery_scenarios: [],
    simulation: { seed: input.seed ?? seededDefault, iterations: 0, elapsed_ms: elapsed } };
}

function envelope(args: {
  input: DeliveryRiskInput; evidence: SourceRef[]; idempotencyKey: string; runId: string; generatedAt: string;
  pin: Record<string, string | number>; status: SpecialistResult["status"]; result: DeliveryRiskResult;
  reason?: string; handoff?: SpecialistResult["handoff"]; confidence?: SpecialistResult["confidence"];
  findings?: SpecialistResult["findings"]; assumptions?: string[];
}): SpecialistResult<DeliveryRiskResult> {
  const primary = args.evidence.some((e) => e.trust_tier === "primary");
  return { specialist: "delivery_risk", version: VERSION, run_id: args.runId, case_id: args.input.po_line_id,
    idempotency_key: args.idempotencyKey, status: args.status, result: args.result, findings: args.findings ?? [],
    confidence: args.confidence ?? { method: "evidence_coverage", tier: "INSUFFICIENT_EVIDENCE", score: 0,
      evidence_coverage: primary ? 1 : 0, reason: args.reason ?? "No analysis was produced." }, evidence: args.evidence,
    handoff: args.handoff ?? null, next_suggested: [], assumptions: args.assumptions ?? (args.reason ? [args.reason] : []), input_versions: args.pin,
    generated_at: args.generatedAt, model_usage: [], assertions: [] };
}

function makeRunId(key: string, timestamp: string): string {
  const time = BigInt(new Date(timestamp).valueOf());
  const random = BigInt(`0x${key.slice(-32)}`);
  const value = ((time & ((1n << 48n) - 1n)) << 80n) | (random & ((1n << 80n) - 1n));
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let rest = value;
  let body = "";
  for (let i = 0; i < 26; i++) { body = alphabet[Number(rest & 31n)] + body; rest >>= 5n; }
  return `run_${body}`;
}

export { loadDeliveryRiskSnapshot } from "./world-source.js";
