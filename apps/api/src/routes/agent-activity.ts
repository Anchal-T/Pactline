// GET /api/agents/activity — Agent activity log
// WS /ws/agent-activity — Real-time agent activity stream
import { Hono } from "hono";

export const agentActivityRoute = new Hono();

// Mock agent activity data
const mockActivity = [
  {
    id: "act-001",
    timestamp: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    incident_id: "inc-demo-001",
    type: "SPECIALIST_CALL",
    role: "INVESTIGATION",
    specialist: "S2 (Investigation)",
    action: "Analyze vendor delay impact",
    model: "gpt-4o-2024-11-20",
    tokens: { prompt: 2847, completion: 445, total: 3292 },
    cost_usd: 0.0197,
    latency_ms: 3240,
    result: "COMPLETE",
    confidence: "HIGH",
  },
  {
    id: "act-002",
    timestamp: new Date(Date.now() - 9 * 60 * 1000).toISOString(),
    incident_id: "inc-demo-001",
    type: "SPECIALIST_CALL",
    role: "COMPLIANCE_EXTRACTION",
    specialist: "S3 (Compliance Check)",
    action: "Check Bell & Gossett 1510 submittal",
    model: "gpt-4o-2024-11-20",
    tokens: { prompt: 4123, completion: 672, total: 4795 },
    cost_usd: 0.0287,
    latency_ms: 4890,
    result: "COMPLETE",
    confidence: "HIGH",
  },
  {
    id: "act-003",
    timestamp: new Date(Date.now() - 8 * 60 * 1000).toISOString(),
    incident_id: "inc-demo-001",
    type: "SPECIALIST_CALL",
    role: "ALTERNATIVE_SOURCING",
    specialist: "S4 (Product Discovery)",
    action: "Find equivalent pumps in catalog",
    model: "gpt-4o-mini-2024-07-18",
    tokens: { prompt: 1834, completion: 289, total: 2123 },
    cost_usd: 0.0032,
    latency_ms: 1820,
    result: "COMPLETE",
    confidence: "MEDIUM",
  },
  {
    id: "act-004",
    timestamp: new Date(Date.now() - 7 * 60 * 1000).toISOString(),
    incident_id: "inc-demo-001",
    type: "OPERATOR_DECISION",
    role: "OPERATOR",
    action: "Evaluate recovery options",
    model: "o1-2024-12-17",
    tokens: { prompt: 5234, completion: 1120, total: 6354 },
    cost_usd: 0.1588,
    latency_ms: 12450,
    result: "COMPLETE",
    confidence: "HIGH",
  },
  {
    id: "act-005",
    timestamp: new Date(Date.now() - 6 * 60 * 1000).toISOString(),
    incident_id: "inc-demo-001",
    type: "APPROVAL_REQUEST",
    role: "OPERATOR",
    action: "Request technical substitution approval",
    result: "PENDING",
  },
  {
    id: "act-006",
    timestamp: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    incident_id: "inc-demo-001",
    type: "APPROVAL_REQUEST",
    role: "OPERATOR",
    action: "Request budget increase approval",
    result: "PENDING",
  },
  {
    id: "act-007",
    timestamp: new Date(Date.now() - 4 * 60 * 1000).toISOString(),
    incident_id: "inc-demo-002",
    type: "EVENT_INGRESS",
    action: "Ingest vendor commitment update",
    result: "COMPLETE",
  },
  {
    id: "act-008",
    timestamp: new Date(Date.now() - 3 * 60 * 1000).toISOString(),
    incident_id: "inc-demo-002",
    type: "SCHEDULE_ANALYSIS",
    role: "INVESTIGATION",
    action: "Calculate float consumption",
    result: "COMPLETE",
  },
  {
    id: "act-009",
    timestamp: new Date(Date.now() - 2 * 60 * 1000).toISOString(),
    incident_id: "inc-demo-003",
    type: "SPECIALIST_CALL",
    role: "COMPLIANCE_EXTRACTION",
    specialist: "S3 (Compliance Check)",
    action: "Check Armstrong tie-in kit submittal",
    model: "gpt-4o-2024-11-20",
    tokens: { prompt: 1245, completion: 234, total: 1479 },
    cost_usd: 0.0089,
    latency_ms: 2140,
    result: "COMPLETE",
    confidence: "MEDIUM",
  },
  {
    id: "act-010",
    timestamp: new Date(Date.now() - 1 * 60 * 1000).toISOString(),
    incident_id: "inc-demo-003",
    type: "OPERATOR_DECISION",
    role: "OPERATOR",
    action: "Confirm float-absorbed status",
    model: "gpt-4o-2024-11-20",
    tokens: { prompt: 892, completion: 156, total: 1048 },
    cost_usd: 0.0063,
    latency_ms: 1450,
    result: "COMPLETE",
    confidence: "HIGH",
  },
];

agentActivityRoute.get("/activity", (c) => {
  const { incident_id, role, type, limit = "50" } = c.req.query();
  
  let filtered = [...mockActivity];

  if (incident_id) {
    filtered = filtered.filter((a) => a.incident_id === incident_id);
  }
  if (role) {
    filtered = filtered.filter((a) => a.role === role);
  }
  if (type) {
    filtered = filtered.filter((a) => a.type === type);
  }

  const limitNum = parseInt(limit, 10);
  filtered = filtered.slice(0, limitNum);

  return c.json({
    activity: filtered,
    total: filtered.length,
    timestamp: new Date().toISOString(),
  });
});

agentActivityRoute.get("/activity/stats", (c) => {
  const totalCost = mockActivity
    .filter((a) => a.cost_usd)
    .reduce((sum, a) => sum + (a.cost_usd || 0), 0);

  const totalTokens = mockActivity
    .filter((a) => a.tokens)
    .reduce((sum, a) => sum + (a.tokens?.total || 0), 0);

  const avgLatency = mockActivity
    .filter((a) => a.latency_ms)
    .reduce((sum, a, _, arr) => sum + (a.latency_ms || 0) / arr.length, 0);

  const byRole = mockActivity.reduce((acc, a) => {
    if (a.role) {
      acc[a.role] = (acc[a.role] || 0) + 1;
    }
    return acc;
  }, {} as Record<string, number>);

  const byType = mockActivity.reduce((acc, a) => {
    acc[a.type] = (acc[a.type] || 0) + 1;
    return acc;
  }, {} as Record<string, number>);

  return c.json({
    total_activities: mockActivity.length,
    total_cost_usd: totalCost,
    total_tokens: totalTokens,
    avg_latency_ms: Math.round(avgLatency),
    by_role: byRole,
    by_type: byType,
    timestamp: new Date().toISOString(),
  });
});
