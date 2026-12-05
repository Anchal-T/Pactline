import { describe, expect, it } from "vitest";
import { asId, type ActivityId } from "@pactline/domain";
import { ScheduleError } from "@pactline/schedule-engine";
import { buildScheduleImpactView, scheduleRoute, type ScheduleImpactInputs } from "./schedule.js";
import { loadSandboxScheduleImpact } from "../schedule-fixture.js";
import { networkFromRows, selectDeliveryActivity, type NetworkRows } from "../schedule-network.js";

const NOW = new Date("2026-12-01T03:30:00Z");

const BASE_ROWS: NetworkRows = {
  startDate: "2026-11-30",
  calendar: { workingWeekdays: ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"], holidays: [] },
  constraints: [],
  activities: [{ activityId: "a", durationWorkdays: 1 }, { activityId: "b", durationWorkdays: 1 }],
  dependencies: [{ predecessorId: "a", successorId: "b", type: "FS", lagWorkdays: 0 }],
};

describe("selectDeliveryActivity", () => {
  it("picks the DELIVERY activity upstream of the need, not another package's delivery listed first", () => {
    const result = selectDeliveryActivity(
      [
        { activityId: "other-delivery", type: "DELIVERY" },
        { activityId: "pump-delivery", type: "DELIVERY" },
        { activityId: "pump-install", type: "INSTALLATION" },
      ],
      [
        { predecessorId: "pump-delivery", successorId: "pump-install" },
        { predecessorId: "other-chain", successorId: "other-delivery" },
      ],
      "pump-install",
    );
    expect(result).toEqual({ ok: true, activityId: "pump-delivery" });
  });

  it("finds a delivery that feeds the need through intermediate activities", () => {
    const result = selectDeliveryActivity(
      [{ activityId: "delivery", type: "DELIVERY" }, { activityId: "inspect", type: "INSPECTION" }, { activityId: "install", type: "INSTALLATION" }],
      [{ predecessorId: "delivery", successorId: "inspect" }, { predecessorId: "inspect", successorId: "install" }],
      "install",
    );
    expect(result).toEqual({ ok: true, activityId: "delivery" });
  });

  it("rejects a need with no upstream DELIVERY activity", () => {
    const result = selectDeliveryActivity([{ activityId: "install", type: "INSTALLATION" }], [], "install");
    expect(result.ok).toBe(false);
  });

  it("rejects an ambiguous match rather than guessing", () => {
    const result = selectDeliveryActivity(
      [{ activityId: "d1", type: "DELIVERY" }, { activityId: "d2", type: "DELIVERY" }],
      [{ predecessorId: "d1", successorId: "install" }, { predecessorId: "d2", successorId: "install" }],
      "install",
    );
    expect(result.ok).toBe(false);
  });
});

describe("networkFromRows", () => {
  it("converts finish-to-start rows", () => {
    const network = networkFromRows(BASE_ROWS);
    expect(network).toMatchObject({ startDate: "2026-11-30", dependencies: [{ predecessorId: "a", successorId: "b", lagWorkdays: 0 }] });
  });

  it.each(["SS", "FF", "SF"])("rejects a %s link instead of treating it as finish-to-start", (type) => {
    const network = networkFromRows({ ...BASE_ROWS, dependencies: [{ predecessorId: "a", successorId: "b", type, lagWorkdays: 0 }] });
    expect(network).toEqual({ error: expect.stringContaining(type) });
  });

  it("rejects an unsupported constraint", () => {
    const network = networkFromRows({ ...BASE_ROWS, constraints: [{ type: "FINISH_NO_LATER_THAN", activityId: "a", date: "2026-12-01" }] });
    expect(network).toHaveProperty("error");
  });
});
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

describe("readiness buffer in the forecast", () => {
  it("delays the need activity to arrival plus buffer even when the arrival itself causes no slip", async () => {
    const inputs = await sandbox();
    // Delivery finishes on its baseline date (no delay), but a 4-workday buffer lands after the installation's planned
    // start (2026-12-30): the forecast must move installation to the usable date, while the baseline stays as planned.
    const view = buildScheduleImpactView({
      ...inputs,
      s1: null,
      need: { ...inputs.need, readinessBufferDays: 4 },
      delivery: { activityId: act("act-pump-delivery"), forecastArrival: "2026-12-28" },
    }, NOW);

    expect(view.need.forecast_usable_date).toBe("2027-01-04");
    const install = view.affected_activities.find((a) => a.activity_id === "act-pump-installation");
    expect(install).toMatchObject({ baseline_start: "2026-12-30", forecast_start: "2027-01-04", slip_workdays: 2 });
    expect(view.completion.slip_workdays).toBeGreaterThan(0);
    // The delivery does not move, but the slipping completion must not read as "No impact".
    expect(view.delivery.forecast_finish).toBe(view.delivery.baseline_finish);
    expect(view.impact).not.toBe("NONE");
    expect(view.impact).toBe("CRITICAL");
  });
});

describe("outdated S1 result", () => {
  it("withholds P(on-time) and Monte Carlo and reports why", async () => {
    const inputs = await sandbox();
    const view = buildScheduleImpactView({ ...inputs, s1: null, s1StaleReason: "Completed before the incident was reopened" }, NOW);
    expect(view.p_on_time).toBeNull();
    expect(view.monte_carlo).toBeNull();
    expect(view.s1_stale_reason).toBe("Completed before the incident was reopened");
  });

  it("reports no stale reason for a current result", async () => {
    const inputs = await sandbox();
    expect(buildScheduleImpactView(inputs, NOW).s1_stale_reason).toBeNull();
  });
});

describe("forecast horizon", () => {
  it("refuses a far-future arrival before walking the calendar", async () => {
    const inputs = await sandbox();
    const started = performance.now();
    expect(() => buildScheduleImpactView({
      ...inputs,
      s1: null,
      delivery: { ...inputs.delivery, forecastArrival: "9999-12-31" },
    }, NOW)).toThrow(ScheduleError);
    // A day-by-day scan to 9999 takes hundreds of milliseconds; the guard must return well before that.
    expect(performance.now() - started).toBeLessThan(50);
  });

  it("refuses an arrival that is not a date", async () => {
    const inputs = await sandbox();
    expect(() => buildScheduleImpactView({
      ...inputs,
      s1: null,
      delivery: { ...inputs.delivery, forecastArrival: "not-a-date" },
    }, NOW)).toThrow(ScheduleError);
  });
});

describe("loadSandboxScheduleImpact", () => {
  it("computes once and shares the result across calls", async () => {
    const [first, second] = await Promise.all([loadSandboxScheduleImpact(), loadSandboxScheduleImpact()]);
    expect(second).toBe(first);
    expect(await loadSandboxScheduleImpact()).toBe(first);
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
