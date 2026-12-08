// SANDBOX FIXTURE. The demo incident shown when the API runs without a database. Its id matches the
// fixtures used by approvals, schedule impact, recovery, compliance and vendor commitments, so the whole
// demo reads as one story. Dates are synthetic.
import { SANDBOX_INCIDENT_ID } from "./recovery-fixture.js";

const NEED_DATE = "2027-01-15";
const CREATED = "2026-11-28T09:14:00Z";
const UPDATED = "2026-12-01T03:30:00Z";

function daysUntilNeed(needDate: string, now: Date): number {
  return Math.ceil((Date.parse(`${needDate}T00:00:00Z`) - now.getTime()) / 86_400_000);
}

export function sandboxIncidentSummary(now: Date = new Date()) {
  return {
    id: SANDBOX_INCIDENT_ID,
    project_id: "proj-hvac-demo-001",
    package_id: "pkg-pump-chw-001",
    package_name: "CHW Pump Package — Building A",
    equipment_type: "CENTRIFUGAL_PUMP",
    material_need_id: "need-pump-chw-001",
    required_qty: 2,
    status: "AWAITING_APPROVAL",
    severity: "CRITICAL",
    owner: "procurement-manager",
    next_review_at: "2026-12-03T09:00:00Z",
    need_date: NEED_DATE,
    days_until_need: daysUntilNeed(NEED_DATE, now),
    // The S1 delivery-risk result for this incident lives behind /api/schedule/impact; the list leaves
    // p_on_time unmodelled rather than inventing a number.
    p_on_time: null,
    p_on_time_stale: false,
    confidence: null,
    synthetic: true,
    created_at: CREATED,
    updated_at: UPDATED,
  };
}

export function sandboxIncidentDetail(now: Date = new Date()) {
  return {
    ...sandboxIncidentSummary(now),
    timeline: [
      {
        id: "tl-001",
        timestamp: "2026-11-28T09:14:00Z",
        type: "event",
        summary: "Vendor forecast revised: promised arrival moved from 2027-01-08 to 2027-01-20",
        source_link: "sandbox://events/pump-forecast-001-v2",
      },
      {
        id: "tl-002",
        timestamp: "2026-11-29T11:02:00Z",
        type: "finding",
        summary: "Schedule impact assessed: CRITICAL — usable date 2027-01-15 is at risk",
        confidence: "HIGH",
      },
      {
        id: "tl-003",
        timestamp: "2026-11-30T06:00:00Z",
        type: "finding",
        summary: "Compliance check: substitute Bell & Gossett 1510-3x4-10 passes all mandatory requirements",
        confidence: "HIGH",
      },
      {
        id: "tl-004",
        timestamp: "2026-12-01T03:30:00Z",
        type: "approval",
        summary: "Recovery plan drafted: 6 options evaluated, substitute + expedited freight ranked best",
        metadata: { plan_revision: "plan-inc-demo-001-rev3" },
      },
    ],
    current_plan: {
      plan_id: "plan-inc-demo-001",
      version: 3,
      steps: [
        { step_id: "step-001", description: "Approve substitute pump configuration", status: "AWAITING_APPROVAL", assigned_to: "engineer-of-record" },
        { step_id: "step-002", description: "Approve budget increase for substitute", status: "AWAITING_APPROVAL", assigned_to: "project-manager" },
        { step_id: "step-003", description: "Book expedited freight once approved", status: "PENDING", assigned_to: "procurement" },
        { step_id: "step-004", description: "Confirm vendor ship date and inspect on receipt", status: "PENDING", assigned_to: "receiving" },
      ],
      changes_from_previous: {
        added: ["step-003"],
        removed: [],
        changed: ["step-001", "step-002"],
      },
    },
  };
}

// ---- Additional sandbox incidents ---------------------------------------------------------------------------------
// Extra list rows so the dashboard reads as a live portfolio. Only inc-demo-001 has the full cross-route fixture
// story (approvals, schedule impact, recovery, compliance, vendor commitments); the rest get a generated detail.

interface ExtraIncident {
  id: string;
  package_id: string;
  package_name: string;
  equipment_type: string;
  material_need_id: string;
  required_qty: number;
  status: string;
  severity: string;
  owner: string;
  next_review_at: string;
  need_date: string;
  created_at: string;
  updated_at: string;
  event_summary: string;
}

const EXTRA_INCIDENTS: ExtraIncident[] = [
  {
    id: "inc-demo-002",
    package_id: "pkg-ahu-b-003",
    package_name: "AHU-3 Supply Fan Package — Building B",
    equipment_type: "AIR_HANDLING_UNIT",
    material_need_id: "need-ahu-b-003",
    required_qty: 1,
    status: "INVESTIGATING",
    severity: "WARNING",
    owner: "procurement-engineer",
    next_review_at: "2026-12-09T14:00:00Z",
    need_date: "2027-02-01",
    created_at: "2026-12-04T08:41:00Z",
    updated_at: "2026-12-07T16:20:00Z",
    event_summary: "Vendor confirmed supply fan wheel casting is 3 weeks behind schedule",
  },
  {
    id: "inc-demo-003",
    package_id: "pkg-boiler-pumps-002",
    package_name: "Boiler Feed Pump Skid — Plant Room 1",
    equipment_type: "CENTRIFUGAL_PUMP",
    material_need_id: "need-boiler-pumps-002",
    required_qty: 3,
    status: "EXECUTING",
    severity: "CRITICAL",
    owner: "procurement-manager",
    next_review_at: "2026-12-08T11:00:00Z",
    need_date: "2027-01-28",
    created_at: "2026-11-30T10:05:00Z",
    updated_at: "2026-12-06T09:45:00Z",
    event_summary: "Expedited freight booked; vendor committed to 2027-01-12 ship date",
  },
  {
    id: "inc-demo-004",
    package_id: "pkg-switchgear-001",
    package_name: "Main Switchgear Lineup — Level 2",
    equipment_type: "SWITCHGEAR",
    material_need_id: "need-switchgear-001",
    required_qty: 1,
    status: "AWAITING_APPROVAL",
    severity: "WARNING",
    owner: "procurement-manager",
    next_review_at: "2026-12-10T09:00:00Z",
    need_date: "2027-03-10",
    created_at: "2026-12-02T13:22:00Z",
    updated_at: "2026-12-05T15:10:00Z",
    event_summary: "Alternate breaker manufacturer quote received; awaiting technical acceptance",
  },
  {
    id: "inc-demo-005",
    package_id: "pkg-chiller-roof-001",
    package_name: "Rooftop Chiller Package — Tower C",
    equipment_type: "CHILLER",
    material_need_id: "need-chiller-roof-001",
    required_qty: 2,
    status: "MITIGATED",
    severity: "CRITICAL",
    owner: "procurement-manager",
    next_review_at: "2026-12-12T10:00:00Z",
    need_date: "2027-01-20",
    created_at: "2026-11-20T08:00:00Z",
    updated_at: "2026-12-03T12:00:00Z",
    event_summary: "Compressor delay absorbed by float; alternate unit confirmed on site early",
  },
  {
    id: "inc-demo-006",
    package_id: "pkg-instrumentation-004",
    package_name: "BMS Instrumentation Package — Floors 4-6",
    equipment_type: "INSTRUMENTATION",
    material_need_id: "need-instrumentation-004",
    required_qty: 40,
    status: "DETECTED",
    severity: "FLOAT_ABSORBED",
    owner: "procurement-engineer",
    next_review_at: "2026-12-15T09:00:00Z",
    need_date: "2027-04-01",
    created_at: "2026-12-06T07:30:00Z",
    updated_at: "2026-12-06T07:30:00Z",
    event_summary: "Sensor lead time extended by 10 days; schedule float absorbs the delay",
  },
  {
    id: "inc-demo-007",
    package_id: "pkg-fire-pump-001",
    package_name: "Fire Pump Package — Podium Level",
    equipment_type: "FIRE_PUMP",
    material_need_id: "need-fire-pump-001",
    required_qty: 1,
    status: "BLOCKED",
    severity: "CRITICAL",
    owner: "procurement-manager",
    next_review_at: "2026-12-07T08:00:00Z",
    need_date: "2026-12-20",
    created_at: "2026-11-15T09:00:00Z",
    updated_at: "2026-12-01T18:00:00Z",
    event_summary: "Certified fire pump assembly on allocation hold; no confirmed ship date",
  },
];

function extraSummary(e: ExtraIncident, now: Date) {
  return {
    id: e.id,
    project_id: "proj-hvac-demo-001",
    package_id: e.package_id,
    package_name: e.package_name,
    equipment_type: e.equipment_type,
    material_need_id: e.material_need_id,
    required_qty: e.required_qty,
    status: e.status,
    severity: e.severity,
    owner: e.owner,
    next_review_at: e.next_review_at,
    need_date: e.need_date,
    days_until_need: daysUntilNeed(e.need_date, now),
    p_on_time: null,
    p_on_time_stale: false,
    confidence: null,
    synthetic: true,
    created_at: e.created_at,
    updated_at: e.updated_at,
  };
}

/** Every sandbox incident summary, demo story first. */
export function sandboxIncidentSummaries(now: Date = new Date()) {
  return [sandboxIncidentSummary(now), ...EXTRA_INCIDENTS.map((e) => extraSummary(e, now))];
}

/** Detail for any sandbox incident id: the full story for inc-demo-001, a generated timeline for the rest. */
export function sandboxIncidentDetailFor(id: string, now: Date = new Date()) {
  if (id === SANDBOX_INCIDENT_ID) return sandboxIncidentDetail(now);
  const extra = EXTRA_INCIDENTS.find((e) => e.id === id);
  if (!extra) return null;
  return {
    ...extraSummary(extra, now),
    timeline: [
      {
        id: `${id}-tl-001`,
        timestamp: extra.created_at,
        type: "event",
        summary: extra.event_summary,
        source_link: `sandbox://events/${id}`,
      },
      {
        id: `${id}-tl-002`,
        timestamp: extra.updated_at,
        type: "finding",
        summary: "Operator review scheduled; mitigation options under evaluation",
        confidence: "MEDIUM",
      },
    ],
  };
}
