import { z } from "zod";

/**
 * Recovery option with schedule impact and cost
 */
export const RecoveryOptionSchema = z.object({
  option_id: z.string(),
  kind: z.enum([
    "EXPEDITE_CURRENT",
    "ALTERNATIVE_PRODUCT", 
    "ALTERNATIVE_VENDOR",
    "SCHEDULE_MITIGATION",
    "WAIVER"
  ]),
  description: z.string(),
  expected_usable_date_p50: z.string().date(),
  expected_usable_date_p80: z.string().date(),
  p_on_time: z.number().min(0).max(1),
  cost_delta_usd: z.number().nullable(),
  lead_time_days: z.number().min(0).nullable(),
  confidence: z.enum(["CERTAIN", "PROBABLE", "POSSIBLE", "INSUFFICIENT_EVIDENCE"]),
  constraints_satisfied: z.array(z.string()),
  constraints_failed: z.array(z.string()),
  constraints_unknown: z.array(z.string()),
  evidence_refs: z.array(z.string()),
  blocking_approvals: z.array(z.enum([
    "TECHNICAL_SUBSTITUTION",
    "COST_INCREASE", 
    "VENDOR_CHANGE",
    "SCHEDULE_BASELINE_CHANGE",
    "WAIVER"
  ])),
  next_steps: z.array(z.string()),
});

export type RecoveryOption = z.infer<typeof RecoveryOptionSchema>;

/**
 * Recovery plan result
 */
export const RecoveryPlanResultSchema = z.object({
  recommended_option_id: z.string(),
  recommendation_reason: z.string(),
  all_options: z.array(RecoveryOptionSchema),
  eliminated_options: z.array(z.object({
    option_id: z.string(),
    reason: z.string(),
  })),
  pareto_frontier: z.array(z.string()).describe("Option IDs on the P(on-time) vs cost frontier"),
  follow_up_drafts: z.array(z.object({
    recipient: z.string(),
    subject: z.string(),
    body: z.string(),
    grounded_values: z.record(z.string()),
  })),
});

export type RecoveryPlanResult = z.infer<typeof RecoveryPlanResultSchema>;

/**
 * Input to recovery planner
 */
export const PlanRecoveryInputSchema = z.object({
  incident_id: z.string(),
  material_need_id: z.string(),
  required_usable_date: z.string().date(),
  required_qty: z.number().positive(),
  current_forecast_arrival: z.string().date().nullable(),
  schedule_float_days: z.number().min(0).nullable(),
  critical_path: z.boolean(),
  vendor_id: z.string().nullable(),
  product_config_id: z.string().nullable(),
  budget_usd: z.number().positive().nullable(),
  constraints: z.array(z.string()),
  candidate_options: z.array(RecoveryOptionSchema).default([]),
});

export type PlanRecoveryInput = z.infer<typeof PlanRecoveryInputSchema>;
