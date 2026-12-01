// GET /api/schedule/impact/:incidentId — Schedule impact analysis
import { Hono } from "hono";

export const scheduleRoute = new Hono();

// Mock schedule impact data
const mockScheduleImpact = {
  "inc-demo-001": {
    incident_id: "inc-demo-001",
    baseline_completion: "2027-02-15",
    current_forecast: "2027-02-24",
    delay_days: 9,
    p_on_time: 0.23,
    affected_activities: [
      {
        id: "act-pump-install",
        name: "Pump Installation",
        baseline_start: "2027-01-15",
        baseline_finish: "2027-01-18",
        forecast_start: "2027-01-24",
        forecast_finish: "2027-01-27",
        delay_days: 9,
        is_critical: true,
        total_float: 0,
        consumed_float: 13,
      },
      {
        id: "act-pipe-connect",
        name: "Piping Connection",
        baseline_start: "2027-01-19",
        baseline_finish: "2027-01-22",
        forecast_start: "2027-01-28",
        forecast_finish: "2027-01-31",
        delay_days: 9,
        is_critical: true,
        total_float: 0,
        consumed_float: 0,
      },
      {
        id: "act-pump-commission",
        name: "Pump Commissioning",
        baseline_start: "2027-01-23",
        baseline_finish: "2027-01-25",
        forecast_start: "2027-02-01",
        forecast_finish: "2027-02-03",
        delay_days: 9,
        is_critical: true,
        total_float: 0,
        consumed_float: 0,
      },
    ],
    critical_path: ["act-pump-install", "act-pipe-connect", "act-pump-commission", "act-system-test"],
    monte_carlo: {
      p50_completion: "2027-02-24",
      p80_completion: "2027-03-05",
      p95_completion: "2027-03-15",
      runs: 10000,
    },
  },
  "inc-demo-002": {
    incident_id: "inc-demo-002",
    baseline_completion: "2027-02-15",
    current_forecast: "2027-02-18",
    delay_days: 3,
    p_on_time: 0.67,
    affected_activities: [
      {
        id: "act-anchor-install",
        name: "Anchor Kit Installation",
        baseline_start: "2027-01-20",
        baseline_finish: "2027-01-20",
        forecast_start: "2027-01-23",
        forecast_finish: "2027-01-23",
        delay_days: 3,
        is_critical: false,
        total_float: 7,
        consumed_float: 3,
      },
    ],
    critical_path: ["act-pump-install", "act-pipe-connect", "act-pump-commission", "act-system-test"],
    monte_carlo: {
      p50_completion: "2027-02-16",
      p80_completion: "2027-02-20",
      p95_completion: "2027-02-25",
      runs: 10000,
    },
  },
  "inc-demo-003": {
    incident_id: "inc-demo-003",
    baseline_completion: "2027-02-15",
    current_forecast: "2027-02-15",
    delay_days: 0,
    p_on_time: 0.89,
    affected_activities: [
      {
        id: "act-tie-in",
        name: "Piping Tie-In",
        baseline_start: "2027-01-25",
        baseline_finish: "2027-01-26",
        forecast_start: "2027-01-25",
        forecast_finish: "2027-01-26",
        delay_days: 0,
        is_critical: false,
        total_float: 15,
        consumed_float: 2,
      },
    ],
    critical_path: ["act-pump-install", "act-pipe-connect", "act-pump-commission", "act-system-test"],
    monte_carlo: {
      p50_completion: "2027-02-15",
      p80_completion: "2027-02-18",
      p95_completion: "2027-02-22",
      runs: 10000,
    },
  },
};

scheduleRoute.get("/impact/:incidentId", (c) => {
  const incidentId = c.req.param("incidentId");
  const impact = mockScheduleImpact[incidentId as keyof typeof mockScheduleImpact];

  if (!impact) {
    return c.json({ error: "Schedule impact not found" }, 404);
  }

  return c.json(impact);
});
