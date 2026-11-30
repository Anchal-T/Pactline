import type { ConfidenceTier } from "@pactline/domain";
import type { CommitmentRecord, DeliveryOutcome, Hypothesis, InvestigationResult } from "../types.js";
import { slipDays, type Conflict, type VendorReliability } from "./assessment.js";
import { daysBetweenDates, type BeliefChange, type OutOfOrderEntry } from "./timeline.js";

export type NextQuestion = InvestigationResult["next_questions"][number];

const TIER_ORDER: readonly ConfidenceTier[] = ["INSUFFICIENT_EVIDENCE", "POSSIBLE", "PROBABLE", "CERTAIN"];
const capTier = (tier: ConfidenceTier, cap: ConfidenceTier): ConfidenceTier =>
  TIER_ORDER.indexOf(tier) > TIER_ORDER.indexOf(cap) ? cap : tier;

/**
 * Guardrail shared with the LLM path: no supporting refs → UNSUPPORTED / INSUFFICIENT_EVIDENCE;
 * no verified supporting record → at most POSSIBLE and never SUPPORTED; otherwise at most PROBABLE. Never CERTAIN.
 */
export function capHypothesis(
  h: Hypothesis,
  recordsById: ReadonlyMap<string, Pick<CommitmentRecord, "taint_status">>,
): Hypothesis {
  if (h.supporting_refs.length === 0) return { ...h, label: "UNSUPPORTED", confidence: "INSUFFICIENT_EVIDENCE" };
  const verified = h.supporting_refs.some((ref) => recordsById.get(ref)?.taint_status === "verified");
  return {
    ...h,
    label: h.label === "SUPPORTED" && !verified ? "POSSIBLE" : h.label,
    confidence: capTier(h.confidence, verified ? "PROBABLE" : "POSSIBLE"),
  };
}

export interface HypothesisContext {
  poLineId: string;
  asOfDate: string;
  ranked: readonly CommitmentRecord[];
  beliefChanges: readonly BeliefChange[];
  outOfOrder: readonly OutOfOrderEntry[];
  conflicts: readonly Conflict[];
  deliveries: readonly DeliveryOutcome[];
  reliability: VendorReliability;
  received: boolean;
}

const deliveryRef = (d: DeliveryOutcome): string => d.evidence_ref ?? `delivery.${d.po_line_id}.${d.ordered_at}`;
const unique = (xs: readonly string[]): string[] => [...new Set(xs)];

export function buildHypotheses(ctx: HypothesisContext): Hypothesis[] {
  const current = ctx.ranked.at(-1);
  const byId = new Map(ctx.ranked.map((r) => [r.id, r]));
  const candidates: Hypothesis[] = [];
  const firstBelief = ctx.beliefChanges[0];

  if (current && firstBelief && current.promised_arrival_date > firstBelief.to_date) {
    const slip = daysBetweenDates(firstBelief.to_date, current.promised_arrival_date);
    candidates.push({
      statement: `Vendor slipped promised arrival for po_line ${ctx.poLineId} from ${firstBelief.to_date} to ${current.promised_arrival_date} (+${slip} days)`,
      label: "SUPPORTED",
      confidence: "PROBABLE",
      supporting_refs: [current.id],
      contradicting_refs: unique(
        ctx.conflicts.filter((c) => c.refs.includes(current.id)).flatMap((c) => c.refs.filter((ref) => ref !== current.id)),
      ),
    });
  }

  for (const o of ctx.outOfOrder) {
    candidates.push({
      statement: `Commitment ${o.commitment_id} (${byId.get(o.commitment_id)?.source ?? "unknown source"}) arrived after newer commitment ${o.superseded_by} and should be ignored`,
      label: "SUPPORTED",
      confidence: "PROBABLE",
      supporting_refs: [o.superseded_by],
      contradicting_refs: [],
    });
  }

  if (ctx.conflicts.length > 0) {
    const dates = unique(ctx.conflicts.flatMap((c) => c.values.map(String))).sort();
    candidates.push({
      statement: `Sources disagree on promised arrival for po_line ${ctx.poLineId}: ${dates.join(" vs ")}`,
      label: "SUPPORTED",
      confidence: "PROBABLE",
      supporting_refs: unique(ctx.conflicts.flatMap((c) => c.refs)),
      contradicting_refs: [],
    });
  }

  if (current && !ctx.received && current.promised_arrival_date < ctx.asOfDate) {
    candidates.push({
      statement: `Current promised date ${current.promised_arrival_date} for po_line ${ctx.poLineId} has passed with no receipt; delivery is late`,
      label: "SUPPORTED",
      confidence: "PROBABLE",
      supporting_refs: [current.id],
      contradicting_refs: [],
    });
  }

  const ratio = ctx.reliability.promise_vs_actual_slip_ratio;
  if (current && ratio !== null && ratio >= 0.5) {
    const late = ctx.deliveries.filter((d) => slipDays(d) > 0);
    candidates.push({
      statement: `Vendor history (${late.length} of ${ctx.reliability.n} deliveries late, mean slip ${ctx.reliability.mean_slip_days} days) suggests ${current.promised_arrival_date} may slip further`,
      label: "POSSIBLE",
      confidence: "POSSIBLE",
      supporting_refs: unique(late.map(deliveryRef)),
      contradicting_refs: unique(ctx.deliveries.filter((d) => slipDays(d) <= 0).map(deliveryRef)),
    });
  }

  return candidates.map((h) => capHypothesis(h, byId));
}

export function collectMissingEvidence(ctx: HypothesisContext): { missing_evidence: string[]; next_questions: NextQuestion[] } {
  const missing: string[] = [];
  const questions: NextQuestion[] = [];
  const ask = (gap: string, to_role: NextQuestion["to_role"], question: string): void => {
    missing.push(gap);
    questions.push({ to_role, question });
  };
  const current = ctx.ranked.at(-1);
  const po = ctx.poLineId;

  if (!current) {
    ask(`no vendor commitment on record for po_line ${po}`, "VENDOR", `Please confirm in writing the delivery date for PO line ${po}.`);
  } else {
    if (!ctx.ranked.some((r) => r.commitment_kind === "CONTRACTUAL")) {
      ask(
        `no CONTRACTUAL commitment for po_line ${po}`,
        "PROCUREMENT_MANAGER",
        `Is there a contractual delivery date (signed PO acknowledgment or contract) for PO line ${po}?`,
      );
    }
    if (current.evidence_ref === null) {
      ask(
        `current commitment ${current.id} has no evidence_ref`,
        "VENDOR",
        `Please send a written order acknowledgment confirming ${current.promised_arrival_date} for PO line ${po}.`,
      );
    }
    if (ctx.ranked.every((r) => r.taint_status === "untrusted")) {
      ask(
        `all commitments for po_line ${po} come from untrusted sources`,
        "PROCUREMENT_MANAGER",
        `Can the ${current.promised_arrival_date} date for PO line ${po} be verified through the vendor portal or a direct call?`,
      );
    }
    if (!ctx.received && current.promised_arrival_date < ctx.asOfDate) {
      ask(
        `no receipt for po_line ${po} although promised date ${current.promised_arrival_date} has passed`,
        "VENDOR",
        `The promised date ${current.promised_arrival_date} for PO line ${po} has passed. Has it shipped, and what is the tracking reference?`,
      );
    }
  }
  if (ctx.conflicts.length > 0) {
    const dates = [...new Set(ctx.conflicts.flatMap((c) => c.values.map(String)))].sort();
    ask(
      `conflicting promised dates for po_line ${po}: ${dates.join(", ")}`,
      "VENDOR",
      `We hold conflicting delivery dates for PO line ${po} (${dates.join(", ")}). Which date is current?`,
    );
  }
  if (ctx.reliability.n === 0) {
    ask(
      "no closed delivery history for this vendor",
      "PROCUREMENT_MANAGER",
      "Can you provide past promised vs. actual delivery dates for this vendor?",
    );
  }
  return { missing_evidence: missing, next_questions: questions };
}
