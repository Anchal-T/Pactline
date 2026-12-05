import { describe, expect, it } from "vitest";
import { asId, type ActivityId } from "@pactline/domain";
import { buildScheduleImpactView, scheduleRoute, type ScheduleImpactInputs } from "./schedule.js";
import { loadSandboxScheduleImpact } from "../schedule-fixture.js";

const NOW = new Date("2026-12-01T03:30:00Z");
const act = (id: string) => asId<ActivityId>(id);

async function sandbox(): Promise<ScheduleImpactInputs> {
  return loadSandboxScheduleImpact();
}

describe("buildScheduleImpactView", () => {
  it("classifies a vendor delay on the critical delivery as CRITICAL and marks the critical-path activities", async () => {
    const inputs = await sandbox();
    const view = buildScheduleImpactView({ ...inputs, s1: null }, NOW);

    expect(view.source).toBe("SANDBOX_FIXTURE");
    expect(view.impact).toBe("CRITICAL");
    expect(view.delivery).toMatchObject({ activity_id: "act-pump-delivery", baseline_finish: "2026-12-28", forecast_finish: "2027-01-07" });
    expect(view.completion.slip_workdays).toBeGreaterThan(0);
    expect(view.completion.forecast > view.completion.baseline).toBe(true);

    // The delivery and the installation chain it feeds are all zero-float, so every affected activity is critical.
    const affected = view.affected_activities.map((a) => a.activity_id);
    expect(affected).toEqual(expect.arrayContaining(["act-pump-delivery", "act-pump-installation"]));
    const critical = view.affected_activities.filter((a) => a.is_critical).map((a) => a.activity_id);
    expect(critical).toEqual(expect.arrayContaining(["act-pump-delivery", "act-pump-installation"]));
    expect(view.critical_path).toEqual(expect.arrayContaining(["act-pump-delivery", "act-pump-installation"]));

    // The need is missed: the arrival plus the two-day readiness buffer lands after the 2026-12-30 need date.
    expect(view.need).toMatchObject({
      material_need_id: "need-pump-chw-001", activity_id: "act-pump-installation",
      required_usable_date: "2026-12-30", readiness_buffer_days: 2, usable_date_met: false,
    });
    expect(view.need.forecast_usable_date).toBe("2027-01-11");
  });

  it("classifies a delay that fits inside float as FLOAT_ABSORBED with no critical activity affected", async () => {
    const inputs = await sandbox();
    const view = buildScheduleImpactView({
      ...inputs,
      s1: null,
      // Site preparation has weeks of float before the installation needs it.
      delivery: { activityId: act("act-pump-site-prep"), forecastArrival: "2026-12-10" },
    }, NOW);

    expect(view.impact).toBe("FLOAT_ABSORBED");
    expect(view.affected_activities.length).toBeGreaterThan(0);
    expect(view.affected_activities.some((a) => a.is_critical)).toBe(false);
    expect(view.affected_activities.every((a) => a.float_consumed_workdays <= a.total_float_workdays)).toBe(true);
    expect(view.critical_path).toEqual(expect.arrayContaining(["act-pump-installation"]));
  });

  it("returns null probability and null Monte Carlo when no S1 result is recorded", async () => {
    const inputs = await sandbox();
    const view = buildScheduleImpactView({ ...inputs, s1: null }, NOW);
    expect(view.p_on_time).toBeNull();
    expect(view.monte_carlo).toBeNull();
  });

  it("passes through the S1 probability and percentiles only when a result is supplied", async () => {
    const inputs = await sandbox();
    const view = buildScheduleImpactView({
      ...inputs,
      s1: {
        task_id: "task-1", generated_at: "2026-12-02T00:00:00.000Z", p_on_time: 0.18,
        project_finish_p50: "2027-01-20", project_finish_p80: "2027-01-28", iterations: 5000,
      },
    }, NOW);
    expect(view.p_on_time).toBe(0.18);
    expect(view.monte_carlo).toEqual({
      task_id: "task-1", generated_at: "2026-12-02T00:00:00.000Z", runs: 5000,
      p50_completion: "2027-01-20", p80_completion: "2027-01-28",
    });
  });
});

describe("GET /impact/:incidentId without DATABASE_URL", () => {
  it("serves the sandbox view for the demo incident", async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const res = await scheduleRoute.request("/impact/inc-demo-001");
      expect(res.status).toBe(200);
      const body = await res.json() as { source: string; impact: string; monte_carlo: unknown };
      expect(body).toMatchObject({ source: "SANDBOX_FIXTURE", impact: "CRITICAL" });
      expect(body.monte_carlo).not.toBeNull();
    } finally {
      if (saved !== undefined) process.env.DATABASE_URL = saved;
    }
  });

  it("returns 404 for an incident with no sandbox schedule", async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const res = await scheduleRoute.request("/impact/inc-demo-002");
      expect(res.status).toBe(404);
    } finally {
      if (saved !== undefined) process.env.DATABASE_URL = saved;
    }
  });
});
