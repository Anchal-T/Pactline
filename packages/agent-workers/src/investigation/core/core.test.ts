import { describe, expect, it } from "vitest";
import { InvestigationResultSchema, type CommitmentRecord, type DeliveryOutcome, type Hypothesis } from "../types.js";
import { analyzeCommitments } from "./analyze.js";
import {
  detectCommitmentConflicts,
  freshnessScore,
  scoreFreshness,
  staleCommitments,
  vendorReliability,
} from "./assessment.js";
import { capHypothesis } from "./hypotheses.js";
import { beliefAsOf, beliefChanges, buildTimeline, detectOutOfOrder, rankCommitments } from "./timeline.js";

const PO = "pl-1";
const AS_OF = "2026-11-30T00:00:00Z";

const rec = (over: Partial<CommitmentRecord> & Pick<CommitmentRecord, "id">): CommitmentRecord => ({
  po_line_id: PO,
  commitment_kind: "ACKNOWLEDGMENT",
  promised_arrival_date: "2026-12-10",
  observed_at: "2026-11-01T00:00:00Z",
  recorded_at: "2026-11-01T00:00:00Z",
  source: "vendor_email",
  source_event_id: null,
  source_version: null,
  evidence_ref: null,
  taint_status: "untrusted",
  ...over,
});

const delivery = (promised: string, actual: string, over: Partial<DeliveryOutcome> = {}): DeliveryOutcome => ({
  po_line_id: "pl-old",
  vendor_id: "v-1",
  ordered_at: "2026-01-01",
  promised_arrival_date: promised,
  actual_arrival_date: actual,
  evidence_ref: null,
  ...over,
});

// ERP holds the contractual date; vendor email v2 slips it, then a delayed v1 arrives last.
const erp = rec({
  id: "c-erp",
  commitment_kind: "CONTRACTUAL",
  source: "erp",
  evidence_ref: "doc:po-ack",
  taint_status: "verified",
});
const v2 = rec({
  id: "c-v2",
  promised_arrival_date: "2026-12-20",
  observed_at: "2026-11-22T00:00:00Z",
  recorded_at: "2026-11-23T00:00:00Z",
  source_event_id: "msg-42-v2",
  source_version: 2,
  evidence_ref: "doc:email-42-v2",
  taint_status: "verified",
});
const v1 = rec({
  id: "c-v1",
  promised_arrival_date: "2026-12-15",
  observed_at: "2026-11-20T00:00:00Z",
  recorded_at: "2026-11-25T00:00:00Z",
  source_event_id: "msg-42-v1",
  source_version: 1,
});
const scenario = [erp, v2, v1];

const permutations = <T>(xs: readonly T[]): T[][] =>
  xs.length <= 1 ? [[...xs]] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));

describe("1. bi-temporal timeline", () => {
  it("sets valid_from/valid_to from the next commitment in valid time and keeps recorded_at", () => {
    const facts = buildTimeline(scenario);
    expect(facts.map((f) => [f.fact_id, f.valid_from, f.valid_to, f.recorded_at])).toEqual([
      ["fact.c-erp", erp.observed_at, v1.observed_at, erp.recorded_at],
      ["fact.c-v1", v1.observed_at, v2.observed_at, v1.recorded_at],
      ["fact.c-v2", v2.observed_at, null, v2.recorded_at],
    ]);
    expect(facts[0]).toMatchObject({ claim_key: "po_line.pl-1.promised_arrival_date", refs: ["c-erp", "doc:po-ack"], trust: "verified" });
  });

  it("orders a series by source_version even when the vendor's timestamps disagree", () => {
    const late = rec({ id: "a", source_event_id: "m-v1", source_version: 1, observed_at: "2026-11-10T00:00:00Z" });
    const early = rec({ id: "b", source_event_id: "m-v2", source_version: 2, observed_at: "2026-11-05T00:00:00Z" });
    expect(rankCommitments([early, late]).map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("breaks cross-series ties on observed_at by recorded_at then id", () => {
    const t = "2026-11-10T00:00:00Z";
    const x = rec({ id: "x", source: "s1", observed_at: t, recorded_at: "2026-11-12T00:00:00Z" });
    const y = rec({ id: "y", source: "s2", observed_at: t, recorded_at: "2026-11-11T00:00:00Z" });
    const z = rec({ id: "z", source: "s3", observed_at: t, recorded_at: "2026-11-11T00:00:00Z" });
    for (const p of permutations([x, y, z])) expect(rankCommitments(p).map((r) => r.id)).toEqual(["y", "z", "x"]);
  });

  it("is input-order independent end to end", () => {
    const deliveries = [delivery("2026-03-01", "2026-03-08"), delivery("2026-05-01", "2026-04-30")];
    const baseline = analyzeCommitments({ poLineId: PO, asOf: AS_OF, commitments: scenario, deliveries });
    for (const p of permutations(scenario)) {
      expect(analyzeCommitments({ poLineId: PO, asOf: AS_OF, commitments: p, deliveries: [...deliveries].reverse() })).toEqual(baseline);
    }
  });
});

describe("2. belief as of a time", () => {
  it("answers what we believed at an earlier time, and who told us", () => {
    expect(beliefAsOf(scenario, "2026-10-01T00:00:00Z")).toBeNull();
    expect(beliefAsOf(scenario, "2026-11-22T12:00:00Z")).toMatchObject({ id: "c-erp", source: "erp", promised_arrival_date: "2026-12-10" });
    expect(beliefAsOf(scenario, "2026-11-23T00:00:00Z")?.id).toBe("c-v2");
    expect(beliefAsOf(scenario, AS_OF)?.id).toBe("c-v2");
  });

  it("diffs belief changes over record time", () => {
    expect(beliefChanges(scenario)).toEqual([
      { from_date: null, to_date: "2026-12-10", slip_days: null, learned_at: erp.recorded_at, commitment_id: "c-erp" },
      { from_date: "2026-12-10", to_date: "2026-12-20", slip_days: 10, learned_at: v2.recorded_at, commitment_id: "c-v2" },
    ]);
  });
});

describe("3. out-of-order detection", () => {
  it("flags v1 arriving after v2 and never makes it current", () => {
    expect(detectOutOfOrder(scenario)).toEqual([{ commitment_id: "c-v1", superseded_by: "c-v2" }]);
    for (const p of permutations(scenario)) expect(rankCommitments(p).at(-1)?.id).toBe("c-v2");
    expect(beliefChanges(scenario).map((b) => b.commitment_id)).not.toContain("c-v1");
  });

  it("flags a cross-source record observed earlier than the belief it arrived after", () => {
    const newer = rec({ id: "n", source: "portal", observed_at: "2026-11-10T00:00:00Z", recorded_at: "2026-11-10T00:00:00Z" });
    const older = rec({ id: "o", source: "phone", observed_at: "2026-11-05T00:00:00Z", recorded_at: "2026-11-12T00:00:00Z" });
    expect(detectOutOfOrder([older, newer])).toEqual([{ commitment_id: "o", superseded_by: "n" }]);
  });

  it("does not flag records that arrive in order", () => {
    expect(detectOutOfOrder([erp, v2])).toEqual([]);
  });
});

describe("4. freshness and staleness", () => {
  it("halves over the half-life and weights kind and taint", () => {
    const fresh = rec({ id: "f", commitment_kind: "CONTRACTUAL", taint_status: "verified", observed_at: "2026-11-16T00:00:00Z" });
    expect(freshnessScore(fresh, AS_OF)).toBeCloseTo(0.5);
    expect(freshnessScore({ ...fresh, observed_at: AS_OF }, AS_OF)).toBe(1);
    expect(freshnessScore({ ...fresh, commitment_kind: "ESTIMATE" }, AS_OF)).toBeLessThan(freshnessScore({ ...fresh, commitment_kind: "FORECAST" }, AS_OF));
    expect(freshnessScore({ ...fresh, taint_status: "untrusted" }, AS_OF)).toBeCloseTo(0.25);
  });

  it("scores each source on its latest commitment, within [0,1]", () => {
    const scores = scoreFreshness(scenario, AS_OF);
    expect(scores.map((s) => s.source)).toEqual(["erp", "vendor_email"]);
    expect(scores[1]).toEqual({ source: "vendor_email", score: expect.any(Number), age_days: 8 });
    for (const s of scores) expect(s.score).toBeGreaterThanOrEqual(0), expect(s.score).toBeLessThanOrEqual(1);
  });

  it("marks superseded, aged and past-due commitments stale with reasons", () => {
    const stale = staleCommitments(scenario, AS_OF, { received: false });
    expect(stale.map((s) => s.commitment_id)).toEqual(["c-erp", "c-v1"]);
    expect(stale[0]?.reason).toMatch(/superseded by c-v2/);
    expect(stale[0]?.reason).toMatch(/exceeds 21d threshold/);
    expect(staleCommitments(scenario, AS_OF, { received: false, staleAfterDays: 40 })[0]?.reason).not.toMatch(/threshold/);

    const pastDue = rec({ id: "p", promised_arrival_date: "2026-11-28", observed_at: "2026-11-20T00:00:00Z" });
    expect(staleCommitments([pastDue], AS_OF, { received: false })).toEqual([
      { commitment_id: "p", reason: "promised_arrival_date 2026-11-28 is past as of 2026-11-30 with no receipt" },
    ]);
    expect(staleCommitments([pastDue], AS_OF, { received: true })).toEqual([]);
  });
});

describe("5. vendor reliability", () => {
  it("returns nulls when there is no history", () => {
    expect(vendorReliability([])).toEqual({ promise_vs_actual_slip_ratio: null, mean_slip_days: null, n: 0 });
  });

  it("computes slip ratio and signed mean slip", () => {
    const r = vendorReliability([
      delivery("2026-03-01", "2026-03-08"),
      delivery("2026-05-01", "2026-04-30"),
      delivery("2026-06-01", "2026-06-01"),
      delivery("2026-07-01", "2026-07-05"),
    ]);
    expect(r).toEqual({ promise_vs_actual_slip_ratio: 0.5, mean_slip_days: 2.5, n: 4 });
  });
});

describe("6. conflicts", () => {
  it("reports overlapping sources that promise different dates", () => {
    expect(detectCommitmentConflicts([erp, v2])).toEqual([
      { claim_key: "po_line.pl-1.promised_arrival_date", values: ["2026-12-10", "2026-12-20"], refs: ["c-erp", "c-v2"] },
    ]);
  });

  it("ignores agreeing sources, a source revising itself, and excluded records", () => {
    expect(detectCommitmentConflicts([erp, { ...v2, promised_arrival_date: "2026-12-10" }])).toEqual([]);
    expect(detectCommitmentConflicts([v1, v2])).toEqual([]);
    expect(detectCommitmentConflicts([erp, v2], new Set(["c-v2"]))).toEqual([]);
  });

  it("does not conflict when a source's interval ended before the other began", () => {
    const old = rec({ id: "old", source: "phone", observed_at: "2026-11-01T00:00:00Z" });
    const replaced = rec({ id: "new", source: "phone", observed_at: "2026-11-10T00:00:00Z", promised_arrival_date: "2026-12-20" });
    const portal = rec({ id: "portal", source: "portal", observed_at: "2026-11-15T00:00:00Z", promised_arrival_date: "2026-12-20" });
    expect(detectCommitmentConflicts([old, replaced, portal])).toEqual([]);
  });
});

describe("7. hypothesis guardrails", () => {
  const byId = new Map([erp, v1, v2].map((r) => [r.id, r]));
  const h = (over: Partial<Hypothesis>): Hypothesis => ({
    statement: "s",
    label: "SUPPORTED",
    confidence: "CERTAIN",
    supporting_refs: [],
    contradicting_refs: [],
    ...over,
  });

  it("never returns CERTAIN; verified support caps at PROBABLE and keeps SUPPORTED", () => {
    expect(capHypothesis(h({ supporting_refs: ["c-v2"] }), byId)).toMatchObject({ label: "SUPPORTED", confidence: "PROBABLE" });
  });

  it("caps unverified support at POSSIBLE and downgrades SUPPORTED", () => {
    expect(capHypothesis(h({ supporting_refs: ["c-v1", "unknown-ref"] }), byId)).toMatchObject({ label: "POSSIBLE", confidence: "POSSIBLE" });
  });

  it("labels no support UNSUPPORTED with INSUFFICIENT_EVIDENCE", () => {
    expect(capHypothesis(h({ contradicting_refs: ["c-erp"] }), byId)).toMatchObject({ label: "UNSUPPORTED", confidence: "INSUFFICIENT_EVIDENCE" });
  });

  it("never raises confidence", () => {
    expect(capHypothesis(h({ supporting_refs: ["c-v2"], confidence: "POSSIBLE", label: "POSSIBLE" }), byId)).toMatchObject({
      label: "POSSIBLE",
      confidence: "POSSIBLE",
    });
  });

  it("emits slip, out-of-order, conflict and history hypotheses, all within caps", () => {
    const deliveries = [delivery("2026-03-01", "2026-03-08"), delivery("2026-05-01", "2026-05-03")];
    const { hypotheses } = analyzeCommitments({ poLineId: PO, asOf: AS_OF, commitments: scenario, deliveries });
    const find = (re: RegExp) => hypotheses.find((x) => re.test(x.statement));
    expect(find(/slipped .* from 2026-12-10 to 2026-12-20 \(\+10 days\)/)).toMatchObject({
      label: "SUPPORTED",
      confidence: "PROBABLE",
      supporting_refs: ["c-v2"],
      contradicting_refs: ["c-erp"],
    });
    expect(find(/c-v1 .* should be ignored/)).toMatchObject({ supporting_refs: ["c-v2"], confidence: "PROBABLE" });
    expect(find(/disagree/)).toMatchObject({ supporting_refs: ["c-erp", "c-v2"] });
    expect(find(/history/)).toMatchObject({ label: "POSSIBLE", confidence: "POSSIBLE" });
    for (const x of hypotheses) expect(x.confidence).not.toBe("CERTAIN");
  });

  it("keeps hypotheses from only-untrusted records at POSSIBLE", () => {
    const a = rec({ id: "a", observed_at: "2026-11-01T00:00:00Z" });
    const b = rec({ id: "b", source: "phone", promised_arrival_date: "2026-12-30", observed_at: "2026-11-10T00:00:00Z", recorded_at: "2026-11-10T00:00:00Z" });
    const { hypotheses } = analyzeCommitments({ poLineId: PO, asOf: AS_OF, commitments: [a, b], deliveries: [] });
    expect(hypotheses.length).toBeGreaterThan(0);
    for (const x of hypotheses) expect(["POSSIBLE", "INSUFFICIENT_EVIDENCE"]).toContain(x.confidence), expect(x.label).not.toBe("SUPPORTED");
  });
});

describe("8. missing evidence and next questions", () => {
  it("asks for contractual date, written evidence, verification and vendor history", () => {
    const only = rec({ id: "u", observed_at: "2026-11-25T00:00:00Z", recorded_at: "2026-11-25T00:00:00Z" });
    const result = analyzeCommitments({ poLineId: PO, asOf: AS_OF, commitments: [only], deliveries: [] });
    expect(result.missing_evidence).toEqual([
      "no CONTRACTUAL commitment for po_line pl-1",
      "current commitment u has no evidence_ref",
      "all commitments for po_line pl-1 come from untrusted sources",
      "no closed delivery history for this vendor",
    ]);
    expect(result.next_questions.map((q) => q.to_role)).toEqual(["PROCUREMENT_MANAGER", "VENDOR", "PROCUREMENT_MANAGER", "PROCUREMENT_MANAGER"]);
  });

  it("asks the vendor which date is current when sources conflict", () => {
    const result = analyzeCommitments({ poLineId: PO, asOf: AS_OF, commitments: scenario, deliveries: [delivery("2026-03-01", "2026-03-01")] });
    expect(result.missing_evidence).toEqual(["conflicting promised dates for po_line pl-1: 2026-12-10, 2026-12-20"]);
    expect(result.next_questions).toEqual([{ to_role: "VENDOR", question: expect.stringMatching(/Which date is current\?/) }]);
  });
});

describe("9. analyzeCommitments", () => {
  it("handles empty inputs without inventing a commitment", () => {
    const result = analyzeCommitments({ poLineId: PO, asOf: AS_OF, commitments: [], deliveries: [] });
    expect(InvestigationResultSchema.parse(result)).toEqual(result);
    expect(result).toMatchObject({
      current_commitment: null,
      confirmed_facts: [],
      belief_changes: [],
      hypotheses: [],
      conflicts: [],
      freshness: [],
      vendor_reliability: { promise_vs_actual_slip_ratio: null, mean_slip_days: null, n: 0 },
    });
    expect(result.missing_evidence).toContain("no vendor commitment on record for po_line pl-1");
    expect(result.next_questions[0]?.to_role).toBe("VENDOR");
  });

  it("parses with the schema and confirms only verified facts", () => {
    const result = analyzeCommitments({ poLineId: PO, asOf: AS_OF, commitments: scenario, deliveries: [] });
    expect(InvestigationResultSchema.parse(result)).toEqual(result);
    expect(result.current_commitment?.id).toBe("c-v2");
    expect(result.confirmed_facts.map((f) => f.fact_id)).toEqual(["fact.c-erp", "fact.c-v2"]);
    expect(result.out_of_order).toEqual([{ commitment_id: "c-v1", superseded_by: "c-v2" }]);
  });

  it("ignores records and deliveries not yet known at asOf, and other po_lines", () => {
    const early = analyzeCommitments({
      poLineId: PO,
      asOf: "2026-11-22T12:00:00Z",
      commitments: [...scenario, rec({ id: "other", po_line_id: "pl-2" })],
      deliveries: [delivery("2026-12-01", "2026-12-05")],
    });
    expect(early.current_commitment?.id).toBe("c-erp");
    expect(early.out_of_order).toEqual([]);
    expect(early.vendor_reliability.n).toBe(0);
  });

  it("treats a delivery on the po_line as receipt", () => {
    const due = rec({ id: "d", promised_arrival_date: "2026-11-20", observed_at: "2026-11-15T00:00:00Z", recorded_at: "2026-11-15T00:00:00Z" });
    const open = analyzeCommitments({ poLineId: PO, asOf: AS_OF, commitments: [due], deliveries: [] });
    expect(open.stale_commitments).toHaveLength(1);
    expect(open.hypotheses.some((x) => /has passed with no receipt/.test(x.statement))).toBe(true);
    const received = analyzeCommitments({
      poLineId: PO,
      asOf: AS_OF,
      commitments: [due],
      deliveries: [delivery("2026-11-20", "2026-11-21", { po_line_id: PO })],
    });
    expect(received.stale_commitments).toEqual([]);
  });
});
