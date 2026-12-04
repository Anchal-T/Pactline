// Why an approval can no longer authorize its action (invariant 4, scenario 6).
//
// Nothing here is stored separately: an approval row keeps the revisions it was pinned to, `invalidated_at` and the
// writer's `invalidation_reason`; `subject_revisions` holds the current revisions. Comparing the two with the same
// rule the ExecutionGateway applies (every pin must equal the current one, null included) names the pins that drifted.

export const PIN_FIELDS = [
  { key: "requirement_rev", label: "Requirement set" },
  { key: "config_rev", label: "Product configuration" },
  { key: "offer_rev", label: "Supplier offer" },
  { key: "plan_rev", label: "Recovery plan" },
  { key: "schedule_rev", label: "Schedule" },
] as const;

export type PinKey = (typeof PIN_FIELDS)[number]["key"];
export type Pins = Record<PinKey, string | null>;

export interface PinChange {
  pin: PinKey;
  label: string;
  approved: string | null;
  current: string | null;
}

/**
 * REVISED: a granted approval whose pins no longer match: a revision writer invalidated it, or its pins drifted.
 * EXPIRED: a granted approval whose window closed with no confirmed action.
 * REQUEST_STALE: a request still awaiting a decision whose pins no longer match the current revisions.
 * REQUEST_EXPIRED: a request nobody decided before it expired.
 */
export type InvalidationKind = "REVISED" | "EXPIRED" | "REQUEST_STALE" | "REQUEST_EXPIRED";

export interface ApprovalState {
  outcome: string;
  decision: string;
  pins: Pins;
  invalidatedAt: Date | null;
  expiresAt: Date | null;
  /** A confirmed action receipt cites this approval: it did its job and is not "no longer valid". */
  used?: boolean;
}

/** The pins whose approved value differs from the current one; empty when the subject has no revisions row. */
export function pinDrift(approved: Pins, current: Pins | null): PinChange[] {
  if (!current) return [];
  return PIN_FIELDS.filter(({ key }) => (approved[key] ?? null) !== (current[key] ?? null)).map(({ key, label }) => ({
    pin: key,
    label,
    approved: approved[key] ?? null,
    current: current[key] ?? null,
  }));
}

/** Null while the approval (or request) can still be used; otherwise why not and since when. */
export function classifyApproval(a: ApprovalState, current: Pins | null, now: Date): { kind: InvalidationKind; at: Date | null } | null {
  const expired = a.expiresAt !== null && a.expiresAt.getTime() <= now.getTime();
  if (a.outcome === "GRANTED") {
    if (a.used) return null;
    if (a.invalidatedAt) return { kind: "REVISED", at: a.invalidatedAt };
    // A grant whose pins drifted without invalidated_at (e.g. a revision row created after the grant) cannot authorize either.
    if (pinDrift(a.pins, current).length > 0) return { kind: "REVISED", at: null };
    if (expired) return { kind: "EXPIRED", at: a.expiresAt };
    return null;
  }
  // Still awaiting a decision: PENDING, or REQUEST_INFO while the reviewer waits for an answer.
  if (a.outcome === "PENDING") {
    if (expired) return { kind: "REQUEST_EXPIRED", at: a.expiresAt };
    if (pinDrift(a.pins, current).length > 0) return { kind: "REQUEST_STALE", at: null };
  }
  return null;
}

function describeChange(c: PinChange): string {
  if (c.approved === null) return `${c.label} ${c.current} was added`;
  if (c.current === null) return `${c.label} ${c.approved} was withdrawn`;
  return `${c.label} revised from ${c.approved} to ${c.current}`;
}

function joinClauses(parts: string[]): string {
  const [first = "", ...rest] = parts;
  const tail = rest.map((p) => p.charAt(0).toLowerCase() + p.slice(1));
  if (tail.length === 0) return first;
  return `${[first, ...tail.slice(0, -1)].join(", ")} and ${tail[tail.length - 1]}`;
}

/** One plain-language sentence a reviewer can act on. */
export function explainInvalidation(kind: InvalidationKind, changes: PinChange[], recordedReason: string | null): string {
  switch (kind) {
    case "REVISED": {
      if (changes.length > 0) return `${joinClauses(changes.map(describeChange))} after approval — re-approval required.`;
      return `${recordedReason ?? "A pinned revision changed"} after approval — re-approval required.`;
    }
    case "EXPIRED":
      return "The approval window closed with no confirmed action — re-approval required.";
    case "REQUEST_STALE":
      return `${joinClauses(changes.map(describeChange))} while this request was waiting — it no longer matches the current revisions and cannot be approved.`;
    case "REQUEST_EXPIRED":
      return "The request expired before anyone decided it — a new request is required.";
  }
}
