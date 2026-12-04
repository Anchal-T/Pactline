// GET /api/approvals — List pending approvals
// POST /api/approvals/:id/decide — Approve/reject an approval
import { createHmac, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { calculateArgumentsHash } from "@pactline/domain/server";
import { getDb, approvals, actionReceipts } from "@pactline/db";
import { and, desc, eq } from "drizzle-orm";

export const approvalsRoute = new Hono();

const VALID_GRANTED_ROLES = [
  "OPERATOR",
  "PROCUREMENT_MANAGER",
  "ENGINEER_OF_RECORD",
  "PROJECT_MANAGER",
] as const;

type GrantedRole = (typeof VALID_GRANTED_ROLES)[number];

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

function normalizeRole(role: string | undefined | null): GrantedRole | null {
  if (!role) return null;
  const upper = role.trim().toUpperCase().replace(/\s+/g, "_");
  if ((VALID_GRANTED_ROLES as readonly string[]).includes(upper)) {
    return upper as GrantedRole;
  }
  if (upper === "ENGINEER") return "ENGINEER_OF_RECORD";
  return null;
}

interface VerifiedActor {
  actor: string;
  role: GrantedRole;
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Derive the authenticated actor and role from a cryptographically verified bearer token
 * (HMAC-SHA256 `<payloadB64Url>.<sigB64Url>` signed with `PACTLINE_AUTH_SECRET`) or an
 * authenticated internal service token (`PACTLINE_INTERNAL_TOKEN`).
 * Returns null if no valid authenticated identity is present.
 */
function authenticateApprover(c: Context): VerifiedActor | null {
  const authHeader = c.req.header("authorization");
  const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;

  const authSecret = process.env.PACTLINE_AUTH_SECRET;
  if (authSecret && bearer && bearer.includes(".")) {
    const parts = bearer.split(".");
    if (parts.length === 2) {
      const [payloadB64, sigB64] = parts;
      const expectedSig = createHmac("sha256", authSecret).update(payloadB64!).digest("base64url");
      if (sigB64 && safeEqualString(sigB64, expectedSig)) {
        try {
          const parsed = JSON.parse(Buffer.from(payloadB64!, "base64url").toString("utf8")) as {
            actor?: unknown;
            role?: unknown;
            exp?: unknown;
          };
          if (typeof parsed.exp === "number" && parsed.exp * 1000 <= Date.now()) {
            return null;
          }
          const role = typeof parsed.role === "string" ? normalizeRole(parsed.role) : null;
          if (typeof parsed.actor === "string" && parsed.actor.trim().length > 0 && role) {
            return { actor: parsed.actor.trim(), role };
          }
        } catch {
          return null;
        }
      }
    }
  }

  const internalSecret = process.env.PACTLINE_INTERNAL_TOKEN;
  const internalToken = c.req.header("x-pactline-internal-token")?.trim() || bearer;
  if (internalSecret && internalToken && safeEqualString(internalToken, internalSecret)) {
    const actor = c.req.header("x-actor-id")?.trim();
    const role = normalizeRole(c.req.header("x-actor-role"));
    if (actor && role) {
      return { actor, role };
    }
  }

  return null;
}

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

    const formatted = rows.map(formatApprovalRow);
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

    // Require an authenticated identity with a verified role before mutating real approvals
    const verified = authenticateApprover(c);
    if (!verified) {
      return c.json(
        {
          error: "Unauthorized",
          details: "A verified signed-in user and role are required to decide approvals",
        },
        401,
      );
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

    // Check verified user's role matches requiredRole if configured
    if (existingApproval.requiredRole && existingApproval.requiredRole !== verified.role) {
      return c.json(
        {
          error: "Role mismatch",
          required_role: existingApproval.requiredRole,
          provided_role: verified.role,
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
        decidedBy: verified.actor,
        ...(decision === "APPROVE"
          ? {
              grantedBy: verified.actor,
              grantedRole: verified.role,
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
      decided_by: verified.actor,
      granted_role: decision === "APPROVE" ? verified.role : null,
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
