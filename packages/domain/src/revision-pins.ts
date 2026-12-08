/** Revision fields that bind approvals and specialist results to the world state they were reviewed against. */
export const REVISION_PIN_KEYS = ["requirement_rev", "config_rev", "offer_rev", "plan_rev", "schedule_rev"] as const;

export type RevisionPinKey = (typeof REVISION_PIN_KEYS)[number];
export type RevisionPinValues = Partial<Record<RevisionPinKey, string | null>>;

export function revisionPinMismatch(
  approved: RevisionPinValues,
  current: RevisionPinValues,
): { key: RevisionPinKey; approved: string | null; current: string | null } | null {
  for (const key of REVISION_PIN_KEYS) {
    const approvedValue = approved[key] ?? null;
    const currentValue = current[key] ?? null;
    if (approvedValue !== currentValue) return { key, approved: approvedValue, current: currentValue };
  }
  return null;
}
