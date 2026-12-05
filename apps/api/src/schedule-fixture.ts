// SANDBOX FIXTURE. Inputs for the schedule impact view when the API runs without a database.
// The baseline schedule, need and PO line come from data/fixtures; the delay is the vendor's revised arrival in
// demo-events/01-vendor-delay.json. Impact, dates and S1 probabilities are computed here, never written by hand.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { assessDeliveryRisk, type DeliveryRiskSnapshot } from "@pactline/agent-workers";
import { asId, type ActivityId, type MaterialNeedId, type POLineId } from "@pactline/domain";
import type { ScheduleNetwork, Weekday } from "@pactline/schedule-engine";
import { SANDBOX_AS_OF, SANDBOX_INCIDENT_ID } from "./recovery-fixture.js";
import type { ScheduleImpactInputs, S1Probability } from "./routes/schedule.js";
import { selectDeliveryActivity } from "./schedule-network.js";

const FIXTURE_DIR = fileURLToPath(
  existsSync(new URL("../data/fixtures/project-schedule.json", import.meta.url))
    ? new URL("../data/fixtures/", import.meta.url)
    : new URL("../../../data/fixtures/", import.meta.url),
);

const SANDBOX_PO_LINE_ID = "pol-pump-001";
const SANDBOX_PACKAGE_ID = "pkg-pump-chw-001";
const SANDBOX_SCHEDULE_REVISION = "sandbox-schedule-baseline-rev-1";

interface FixtureSchedule {
  start_date: string;
  calendar: { working_weekdays: string[]; holidays: string[] };
  constraints: Array<{ activity_id: string; type: string; date: string }>;
  activities: Array<{ id: string; name: string; type: string; duration_workdays: number }>;
  dependencies: Array<{ predecessor_id: string; successor_id: string; type: string }>;
}

interface FixturePackages {
  material_needs: Array<{ id: string; package_id: string; activity_id: string; required_usable_date: string; readiness_buffer_days: number }>;
  fulfillment_allocations: Array<{ po_line_id: string; material_need_id: string; status: string }>;
}

interface FixtureEvent {
  type: string;
  subject_id: string;
  payload: { revised_arrival_date?: string };
}

let cached: Promise<ScheduleImpactInputs> | null = null;

/**
 * The sandbox impact inputs, computed once per process. Concurrent callers share the first calculation, so the seeded
 * S1 simulation is not repeated on every request. A failed computation is not cached.
 */
export function loadSandboxScheduleImpact(): Promise<ScheduleImpactInputs> {
  cached ??= computeSandboxScheduleImpact().catch((error: unknown) => {
    cached = null;
    throw error;
  });
  return cached;
}

/** Builds the sandbox impact inputs and the S1 probability from the fixture files (deterministic, seeded). */
async function computeSandboxScheduleImpact(): Promise<ScheduleImpactInputs> {
  const schedule = JSON.parse(await readFile(`${FIXTURE_DIR}project-schedule.json`, "utf8")) as FixtureSchedule;
  const packages = JSON.parse(await readFile(`${FIXTURE_DIR}equipment-packages.json`, "utf8")) as FixturePackages;
  const event = JSON.parse(await readFile(`${FIXTURE_DIR}demo-events/01-vendor-delay.json`, "utf8")) as FixtureEvent;
  if (event.type !== "VendorCommitmentChanged" || event.subject_id !== SANDBOX_PO_LINE_ID || !event.payload.revised_arrival_date) {
    throw new Error("The sandbox vendor-delay event does not name a revised arrival for the sandbox PO line");
  }

  const allocation = packages.fulfillment_allocations.find((a) => a.po_line_id === SANDBOX_PO_LINE_ID && a.status === "ACTIVE");
  const need = packages.material_needs.find((n) => n.id === allocation?.material_need_id && n.package_id === SANDBOX_PACKAGE_ID);
  if (!need) throw new Error("The sandbox PO line has no active material need");

  const delivery = selectDeliveryActivity(
    schedule.activities.map((a) => ({ activityId: a.id, type: a.type })),
    schedule.dependencies.map((d) => ({ predecessorId: d.predecessor_id, successorId: d.successor_id })),
    need.activity_id,
  );
  if (!delivery.ok) throw new Error(`The sandbox schedule: ${delivery.reason}`);

  const network: ScheduleNetwork = {
    startDate: schedule.start_date,
    calendar: { workingWeekdays: schedule.calendar.working_weekdays as Weekday[], holidays: schedule.calendar.holidays },
    activities: schedule.activities.map((a) => ({ id: asId<ActivityId>(a.id), durationWorkdays: a.duration_workdays })),
    dependencies: schedule.dependencies.map((d) => ({
      predecessorId: asId<ActivityId>(d.predecessor_id), successorId: asId<ActivityId>(d.successor_id), lagWorkdays: 0,
    })),
    constraints: schedule.constraints.map((c) => ({ type: "START_NO_EARLIER_THAN" as const, activityId: asId<ActivityId>(c.activity_id), date: c.date })),
  };
  const names = new Map(schedule.activities.map((a) => [a.id, a.name]));
  const needInput = {
    materialNeedId: need.id, activityId: asId<ActivityId>(need.activity_id),
    requiredUsableDate: need.required_usable_date, readinessBufferDays: need.readiness_buffer_days,
  };
  const forecastArrival = event.payload.revised_arrival_date;

  return {
    incidentId: SANDBOX_INCIDENT_ID,
    source: "SANDBOX_FIXTURE",
    scheduleRevisionId: SANDBOX_SCHEDULE_REVISION,
    network,
    names,
    delivery: { activityId: asId<ActivityId>(delivery.activityId), forecastArrival },
    need: needInput,
    s1: runSandboxS1(network, needInput, forecastArrival),
  };
}

/** The real S1 delivery-risk assessment over the sandbox snapshot. Seeded and fixed-clock, so the result is stable. */
function runSandboxS1(network: ScheduleNetwork, need: ScheduleImpactInputs["need"], forecastArrival: string): S1Probability {
  const snapshot: DeliveryRiskSnapshot = {
    network,
    // The fixture carries no PO line version; 0 marks it as unversioned in the pin.
    poLineVersion: 0,
    needs: [{ id: asId<MaterialNeedId>(need.materialNeedId), activityId: need.activityId, requiredUsableDate: need.requiredUsableDate, readinessBufferDays: need.readinessBufferDays }],
    evidence: [],
    forecastArrivalDate: forecastArrival,
  };
  const envelope = assessDeliveryRisk(
    { po_line_id: asId<POLineId>(SANDBOX_PO_LINE_ID), schedule_rev: SANDBOX_SCHEDULE_REVISION, revised_forecast_date: forecastArrival },
    snapshot,
    () => SANDBOX_AS_OF,
  );
  return {
    task_id: null,
    generated_at: envelope.generated_at,
    p_on_time: envelope.result.p_on_time,
    project_finish_p50: envelope.result.project_finish_p50,
    project_finish_p80: envelope.result.project_finish_p80,
    iterations: envelope.result.simulation.iterations,
  };
}
