// SANDBOX FIXTURE. Inputs for the real recovery planner when the API runs without a database.
// The planner derives every date, probability, elimination and ranking from these inputs; nothing in the
// response is hand-written. Offers, costs and workday estimates are synthetic, not supplier records.
import { planRecovery, type PlanRecoveryInput, type RecoverySource } from "@pactline/agent-workers";
import { asId, type ActivityId, type SourceRef } from "@pactline/domain";

type Context = NonNullable<Awaited<ReturnType<RecoverySource["getContext"]>>>;
type Offer = NonNullable<Awaited<ReturnType<RecoverySource["getOffer"]>>>;
type Estimate = NonNullable<Awaited<ReturnType<NonNullable<RecoverySource["getEstimate"]>>>>;
type Hint = NonNullable<PlanRecoveryInput["options_hint"]>[number];

export const SANDBOX_INCIDENT_ID = "inc-demo-001";
/** The planner runs as of this instant so the fixture result does not drift with the wall clock. */
export const SANDBOX_AS_OF = new Date("2026-12-01T03:30:00Z");

const act = (id: string) => asId<ActivityId>(id);
const [delivery, plinths, install, piping, flushing, commissioned] = ["A-130", "A-135", "A-140", "A-150", "A-160", "M-200"].map(act) as [ActivityId, ActivityId, ActivityId, ActivityId, ActivityId, ActivityId];

const sandboxRef = (id: string, title: string, excerpt: string): SourceRef => ({
  ref_id: "sandbox." + id, kind: "quote", uri: "sandbox://recovery/" + id, title,
  content_hash: "sha256:" + Buffer.from(id).toString("hex").padEnd(64, "0").slice(0, 64),
  retrieved_at: "2026-11-30T06:00:00Z", locator: {}, excerpt, trust_tier: "synthetic",
});

const network = {
  startDate: "2026-11-30",
  calendar: { workingWeekdays: ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"] as const, holidays: ["2026-12-25", "2027-01-01"] },
  activities: [
    { id: delivery, durationWorkdays: 5 }, { id: plinths, durationWorkdays: 8 }, { id: install, durationWorkdays: 5 },
    { id: piping, durationWorkdays: 8 }, { id: flushing, durationWorkdays: 4 }, { id: commissioned, durationWorkdays: 0 },
  ],
  dependencies: [
    { predecessorId: delivery, successorId: install }, { predecessorId: plinths, successorId: install },
    { predecessorId: install, successorId: piping }, { predecessorId: piping, successorId: flushing },
    { predecessorId: flushing, successorId: commissioned },
  ],
};

const schedule: Context["schedule"] = {
  revision: "sched-rev-003",
  network: { ...network, calendar: { ...network.calendar, workingWeekdays: [...network.calendar.workingWeekdays] } },
  // The vendor's revised commitment moved the delivery finish to 2027-01-20.
  forecasts: [{ activityId: delivery, date: "2027-01-20" }],
  actualFinishes: [],
  distributions: [
    { activityId: install, type: "TRIANGULAR", optimistic: 4, mostLikely: 5, pessimistic: 8 },
    { activityId: piping, type: "TRIANGULAR", optimistic: 6, mostLikely: 8, pessimistic: 12 },
    { activityId: flushing, type: "TRIANGULAR", optimistic: 3, mostLikely: 4, pessimistic: 6 },
  ],
  deliveryActivityIds: [delivery],
  supplyActivityIds: [],
};

// Proposed resequence: start CHW piping off the plinths so it overlaps pump installation; flushing waits for both.
const resequenced: Context["schedule"] = {
  ...schedule,
  revision: "sched-rev-003-reseq-piping",
  network: { ...schedule.network, dependencies: [
    { predecessorId: delivery, successorId: install }, { predecessorId: plinths, successorId: install },
    { predecessorId: plinths, successorId: piping }, { predecessorId: install, successorId: flushing },
    { predecessorId: piping, successorId: flushing }, { predecessorId: flushing, successorId: commissioned },
  ] },
};

const context: Context = {
  projectId: "proj-hvac-demo-001", packageId: "pkg-pump-chw-001", timezone: "Asia/Kolkata", incidentVersion: 4,
  requirementSet: { id: "reqset-pump-r2", revision: 2 }, schedule,
  // Project finish if pump installation starts on the required usable date.
  targetDate: "2027-02-08", needActivityId: install, requiredUsableDate: "2027-01-15", readinessBufferDays: 2,
  requiredQuantity: 2, acceptedQuantity: 0,
  original: { poLineId: "pol-pump-001", version: 3, configId: "cfg-original", forecastArrival: "2027-01-20", availableQuantity: 2 },
};

const offers: Offer[] = [
  { offerId: "offer-A1", configId: "cfg-A", configRevision: 1, revision: 1, quantity: 2, arrivalDate: "2026-12-18",
    quotedAt: "2026-11-30T06:00:00Z", expiresAt: "2026-12-04T12:30:00Z", failedRequirements: [], unknownRequirements: [],
    source: sandboxRef("offer-A1", "Sandbox offer A1 (cfg-A, stocked)", "2 units cfg-A ex-stock, site arrival 2026-12-18."), complianceSources: [] },
  { offerId: "offer-B1", configId: "cfg-B", configRevision: 1, revision: 1, quantity: 2, arrivalDate: "2026-12-11",
    quotedAt: "2026-11-30T06:00:00Z", expiresAt: "2026-12-10T12:30:00Z", failedRequirements: ["head-at-duty"], unknownRequirements: [],
    source: sandboxRef("offer-B1", "Sandbox offer B1 (cfg-B)", "2 units cfg-B, site arrival 2026-12-11."), complianceSources: [] },
  { offerId: "offer-C1", configId: "cfg-C", configRevision: 1, revision: 1, quantity: 2, arrivalDate: "2026-12-16",
    quotedAt: "2026-11-30T06:00:00Z", expiresAt: "2026-12-10T12:30:00Z", failedRequirements: [], unknownRequirements: ["motor-rated-power"],
    source: sandboxRef("offer-C1", "Sandbox offer C1 (cfg-C)", "2 units cfg-C, curve only, no motor data sheet."), complianceSources: [] },
];

const inr = (rupees: number) => ({ amount_minor: rupees * 100, currency: "INR" });
const workdays = (approval: number, logistics: number, inspection: number) => ({ approval_workdays: approval, logistics_workdays: logistics, inspection_workdays: inspection });
const hints: Array<Omit<Hint, "cost_delta" | "timing"> & { cost?: ReturnType<typeof inr>; days?: ReturnType<typeof workdays> }> = [
  // The vendor has not confirmed an expedited ship date, so this lot has no arrival estimate.
  { option_id: "opt-expedite", kind: "EXPEDITE_ORIGINAL", lots: [{ quantity: 2 }], cost: inr(60_000), days: workdays(1, 0, 1) },
  { option_id: "opt-substitute-a", kind: "SUBSTITUTE", lots: [{ quantity: 2, offer_id: "offer-A1" }], cost: inr(210_000), days: workdays(2, 3, 1) },
  { option_id: "opt-split", kind: "SPLIT", lots: [{ quantity: 1 }, { quantity: 1, offer_id: "offer-A1" }], cost: inr(120_000), days: workdays(2, 3, 1) },
  { option_id: "opt-resequence", kind: "RESEQUENCE", scenario_rev: resequenced.revision, cost: inr(35_000) },
  { option_id: "opt-substitute-b", kind: "SUBSTITUTE", lots: [{ quantity: 2, offer_id: "offer-B1" }], cost: inr(150_000), days: workdays(2, 2, 1) },
  { option_id: "opt-substitute-c", kind: "SUBSTITUTE", lots: [{ quantity: 2, offer_id: "offer-C1" }], cost: inr(180_000), days: workdays(2, 3, 1) },
];

function documented() {
  const estimates = new Map<string, Estimate>();
  const options_hint = hints.map(({ cost, days, ...hint }): Hint => {
    const source = sandboxRef("estimate." + hint.option_id, "Sandbox recovery estimate " + hint.option_id,
      "Synthetic cost and workday estimate for " + hint.option_id + ".");
    estimates.set(source.ref_id, { incident_id: SANDBOX_INCIDENT_ID, option_id: hint.option_id, kind: hint.kind, scenario_rev: hint.scenario_rev,
      lots: (hint.lots ?? []).map(({ quantity, offer_id }) => ({ quantity, offer_id })), cost_delta: cost, timing: days, source });
    return { ...hint, ...(cost ? { cost_delta: { ...cost, source } } : {}), ...(days ? { timing: { ...days, source } } : {}) };
  });
  return { input: { incident_id: SANDBOX_INCIDENT_ID, options_hint }, estimates };
}

let cached: ReturnType<typeof planRecovery> | null = null;

/** Runs the real planner over the sandbox fixture once per process. */
export function sandboxRecoveryPlan(): ReturnType<typeof planRecovery> {
  if (cached) return cached;
  const { input, estimates } = documented();
  const source: RecoverySource = {
    getContext: async (id) => (id === SANDBOX_INCIDENT_ID ? context : null),
    getOffer: async (_context, id) => offers.find((offer) => offer.offerId === id) ?? null,
    getScenario: async (_context, revision) => (revision === resequenced.revision ? resequenced : null),
    getEstimate: async (id) => estimates.get(id) ?? null,
  };
  cached = planRecovery(input, { source, now: () => SANDBOX_AS_OF, iterations: 2000 });
  cached.catch(() => { cached = null; });
  return cached;
}
