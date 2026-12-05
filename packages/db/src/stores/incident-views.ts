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

export function uiConfidenceFromTier(tier: ConfidenceTier): UiConfidence {
  return TIER_TO_UI[tier];
}

export interface IncidentTimelineRow {
  readonly id: string;
  readonly timestamp: Date;
  readonly type: string;
  readonly summary: string;
  readonly source_link: string | null;
  readonly confidence: UiConfidence | null;
  readonly confidence_reason: string | null;
  readonly metadata: Record<string, unknown> | null;
}

/** The revisions a specialist result was planned against (the task's state pin). */
export const PIN_KEYS = ["requirement_rev", "config_rev", "offer_rev", "plan_rev", "schedule_rev"] as const;
export type RevisionSnapshot = Partial<Record<(typeof PIN_KEYS)[number], string | null>>;

/**
 * Why a result's pinned revisions no longer match the subject's current ones, or null when they all match.
 * Same rule as the recovery route and the task store: unverifiable counts as drifted.
 */
export function pinDriftReason(
  pin: Record<string, unknown>,
  subjectId: string | null,
  current: RevisionSnapshot | null,
): string | null {
  if (!subjectId) return "The run's pin names no subject to verify against";
  if (!current) return `No current revisions for ${subjectId}`;
  // A reopen generation invalidates results that did not pin it, legacy ones included (same rule as pinStillCurrent).
  if (current.plan_rev?.startsWith("reopen:") && pin.plan_rev !== current.plan_rev) {
    return `Predates reopen generation ${current.plan_rev}`;
  }
  for (const [key, value] of Object.entries(pin)) {
    if (value === undefined) continue;
    if (!(PIN_KEYS as readonly string[]).includes(key)) return `Pinned ${key} is not a tracked revision`;
    const held = current[key as (typeof PIN_KEYS)[number]];
    if (held !== String(value)) return `Planned against ${key} ${String(value)}; current is ${held ?? "none"}`;
  }
  return null;
}

/**
 * Why a result that completed at `completedAt` predates the incident's latest reopen, or null.
 * A reopen re-enters INVESTIGATING from MITIGATED or CLOSED; it does not always bump a pin (no PO line means no
 * subject revisions), so the reopen time is the check of last resort.
 */
export function reopenDrift(completedAt: Date | null, reopenedAt: Date | null): string | null {
  if (!reopenedAt) return null;
  if (!completedAt || completedAt.getTime() <= reopenedAt.getTime()) return "Completed before the incident was reopened";
  return null;
}

export interface S1Assessment {
  /** Null when not modelled, or when the result is stale (see `stale`). */
  readonly p_on_time: number | null;
  readonly confidence: UiConfidence | null;
  readonly confidence_reason: string | null;
  /** True when the latest completed S1 result was planned on revisions that have since changed. */
  readonly stale: boolean;
}

/**
 * Reads P(on-time) and the confidence tier from one stored S1 (delivery risk) envelope.
 * Null when there is no valid envelope. A result whose pins drifted is never shown as current.
 */
export function s1Assessment(envelope: unknown, drift: string | null): S1Assessment | null {
  const parsed = parseSpecialistEnvelope(envelope);
  if (!parsed) return null;
  if (drift) return { p_on_time: null, confidence: null, confidence_reason: null, stale: true };
  const result = parsed.result;
  const p = typeof result === "object" && result !== null ? (result as { p_on_time?: unknown }).p_on_time : undefined;
  return {
    p_on_time: typeof p === "number" && p >= 0 && p <= 1 ? p : null,
    confidence: uiConfidenceFromTier(parsed.confidence.tier),
    confidence_reason: parsed.confidence.reason,
    stale: false,
  };
}

/** A plan step as stored: every field is kept, so a change to any of them (action, prerequisites, ...) is seen. */
export type PlanStepRecord = { readonly step_id: string } & Readonly<Record<string, unknown>>;

export interface PlanChanges {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
}

/** Stable JSON (sorted keys) so two equal step records compare equal whatever their key order. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${stableJson(record[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function stepLabel(step: PlanStepRecord): string {
  return typeof step.title === "string" ? step.title : step.step_id;
}

/** Diff between two revisions of one plan, matched by step_id, comparing the full stored step. */
export function diffPlanRevisions(previous: readonly PlanStepRecord[], current: readonly PlanStepRecord[]): PlanChanges {
  const before = new Map(previous.map((step) => [step.step_id, step]));
  const after = new Map(current.map((step) => [step.step_id, step]));
  return {
    added: current.filter((step) => !before.has(step.step_id)).map(stepLabel),
    removed: previous.filter((step) => !after.has(step.step_id)).map(stepLabel),
    changed: current
      .filter((step) => {
        const old = before.get(step.step_id);
        return old !== undefined && stableJson(old) !== stableJson(step);
      })
      .map(stepLabel),
  };
}

/** Timeline entries for one approval: the grant or request, plus a separate entry when it was invalidated later. */
export interface ApprovalTimelineInput {
  readonly id: string;
  readonly scope: string;
  readonly outcome: string;
  readonly decision: string;
  readonly required_role: string | null;
  readonly action_class: string | null;
  readonly created_at: Date;
  readonly decided_at: Date | null;
  readonly granted_at: Date | null;
  readonly expires_at: Date | null;
  readonly invalidated_at: Date | null;
  readonly invalidation_reason: string | null;
}

export function approvalTimelineEntries(row: ApprovalTimelineInput): IncidentTimelineRow[] {
  // REQUEST_INFO keeps outcome PENDING, so the decision is what tells a reviewer's question from an untouched request.
  const verdict = row.decision === "REQUEST_INFO" ? "info requested" : row.outcome.toLowerCase();
  const metadata = {
    decision: row.decision,
    required_role: row.required_role,
    action_class: row.action_class,
    expires_at: row.expires_at?.toISOString() ?? null,
  };
  const entries: IncidentTimelineRow[] = [{
    id: `approval:${row.id}`,
    timestamp: row.granted_at ?? row.decided_at ?? row.created_at,
    type: "approval",
    summary: `Approval for ${row.scope}: ${verdict}`,
    source_link: null,
    confidence: null,
    confidence_reason: null,
    metadata,
  }];
  if (row.invalidated_at) {
    entries.push({
      id: `approval-invalidated:${row.id}`,
      timestamp: row.invalidated_at,
      type: "approval",
      summary: `Approval for ${row.scope} invalidated: ${row.invalidation_reason ?? "revision changed"}`,
      source_link: null,
      confidence: null,
      confidence_reason: null,
      metadata,
    });
  }
  return entries;
}

/** Expands approval rows to their timeline entries, then keeps the newest `limit` entries by timestamp. */
export function approvalEntriesNewest(rows: readonly ApprovalTimelineInput[], limit: number): IncidentTimelineRow[] {
  return keepNewest(rows.flatMap(approvalTimelineEntries), limit);
}

/** The newest `limit` entries by timestamp, returned oldest first. */
export function keepNewest<T extends { readonly timestamp: Date }>(entries: readonly T[], limit: number): T[] {
  return [...entries]
    .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())
    .slice(0, limit)
    .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
}
