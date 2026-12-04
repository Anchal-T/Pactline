// Contract for GET /api/recovery/{incident_id}/options (apps/api/src/routes/recovery.ts), validated on arrival
// so a backend change fails here rather than rendering a wrong number.
import { z } from "zod";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const kind = z.enum(["EXPEDITE_ORIGINAL", "SUBSTITUTE", "SPLIT", "RESEQUENCE", "TEMPORARY_BRIDGE"]);
const role = z.enum(["ENGINEER_OF_RECORD", "PROCUREMENT_MANAGER", "PROJECT_MANAGER"]);
const cost = z.object({ amount_minor: z.number().int(), currency: z.string() });
const p = z.number().min(0).max(1);

const option = z.object({
  option_id: z.string(),
  kind,
  lots: z.array(z.object({
    quantity: z.number(),
    po_line_id: z.string().optional(), po_line_rev: z.number().optional(),
    offer_id: z.string().optional(), offer_rev: z.number().optional(),
    config_id: z.string().optional(), config_rev: z.number().optional(),
  })),
  steps: z.array(z.string()),
  prerequisites: z.array(z.string()),
  required_approvals: z.array(role),
  completion_test: z.string(),
  cost_delta: cost.nullable(),
  usable_date_p50: date.nullable(),
  project_finish_p50: date.nullable(),
  p_on_time: p.nullable(),
  delta_p_on_time: z.number().nullable(),
  blockers: z.array(z.string()),
  risk_notes: z.array(z.string()),
  evidence: z.array(z.string()),
});

export const RecoveryOptionsSchema = z.object({
  incident_id: z.string(),
  source: z.enum(["RECORDED", "SANDBOX_FIXTURE"]),
  task: z.object({
    task_id: z.string(),
    status: z.enum(["COMPLETED", "STALE"]),
    completed_at: z.string().nullable(),
    stale_reason: z.string().nullable().optional(),
  }).nullable(),
  generated_at: z.string(),
  review_status: z.enum(["OK", "PARTIAL", "ABSTAINED", "NEEDS_HUMAN", "ERROR"]),
  handoff_question: z.string().nullable(),
  assumptions: z.array(z.string()),
  input_versions: z.record(z.union([z.string(), z.number()])),
  evidence: z.array(z.object({ ref_id: z.string(), title: z.string(), trust_tier: z.string() })),
  plan: z.object({
    incident_id: z.string(),
    target_date: date.nullable(),
    required_usable_date: date.nullable(),
    baseline: z.object({ usable_date_p50: date, project_finish_p50: date, p_on_time: p }).nullable(),
    options: z.array(option),
    eliminated: z.array(z.object({ option_id: z.string(), kind: kind.optional(), reasons: z.array(z.string()), evidence: z.array(z.string()) })),
    frontier: z.array(z.object({ option_id: z.string(), p_on_time: p, cost_delta: cost })),
    recommended: z.string().nullable(),
    explanation: z.object({ text: z.string(), provenance: z.enum(["model", "template_fallback"]) }),
  }).passthrough(),
});

export type RecoveryOptions = z.infer<typeof RecoveryOptionsSchema>;
export type RecoveryOption = RecoveryOptions["plan"]["options"][number];
export type RecoveryKind = z.infer<typeof kind>;
export type ApprovalRole = z.infer<typeof role>;

export const KIND_LABEL: Record<RecoveryKind, string> = {
  EXPEDITE_ORIGINAL: "Expedite original PO",
  SUBSTITUTE: "Substitute product",
  SPLIT: "Split fulfilment",
  RESEQUENCE: "Resequence schedule",
  TEMPORARY_BRIDGE: "Temporary bridge",
};

export const ROLE_LABEL: Record<ApprovalRole, string> = {
  PROCUREMENT_MANAGER: "Procurement manager",
  ENGINEER_OF_RECORD: "Engineer of record",
  PROJECT_MANAGER: "Project manager",
};

const DAY = 86_400_000;
/** Calendar days from `a` to `b` (both YYYY-MM-DD); positive when b is later. */
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

export function formatDate(iso: string, withYear = true): string {
  return new Date(iso + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(withYear && { year: "numeric" }), timeZone: "UTC" });
}

export function formatCost({ amount_minor, currency }: { amount_minor: number; currency: string }): string {
  const value = amount_minor / 100;
  const text = new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en-GB", { style: "currency", currency, maximumFractionDigits: 0 }).format(Math.abs(value));
  return (value > 0 ? "+" : value < 0 ? "−" : "") + text;
}

export const pct = (value: number) => `${Math.round(value * 100)}%`;

/** Signed percentage-point change, e.g. "+91 pts". */
export function points(delta: number): string {
  const value = Math.round(delta * 100);
  return `${value > 0 ? "+" : value < 0 ? "−" : "±"}${Math.abs(value)} pts`;
}

/** How a projected usable date sits against the required one, in calendar days. */
export function slackLabel(usable: string, required: string): { text: string; late: boolean } {
  const days = daysBetween(required, usable);
  if (days === 0) return { text: "on the required date", late: false };
  return days > 0 ? { text: `${days} d after required`, late: true } : { text: `${-days} d before required`, late: false };
}
