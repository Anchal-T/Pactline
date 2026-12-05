// Contract for GET /api/schedule/impact/{incident_id} (apps/api/src/routes/schedule.ts), validated on arrival so a
// backend change fails here rather than rendering a wrong number.
import { z } from "zod";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const probability = z.number().min(0).max(1);

export const ScheduleImpactSchema = z.object({
  incident_id: z.string(),
  source: z.enum(["RECORDED", "SANDBOX_FIXTURE"]),
  schedule_revision_id: z.string(),
  generated_at: z.string(),
  impact: z.enum(["NONE", "FLOAT_ABSORBED", "WARNING", "CRITICAL"]),
  delivery: z.object({
    activity_id: z.string(), activity_name: z.string(), baseline_finish: date, forecast_finish: date,
  }),
  need: z.object({
    material_need_id: z.string(), activity_id: z.string(), required_usable_date: date,
    readiness_buffer_days: z.number().int(), forecast_usable_date: date, usable_date_met: z.boolean(),
  }),
  completion: z.object({ baseline: date, forecast: date, slip_workdays: z.number().int() }),
  critical_path: z.array(z.string()),
  affected_activities: z.array(z.object({
    activity_id: z.string(), name: z.string(), baseline_start: date, baseline_finish: date,
    forecast_start: date, forecast_finish: date, slip_workdays: z.number().int(),
    total_float_workdays: z.number().int(), float_consumed_workdays: z.number().int(), is_critical: z.boolean(),
  })),
  /** Null when no S1 delivery-risk result is recorded: the UI shows "not modelled". */
  p_on_time: probability.nullable(),
  monte_carlo: z.object({
    task_id: z.string().nullable(), generated_at: z.string(), runs: z.number().int(),
    p50_completion: date.nullable(), p80_completion: date.nullable(),
  }).nullable(),
  /** Set when the latest S1 result is outdated (revisions drifted or the incident reopened): its numbers are withheld. */
  s1_stale_reason: z.string().nullable(),
});

export type ScheduleImpact = z.infer<typeof ScheduleImpactSchema>;
