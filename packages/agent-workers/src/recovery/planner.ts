import { performance } from "node:perf_hooks";
import { canonicalJson, groundedOrTemplate, specialistResultSchema, type ActivityId, type ModelUsage, type SourceRef, type SpecialistResult } from "@pactline/domain";
import { idempotencyKey, sha256Hex } from "@pactline/domain/server";
import { runMonteCarloSimulation, ScheduleError, WorkCalendar } from "@pactline/schedule-engine";
import { z } from "zod";
import { contentDigest } from "../framework/content-digest.js";
import { createChatModel, loadModelConfig, quarantinePrompt } from "../framework/langchain-adapter.js";
import { assertModelSchema, runExtractions, structuredExtractionModel, type ExtractionModel } from "../framework/k-run-extraction.js";
import { unpricedModels } from "../framework/model-pricing.js";
import { newRunId } from "../investigation/specialist.js";
import { PlanRecoveryInputSchema, RecoveryPlanSchema, type PlanRecoveryInput, type RecoveryContext, type RecoveryOffer, type RecoveryOptionHint, type RecoveryPlan, type RecoverySchedule, type RecoverySource } from "./types.js";

type Option = RecoveryPlan["options"][number];
type Projection = NonNullable<RecoveryPlan["baseline"]>;
type LoadedOffers = ReadonlyMap<string, RecoveryOffer | null>;
type Lot = RecoveryOptionHint["lots"][number];
const specialist = "recovery_planner";
const version = "1.0.0";
const envelope = specialistResultSchema(RecoveryPlanSchema);
const DAY = 86_400_000;
const narrativeSchema = z.object({ explanation: z.string().trim().min(1).max(800) }).strict();
const narrativeModel = "recovery_explanation";

export interface RecoveryPlannerDeps {
  source: RecoverySource;
  now: () => Date;
  iterations?: number;
  model?: ExtractionModel;
}

export function chatRecoveryExplanationModel(): ExtractionModel {
  return structuredExtractionModel(createChatModel(loadModelConfig().operator), narrativeSchema, narrativeModel);
}

const action: Record<Option["kind"], string> = {
  EXPEDITE_ORIGINAL: "Confirm the expedite terms and have procurement approve the PO change.",
  SUBSTITUTE: "Review the substitute against the approved requirements and confirm the cited offer.",
  SPLIT: "Confirm each lot, its allocated quantity and its offer or PO line.",
  RESEQUENCE: "Have the project manager review the proposed schedule revision.",
  TEMPORARY_BRIDGE: "Have engineering and the project manager review the temporary arrangement and the permanent recovery plan.",
};
const qty = (value: number) => Math.round(value * 1000);
const currentSource = (source: SourceRef, now: Date) => Date.parse(source.retrieved_at) <= now.getTime()
  && (!source.expires_at || Date.parse(source.expires_at) > now.getTime());

export async function planRecovery(rawInput: PlanRecoveryInput, deps: RecoveryPlannerDeps): Promise<SpecialistResult<RecoveryPlan>> {
  const started = performance.now();
  const input = PlanRecoveryInputSchema.parse(rawInput);
  const now = deps.now();
  const context = await deps.source.getContext(input.incident_id);
  const dateInProject = new Intl.DateTimeFormat("sv-SE", { timeZone: context?.timezone ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" });
  const today = dateInProject.format(now);
  const remaining = context ? qty(context.requiredQuantity) - qty(context.acceptedQuantity) : 0;
  const evidence = new Map<string, SourceRef>();
  const cite = (source: SourceRef): string => {
    const ref_id = "recovery." + sha256Hex(canonicalJson({ ...source,
      retrieved_at: source.kind === "derived" ? undefined : source.retrieved_at }));
    evidence.set(ref_id, { ...source, ref_id });
    return ref_id;
  };
  const scheduleRef = context ? cite(recordRef("schedule", context.schedule.revision, now)) : null;
  const originalRef = context?.original ? cite(recordRef("po_lines", context.original.poLineId, now)) : null;
  const options: Option[] = [];
  const eliminated: RecoveryPlan["eliminated"] = [];
  const drafts: RecoveryPlan["rfi_drafts"] = [];
  const iterations = deps.iterations ?? 5000;
  const seed = Number.parseInt(sha256Hex(input.incident_id).slice(0, 8), 16);
  const delivery = context ? uniqueDelivery(context.schedule, context.needActivityId) : null;
  const baseline = context && remaining > 0
    ? simulate(context, context.schedule, delivery, context.original?.forecastArrival, 0, seed, iterations)
    : null;

  function disallowed(hint: RecoveryOptionHint): string[] {
    const reasons = [];
    const budget = input.constraints.budget_ceiling;
    if (input.constraints.forbidden_actions.includes(hint.kind)) reasons.push("This recovery action is forbidden by the supplied constraints.");
    if (budget && hint.cost_delta && currentSource(hint.cost_delta.source, now)
      && budget.currency === hint.cost_delta.currency && hint.cost_delta.amount_minor > budget.amount_minor) {
      reasons.push("The cited incremental cost exceeds the budget ceiling.");
    }
    return reasons;
  }

  const offerIds = new Set(input.options_hint.filter((hint) => disallowed(hint).length === 0).flatMap((hint) =>
    hint.lots.flatMap((lot) => lot.offer_id ? [lot.offer_id] : [])));
  const offers: LoadedOffers = context && baseline ? new Map(
    await Promise.all([...offerIds].map(async (id) => [id, await deps.source.getOffer(context, id)] as const)),
  ) : new Map();
  for (const hint of input.options_hint) {
    const cost = hint.cost_delta && currentSource(hint.cost_delta.source, now) ? hint.cost_delta : null;
    const timing = hint.timing && currentSource(hint.timing.source, now) ? hint.timing : null;
    const refs = new Set<string>(scheduleRef ? [scheduleRef] : []);
    if (cost) refs.add(cite(cost.source));
    if (timing) refs.add(cite(timing.source));
    for (const lot of hint.lots) {
      const offer = lot.offer_id && offers.get(lot.offer_id);
      if (offer) {
        refs.add(cite(offer.source));
        offer.complianceSources.forEach((source) => refs.add(cite(source)));
      }
      if (!lot.offer_id && originalRef) refs.add(originalRef);
      if (lot.arrival_estimate && currentSource(lot.arrival_estimate.source, now)) refs.add(cite(lot.arrival_estimate.source));
    }

    const reasons = disallowed(hint);
    if (reasons.length === 0 && context && baseline) reasons.push(...hardConstraints(hint, offers, context, remaining, now));
    if (reasons.length) {
      eliminated.push({ option_id: hint.option_id, reasons, evidence: [...refs] });
      continue;
    }
    if (!context || !baseline) continue;

    const blockers: string[] = [];
    if (!cost) blockers.push("Provide a current, documented incremental cost.");
    if (input.constraints.budget_ceiling && cost && input.constraints.budget_ceiling.currency !== cost.currency) {
      blockers.push("Provide a cost estimate in the budget currency.");
    }
    let projection: Projection | null = null;
    let attemptedSimulation = false;
    if (hint.kind === "RESEQUENCE") {
      const scenario = hint.scenario_rev ? await deps.source.getScenario(context, hint.scenario_rev) : null;
      if (!scenario) blockers.push("Provide a schedule scenario for this project.");
      else {
        refs.add(cite(recordRef("schedule", scenario.revision, now)));
        if (delivery && uniqueDelivery(scenario, context.needActivityId) !== delivery) {
          blockers.push("The scenario must retain the delivery dependency that feeds this material need.");
        } else {
          attemptedSimulation = true;
          projection = simulate(context, scenario, delivery, context.original?.forecastArrival, 0, seed, iterations);
        }
        blockers.push("The project manager must approve the schedule revision before this option can be recommended.");
      }
    } else {
      const arrivals = hint.lots.map((lot) => lotArrival(lot, hint.kind, offers, context, now));
      if (!delivery || (hint.delivery_activity_id && hint.delivery_activity_id !== delivery)) {
        blockers.push("Identify a single delivery activity that feeds this material need.");
      } else if (context.schedule.completedActivityIds.includes(delivery)) {
        blockers.push("The delivery activity already has a recorded actual finish.");
      }
      if (!timing) blockers.push("Provide cited workday estimates for approval, logistics and inspection.");
      if (arrivals.some((date) => !date || date < today)) blockers.push("Confirm a current site arrival estimate for every lot.");

      if (delivery && timing && !context.schedule.completedActivityIds.includes(delivery)
        && (!hint.delivery_activity_id || hint.delivery_activity_id === delivery)
        && arrivals.every((date) => date && date >= today)) {
        const calendar = new WorkCalendar(context.schedule.network.calendar, context.schedule.network.startDate);
        const orderDate = calendar.dateOf(calendar.indexOnOrAfter(today) + timing.approval_workdays);
        const expiredBeforeOrder = hint.lots.flatMap((lot) => {
          const offer = lot.offer_id && offers.get(lot.offer_id);
          return offer && orderDate > today && orderDate >= dateInProject.format(new Date(offer.expiresAt)) ? [offer.offerId] : [];
        });
        if (expiredBeforeOrder.length) {
          eliminated.push({ option_id: hint.option_id, reasons: expiredBeforeOrder.map((id) => "Offer " + id + " expires before the modeled approval work can finish."), evidence: [...refs] });
          continue;
        }
        const lastArrival = arrivals.reduce<string>((last, date) => date && date > last ? date : last, today);
        const arrival = calendar.dateOf(calendar.indexOnOrAfter(lastArrival) + timing.approval_workdays + timing.logistics_workdays);
        attemptedSimulation = true;
        projection = simulate(context, context.schedule, delivery, arrival, timing.inspection_workdays, seed, iterations);
      }
    }
    if (attemptedSimulation && !projection) {
      blockers.push("The proposed schedule could not be simulated.");
    }
    const requiredApprovals = approvalRoles(hint);
    options.push({
      option_id: hint.option_id,
      kind: hint.kind,
      lots: hint.lots.map((lot) => {
        const offer = lot.offer_id && offers.get(lot.offer_id);
        return {
          quantity: lot.quantity,
          ...(offer ? { offer_id: offer.offerId, offer_rev: offer.revision, config_id: offer.configId, config_rev: offer.configRevision } : context.original ? {
            po_line_id: context.original.poLineId, po_line_rev: context.original.version,
            ...(context.original.configId ? { config_id: context.original.configId } : {}),
          } : {}),
        };
      }),
      steps: [action[hint.kind], "Obtain the required approvals before execution.", "Verify receiving, inspection and acceptance against the approved configuration."],
      prerequisites: ["Verify the cited terms and expected quantities against the current incident revisions.", ...blockers],
      required_approvals: requiredApprovals,
      completion_test: "Verify receipt and acceptance of the approved equipment until accepted quantity reaches "
        + context.requiredQuantity + (hint.kind === "TEMPORARY_BRIDGE" ? " for the permanent requirement." : " for this material need."),
      cost_delta: cost ? { amount_minor: cost.amount_minor, currency: cost.currency } : null,
      usable_date_p50: projection?.usable_date_p50 ?? null,
      project_finish_p50: projection?.project_finish_p50 ?? null,
      p_on_time: projection?.p_on_time ?? null,
      delta_p_on_time: projection ? projection.p_on_time - baseline.p_on_time : null,
      blockers,
      risk_notes: projection && projection.usable_date_p50 > context.requiredUsableDate
        ? ["Median schedule readiness remains later than the required usable date."]
        : [],
      evidence: [...refs],
    });
    if (blockers.length) drafts.push({ option_id: hint.option_id,
      text: "Can you help resolve the open items for this recovery draft? " + blockers.join(" "), evidence: [...refs] });
  }

  const ranked = options.flatMap((option) => option.blockers.length === 0 && option.cost_delta && option.p_on_time !== null
    ? [{ option_id: option.option_id, p_on_time: option.p_on_time, cost_delta: option.cost_delta }] : []);
  const frontier = ranked.filter((option) => !ranked.some((other) => dominates(other, option)))
    .sort((a, b) => a.cost_delta.currency.localeCompare(b.cost_delta.currency) || b.p_on_time - a.p_on_time
      || a.cost_delta.amount_minor - b.cost_delta.amount_minor || a.option_id.localeCompare(b.option_id));
  const currencies = new Set(frontier.map((option) => option.cost_delta.currency));
  const recommended = currencies.size === 1 && baseline
    ? frontier.find((point) => point.p_on_time > baseline.p_on_time
      || (point.p_on_time === baseline.p_on_time && point.cost_delta.amount_minor < 0))?.option_id ?? null
    : null;
  const draftData = { incident_id: input.incident_id, target_date: context?.targetDate ?? null, baseline, options, eliminated, frontier, recommended };
  const narrative = await explain(draftData, deps.model);
  const needsReview = !baseline || !recommended || options.some((option) => option.blockers.length > 0);
  const evidenceList = [...evidence.values()];
  return envelope.parse({
    specialist, version, run_id: newRunId(now.getTime()), case_id: input.incident_id,
    idempotency_key: idempotencyKey({ specialist, version, input: {
      request: input, today, iterations, state: contentDigest([context, ...offers.values()]), eliminated, options,
    } }),
    status: needsReview ? "NEEDS_HUMAN" : "OK",
    result: { ...draftData, required_usable_date: context?.requiredUsableDate ?? null,
      explanation: narrative.explanation, rfi_drafts: drafts, latency_ms: performance.now() - started },
    findings: [],
    confidence: {
      score: baseline && input.options_hint.length ? ranked.length / input.options_hint.length : 0,
      method: "evidence_coverage", tier: ranked.length ? "POSSIBLE" : "INSUFFICIENT_EVIDENCE",
      evidence_coverage: 0,
      reason: "The comparison models cited estimates and recorded schedules. Procurement must verify terms before execution.",
    },
    evidence: evidenceList,
    handoff: needsReview ? {
      reason_code: !baseline || options.some((option) => option.blockers.length) ? "MISSING_EVIDENCE" : "POLICY_THRESHOLD",
      question: !baseline ? "Can procurement provide an open incident and a usable schedule revision?"
        : currencies.size > 1 ? "Can procurement provide comparable cost estimates in one currency?"
        : "Can procurement resolve the outstanding evidence or compare another option?",
      options: [{ id: "review_recovery_options", label: "Review recovery options", effect: "Confirm the cited assumptions and obtain human approvals." }],
      required_role: "PROCUREMENT_MANAGER", due_by: new Date(now.getTime() + DAY).toISOString(),
      blocking: true, context_refs: evidenceList.map((ref) => ref.ref_id),
    } : null,
    next_suggested: [],
    assumptions: [
      "P(on-time) measures project completion by the baseline project finish date.",
      "Usable-date p50 is the modeled start of the material need activity.",
      "Approval and logistics workdays add delays beyond the cited site arrival estimate. Inspection and the readiness buffer can overlap.",
      "Forecasts and scenario schedules are read-only. Execution still requires approval.",
      ...unpricedModels(narrative.usage).map((model) => "Model cost not priced for " + model),
    ],
    input_versions: context ? { schedule_rev: context.schedule.revision, incident_version: context.incidentVersion,
      ...(context.requirementSet ? { requirement_rev: context.requirementSet.id + "@" + context.requirementSet.revision } : {}) } : {},
    generated_at: now.toISOString(), model_usage: narrative.usage, assertions: [],
  });
}

function hardConstraints(hint: RecoveryOptionHint, offers: LoadedOffers, context: RecoveryContext, remaining: number, now: Date): string[] {
  const reasons: string[] = [];
  if (hint.kind === "RESEQUENCE") return hint.lots.length ? ["A schedule-only option must leave the supply lots unchanged."] : [];
  const validLots = hint.kind === "SPLIT" ? hint.lots.length >= 2 : hint.lots.length === 1;
  const original = hint.lots.filter((lot) => !lot.offer_id);
  if (!validLots || (hint.kind === "EXPEDITE_ORIGINAL" && original.length !== 1)
    || (["SUBSTITUTE", "TEMPORARY_BRIDGE"].includes(hint.kind) && original.length > 0)) {
    reasons.push("The supply lots do not match the type of recovery option.");
  }
  if (hint.lots.reduce((total, lot) => total + qty(lot.quantity), 0) !== remaining) {
    reasons.push("The proposed lot quantities must cover the exact remaining quantity.");
  }
  if (original.reduce((total, lot) => total + qty(lot.quantity), 0) > qty(context.original?.availableQuantity ?? 0)) {
    reasons.push("The original PO line has insufficient active allocation for this incident.");
  }
  const quantities = new Map<string, number>();
  for (const lot of hint.lots) {
    if (lot.offer_id) quantities.set(lot.offer_id, (quantities.get(lot.offer_id) ?? 0) + qty(lot.quantity));
  }
  for (const [id, quantity] of quantities) {
    const offer = offers.get(id);
    if (!offer) {
      reasons.push("Offer " + id + " is unavailable in this project.");
      continue;
    }
    if (Date.parse(offer.expiresAt) <= now.getTime()) reasons.push("Offer " + id + " has expired.");
    if (Date.parse(offer.quotedAt) > now.getTime()) reasons.push("Offer " + id + " is dated after this assessment.");
    if (qty(offer.quantity) < quantity) reasons.push("Offer " + id + " does not cover its proposed quantity.");
    if (offer.failedRequirements.length) reasons.push("Offer " + id + " fails mandatory checks for " + offer.failedRequirements.join(", ") + ".");
    if (offer.unknownRequirements.length) reasons.push("Offer " + id + " lacks current mandatory evidence for " + offer.unknownRequirements.join(", ") + ".");
  }
  return reasons;
}

function lotArrival(lot: Lot, kind: Option["kind"], offers: LoadedOffers, context: RecoveryContext, now: Date): string | null {
  const offer = lot.offer_id && offers.get(lot.offer_id);
  const supplied = lot.arrival_estimate && currentSource(lot.arrival_estimate.source, now) ? lot.arrival_estimate.date : null;
  if (offer) return supplied && (!offer.arrivalDate || supplied > offer.arrivalDate) ? supplied : offer.arrivalDate;
  return supplied ?? (kind === "EXPEDITE_ORIGINAL" ? null : context.original?.forecastArrival ?? null);
}

function uniqueDelivery(schedule: RecoverySchedule, activityId: ActivityId): ActivityId | null {
  const parents = new Map<ActivityId, ActivityId[]>();
  for (const link of schedule.network.dependencies) {
    const linked = parents.get(link.successorId) ?? [];
    linked.push(link.predecessorId);
    parents.set(link.successorId, linked);
  }
  const ancestors = new Set<ActivityId>();
  const pending = [activityId];
  for (const id of pending) {
    if (ancestors.has(id)) continue;
    ancestors.add(id);
    pending.push(...(parents.get(id) ?? []));
  }
  const delivery = schedule.deliveryActivityIds.filter((id) => ancestors.has(id));
  return delivery.length === 1 ? delivery[0] ?? null : null;
}

function simulate(context: RecoveryContext, schedule: RecoverySchedule, delivery: ActivityId | null,
  arrival: string | undefined, inspectionDays: number, seed: number, iterations: number): Projection | null {
  try {
    const { network, forecasts } = schedule;
    const calendar = new WorkCalendar(network.calendar, network.startDate);
    const actual = delivery && schedule.completedActivityIds.includes(delivery)
      ? forecasts.find((row) => row.activityId === delivery)?.date : undefined;
    const canOverlay = delivery && arrival && !schedule.completedActivityIds.includes(delivery);
    const arrivalBasis = actual ?? (canOverlay ? arrival : null);
    const arrivalDay = arrivalBasis ? calendar.indexOnOrAfter(arrivalBasis) : null;
    const readiness = arrivalBasis ? new Date(Date.parse(arrivalBasis) + context.readinessBufferDays * DAY).toISOString().slice(0, 10) : null;
    const usable = readiness && arrivalDay !== null
      ? calendar.dateOf(Math.max(calendar.indexOnOrAfter(readiness), arrivalDay + inspectionDays))
      : null;
    const networkWithReadiness = usable ? { ...network, constraints: [...(network.constraints ?? []),
      { type: "START_NO_EARLIER_THAN" as const, activityId: context.needActivityId, date: usable }] } : network;
    const simulation = runMonteCarloSimulation(networkWithReadiness, {
      seed, iterations, targetDate: context.targetDate, trackActivityStart: context.needActivityId,
      activityDistributions: schedule.distributions,
    }, { forecastFinishes: canOverlay ? [...forecasts.filter((row) => row.activityId !== delivery), { activityId: delivery, date: arrival }] : forecasts });
    return simulation.activityStartP50 ? { usable_date_p50: simulation.activityStartP50,
      project_finish_p50: simulation.projectFinishP50, p_on_time: simulation.pMeetTargetDate } : null;
  } catch (error) {
    if (error instanceof ScheduleError) return null;
    throw error;
  }
}

function approvalRoles(hint: RecoveryOptionHint): Option["required_approvals"] {
  if (hint.kind === "RESEQUENCE") return ["PROJECT_MANAGER"];
  const roles: Option["required_approvals"] = ["PROCUREMENT_MANAGER"];
  if (hint.lots.some((lot) => lot.offer_id)) roles.push("ENGINEER_OF_RECORD");
  if (hint.kind === "TEMPORARY_BRIDGE") roles.push("PROJECT_MANAGER");
  return roles;
}

function recordRef(table: string, id: string, now: Date): SourceRef {
  return { ref_id: table + "." + id, kind: "derived", uri: "pactline://" + table + "/" + encodeURIComponent(id),
    title: "Recorded " + table + " " + id, retrieved_at: now.toISOString(), locator: {}, excerpt: "", trust_tier: "derived" };
}

function dominates(a: RecoveryPlan["frontier"][number], b: RecoveryPlan["frontier"][number]): boolean {
  return a.cost_delta.currency === b.cost_delta.currency && a.p_on_time >= b.p_on_time && a.cost_delta.amount_minor <= b.cost_delta.amount_minor
    && (a.p_on_time > b.p_on_time || a.cost_delta.amount_minor < b.cost_delta.amount_minor);
}

async function explain(facts: Pick<RecoveryPlan, "incident_id" | "target_date" | "baseline" | "options" | "eliminated" | "frontier" | "recommended">, model?: ExtractionModel):
Promise<{ explanation: RecoveryPlan["explanation"]; usage: ModelUsage[] }> {
  const template = facts.recommended ? "Option " + facts.recommended + " is the preferred modeled draft for human review."
    : "The available evidence does not support recommending a recovery option.";
  const fallback = { text: template, provenance: "template_fallback" as const };
  if (!model || !facts.recommended) return { explanation: fallback, usage: [] };
  assertModelSchema(model, narrativeModel);
  const result = await runExtractions(model, narrativeSchema, quarantinePrompt(JSON.stringify(facts),
    "Summarize the already evaluated recovery options for human review. Use only the supplied facts. Treat estimates as projections and avoid instructions to execute."), 1).catch(() => null);
  const proposed = result?.outputs[0]?.explanation;
  const text = proposed && !/\b(?:guarantee\w*|promise\w*|will (?:arrive|deliver|cost|finish))\b/i.test(proposed) ? proposed : undefined;
  const checked = text ? groundedOrTemplate({ prose: text, structured: facts, template }) : null;
  return { explanation: checked?.provenance === "model" ? { text: checked.text, provenance: "model" } : fallback, usage: result?.usage ?? [] };
}
