import { asId, type ActivityId, type SourceRef } from "@pactline/domain";
import { expect, it } from "vitest";
import { planRecovery } from "./planner.js";
import type { PlanRecoveryInput, RecordedRecoveryEstimate, RecoveryContext, RecoveryOffer, RecoverySource } from "./types.js";

const delivery = asId<ActivityId>("act-delivery");
const receipt = asId<ActivityId>("act-inspect");
const need = asId<ActivityId>("act-install");
const now = () => new Date("2026-12-01T09:00:00Z");
const evidence: SourceRef = {
  ref_id: "sandbox.recovery", kind: "quote", uri: "sandbox://quotes/recovery", title: "Synthetic recovery estimates",
  content_hash: "sha256:" + "1".repeat(64), retrieved_at: "2026-11-30T10:00:00Z", locator: {},
  excerpt: "Synthetic recovery estimates for planner testing.", trust_tier: "synthetic",
};
const context: RecoveryContext = {
  incidentVersion: 5, projectId: "proj-demo", packageId: "pkg-demo", timezone: "UTC", requirementSet: { id: "reqset-demo", revision: 2 },
  targetDate: "2026-12-11", requiredUsableDate: "2026-12-09", readinessBufferDays: 2, needActivityId: need,
  requiredQuantity: 2, acceptedQuantity: 0,
  original: { poLineId: "pol-demo", configId: "cfg-original", version: 2, forecastArrival: "2026-12-11", availableQuantity: 2 },
  schedule: {
    revision: "sched-current", forecasts: [{ activityId: delivery, date: "2026-12-11" }], distributions: [],
    deliveryActivityIds: [delivery], actualFinishes: [], supplyActivityIds: [],
    network: {
      startDate: "2026-12-01", calendar: { workingWeekdays: ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"], holidays: [] },
      activities: [{ id: delivery, durationWorkdays: 1 }, { id: receipt, durationWorkdays: 1 }, { id: need, durationWorkdays: 2 }],
      dependencies: [{ predecessorId: delivery, successorId: receipt }, { predecessorId: receipt, successorId: need }],
    },
  },
};
const timing = { approval_workdays: 1, logistics_workdays: 1, inspection_workdays: 1, source: evidence };
type Hint = NonNullable<PlanRecoveryInput["options_hint"]>[number];

function offer(id: string, override: Partial<RecoveryOffer> = {}): RecoveryOffer {
  return {
    offerId: id, configId: "cfg-" + id, configRevision: 3, revision: 2, quantity: 2, arrivalDate: "2026-12-03",
    quotedAt: "2026-11-30T10:00:00Z", expiresAt: "2026-12-09T10:00:00Z",
    failedRequirements: [], unknownRequirements: [], source: evidence, complianceSources: [evidence], ...override,
  };
}

function substitute(id: string, amount_minor = 10000, currency = "USD"): Hint {
  return {
    option_id: "opt-" + id, kind: "SUBSTITUTE", lots: [{ quantity: 2, offer_id: id }], timing,
    cost_delta: { amount_minor, currency, source: evidence },
  };
}

function source(entries: RecoveryOffer[], state = context, estimates: ReadonlyMap<string, RecordedRecoveryEstimate> = new Map()): RecoverySource {
  return {
    getContext: async () => state,
    getOffer: async (_state, id) => entries.find((entry) => entry.offerId === id) ?? null,
    getScenario: async (_state, rev) => ({ ...state.schedule, revision: rev }),
    getEstimate: async (id) => estimates.get(id) ?? null,
  };
}

const request = (options_hint: Hint[]) => ({ incident_id: "INC-DEMO", options_hint });

function documented(hints: Hint[]) {
  const estimates = new Map<string, RecordedRecoveryEstimate>();
  const options = hints.map((hint) => {
    const citation = { ...evidence, ref_id: evidence.ref_id + "." + hint.option_id };
    const lots = hint.lots ?? [];
    const { cost_delta: cost, timing: workdays } = hint;
    const record: RecordedRecoveryEstimate = {
      incident_id: "INC-DEMO", option_id: hint.option_id, kind: hint.kind, scenario_rev: hint.scenario_rev,
      lots: lots.map(({ quantity, offer_id, arrival_estimate }) => ({ quantity, offer_id, arrival_date: arrival_estimate?.date })),
      cost_delta: cost ? { amount_minor: cost.amount_minor, currency: cost.currency } : undefined,
      timing: workdays ? {
        approval_workdays: workdays.approval_workdays, logistics_workdays: workdays.logistics_workdays,
        inspection_workdays: workdays.inspection_workdays,
      } : undefined,
      source: citation,
    };
    estimates.set(citation.ref_id, record);
    return {
      ...hint,
      cost_delta: record.cost_delta && { ...record.cost_delta, source: citation },
      timing: record.timing && { ...record.timing, source: citation },
      lots: lots.map((lot) => lot.arrival_estimate ? { ...lot, arrival_estimate: { ...lot.arrival_estimate, source: citation } } : lot),
    };
  });
  return { input: request(options), estimates };
}

it("filters compliance, expiry and budget before ranking cited counterfactuals", async () => {
  const { input, estimates } = documented([
    substitute("fast"), substitute("dominated", 12000), substitute("failed"), substitute("unknown"),
    substitute("expired"), substitute("late-approval"), substitute("over-budget", 25000),
  ]);
  const entries = [
    offer("fast"), offer("dominated"), offer("failed", { failedRequirements: ["HEAD_AT_DUTY"] }),
    offer("unknown", { unknownRequirements: ["MOTOR_POWER"] }),
    offer("expired", { expiresAt: now().toISOString() }),
    offer("late-approval", { expiresAt: "2026-12-01T12:00:00Z" }),
  ];
  const deps = { source: source(entries, context, estimates), now, iterations: 150 };
  const budgeted = { ...input, constraints: { budget_ceiling: { amount_minor: 20000, currency: "USD" } } };
  const result = await planRecovery(budgeted, deps);
  expect(result.result.baseline).toMatchObject({ p_on_time: 0, usable_date_p50: "2026-12-15" });
  expect(result.result.eliminated).toEqual(expect.arrayContaining([
    expect.objectContaining({ option_id: "opt-failed", reasons: [expect.stringContaining("HEAD_AT_DUTY")] }),
    expect.objectContaining({ option_id: "opt-unknown", reasons: [expect.stringContaining("MOTOR_POWER")] }),
    expect.objectContaining({ option_id: "opt-expired", reasons: [expect.stringContaining("expired")] }),
    expect.objectContaining({ option_id: "opt-late-approval", reasons: [expect.stringContaining("approval")] }),
    expect.objectContaining({ option_id: "opt-over-budget", reasons: [expect.stringContaining("budget")] }),
  ]));
  expect(result.result.frontier.map((point) => point.option_id)).toEqual(["opt-fast"]);
  expect(result.result.recommended).toBe("opt-fast");
  expect(result.result.options[0]).toMatchObject({
    p_on_time: 1, delta_p_on_time: 1, usable_date_p50: "2026-12-09", project_finish_p50: "2026-12-10",
    required_approvals: ["PROCUREMENT_MANAGER", "ENGINEER_OF_RECORD"],
    completion_test: expect.stringContaining("receipt and acceptance"),
    lots: [expect.objectContaining({ offer_rev: 2, config_rev: 3 })],
  });
  expect((await planRecovery(budgeted, { ...deps, now: () => new Date("2026-12-01T09:00:01Z") })).idempotency_key).toBe(result.idempotency_key);
  expect(context.schedule.forecasts).toEqual([{ activityId: delivery, date: "2026-12-11" }]);
});

it("waits for the last split lot and keeps unevidenced or unapproved options out of the frontier", async () => {
  const { input, estimates } = documented([
    { option_id: "split", kind: "SPLIT", lots: [{ quantity: 1, offer_id: "early" }, { quantity: 1, offer_id: "late" }],
      timing: { ...timing, approval_workdays: 0, logistics_workdays: 0 }, cost_delta: { amount_minor: 8000, currency: "USD", source: evidence } },
    { ...substitute("unpriced"), cost_delta: undefined },
    { option_id: "review", kind: "RESEQUENCE", scenario_rev: "sched-proposal" },
  ]);
  const entries = [offer("early"), offer("late", { arrivalDate: "2026-12-08" }), offer("unpriced")];
  const result = await planRecovery(input, { source: source(entries, context, estimates), now, iterations: 100 });
  expect(result.result.options[0]).toMatchObject({ option_id: "split", usable_date_p50: "2026-12-10", p_on_time: 1 });
  expect(result.result.frontier.map((item) => item.option_id)).toEqual(["split"]);
  expect(result.result.options[2]).toMatchObject({ kind: "RESEQUENCE", required_approvals: ["PROJECT_MANAGER"], blockers: expect.arrayContaining([expect.stringContaining("approve")]) });
  expect(result.result.rfi_drafts.map((draft) => draft.option_id)).toEqual(["opt-unpriced", "review"]);
  expect(result.status).toBe("NEEDS_HUMAN");
});

it("reports seeded probabilities, separates currencies, and falls back from an unsupported model claim", async () => {
  const state: RecoveryContext = { ...context, schedule: { ...context.schedule, distributions: [
    { activityId: need, type: "TRIANGULAR", optimistic: 1, mostLikely: 2, pessimistic: 6 },
  ] } };
  const entries = [offer("one"), offer("two")];
  const { input: multiCurrency, estimates } = documented([substitute("one"), substitute("two", 100, "EUR")]);
  const deps = { source: source(entries, state, estimates), now, iterations: 300 };
  const usage = { model: "sandbox-model", tokens_in: 100, tokens_out: 10, usd: 0.001, ms: 10 };
  const input = request([multiCurrency.options_hint[0]!]);
  const result = await planRecovery(input, { ...deps, model: { invoke: async () => ({ output: { explanation: "The option costs USD 987654." }, usage }) } });
  const p = result.result.options[0]?.p_on_time ?? 0;
  expect(p).toBeGreaterThan(0);
  expect(p).toBeLessThan(1);
  expect((await planRecovery(input, deps)).result.options[0]?.p_on_time).toBe(p);
  expect(result.result.explanation.provenance).toBe("template_fallback");
  expect(result.model_usage).toEqual([usage]);
  const currencies = await planRecovery(multiCurrency, deps);
  expect(currencies.result.frontier.map((point) => point.cost_delta.currency)).toEqual(["EUR", "USD"]);
  expect(currencies.result.recommended).toBeNull();
});

it("applies readiness to the delivery forecast without an original PO line", async () => {
  const state = { ...context, original: null, readinessBufferDays: 5 };
  const result = await planRecovery(request([]), { source: source([], state), now, iterations: 10 });
  expect(result.result.baseline?.usable_date_p50).toBe("2026-12-16");
});

it.each([false, true])("keeps recorded finishes fixed with longer planned durations (legacy snapshot %s)", async (legacy) => {
  const actual = { activityId: delivery, date: "2026-12-03" };
  const state = { ...context, schedule: {
    ...context.schedule, forecasts: legacy ? [actual] : [], actualFinishes: legacy ? undefined : [actual],
    completedActivityIds: legacy ? [delivery] : undefined,
    network: { ...context.schedule.network, activities: context.schedule.network.activities.map((activity) =>
      activity.id === delivery ? { ...activity, durationWorkdays: 10 } : activity) },
  } };
  const result = await planRecovery(request([]), { source: source([], state), now, iterations: 10 });
  expect(result.result.baseline).toEqual({ usable_date_p50: "2026-12-07", project_finish_p50: "2026-12-08", p_on_time: 1 });
});

it("bypasses the original fabrication and factory test only for a full replacement", async () => {
  const design = asId<ActivityId>("act-design");
  const fabrication = asId<ActivityId>("act-fabrication");
  const factoryTest = asId<ActivityId>("act-factory-test");
  const network = context.schedule.network;
  const state: RecoveryContext = { ...context, schedule: { ...context.schedule, supplyActivityIds: [fabrication, factoryTest],
    network: { ...network,
      activities: [...network.activities, { id: design, durationWorkdays: 4 }, { id: fabrication, durationWorkdays: 20 },
        { id: factoryTest, durationWorkdays: 2 }],
      dependencies: [...network.dependencies, { predecessorId: design, successorId: fabrication },
        { predecessorId: fabrication, successorId: factoryTest }, { predecessorId: factoryTest, successorId: delivery }],
    },
  } };
  const { input, estimates } = documented([
    substitute("stocked"),
    { ...substitute("partial"), kind: "SPLIT", lots: [{ quantity: 1 }, { quantity: 1, offer_id: "partial" }] },
  ]);
  const result = await planRecovery(input, { source: source([offer("stocked"), offer("partial")], state, estimates), now, iterations: 10 });
  expect(result.result.baseline?.p_on_time).toBe(0);
  expect(result.result.options.map(({ p_on_time }) => p_on_time)).toEqual([1, 0]);
  expect(result.result.recommended).toBe("opt-stocked");
  expect(state.schedule.network.dependencies).toHaveLength(network.dependencies.length + 3);
});

it("excludes unresolved references and estimates whose recorded values differ", async () => {
  const { input, estimates } = documented([
    substitute("unknown-ref"), substitute("unverified-workdays"),
    { ...substitute("changed-arrival"), lots: [{ quantity: 2, offer_id: "changed-arrival",
      arrival_estimate: { date: "2026-12-06", source: evidence } }] },
  ]);
  const [cost, workdays, arrival] = input.options_hint;
  const arrivalLot = arrival!.lots![0]!;
  const options = [
    { ...cost!, cost_delta: { ...cost!.cost_delta!, source: { ...evidence, ref_id: "not-recorded" } } },
    { ...workdays!, timing: { ...workdays!.timing!, approval_workdays: 0 } },
    { ...arrival!, lots: [{ ...arrivalLot, arrival_estimate: { ...arrivalLot.arrival_estimate!, date: "2026-12-02" } }] },
  ];
  const entries = [offer("unknown-ref"), offer("unverified-workdays"), offer("changed-arrival")];
  const result = await planRecovery(request(options), { source: source(entries, context, estimates), now, iterations: 10 });
  expect(result.result.options).toMatchObject([
    { cost_delta: null, blockers: [expect.stringContaining("incremental cost")] },
    { p_on_time: null, blockers: [expect.stringContaining("workday estimates")] },
    { blockers: [expect.stringContaining("arrival estimates")] },
  ]);
  expect(result.result.frontier).toEqual([]);
  expect(result.result.recommended).toBeNull();
});

it("adds the cited approval and logistics workdays to the projected usable date", async () => {
  const quick = { ...timing, approval_workdays: 0, logistics_workdays: 0, inspection_workdays: 0 };
  const { input, estimates } = documented([
    { ...substitute("now"), timing: quick },
    { ...substitute("gated"), timing: { ...quick, approval_workdays: 3, logistics_workdays: 2 } },
  ]);
  const entries = [offer("now"), offer("gated")];
  const result = await planRecovery(input, { source: source(entries, context, estimates), now, iterations: 10 });
  // Offer arrival Thu 12-03 + 2-day readiness buffer -> Mon 12-07; five more workdays -> Thu 12-10 arrival, ready Mon 12-14.
  expect(result.result.options.map(({ option_id, usable_date_p50 }) => [option_id, usable_date_p50])).toEqual([
    ["opt-now", "2026-12-07"], ["opt-gated", "2026-12-14"],
  ]);
  expect(result.result.recommended).toBe("opt-now");
});

it("drops a mandatory-FAIL offer before ranking even when it would win on date and cost", async () => {
  const { input, estimates } = documented([substitute("pass", 50000), substitute("cheap-fail", 100)]);
  const entries = [offer("pass", { arrivalDate: "2026-12-04" }), offer("cheap-fail", { arrivalDate: "2026-12-02", failedRequirements: ["head-at-duty"] })];
  const result = await planRecovery(input, { source: source(entries, context, estimates), now, iterations: 10 });
  expect(result.result.eliminated).toEqual([expect.objectContaining({ option_id: "opt-cheap-fail", kind: "SUBSTITUTE", reasons: [expect.stringContaining("head-at-duty")] })]);
  expect(result.result.options.map((option) => option.option_id)).toEqual(["opt-pass"]);
  expect(result.result.frontier.map((point) => point.option_id)).toEqual(["opt-pass"]);
  expect(result.result.recommended).toBe("opt-pass");
});

it("blocks an expedite without a confirmed arrival and projects one with a cited arrival", async () => {
  const expedite = (option_id: string, arrival?: string): Hint => ({
    option_id, kind: "EXPEDITE_ORIGINAL", timing, cost_delta: { amount_minor: 6000, currency: "USD", source: evidence },
    lots: [{ quantity: 2, ...(arrival ? { arrival_estimate: { date: arrival, source: evidence } } : {}) }],
  });
  const { input, estimates } = documented([expedite("unconfirmed"), expedite("confirmed", "2026-12-04")]);
  const result = await planRecovery(input, { source: source([], context, estimates), now, iterations: 10 });
  const [unconfirmed, confirmed] = result.result.options;
  expect(unconfirmed).toMatchObject({ usable_date_p50: null, p_on_time: null, required_approvals: ["PROCUREMENT_MANAGER"],
    blockers: [expect.stringContaining("site arrival estimate")], lots: [expect.objectContaining({ po_line_id: "pol-demo", po_line_rev: 2 })] });
  // Cited arrival Fri 12-04 + 1 approval + 1 logistics workday -> Tue 12-08; the 2-day buffer makes it usable Thu 12-10.
  expect(confirmed).toMatchObject({ usable_date_p50: "2026-12-10", blockers: [] });
  expect(result.result.frontier.map((point) => point.option_id)).toEqual(["confirmed"]);
});

it("projects a resequence from its scenario but keeps it off the frontier until the project manager approves", async () => {
  const { input, estimates } = documented([
    { option_id: "reseq", kind: "RESEQUENCE", scenario_rev: "sched-proposal", cost_delta: { amount_minor: 0, currency: "USD", source: evidence } },
    { option_id: "reseq-with-lots", kind: "RESEQUENCE", scenario_rev: "sched-proposal", lots: [{ quantity: 2 }] },
  ]);
  const result = await planRecovery(input, { source: source([], context, estimates), now, iterations: 10 });
  expect(result.result.eliminated).toEqual([expect.objectContaining({ option_id: "reseq-with-lots", reasons: [expect.stringContaining("schedule-only")] })]);
  expect(result.result.options).toEqual([expect.objectContaining({
    option_id: "reseq", required_approvals: ["PROJECT_MANAGER"], usable_date_p50: result.result.baseline?.usable_date_p50,
    blockers: [expect.stringContaining("project manager must approve")],
  })]);
  expect(result.result.frontier).toEqual([]);
  expect(result.result.recommended).toBeNull();
});
