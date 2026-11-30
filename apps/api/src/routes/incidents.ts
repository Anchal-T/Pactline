// GET /api/incidents — list all incidents
// GET /api/incidents/:id — get incident detail
import { Hono } from "hono";

export const incidentsRoute = new Hono();

// Mock data for testing without database
const mockIncidents = [
  {
    id: "inc-demo-001",
    project_id: "proj-hvac-demo-001",
    package_id: "pkg-pump-chw-001",
    package_name: "Chilled Water Pumps - Primary Loop",
    material_need_id: "need-pump-chw-001",
    required_qty: "2.000",
    status: "INVESTIGATING",
    severity: "CRITICAL",
    owner: "operator",
    next_review_at: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
    need_date: "2027-01-15",
    days_until_need: 45,
    p_on_time: 0.23,
    confidence: "HIGH",
    created_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
    updated_at: new Date(Date.now() - 1 * 60 * 60 * 1000).toISOString(),
  },
  {
    id: "inc-demo-002",
    project_id: "proj-hvac-demo-001",
    package_id: "pkg-pump-anchor-001",
    package_name: "Pump Anchor Kit - Main Basement",
    material_need_id: "need-pump-anchor-001",
    required_qty: "2.000",
    status: "PLANNING",
    severity: "WARNING",
    owner: "operator",
    next_review_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    need_date: "2027-01-20",
    days_until_need: 50,
    p_on_time: 0.67,
    confidence: "MEDIUM",
    created_at: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(),
    updated_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
  },
  {
    id: "inc-demo-003",
    project_id: "proj-hvac-demo-001",
    package_id: "pkg-pump-tie-in-001",
    package_name: "Piping Tie-In Kit - CHW Loop",
    material_need_id: "need-pump-tie-in-001",
    required_qty: "1.000",
    status: "MITIGATED",
    severity: "FLOAT_ABSORBED",
    owner: "operator",
    next_review_at: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString(),
    need_date: "2027-01-25",
    days_until_need: 55,
    p_on_time: 0.89,
    confidence: "HIGH",
    created_at: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(),
    updated_at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
  },
];

// Use mock data (database schema needs migration)
console.warn("⚠️  Using mock data for /api/incidents (database schema needs migration)");

incidentsRoute.get("/", async (c) => {
  return c.json({
    incidents: mockIncidents,
    total: mockIncidents.length,
    timestamp: new Date().toISOString(),
  });
});

incidentsRoute.get("/:id", async (c) => {
  const id = c.req.param("id");
  const incident = mockIncidents.find((i) => i.id === id);

  if (!incident) {
    return c.json({ error: "Incident not found" }, 404);
  }

  return c.json({
    ...incident,
    timeline: [
      {
        id: "evt-1",
        timestamp: incident.created_at,
        type: "event",
        summary: "Incident detected and opened by monitoring system",
        source_link: null,
        confidence: null,
        confidence_reason: null,
        metadata: null,
      },
      {
        id: "evt-2",
        timestamp: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
        type: "event",
        summary: `Status changed to ${incident.status} during investigation`,
        source_link: null,
        confidence: incident.confidence,
        confidence_reason: "Based on schedule engine Monte Carlo simulation",
        metadata: null,
      },
    ],
    current_plan: incident.status === "PLANNING" || incident.status === "MITIGATED" ? {
      plan_id: `plan-${incident.id}`,
      version: 1,
      steps: [
        {
          step_id: "step-1",
          description: "Contact supplier for delivery status update",
          status: "completed",
          assigned_to: "procurement",
        },
        {
          step_id: "step-2",
          description: "Evaluate alternative suppliers",
          status: "in_progress",
          assigned_to: "operator",
        },
        {
          step_id: "step-3",
          description: "Update schedule with revised delivery date",
          status: "pending",
          assigned_to: null,
        },
      ],
    } : null,
  });
});
