// GET /api/recovery/:incidentId/options — Recovery plan options
import { Hono } from "hono";

export const recoveryRoute = new Hono();

// Mock recovery options data
const mockRecoveryOptions = {
  "inc-demo-001": {
    incident_id: "inc-demo-001",
    generated_at: new Date().toISOString(),
    recommended_option_id: "opt-expedite",
    options: [
      {
        option_id: "opt-expedite",
        name: "Expedite original supplier",
        description: "Pay premium freight ($12,500) to reduce delivery time by 7 days",
        p_on_time: 0.68,
        forecast_arrival: "2027-01-14",
        cost_delta_usd: 12500,
        requires_approvals: ["approval-change-order"],
        blockers: [],
        steps: [
          {
            step_id: "step-1",
            description: "Obtain supplier quote for expedited freight",
            status: "COMPLETED",
            completed_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
          },
          {
            step_id: "step-2",
            description: "Get change order approval from Project Manager",
            status: "PENDING",
            requires_approval: "approval-change-order",
          },
          {
            step_id: "step-3",
            description: "Issue change order to supplier",
            status: "PENDING",
            depends_on: ["step-2"],
          },
        ],
        confidence: "HIGH",
        confidence_reason: "Supplier confirmed feasibility; freight cost from carrier quote",
      },
      {
        option_id: "opt-substitute",
        name: "Substitute with Bell & Gossett 1510",
        description: "Use alternate supplier with 10-day lead time; passes all mandatory requirements",
        p_on_time: 0.82,
        forecast_arrival: "2027-01-12",
        cost_delta_usd: 2800,
        requires_approvals: ["approval-technical-substitution", "approval-budget-increase"],
        blockers: [],
        steps: [
          {
            step_id: "step-1",
            description: "Complete technical compliance review",
            status: "COMPLETED",
            completed_at: new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString(),
          },
          {
            step_id: "step-2",
            description: "Obtain formal quote from Bell & Gossett",
            status: "COMPLETED",
            completed_at: new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString(),
          },
          {
            step_id: "step-3",
            description: "Get technical substitution approval from Engineer",
            status: "PENDING",
            requires_approval: "approval-technical-substitution",
          },
          {
            step_id: "step-4",
            description: "Get budget increase approval from PM",
            status: "PENDING",
            requires_approval: "approval-budget-increase",
          },
          {
            step_id: "step-5",
            description: "Issue new PO to Bell & Gossett",
            status: "PENDING",
            depends_on: ["step-3", "step-4"],
          },
        ],
        confidence: "HIGH",
        confidence_reason: "Supplier confirmed stock availability; compliance verified by S3",
      },
      {
        option_id: "opt-accept-delay",
        name: "Accept delay and reschedule",
        description: "Wait for original supplier delivery on Jan 24; reschedule downstream activities",
        p_on_time: 0.23,
        forecast_arrival: "2027-01-24",
        cost_delta_usd: 0,
        requires_approvals: ["approval-schedule-revision"],
        blockers: [],
        steps: [
          {
            step_id: "step-1",
            description: "Update project schedule with revised dates",
            status: "PENDING",
          },
          {
            step_id: "step-2",
            description: "Get schedule revision approval from Owner",
            status: "PENDING",
            requires_approval: "approval-schedule-revision",
          },
          {
            step_id: "step-3",
            description: "Notify subcontractors of revised installation dates",
            status: "PENDING",
            depends_on: ["step-2"],
          },
        ],
        confidence: "MEDIUM",
        confidence_reason: "Relies on supplier's revised promise; no history of further delays",
      },
    ],
    eliminated_options: [
      {
        option_id: "opt-taco",
        name: "Substitute with Taco FI-1200",
        reason: "Failed head requirement (98 ft vs 120 ft required)",
        eliminated_by: "S3 (Compliance Check)",
      },
      {
        option_id: "opt-rental",
        name: "Rent temporary pump",
        reason: "No rental pumps meeting spec available within 500 miles",
        eliminated_by: "S4 (Product Discovery)",
      },
    ],
    cost_vs_schedule: {
      pareto_frontier: [
        { cost_delta_usd: 0, p_on_time: 0.23, option_id: "opt-accept-delay" },
        { cost_delta_usd: 2800, p_on_time: 0.82, option_id: "opt-substitute" },
        { cost_delta_usd: 12500, p_on_time: 0.68, option_id: "opt-expedite" },
      ],
    },
  },
};

recoveryRoute.get("/:incidentId/options", (c) => {
  const incidentId = c.req.param("incidentId");
  const options = mockRecoveryOptions[incidentId as keyof typeof mockRecoveryOptions];

  if (!options) {
    return c.json({ error: "Recovery options not found" }, 404);
  }

  return c.json(options);
});
