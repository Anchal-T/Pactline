// GET /api/approvals — List pending approvals
// POST /api/approvals/:id/decide — Approve/reject an approval
import { Hono } from "hono";
import { z } from "zod";
import { canonicalJson } from "@pactline/domain";
import { createHash } from "crypto";
import { getDb } from "@pactline/db/client";
import { approvals, actionReceipts } from "@pactline/db/schema/runtime";
import { and, desc, eq, isNull } from "drizzle-orm";

export const approvalsRoute = new Hono();

// Zod schema for decision request
const decideSchema = z.object({
  decision: z.enum(["APPROVE", "REJECT", "REQUEST_INFO"]),
  reason: z.string().optional(),
  actor: z.string().min(1),
  role: z.string().min(1),
  // For ANC-85: Include action arguments hash to bind approval to specific arguments
  arguments_hash: z.string().optional(),
});

// Mock approvals data for development
const mockApprovals = [
  {
    approval_id: "approval-technical-substitution",
    incident_id: "inc-demo-001",
    type: "TECHNICAL_SUBSTITUTION",
    status: "PENDING",
    requested_at: new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString(),
    requested_by: "operator",
    approver_role: "Engineer",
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
    approver_role: "Project Manager",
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
    approver_role: "Project Manager",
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

approvalsRoute.get("/", (c) => {
  const status = c.req.query("status");
  
  let filtered = mockApprovals;
  if (status) {
    filtered = mockApprovals.filter((a) => a.status === status.toUpperCase());
  }

  return c.json({
    approvals: filtered,
    total: filtered.length,
    timestamp: new Date().toISOString(),
  });
});

approvalsRoute.get("/:id", (c) => {
  const id = c.req.param("id");
  const approval = mockApprovals.find((a) => a.approval_id === id);

  if (!approval) {
    return c.json({ error: "Approval not found" }, 404);
  }

  return c.json(approval);
});

approvalsRoute.post("/:id/decide", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json();
    
    // Validate request body
    const validationResult = decideSchema.safeParse(body);
    if (!validationResult.success) {
      return c.json({ 
        error: "Invalid request body", 
        details: validationResult.error.errors 
      }, 400);
    }

    const { decision, reason, actor, role, arguments_hash } = validationResult.data;

    if (decision === "REJECT" && !reason) {
      return c.json({ error: "Reason required for rejection" }, 400);
    }

    // For now, use mock mode if DATABASE_URL not set
    const db = getDb();
    if (!db) {
      // Mock mode fallback
      console.warn("Running in mock mode - DATABASE_URL not set");
      return c.json({
        approval_id: id,
        decision,
        reason,
        decided_at: new Date().toISOString(),
        decided_by: actor,
        mock: true,
      });
    }

    // Check if approval exists in database
    const [existingApproval] = await db
      .select()
      .from(approvals)
      .where(eq(approvals.approvalId, id))
      .limit(1);

    if (!existingApproval) {
      return c.json({ error: "Approval not found" }, 404);
    }

    // Check if approval is already decided
    if (existingApproval.decision !== "PENDING") {
      return c.json({ 
        error: "Approval already decided", 
        current_decision: existingApproval.decision,
        decided_at: existingApproval.decidedAt,
        decided_by: existingApproval.decidedBy,
      }, 409);
    }

    // Check if approval is expired
    if (existingApproval.expiresAt && new Date(existingApproval.expiresAt) < new Date()) {
      return c.json({ 
        error: "Approval expired",
        expires_at: existingApproval.expiresAt,
      }, 409);
    }

    // Check role matches (basic check - in real system, this would be more sophisticated)
    if (existingApproval.requiredRole && existingApproval.requiredRole !== role) {
      return c.json({ 
        error: "Role mismatch", 
        required_role: existingApproval.requiredRole,
        provided_role: role,
      }, 403);
    }

    // ANC-85: For binding approvals, check if arguments hash matches
    if (decision === "APPROVE" && existingApproval.actionClass === "BINDING" && arguments_hash) {
      // Store arguments hash with approval to bind it to specific action arguments
      const expectedHash = generateArgumentsHash(id, arguments_hash);
      
      // Check if this approval has already been used with different arguments
      const existingReceipts = await db
        .select()
        .from(actionReceipts)
        .where(and(
          eq(actionReceipts.approvalId, id),
          eq(actionReceipts.status, "CONFIRMED")
        ))
        .limit(1);

      if (existingReceipts.length > 0) {
        // Check if the confirmed receipt used the same arguments hash
        const receipt = existingReceipts[0];
        if (receipt.argumentsHash !== expectedHash) {
          return c.json({ 
            error: "Approval already used with different arguments",
            existing_hash: receipt.argumentsHash,
            requested_hash: expectedHash,
          }, 409);
        }
      }
    }

    // Update approval with decision
    const now = new Date();
    await db.update(approvals)
      .set({
        decision,
        decidedAt: now,
        decidedBy: actor,
        reason: reason || null,
        argumentsHash: arguments_hash ? generateArgumentsHash(id, arguments_hash) : null,
        updatedAt: now,
      })
      .where(eq(approvals.approvalId, id));

    // TODO: Emit ApprovalGranted/ApprovalRejected event through IncidentRuntime.ingestEvent()
    // This would be a trusted system-sourced event

    return c.json({
      approval_id: id,
      decision,
      reason,
      decided_at: now.toISOString(),
      decided_by: actor,
      arguments_hash: arguments_hash ? generateArgumentsHash(id, arguments_hash) : null,
    });
  } catch (err) {
    console.error("Approval decision error:", err);
    return c.json({ 
      error: "Internal server error",
      details: err instanceof Error ? err.message : String(err),
    }, 500);
  }
});

// Helper function to generate deterministic arguments hash for ANC-85
function generateArgumentsHash(approvalId: string, argumentsData: string): string {
  const canonical = canonicalJson({ approvalId, arguments: argumentsData });
  return createHash("sha256").update(canonical).digest("hex");
}
