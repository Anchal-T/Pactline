// GET /api/approvals — List approvals (status=PENDING lists only requests that can still be decided)
// GET /api/approvals/invalidated — Approvals and requests that can no longer authorize their action, and why
// POST /api/approvals/:id/decide — Approve/reject an approval
import { Hono } from "hono";
import { z } from "zod";
import { calculateArgumentsHash } from "@pactline/domain/server";
import { getDb, approvals, actionReceipts, currentOperatorApproval, incidentDecisionRecords, incidents, OPERATOR_PLAN_APPROVAL_SCOPE, subjectRevisions } from "@pactline/db";
import { and, desc, eq, inArray, isNotNull, lte, or, sql } from "drizzle-orm";
import { classifyApproval, explainInvalidation, pinDrift, PIN_FIELDS, type InvalidationKind, type Pins } from "../approval-invalidation.js";

export const approvalsRoute = new Hono();

const DECISION_TO_DB = {
  APPROVE: { decision: "APPROVED", outcome: "GRANTED" },
  REJECT: { decision: "REJECTED", outcome: "REJECTED" },
  REQUEST_INFO: { decision: "REQUEST_INFO", outcome: "PENDING" },
} as const;

// Zod schema for decision request
const decideSchema = z.object({
  decision: z.enum(["APPROVE", "REJECT", "REQUEST_INFO"]),
  reason: z.string().optional(),
  // ANC-85: Either raw action arguments (hashed identically to ExecutionGateway) or precomputed 64-char sha256 hex
  arguments: z.record(z.unknown()).optional(),
  arguments_hash: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
});

function hasDatabaseConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

type ApprovalRow = typeof approvals.$inferSelect;

function pinsOf(r: Pick<ApprovalRow, "requirementRev" | "configRev" | "offerRev" | "planRev" | "scheduleRev">): Pins {
  return { requirement_rev: r.requirementRev, config_rev: r.configRev, offer_rev: r.offerRev, plan_rev: r.planRev, schedule_rev: r.scheduleRev };
}

/** Each approval pin beside the subject's current revision, for drift checks in SQL. */
const PIN_COLUMNS = [
  [approvals.requirementRev, subjectRevisions.requirementRev],
  [approvals.configRev, subjectRevisions.configRev],
  [approvals.offerRev, subjectRevisions.offerRev],
  [approvals.planRev, subjectRevisions.planRev],
  [approvals.scheduleRev, subjectRevisions.scheduleRev],
] as const;

const INVALIDATED_LIMIT = 500;

/** Statuses that are still awaiting a decision: REQUEST_INFO stays decidable once the reviewer has the answer. */
const AWAITING_DECISION = ["PENDING", "REQUEST_INFO"] as const;

/** Current revisions per subject, as the ExecutionGateway reads them. */
async function currentRevisionsFor(subjectIds: string[]): Promise<Map<string, Pins>> {
  if (subjectIds.length === 0) return new Map();
  const rows = await getDb().select().from(subjectRevisions).where(inArray(subjectRevisions.subjectId, [...new Set(subjectIds)]));
  return new Map(rows.map((r) => [r.subjectId, pinsOf(r)]));
}

/** What caused a revision invalidation: the plan committed in the same transaction (same timestamp) as the invalidation, if any. */
export interface InvalidationTrigger {
  record_id: string;
  recorded_at: string;
  reason: string | null;
}

export type InvalidationRow = Pick<
  ApprovalRow,
  | "id" | "incidentId" | "scope" | "subjectId" | "actionClass" | "decision" | "outcome" | "requiredRole" | "grantedBy" | "grantedRole"
  | "grantedAt" | "expiresAt" | "invalidatedAt" | "invalidationReason" | "createdAt"
  | "requirementRev" | "configRev" | "offerRev" | "planRev" | "scheduleRev"
>;

export function toInvalidatedItem(
  row: InvalidationRow,
  current: Pins | null,
  classified: { kind: InvalidationKind; at: Date | null },
  trigger: InvalidationTrigger | null,
) {
  const pins = pinsOf(row);
  const changed = pinDrift(pins, current);
  // invalidation_reason is only the revision writer's reason when invalidated_at is set.
  const recordedReason = row.invalidatedAt ? row.invalidationReason : null;
  return {
    approval_id: row.id,
    incident_id: row.incidentId,
    kind: classified.kind,
    scope: row.scope,
    title: `${row.scope.replace(/_/g, " ")} (${row.subjectId})`,
    subject_id: row.subjectId,
    action_class: row.actionClass,
    required_role: row.requiredRole,
    requested_at: row.createdAt.toISOString(),
    granted_by: row.grantedBy,
    granted_role: row.grantedRole,
    granted_at: row.grantedAt?.toISOString() ?? null,
    expires_at: row.expiresAt?.toISOString() ?? null,
    invalidated_at: classified.at?.toISOString() ?? null,
    explanation: explainInvalidation(classified.kind, changed, recordedReason),
    recorded_reason: recordedReason,
    changed_pins: changed,
    pinned_revisions: PIN_FIELDS.filter(({ key }) => pins[key] !== null).map(({ key, label }) => ({ pin: key, label, value: pins[key]! })),
    trigger,
  };
}

export type InvalidatedApproval = ReturnType<typeof toInvalidatedItem>;

function formatApprovalRow(row: typeof approvals.$inferSelect) {
  const requestType = row.scope.startsWith(OPERATOR_PLAN_APPROVAL_SCOPE) ? row.scope.slice(OPERATOR_PLAN_APPROVAL_SCOPE.length) : null;
  const pinnedRevisions: Record<string, string> = {};
  if (row.requirementRev) pinnedRevisions.requirement_set = row.requirementRev;
  if (row.configRev) pinnedRevisions.config = row.configRev;
  if (row.offerRev) pinnedRevisions.offer = row.offerRev;
  if (row.planRev) pinnedRevisions.plan = row.planRev;
  if (row.scheduleRev) pinnedRevisions.schedule = row.scheduleRev;

  return {
    approval_id: row.id,
    incident_id: row.incidentId ?? "",
    type: requestType ? "PLAN_APPROVAL" : row.scope.toUpperCase(),
    request_type: requestType?.toUpperCase() ?? null,
    status: row.decision,
    outcome: row.outcome,
    requested_at: row.createdAt.toISOString(),
    requested_by: row.grantedBy ?? row.decidedBy ?? "operator",
    approver_role: row.requiredRole ?? row.grantedRole ?? "PROJECT_MANAGER",
    title: requestType ? `${requestType.replace(/_/g, " ")} plan (${row.subjectId})` : `${row.scope.replace(/_/g, " ")} (${row.subjectId})`,
    description: requestType ? `Review the proposed ${requestType.replace(/_/g, " ")} plan` : `Approval request for subject ${row.subjectId}`,
    pinned_revisions: pinnedRevisions,
    evidence_summary: row.evidenceRef ? { evidence_ref: row.evidenceRef } : {},
    // The approvals row records no agent recommendation; null rather than an invented verdict and confidence.
    recommendation: null,
    expires_at: (row.expiresAt ?? new Date(row.createdAt.getTime() + 48 * 60 * 60 * 1000)).toISOString(),
    required_role: row.requiredRole,
    action_class: row.actionClass,
    arguments_hash: row.argumentsHash,
    decided_at: row.decidedAt?.toISOString() ?? null,
    decided_by: row.decidedBy ?? null,
    // The reviewer's open question, so the request stays readable and decidable while they wait for the answer.
    info_request:
      row.decision === "REQUEST_INFO"
        ? { question: row.invalidationReason, asked_by: row.decidedBy, asked_at: row.decidedAt?.toISOString() ?? null }
        : null,
  };
}

// Mock approvals data for development when DATABASE_URL is not set
const mockApprovals = [
  {
    approval_id: "approval-technical-substitution",
    incident_id: "inc-demo-001",
    type: "TECHNICAL_SUBSTITUTION",
    status: "PENDING",
    requested_at: new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString(),
    requested_by: "operator",
    approver_role: "ENGINEER_OF_RECORD",
    title: "Approve substitute pump: Bell & Gossett 1510-3x4-10",
    description: "Original Trane pump delayed. Proposed substitute passes all mandatory requirements.",
    pinned_revisions: {
      requirement_set: "reqset-pump-r2",
      config: "cand-bg-001-rev3",
      offer: "quote-bg-001-rev1",
      plan: "plan-inc-demo-001-rev2",
    },
    evidence_summary: {
      compliance_verdict: "PASS (all mandatory)",
      cost_delta: "+$2,800",
      schedule_impact: "Improves P(on-time) from 23% to 82%",
      findings: [
        "Flow rate: 452 GPM (target 450 ± 5%) — PASS",
        "Head: 118 ft (target 120 ± 10%) — PASS",
        "Motor: 460V/3ph/60Hz — PASS",
        "NPSHr: 11 ft (site NPSHa 18 ft, 7 ft margin) — PASS",
      ],
    },
    recommendation: {
      verdict: "APPROVE",
      confidence: "HIGH",
      reason: "Substitute meets all technical requirements and significantly improves schedule outcome",
    },
    expires_at: new Date(Date.now() + 44 * 60 * 60 * 1000).toISOString(),
  },
  {
    approval_id: "approval-budget-increase",
    incident_id: "inc-demo-001",
    type: "BUDGET_INCREASE",
    status: "PENDING",
    requested_at: new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString(),
    requested_by: "operator",
    approver_role: "PROJECT_MANAGER",
    title: "Approve budget increase: $2,800",
    description: "Additional cost for Bell & Gossett substitute pump",
    pinned_revisions: {
      offer: "quote-bg-001-rev1",
      plan: "plan-inc-demo-001-rev2",
    },
    evidence_summary: {
      original_budget: "$18,500",
      new_total: "$21,300",
      increase: "$2,800 (15.1%)",
      justification: "Avoids 9-day delay and $45,000 liquidated damages",
    },
    recommendation: {
      verdict: "APPROVE",
      confidence: "HIGH",
      reason: "Cost increase justified by avoiding significant liquidated damages",
    },
    expires_at: new Date(Date.now() + 44 * 60 * 60 * 1000).toISOString(),
  },
  {
    approval_id: "approval-change-order",
    incident_id: "inc-demo-001",
    type: "CHANGE_ORDER",
    status: "PENDING",
    requested_at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    requested_by: "operator",
    approver_role: "PROJECT_MANAGER",
    title: "Approve expedited freight: $12,500",
    description: "Pay premium freight to reduce delivery time by 7 days",
    pinned_revisions: {
      offer: "freight-quote-001-rev1",
      plan: "plan-inc-demo-001-rev3",
    },
    evidence_summary: {
      original_freight: "$1,200 (ground)",
      expedited_freight: "$13,700 (air)",
      increase: "$12,500",
      schedule_improvement: "Delivery Jan 14 vs Jan 24 (10 days earlier)",
      p_on_time_change: "23% → 68%",
    },
    recommendation: {
      verdict: "CONSIDER",
      confidence: "MEDIUM",
      reason: "High cost for moderate schedule improvement; substitute option more cost-effective",
    },
    expires_at: new Date(Date.now() + 45 * 60 * 60 * 1000).toISOString(),
  },
];

// Mock invalidations for development when DATABASE_URL is not set: the scenario 6 shapes from docs/05 (apr-001's
// offer pin changed after the engineer approved it) plus an expired grant. They go through the same derivation as rows.
function mockInvalidations(now: Date) {
  const h = (hours: number) => new Date(now.getTime() + hours * 3_600_000);
  const base = { incidentId: "inc-demo-001", subjectId: "pol-pump-001", decision: "APPROVED", outcome: "GRANTED", configRev: null, scheduleRev: null };
  const current: Pins = { requirement_rev: "reqset-pump-r3", config_rev: null, offer_rev: "quote-bg-001-rev2", plan_rev: "plan-inc-demo-001-rev3", schedule_rev: null };
  const rows: Array<{ row: InvalidationRow; trigger: InvalidationTrigger | null }> = [
    {
      row: {
        ...base, id: "apr-001", scope: "TECHNICAL_SUBSTITUTION", actionClass: "BINDING", requiredRole: "ENGINEER_OF_RECORD",
        grantedBy: "eor-001", grantedRole: "ENGINEER_OF_RECORD", createdAt: h(-30), grantedAt: h(-26), expiresAt: h(22),
        invalidatedAt: h(-3), invalidationReason: "Supplier offer revised",
        requirementRev: "reqset-pump-r3", offerRev: "quote-bg-001-rev1", planRev: "plan-inc-demo-001-rev3",
      },
      trigger: null,
    },
    {
      row: {
        ...base, id: "apr-002", scope: "CHANGE_ORDER", actionClass: "BINDING", requiredRole: "PROJECT_MANAGER",
        grantedBy: "pm-001", grantedRole: "PROJECT_MANAGER", createdAt: h(-50), grantedAt: h(-48), expiresAt: h(-1),
        invalidatedAt: h(-20), invalidationReason: "Plan revised to plan-inc-demo-001-rev3",
        requirementRev: "reqset-pump-r3", offerRev: "quote-bg-001-rev2", planRev: "plan-inc-demo-001-rev2",
      },
      trigger: {
        record_id: "plan:plan-inc-demo-001-rev3:r3",
        recorded_at: h(-20).toISOString(),
        reason: "Requirement set reqset-pump-r3 tightened the NPSH margin; the substitute must be re-checked",
      },
    },
    {
      row: {
        ...base, id: "apr-003", scope: "BUDGET_INCREASE", actionClass: "BINDING", requiredRole: "PROJECT_MANAGER",
        grantedBy: "pm-001", grantedRole: "PROJECT_MANAGER", createdAt: h(-60), grantedAt: h(-58), expiresAt: h(-10),
        invalidatedAt: null, invalidationReason: null,
        requirementRev: "reqset-pump-r3", offerRev: "quote-bg-001-rev2", planRev: "plan-inc-demo-001-rev3",
      },
      trigger: null,
    },
  ];
  return rows.flatMap(({ row, trigger }) => {
    const classified = classifyApproval({ outcome: row.outcome, decision: row.decision, pins: pinsOf(row), invalidatedAt: row.invalidatedAt, expiresAt: row.expiresAt }, current, now);
    return classified ? [toInvalidatedItem(row, current, classified, trigger)] : [];
  });
}

/** Plans committed in the same transaction as a revision invalidation, keyed by incident and timestamp. */
async function planTriggers(rows: ApprovalRow[]): Promise<Map<string, InvalidationTrigger>> {
  const incidentIds = [...new Set(rows.filter((r) => r.invalidatedAt && r.incidentId).map((r) => r.incidentId!))];
  if (incidentIds.length === 0) return new Map();
  const plans = await getDb()
    .select()
    .from(incidentDecisionRecords)
    .where(and(eq(incidentDecisionRecords.kind, "PLAN"), inArray(incidentDecisionRecords.incidentId, incidentIds)));
  return new Map(
    plans.map((p) => {
      const reason = typeof p.body.replan_reason === "string" ? p.body.replan_reason : typeof p.body.objective === "string" ? p.body.objective : null;
      return [`${p.incidentId}@${p.recordedAt.getTime()}`, { record_id: p.recordId, recorded_at: p.recordedAt.toISOString(), reason }];
    }),
  );
}

approvalsRoute.get("/invalidated", async (c) => {
  const now = new Date();
  if (!hasDatabaseConfigured()) {
    const items = mockInvalidations(now);
    return c.json({ approvals: items, total: items.length, truncated: false, timestamp: now.toISOString() });
  }
  try {
    // The same rules as classifyApproval, in SQL, so the limit applies to invalid items only: a page of newer, still-valid
    // requests can never hide an older invalidation.
    const drift = and(
      isNotNull(subjectRevisions.subjectId),
      or(...PIN_COLUMNS.map(([a, s]) => sql`${a} IS DISTINCT FROM ${s}`)),
    );
    const used = sql<boolean>`EXISTS (SELECT 1 FROM ${actionReceipts} WHERE ${actionReceipts.approvalId} = ${approvals.id} AND ${actionReceipts.status} = 'CONFIRMED')`;
    const candidates = await getDb()
      .select({ approval: approvals, revisions: subjectRevisions, used })
      .from(approvals)
      .leftJoin(subjectRevisions, eq(subjectRevisions.subjectId, approvals.subjectId))
      .where(
        or(
          and(eq(approvals.outcome, "GRANTED"), sql`NOT ${used}`, or(isNotNull(approvals.invalidatedAt), drift, lte(approvals.expiresAt, now))),
          and(eq(approvals.outcome, "PENDING"), or(lte(approvals.expiresAt, now), drift)),
        ),
      )
      .orderBy(desc(sql`COALESCE(${approvals.invalidatedAt}, ${approvals.expiresAt}, ${approvals.updatedAt})`))
      .limit(INVALIDATED_LIMIT + 1);
    const truncated = candidates.length > INVALIDATED_LIMIT;
    const rows = candidates.slice(0, INVALIDATED_LIMIT);
    const triggers = await planTriggers(rows.map((r) => r.approval));
    const items = rows.flatMap(({ approval: row, revisions, used: wasUsed }) => {
      const pins = revisions ? pinsOf(revisions) : null;
      const classified = classifyApproval(
        { outcome: row.outcome, decision: row.decision, pins: pinsOf(row), invalidatedAt: row.invalidatedAt, expiresAt: row.expiresAt, used: wasUsed },
        pins,
        now,
      );
      if (!classified) return [];
      const trigger = row.invalidatedAt && row.incidentId ? (triggers.get(`${row.incidentId}@${row.invalidatedAt.getTime()}`) ?? null) : null;
      return [toInvalidatedItem(row, pins, classified, trigger)];
    });
    items.sort((a, b) => (b.invalidated_at ?? b.requested_at).localeCompare(a.invalidated_at ?? a.requested_at));
    return c.json({ approvals: items, total: items.length, truncated, timestamp: now.toISOString() });
  } catch (err) {
    console.error("Invalidated approvals error:", err);
    return c.json({ error: "Internal server error", details: err instanceof Error ? err.message : String(err) }, 500);
  }
});

approvalsRoute.get("/", async (c) => {
  // `status` may list several decisions, e.g. PENDING,REQUEST_INFO for everything still awaiting a decision.
  const statuses = (c.req.query("status") ?? "")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  if (!hasDatabaseConfigured()) {
    let filtered = mockApprovals;
    if (statuses.length > 0) {
      filtered = mockApprovals.filter((a) => statuses.includes(a.status));
    }
    return c.json({
      approvals: filtered,
      total: filtered.length,
      timestamp: new Date().toISOString(),
    });
  }

  try {
    const db = getDb();
    const rows = statuses.length > 0
      ? await db
          .select()
          .from(approvals)
          .where(inArray(approvals.decision, statuses))
          .orderBy(desc(approvals.createdAt))
      : await db.select().from(approvals).orderBy(desc(approvals.createdAt));

    // A request awaiting a decision that has expired or whose pins drifted cannot be decided; /invalidated lists it instead.
    let decidable = rows;
    if (statuses.some((s) => (AWAITING_DECISION as readonly string[]).includes(s))) {
      const now = new Date();
      const current = await currentRevisionsFor(rows.filter((r) => r.outcome === "PENDING").map((r) => r.subjectId));
      decidable = rows.filter(
        (r) =>
          r.outcome !== "PENDING" ||
          !classifyApproval({ outcome: r.outcome, decision: r.decision, pins: pinsOf(r), invalidatedAt: r.invalidatedAt, expiresAt: r.expiresAt }, current.get(r.subjectId) ?? null, now),
      );
    }
    const formatted = decidable.map(formatApprovalRow);
    return c.json({
      approvals: formatted,
      total: formatted.length,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    console.error("Approval list error:", err);
    return c.json(
      {
        error: "Internal server error",
        details: err instanceof Error ? err.message : String(err),
      },
      500,
    );
  }
});

approvalsRoute.get("/:id", async (c) => {
  const id = c.req.param("id");

  if (!hasDatabaseConfigured()) {
    const approval = mockApprovals.find((a) => a.approval_id === id);
    if (!approval) {
      return c.json({ error: "Approval not found" }, 404);
    }
    return c.json(approval);
  }

  try {
    const db = getDb();
    const [row] = await db
      .select()
      .from(approvals)
      .where(eq(approvals.id, id))
      .limit(1);

    if (!row) {
      return c.json({ error: "Approval not found" }, 404);
    }
    return c.json(formatApprovalRow(row));
  } catch (err) {
    console.error("Approval fetch error:", err);
    return c.json(
      {
        error: "Internal server error",
        details: err instanceof Error ? err.message : String(err),
      },
      500,
    );
  }
});

approvalsRoute.post("/:id/decide", async (c) => {
  try {
    const principal = c.get("principal");
    if (principal.role === "VIEWER") {
      return c.json({ error: "Forbidden", details: "Viewer accounts cannot decide approvals" }, 403);
    }
    const id = c.req.param("id");
    const body = await c.req.json();

    // Validate request body
    const validationResult = decideSchema.safeParse(body);
    if (!validationResult.success) {
      return c.json(
        {
          error: "Invalid request body",
          details: validationResult.error.errors,
        },
        400,
      );
    }

    const { decision, reason, arguments: actionArgs, arguments_hash } = validationResult.data;

    if (decision === "REJECT" && !reason) {
      return c.json({ error: "Reason required for rejection" }, 400);
    }

    const mapped = DECISION_TO_DB[decision];

    if (!hasDatabaseConfigured()) {
      const mockItem = mockApprovals.find((a) => a.approval_id === id);
      if (!mockItem) {
        return c.json({ error: "Approval not found" }, 404);
      }
      if (!(AWAITING_DECISION as readonly string[]).includes(mockItem.status)) {
        return c.json({ error: "Approval already decided", current_decision: mockItem.status }, 409);
      }
      mockItem.status = mapped.decision;
      return c.json({
        approval_id: id,
        decision: mapped.decision,
        outcome: mapped.outcome,
        reason,
        decided_at: new Date().toISOString(),
        decided_by: principal.actor,
        mock: true,
      });
    }

    const db = getDb();

    const [target] = await db.select({ subjectId: approvals.subjectId, scope: approvals.scope, incidentId: approvals.incidentId }).from(approvals).where(eq(approvals.id, id)).limit(1);
    if (!target) {
      return c.json({ error: "Approval not found" }, 404);
    }

    type Reply = { status: 200 | 403 | 404 | 409; body: Record<string, unknown> };
    // One transaction from the stale check to the grant. Lock order matches the revision writers (subject_revisions,
    // then approvals): a revision that commits first makes this request stale; one that commits after waits on the
    // revisions lock, then sees this row as GRANTED and invalidates it. Either way no unusable grant goes unrecorded.
    const reply = await db.transaction(async (tx): Promise<Reply> => {
      const [revisions] = await tx.select().from(subjectRevisions).where(eq(subjectRevisions.subjectId, target.subjectId)).for("share");
      const [existingApproval] = await tx.select().from(approvals).where(eq(approvals.id, id)).for("update");

      if (!existingApproval) {
        return { status: 404, body: { error: "Approval not found" } };
      }

      // PENDING, or REQUEST_INFO while the reviewer waits for an answer, can still be decided.
      if (!(AWAITING_DECISION as readonly string[]).includes(existingApproval.decision)) {
        return {
          status: 409,
          body: {
            error: "Approval already decided",
            current_decision: existingApproval.decision,
            decided_at: existingApproval.decidedAt,
            decided_by: existingApproval.decidedBy,
          },
        };
      }

      const now = new Date();
      if (existingApproval.expiresAt && new Date(existingApproval.expiresAt) <= now) {
        return { status: 409, body: { error: "Approval expired", expires_at: existingApproval.expiresAt } };
      }

      if (existingApproval.scope.startsWith(OPERATOR_PLAN_APPROVAL_SCOPE)) {
        const current = existingApproval.incidentId && await currentOperatorApproval(tx, existingApproval.incidentId, target.subjectId, now);
        if (!current || current.id !== id) return { status: 409, body: { error: "Approval request is no longer current" } };
      }

      // Invariant 4: a grant of revisions that are no longer current could never authorize the action.
      if (decision === "APPROVE") {
        const changed = pinDrift(pinsOf(existingApproval), revisions ? pinsOf(revisions) : null);
        if (changed.length > 0) {
          return {
            status: 409,
            body: {
              error: "Approval request is stale",
              details: explainInvalidation("REQUEST_STALE", changed, null),
              changed_pins: changed,
            },
          };
        }
      }

      if (existingApproval.requiredRole && existingApproval.requiredRole !== principal.role) {
        return {
          status: 403,
          body: { error: "Role mismatch", required_role: existingApproval.requiredRole, provided_role: principal.role },
        };
      }

      // ANC-85: Compute canonical arguments hash matching ExecutionGateway.calculateArgumentsHash
      const boundHash = actionArgs
        ? calculateArgumentsHash(actionArgs)
        : (arguments_hash ?? existingApproval.argumentsHash ?? null);

      if (decision === "APPROVE" && existingApproval.actionClass === "BINDING" && boundHash) {
        const [receipt] = await tx
          .select()
          .from(actionReceipts)
          .where(and(eq(actionReceipts.approvalId, id), eq(actionReceipts.status, "CONFIRMED")))
          .limit(1);
        if (receipt && receipt.argumentsHash !== boundHash) {
          return {
            status: 409,
            body: { error: "Approval already used with different arguments", existing_hash: receipt.argumentsHash, requested_hash: boundHash },
          };
        }
      }

      const expiresAt =
        decision === "APPROVE"
          ? (existingApproval.expiresAt ?? new Date(now.getTime() + 48 * 60 * 60 * 1000))
          : existingApproval.expiresAt;

      await tx
        .update(approvals)
        .set({
          decision: mapped.decision,
          outcome: mapped.outcome,
          decidedAt: now,
          decidedBy: principal.actor,
          ...(decision === "APPROVE"
            ? {
                grantedBy: principal.actor,
                grantedRole: principal.role,
                grantedAt: now,
                expiresAt,
              }
            : {}),
          invalidationReason: reason ?? existingApproval.invalidationReason ?? null,
          argumentsHash: boundHash,
          updatedAt: now,
        })
        .where(eq(approvals.id, id));

      return {
        status: 200,
        body: {
          approval_id: id,
          decision: mapped.decision,
          outcome: mapped.outcome,
          reason,
          decided_at: now.toISOString(),
          decided_by: principal.actor,
          granted_role: decision === "APPROVE" ? principal.role : null,
          arguments_hash: boundHash,
        },
      };
    });

    if (reply.status === 200 && decision !== "REQUEST_INFO" && target.incidentId && target.scope.startsWith(OPERATOR_PLAN_APPROVAL_SCOPE)) {
      // Fence any review started before the decision. The decision is durable even if this wakeup fails.
      const now = new Date();
      await db.update(incidents).set({ nextReviewAt: now, updatedAt: now, version: sql`${incidents.version} + 1`,
        leaseHolder: null, leaseToken: null, leaseExpiresAt: null })
        .where(and(eq(incidents.id, target.incidentId), eq(incidents.status, "AWAITING_APPROVAL")))
        .catch((error) => console.error("Could not wake the incident after a plan decision", error));
    }

    return c.json(reply.body, reply.status);
  } catch (err) {
    console.error("Approval decision error:", err);
    return c.json(
      {
        error: "Internal server error",
        details: err instanceof Error ? err.message : String(err),
      },
      500,
    );
  }
});
