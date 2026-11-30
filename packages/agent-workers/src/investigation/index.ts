// Investigation specialist (S2): reconciles conflicting/stale commitments into facts, capped hypotheses and next questions.
export * from "./types.js";
export { analyzeCommitments, type AnalyzeCommitmentsInput } from "./core/analyze.js";
export {
  beliefAsOf,
  beliefChanges,
  buildTimeline,
  detectOutOfOrder,
  rankCommitments,
  seriesKey,
  type BeliefChange,
  type OutOfOrderEntry,
} from "./core/timeline.js";
export {
  DEFAULT_STALE_AFTER_DAYS,
  FRESHNESS_HALF_LIFE_DAYS,
  KIND_WEIGHT,
  TAINT_WEIGHT,
  detectCommitmentConflicts,
  freshnessScore,
  scoreFreshness,
  staleCommitments,
  vendorReliability,
  type Conflict,
  type FreshnessEntry,
  type FreshnessOptions,
  type StaleEntry,
  type VendorReliability,
} from "./core/assessment.js";
export { buildHypotheses, capHypothesis, collectMissingEvidence, type HypothesisContext, type NextQuestion } from "./core/hypotheses.js";
export * from "./extraction/index.js";
export * from "./specialist.js";
export { worldStoreInvestigationSource } from "./source.js";
