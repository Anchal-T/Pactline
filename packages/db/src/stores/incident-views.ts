// Pure mappings from stored rows to the incident read projection. No I/O here, so the rules are testable without Neon.
import { parseSpecialistEnvelope, type ConfidenceTier } from "@pactline/domain";

/** Confidence as the dashboard shows it: the domain tiers, renamed for the UI. */
export type UiConfidence = "HIGH" | "MEDIUM" | "LOW" | "ABSTAINED";

const TIER_TO_UI: Record<ConfidenceTier, UiConfidence> = {
  CERTAIN: "HIGH",
  PROBABLE: "MEDIUM",
  POSSIBLE: "LOW",
  INSUFFICIENT_EVIDENCE: "ABSTAINED",
};

export interface S1Assessment {
  /** Null when the S1 result carries no probability (not modelled). */
  readonly p_on_time: number | null;
  readonly confidence: UiConfidence;
  readonly confidence_reason: string;
}

/** Reads P(on-time) and the confidence tier from one stored S1 (delivery risk) envelope. Null if it does not validate. */
export function s1Assessment(envelope: unknown): S1Assessment | null {
  const parsed = parseSpecialistEnvelope(envelope);
  if (!parsed) return null;
  const result = parsed.result;
  const p = typeof result === "object" && result !== null ? (result as { p_on_time?: unknown }).p_on_time : undefined;
  return {
    p_on_time: typeof p === "number" && p >= 0 && p <= 1 ? p : null,
    confidence: TIER_TO_UI[parsed.confidence.tier],
    confidence_reason: parsed.confidence.reason,
  };
}

export function uiConfidenceFromTier(tier: ConfidenceTier): UiConfidence {
  return TIER_TO_UI[tier];
}

export interface PlanStepLike {
  readonly step_id: string;
  readonly description: string;
  readonly status: string;
  readonly assigned_to: string | null;
}

export interface PlanChanges {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
}

/** Step-level diff between two revisions of one plan, matched by step_id. */
export function diffPlanSteps(previous: readonly PlanStepLike[], current: readonly PlanStepLike[]): PlanChanges {
  const before = new Map(previous.map((step) => [step.step_id, step]));
  const after = new Map(current.map((step) => [step.step_id, step]));
  return {
    added: current.filter((step) => !before.has(step.step_id)).map((step) => step.description),
    removed: previous.filter((step) => !after.has(step.step_id)).map((step) => step.description),
    changed: current
      .filter((step) => {
        const old = before.get(step.step_id);
        return old !== undefined && (old.description !== step.description || old.status !== step.status || old.assigned_to !== step.assigned_to);
      })
      .map((step) => step.description),
  };
}
