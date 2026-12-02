import { describe, expect, it } from "vitest";
import { asId, type ActivityId, type MaterialNeedId, type SourceRef } from "@pactline/domain";
import { assessDeliveryRisk, DeliveryRiskInputSchema, DeliveryRiskResultSchema, type DeliveryRiskSnapshot } from "./index.js";
import type { ScheduleNetwork } from "@pactline/schedule-engine";

const fixedNow = () => new Date("2027-01-04T09:00:00.000Z");
const weekdays = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"] as const;
const ref: SourceRef = {
  ref_id: "schedule-1", kind: "derived", uri: "urn:pactline:schedule:rev-7", title: "Schedule revision 7",
  retrieved_at: "2027-01-04T09:00:00.000Z", locator: {}, excerpt: "", trust_tier: "derived",
};

function fixture(options: { activities?: { id: string; durationWorkdays: number }[]; dependencies?: { predecessorId: ActivityId; successorId: ActivityId }[]; needActivity?: string; needDate?: string; buffer?: number; forecast?: string | null; distributions?: DeliveryRiskSnapshot["activityDistributions"] } = {}) {
  const activities = options.activities ?? [{ id: "install", durationWorkdays: 2 }, { id: "commission", durationWorkdays: 2 }];
  const network: ScheduleNetwork = {
    startDate: "2027-01-04", calendar: { workingWeekdays: weekdays, holidays: ["2027-01-06"] },
    activities: activities.map((a) => ({ id: asId<ActivityId>(a.id), durationWorkdays: a.durationWorkdays })),
    dependencies: options.dependencies ?? [{ predecessorId: asId<ActivityId>("install"), successorId: asId<ActivityId>("commission") }],
  };
  const snapshot: DeliveryRiskSnapshot = {
    network, poLineVersion: 3,
    needs: [{ id: asId<MaterialNeedId>("need-1"), activityId: asId<ActivityId>(options.needActivity ?? "install"),
      requiredUsableDate: options.needDate ?? "2027-01-20", readinessBufferDays: options.buffer ?? 0 }],
    evidence: [ref], forecastArrivalDate: options.forecast ?? "2027-01-11", activityDistributions: options.distributions,
  };
  return { snapshot, network };
}

const input = (extra: Record<string, unknown> = {}) => ({ po_line_id: "po-line-1", schedule_rev: "sched-7", ...extra });

describe("assessDeliveryRisk", () => {
  it("applies the work calendar and readiness buffer to the affected activity", () => {
    const { snapshot } = fixture({ forecast: "2027-01-05", buffer: 2 });
    const assessed = assessDeliveryRisk(input(), snapshot, fixedNow);
    expect(assessed.status, assessed.assumptions.join("; ")).toBe("OK");
    const result = assessed.result;
    expect(result.needs[0]).toMatchObject({ required_usable_date: "2027-01-20", forecast_usable_date: "2027-01-08" });
    // Jan 6 is a holiday; the two readiness workdays after arrival Jan 5 are Jan 7 and Jan 8.
  });

  it("distinguishes a missed material need date from project criticality absorbed by float", () => {
    const { snapshot } = fixture({
      forecast: "2027-01-08", needDate: "2027-01-04",
      activities: [{ id: "install", durationWorkdays: 2 }, { id: "commission", durationWorkdays: 2 }, { id: "independent-long-path", durationWorkdays: 10 }],
    });
    const assessed = assessDeliveryRisk(input({ target_date: "2027-01-20" }), snapshot, fixedNow);
    expect(assessed.status, assessed.assumptions.join("; ")).toBe("OK");
    const result = assessed.result;
    expect(result.needs[0]?.probability_meet_need).toBe(0);
    expect(result.needs[0]?.impact_class).toBe("FLOAT_ABSORBED");
    expect(result.p_on_time).toBe(1);
  });

  it("counts predecessor slip for each downstream need linked to the same PO line", () => {
    const { snapshot } = fixture({ forecast: "2027-01-05" });
    const assessed = assessDeliveryRisk(input({ target_date: "2027-01-11", iterations: 100 }), {
      ...snapshot,
      needs: [...snapshot.needs, {
        id: asId<MaterialNeedId>("need-commission"),
        activityId: asId<ActivityId>("commission"),
        requiredUsableDate: "2027-01-07",
        readinessBufferDays: 0,
      }],
    }, fixedNow);

    expect(assessed.status).toBe("OK");
    expect(assessed.result.affected_activities).toContainEqual(expect.objectContaining({
      activity_id: "commission", baseline_start: "2027-01-07", projected_start: "2027-01-08",
    }));
    expect(assessed.result.needs[1]).toMatchObject({
      material_need_id: "need-commission",
      forecast_usable_date: "2027-01-05",
      impact_class: "WARNING",
      float_workdays: 1,
      float_consumed_workdays: 1,
    });
  });

  it("compares recovery scenarios against the same fixed project deadline", () => {
    const { snapshot } = fixture({ forecast: "2027-01-12", needDate: "2027-01-07" });
    const assessed = assessDeliveryRisk(input({
      target_date: "2027-01-08",
      recovery_options: [{ id: "expedite", label: "Expedite", kind: "EXPEDITE", forecast_arrival_date: "2027-01-05" }],
    }), snapshot, fixedNow);
    expect(assessed.status, assessed.assumptions.join("; ")).toBe("OK");
    const result = assessed.result;
    const option = result.recovery_scenarios[0]!;
    expect(result.p_on_time).not.toBeNull();
    if (result.p_on_time === null) throw new Error("successful assessment must include on-time probability");
    expect(option.p_on_time).toBeGreaterThan(result.p_on_time);
    expect(option.delta_p_on_time).toBeCloseTo(option.p_on_time - result.p_on_time, 10);
  });

  it("repeats seeded Monte Carlo outputs and reports its seed and iteration count", () => {
    const distributions = [{ activityId: asId<ActivityId>("install"), type: "TRIANGULAR" as const, optimistic: 1, mostLikely: 2, pessimistic: 5 }];
    const { snapshot } = fixture({ distributions });
    const a = assessDeliveryRisk(input({ seed: 127, iterations: 400 }), snapshot, fixedNow);
    const b = assessDeliveryRisk(input({ seed: 127, iterations: 400 }), snapshot, fixedNow);
    expect(a.status, a.assumptions.join("; ")).toBe("OK");
    expect(b.status, b.assumptions.join("; ")).toBe("OK");
    expect(a.result).toMatchObject({ project_finish_p50: b.result.project_finish_p50, project_finish_p80: b.result.project_finish_p80, p_on_time: b.result.p_on_time });
    expect(a.result.simulation).toMatchObject({ seed: 127, iterations: 400 });
    expect(DeliveryRiskResultSchema.safeParse(a.result).success).toBe(true);
  });

  it("keeps idempotency stable across evidence retrieval timestamps but changes it when forecast facts or PO version drift", () => {
    const { snapshot } = fixture();
    const first = assessDeliveryRisk(input(), snapshot, fixedNow);
    const reread = assessDeliveryRisk(input(), {
      ...snapshot,
      evidence: [{ ...ref, retrieved_at: "2027-01-05T09:00:00.000Z" }],
    }, fixedNow);
    const changedForecast = assessDeliveryRisk(input(), { ...snapshot, forecastArrivalDate: "2027-01-12" }, fixedNow);
    const changedPoVersion = assessDeliveryRisk(input(), { ...snapshot, poLineVersion: snapshot.poLineVersion + 1 }, fixedNow);

    expect(reread.idempotency_key).toBe(first.idempotency_key);
    expect(changedForecast.idempotency_key).not.toBe(first.idempotency_key);
    expect(changedPoVersion.idempotency_key).not.toBe(first.idempotency_key);
  });

  it("applies ADD and REMOVE resequencing edits against one deadline without mutating the baseline schedule", () => {
    const network: ScheduleNetwork = {
      startDate: "2027-01-04", calendar: { workingWeekdays: weekdays, holidays: [] },
      activities: [
        { id: asId<ActivityId>("procure"), durationWorkdays: 3 },
        { id: asId<ActivityId>("install"), durationWorkdays: 2 },
        { id: asId<ActivityId>("commission"), durationWorkdays: 1 },
      ],
      dependencies: [{ predecessorId: asId<ActivityId>("procure"), successorId: asId<ActivityId>("install") }],
    };
    const snapshot: DeliveryRiskSnapshot = {
      network, poLineVersion: 9,
      needs: [{ id: asId<MaterialNeedId>("need-resequence"), activityId: asId<ActivityId>("procure"),
        requiredUsableDate: "2027-01-08", readinessBufferDays: 0 }],
      evidence: [ref], forecastArrivalDate: "2027-01-08",
    };
    const baselineBefore = structuredClone(network);
    const assessed = assessDeliveryRisk(input({
      seed: 42, iterations: 400, target_date: "2027-01-12",
      recovery_options: [
        { id: "parallel-install", label: "Remove procurement gate", kind: "RESEQUENCE", dependency_overrides: [
          { predecessor_activity_id: "procure", successor_activity_id: "install", action: "REMOVE" },
        ] },
        { id: "sequence-commission", label: "Add install sequence", kind: "RESEQUENCE", dependency_overrides: [
          { predecessor_activity_id: "install", successor_activity_id: "commission", action: "ADD" },
        ] },
      ],
    }), snapshot, fixedNow);

    expect(assessed.status, assessed.assumptions.join("; ")).toBe("OK");
    expect(assessed.result.target_date).toBe("2027-01-12");
    expect(snapshot.network).toEqual(baselineBefore);
    const remove = assessed.result.recovery_scenarios.find((scenario) => scenario.id === "parallel-install");
    const add = assessed.result.recovery_scenarios.find((scenario) => scenario.id === "sequence-commission");
    expect(remove).toBeDefined();
    expect(add).toBeDefined();
    expect(remove!.delta_p_on_time).toBeGreaterThan(0);
    expect(remove!.delta_p_on_time).toBeCloseTo(remove!.p_on_time - assessed.result.p_on_time!, 10);
    expect(add!.delta_p_on_time).toBeCloseTo(add!.p_on_time - assessed.result.p_on_time!, 10);
  });

  it("abstains when a forecast or usable linked schedule is unavailable", () => {
    const { snapshot } = fixture();
    expect(assessDeliveryRisk(input({ revised_forecast_date: null }), snapshot, fixedNow).status).toBe("ABSTAINED");
    expect(assessDeliveryRisk(input(), null, fixedNow).status).toBe("ABSTAINED");
  });

  it("hands malformed cyclic schedules to a human without claiming a risk result", () => {
    const cycle = fixture({
      activities: [{ id: "install", durationWorkdays: 1 }, { id: "commission", durationWorkdays: 1 }],
      dependencies: [
        { predecessorId: asId<ActivityId>("install"), successorId: asId<ActivityId>("commission") },
        { predecessorId: asId<ActivityId>("commission"), successorId: asId<ActivityId>("install") },
      ],
    });
    const result = assessDeliveryRisk(input(), cycle.snapshot, fixedNow);
    expect(result.status).toBe("ABSTAINED");
    expect(result.handoff?.reason_code).toBe("OUT_OF_DOMAIN");
    expect(result.result.needs).toHaveLength(0);
  });

  it("validates bounded input dates and never mutates the supplied snapshot or invokes a model", () => {
    expect(DeliveryRiskInputSchema.safeParse(input({ revised_forecast_date: "2027-02-30" })).success).toBe(false);
    const { snapshot } = fixture();
    const before = structuredClone(snapshot);
    const result = assessDeliveryRisk(input(), snapshot, fixedNow);
    expect(snapshot).toEqual(before);
    expect(result.evidence).toEqual([ref]);
    expect(result.model_usage).toEqual([]);
  });
});
