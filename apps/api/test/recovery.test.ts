import { afterEach, beforeEach, expect, it } from "vitest";
import { recoveryRoute, type RecoveryOptionsView } from "../src/routes/recovery.js";

const saved = process.env.DATABASE_URL;
beforeEach(() => { delete process.env.DATABASE_URL; });
afterEach(() => { if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved; });

it("serves the planner's structured comparison for the sandbox incident", async () => {
  const res = await recoveryRoute.request("/inc-demo-001/options");
  expect(res.status).toBe(200);
  const body = await res.json() as RecoveryOptionsView;
  const { plan } = body;
  expect(body).toMatchObject({ source: "SANDBOX_FIXTURE", task: null, incident_id: "inc-demo-001" });

  // Hard constraints first: a mandatory FAIL and a mandatory UNKNOWN are eliminated with their reasons.
  expect(plan.eliminated).toEqual(expect.arrayContaining([
    expect.objectContaining({ option_id: "opt-substitute-b", reasons: [expect.stringContaining("head-at-duty")] }),
    expect.objectContaining({ option_id: "opt-substitute-c", reasons: [expect.stringContaining("motor-rated-power")] }),
  ]));
  expect(plan.options.map((option) => option.kind)).toEqual(["EXPEDITE_ORIGINAL", "SUBSTITUTE", "SPLIT", "RESEQUENCE"]);

  // No invented numbers: the unconfirmed expedite has no projected date or probability, only a blocker.
  const expedite = plan.options.find((option) => option.option_id === "opt-expedite")!;
  expect(expedite).toMatchObject({ usable_date_p50: null, p_on_time: null, blockers: [expect.stringContaining("arrival estimate")] });
  const resequence = plan.options.find((option) => option.option_id === "opt-resequence")!;
  expect(resequence.required_approvals).toEqual(["PROJECT_MANAGER"]);

  // Ranking second: only unblocked, costed, simulated options reach the frontier and the recommendation.
  expect(plan.frontier.every((point) => !["opt-expedite", "opt-resequence"].includes(point.option_id))).toBe(true);
  expect(plan.recommended).toBe("opt-substitute-a");
  const substitute = plan.options.find((option) => option.option_id === "opt-substitute-a")!;
  expect(substitute.usable_date_p50! <= plan.required_usable_date!).toBe(true);
  expect(substitute.p_on_time!).toBeGreaterThan(plan.baseline!.p_on_time);
});

it("returns 404 rather than inventing options for an incident with no plan", async () => {
  const res = await recoveryRoute.request("/inc-unknown/options");
  expect(res.status).toBe(404);
});
