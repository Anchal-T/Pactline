import type { CommitmentRecord, DeliveryOutcome, InvestigationResult } from "../types.js";
import {
  asOfDate,
  detectCommitmentConflicts,
  scoreFreshness,
  staleCommitments,
  vendorReliability,
  type FreshnessOptions,
} from "./assessment.js";
import { buildHypotheses, collectMissingEvidence, type HypothesisContext } from "./hypotheses.js";
import { beliefChanges, buildTimeline, detectOutOfOrder, instantMs, rankCommitments } from "./timeline.js";

export interface AnalyzeCommitmentsInput {
  poLineId: string;
  asOf: string;
  commitments: readonly CommitmentRecord[];
  /** Closed deliveries for the same vendor; one for `poLineId` counts as its receipt. */
  deliveries: readonly DeliveryOutcome[];
  options?: FreshnessOptions;
}

/** Deterministic S2 analysis as of `asOf`: records and deliveries not yet known at `asOf` are ignored. */
export function analyzeCommitments({ poLineId, asOf, commitments, deliveries, options }: AnalyzeCommitmentsInput): InvestigationResult {
  const asOfMs = instantMs(asOf);
  const today = asOfDate(asOf);
  const known = commitments.filter((r) => r.po_line_id === poLineId && instantMs(r.recorded_at) <= asOfMs);
  const closed = deliveries.filter((d) => d.actual_arrival_date <= today);
  const received = closed.some((d) => d.po_line_id === poLineId);

  const ranked = rankCommitments(known);
  const outOfOrder = detectOutOfOrder(known);
  const conflicts = detectCommitmentConflicts(known, new Set(outOfOrder.map((o) => o.commitment_id)));
  const reliability = vendorReliability(closed);
  const changes = beliefChanges(known);
  const ctx: HypothesisContext = {
    poLineId,
    asOfDate: today,
    ranked,
    beliefChanges: changes,
    outOfOrder,
    conflicts,
    deliveries: closed,
    reliability,
    received,
  };

  return {
    po_line_id: poLineId,
    as_of: asOf,
    confirmed_facts: buildTimeline(known).filter((f) => f.trust === "verified"),
    current_commitment: ranked.at(-1) ?? null,
    belief_changes: changes,
    stale_commitments: staleCommitments(known, asOf, { ...options, received }),
    out_of_order: outOfOrder,
    freshness: scoreFreshness(known, asOf, options),
    hypotheses: buildHypotheses(ctx),
    conflicts,
    ...collectMissingEvidence(ctx),
    vendor_reliability: reliability,
  };
}
