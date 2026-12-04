// GET /api/approvals — List approvals (status=PENDING lists only requests that can still be decided)
// GET /api/approvals/invalidated — Approvals and requests that can no longer authorize their action, and why
// POST /api/approvals/:id/decide — Approve/reject an approval
import { Hono } from "hono";
import { z } from "zod";
import { calculateArgumentsHash } from "@pactline/domain/server";
import { getDb, approvals, actionReceipts, incidentDecisionRecords, subjectRevisions } from "@pactline/db";
import { and, desc, eq, inArray, isNotNull, lte, or } from "drizzle-orm";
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
  const pinnedRevisions: Record<string, string> = {};
  if (row.requirementRev) pinnedRevisions.requirement_set = row.requirementRev;
  if (row.configRev) pinnedRevisions.config = row.configRev;
  if (row.offerRev) pinnedRevisions.offer = row.offerRev;
  if (row.planRev) pinnedRevisions.plan = row.planRev;
  if (row.scheduleRev) pinnedRevisions.schedule = row.scheduleRev;

  return {
    approval_id: row.id,
    incident_id: row.incidentId ?? "",
    type: row.scope.toUpperCase(),
    status: row.decision,
    outcome: row.outcome,
    requested_at: row.createdAt.toISOString(),
    requested_by: row.grantedBy ?? row.decidedBy ?? "operator",
    approver_role: row.requiredRole ?? row.grantedRole ?? "PROJECT_MANAGER",
    title: `${row.scope.replace(/_/g, " ")} (${row.subjectId})`,
    description: `Approval request for subject ${row.subjectId}`,
    pinned_revisions: pinnedRevisions,
    evidence_summary: row.evidenceRef ? { evidence_ref: row.evidenceRef } : {},
    recommendation: {
      verdict: row.decision === "PENDING" ? "APPROVE" : row.decision,
      confidence: "HIGH",
      reason: row.invalidationReason ?? "Pending human review",
    },
    expires_at: (row.expiresAt ?? new Date(row.createdAt.getTime() + 48 * 60 * 60 * 1000)).toISOString(),
    required_role: row.requiredRole,
    action_class: row.actionClass,
    arguments_hash: row.argumentsHash,
    decided_at: row.decidedAt?.toISOString() ?? null,
    decided_by: row.decidedBy ?? null,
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
    return c.json({ approvals: items, total: items.length, timestamp: now.toISOString() });
  }
  try {
    const rows = await getDb()
      .select()
      .from(approvals)
      .where(
        or(
          and(eq(approvals.outcome, "GRANTED"), or(isNotNull(approvals.invalidatedAt), lte(approvals.expiresAt, now))),
          eq(approvals.decision, "PENDING"),
        ),
      )
      .orderBy(desc(approvals.updatedAt))
      .limit(500);
    const current = await currentRevisionsFor(rows.map((r) => r.subjectId));
    const triggers = await planTriggers(rows);
    const items = rows.flatMap((row) => {
      const pins = current.get(row.subjectId) ?? null;
      const classified = classifyApproval({ outcome: row.outcome, decision: row.decision, pins: pinsOf(row), invalidatedAt: row.invalidatedAt, expiresAt: row.expiresAt }, pins, now);
      if (!classified) return [];
      const trigger = row.invalidatedAt && row.incidentId ? (triggers.get(`${row.incidentId}@${row.invalidatedAt.getTime()}`) ?? null) : null;
      return [toInvalidatedItem(row, pins, classified, trigger)];
    });
    items.sort((a, b) => (b.invalidated_at ?? b.requested_at).localeCompare(a.invalidated_at ?? a.requested_at));
    return c.json({ approvals: items, total: items.length, timestamp: now.toISOString() });
  } catch (err) {
    console.error("Invalidated approvals error:", err);
    return c.json({ error: "Internal server error", details: err instanceof Error ? err.message : String(err) }, 500);
  }
});

approvalsRoute.get("/", async (c) => {
  const status = c.req.query("status");

  if (!hasDatabaseConfigured()) {
    let filtered = mockApprovals;
    if (status) {
      filtered = mockApprovals.filter((a) => a.status === status.toUpperCase());
    }
    return c.json({
      approvals: filtered,
      total: filtered.length,
      timestamp: new Date().toISOString(),
    });
  }

  try {
    const db = getDb();
    const rows = status
      ? await db
          .select()
          .from(approvals)
          .where(eq(approvals.decision, status.toUpperCase()))
          .orderBy(desc(approvals.createdAt))
      : await db.select().from(approvals).orderBy(desc(approvals.createdAt));

    // A pending request that has expired or whose pins drifted cannot be decided; it is listed by /invalidated instead.
    let decidable = rows;
    if (status?.toUpperCase() === "PENDING") {
      const now = new Date();
      const current = await currentRevisionsFor(rows.map((r) => r.subjectId));
      decidable = rows.filter(
        (r) => !classifyApproval({ outcome: r.outcome, decision: r.decision, pins: pinsOf(r), invalidatedAt: r.invalidatedAt, expiresAt: r.expiresAt }, current.get(r.subjectId) ?? null, now),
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
      if (mockItem.status !== "PENDING") {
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

    // Check if approval exists in database
    const [existingApproval] = await db
      .select()
      .from(approvals)
      .where(eq(approvals.id, id))
      .limit(1);

    if (!existingApproval) {
      return c.json({ error: "Approval not found" }, 404);
    }

    // Check if approval is already decided
    if (existingApproval.decision !== "PENDING") {
      return c.json(
        {
          error: "Approval already decided",
          current_decision: existingApproval.decision,
          decided_at: existingApproval.decidedAt,
          decided_by: existingApproval.decidedBy,
        },
        409,
      );
    }

    // Check if approval is expired
    const now = new Date();
    if (existingApproval.expiresAt && new Date(existingApproval.expiresAt) < now) {
      return c.json(
        {
          error: "Approval expired",
          expires_at: existingApproval.expiresAt,
        },
        409,
      );
    }

    // Invariant 4: a grant of revisions that are no longer current could never authorize the action.
    if (decision === "APPROVE") {
      const current = (await currentRevisionsFor([existingApproval.subjectId])).get(existingApproval.subjectId) ?? null;
      const changed = pinDrift(pinsOf(existingApproval), current);
      if (changed.length > 0) {
        return c.json(
          {
            error: "Approval request is stale",
            details: explainInvalidation("REQUEST_STALE", changed, null),
            changed_pins: changed,
          },
          409,
        );
      }
    }

    // Check verified user's role matches requiredRole if configured
    if (existingApproval.requiredRole && existingApproval.requiredRole !== principal.role) {
      return c.json(
        {
          error: "Role mismatch",
          required_role: existingApproval.requiredRole,
          provided_role: principal.role,
        },
        403,
      );
    }

    // ANC-85: Compute canonical arguments hash matching ExecutionGateway.calculateArgumentsHash
    const boundHash = actionArgs
      ? calculateArgumentsHash(actionArgs)
      : (arguments_hash ?? existingApproval.argumentsHash ?? null);

    if (decision === "APPROVE" && existingApproval.actionClass === "BINDING" && boundHash) {
      const existingReceipts = await db
        .select()
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.approvalId, id),
            eq(actionReceipts.status, "CONFIRMED"),
          ),
        )
        .limit(1);

      if (existingReceipts.length > 0) {
        const receipt = existingReceipts[0];
        if (receipt && receipt.argumentsHash !== boundHash) {
          return c.json(
            {
              error: "Approval already used with different arguments",
              existing_hash: receipt.argumentsHash,
              requested_hash: boundHash,
            },
            409,
          );
        }
      }
    }

    // Conditional update on decision = 'PENDING' prevents concurrent reviewers from overwriting each other
    const expiresAt =
      decision === "APPROVE"
        ? (existingApproval.expiresAt ?? new Date(now.getTime() + 48 * 60 * 60 * 1000))
        : existingApproval.expiresAt;

    const updatedRows = await db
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
      .where(and(eq(approvals.id, id), eq(approvals.decision, "PENDING")))
      .returning({ id: approvals.id });

    if (updatedRows.length === 0) {
      return c.json(
        {
          error: "Approval already decided",
        },
        409,
      );
    }

    return c.json({
      approval_id: id,
      decision: mapped.decision,
      outcome: mapped.outcome,
      reason,
      decided_at: now.toISOString(),
      decided_by: principal.actor,
      granted_role: decision === "APPROVE" ? principal.role : null,
      arguments_hash: boundHash,
    });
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
