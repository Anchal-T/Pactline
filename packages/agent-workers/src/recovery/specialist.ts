/**
 * S6 Recovery Planner specialist implementation
 */

import { specialistResultSchema, type SpecialistResult, type Finding, type Confidence, type Status } from "@pactline/domain";
import { analyzeDelay, type ScheduleNetwork } from "@pactline/schedule-engine";
import { generateExpediteFollowUp, generateApprovalRequest, type EmailDraft } from "./drafts.js";
import { rankOptions, selectRecommendation, calculateParetoFrontier, type RankingCriteria } from "./ranking.js";
import { 
  PlanRecoveryInputSchema, 
  RecoveryPlanResultSchema,
  type PlanRecoveryInput, 
  type RecoveryPlanResult,
  type RecoveryOption 
} from "./types.js";

export const RECOVERY_PLANNER_SPECIALIST = "recovery_planner";
export const RECOVERY_PLANNER_VERSION = "1.0.0";

export interface RecoveryPlannerDeps {
  getSchedule(projectId: string): Promise<ScheduleNetwork | null>;
  getProductDescription(configId: string): Promise<string>;
  getVendorName(vendorId: string): Promise<string>;
  now: () => Date;
}

export const RecoveryPlanEnvelopeSchema = specialistResultSchema(RecoveryPlanResultSchema);

/**
 * Plan recovery by ranking options and generating follow-up drafts
 */
export async function planRecovery(
  rawInput: PlanRecoveryInput,
  deps: RecoveryPlannerDeps
): Promise<SpecialistResult<RecoveryPlanResult>> {
  const input = PlanRecoveryInputSchema.parse(rawInput);
  const now = deps.now();
  
  // Define ranking criteria
  const criteria: RankingCriteria = {
    min_p_on_time: 0.5, // Require at least 50% probability
    max_cost_delta_usd: input.budget_usd,
    prefer_current_vendor: true,
    require_all_constraints: false, // Allow options with some failed constraints for transparency
  };
  
  // Rank all candidate options
  const ranked = rankOptions(input.candidate_options, criteria);
  
  // Calculate Pareto frontier
  const frontierIds = calculateParetoFrontier(input.candidate_options);
  
  // Select recommendation
  const recommendation = selectRecommendation(ranked);
  
  if (!recommendation) {
    // No viable options
    const confidence: Confidence = {
      score: 0.1,
      method: "deterministic",
      evidence_coverage: 0,
      tier: "INSUFFICIENT_EVIDENCE",
      reason: "No viable recovery options meet minimum criteria"
    };
    
    return {
      specialist: RECOVERY_PLANNER_SPECIALIST,
      version: RECOVERY_PLANNER_VERSION,
      input_digest: JSON.stringify(input),
      status: "ABSTAINED" as Status,
      confidence,
      verdict_confidence: confidence,
      verdict_confidence_reason: "No viable recovery options meet minimum criteria",
      result: {
        recommended_option_id: "",
        recommendation_reason: "No viable options",
        all_options: input.candidate_options,
        eliminated_options: input.candidate_options.map(o => ({
          option_id: o.option_id,
          reason: "Does not meet minimum P(on-time) threshold"
        })),
        pareto_frontier: [],
        follow_up_drafts: [],
      },
      findings: [{
        code: "NO_VIABLE_OPTIONS",
        message: "No recovery options meet minimum P(on-time) threshold",
        type: "risk",
        deterministic: true,
        finding_id: "viable_options",
        severity: "BLOCKER",
        mandatory: true,
        observed: 0,
        expected: "P(on-time) >= 50%",
        evidence_refs: [],
      }],
      missing_evidence: ["No candidate options provided or all options eliminated"],
      model_usage: [],
      handoff: {
        options: [{
          id: "escalate",
          label: "Escalate to procurement manager",
          effect: "Manual recovery planning required"
        }],
        reason_code: "LOW_CONFIDENCE",
        severity: "BLOCKER",
        blocking: true,
        deadline_hours: 4,
        context_refs: [],
      },
      presentable: false,
      provenance: "deterministic",
      assertions: [],
    };
  }
  
  // Generate follow-up drafts based on recommended option
  const drafts: EmailDraft[] = [];
  
  if (recommendation.option.kind === "EXPEDITE_CURRENT" && input.vendor_id && input.product_config_id) {
    const vendorName = await deps.getVendorName(input.vendor_id);
    const productDesc = await deps.getProductDescription(input.product_config_id);
    
    drafts.push(generateExpediteFollowUp(recommendation.option, {
      po_line_id: `PO-${input.material_need_id}`,
      vendor_name: vendorName,
      product_description: productDesc,
      required_date: input.required_usable_date,
      current_arrival: input.current_forecast_arrival ?? "TBD",
      target_arrival: recommendation.option.expected_usable_date_p50,
    }));
  }
  
  // Always generate approval request if blocking approvals needed
  if (recommendation.option.blocking_approvals.length > 0) {
    drafts.push(generateApprovalRequest(recommendation.option, {
      incident_id: input.incident_id,
      current_plan: "Current vendor delivery delayed",
      proposed_change: recommendation.option.description,
      cost_impact: recommendation.option.cost_delta_usd,
      schedule_impact: input.critical_path 
        ? "Affects critical path" 
        : `${input.schedule_float_days ?? 0} days float available`,
    }));
  }
  
  // Build result
  const eliminated = ranked
    .filter(o => o.eliminated_reason !== null)
    .map(o => ({
      option_id: o.option_id,
      reason: o.eliminated_reason!,
    }));
  
  const result: RecoveryPlanResult = {
    recommended_option_id: recommendation.option.option_id,
    recommendation_reason: recommendation.reason,
    all_options: input.candidate_options,
    eliminated_options: eliminated,
    pareto_frontier: Array.from(frontierIds),
    follow_up_drafts: drafts,
  };
  
  // Build findings
  const findings: Finding[] = ranked.slice(0, 3).map((option, index) => ({
    code: `RECOVERY_OPTION_${index + 1}`,
    message: option.description,
    type: "info" as const,
    deterministic: true,
    finding_id: option.option_id,
    severity: index === 0 ? "INFO" as const : "INFO" as const,
    mandatory: false,
    observed: `P(on-time): ${(option.p_on_time * 100).toFixed(1)}%`,
    expected: "P(on-time) >= 50%",
    margin: option.p_on_time >= 0.5 ? `+${((option.p_on_time - 0.5) * 100).toFixed(1)}%` : undefined,
    evidence_refs: option.evidence_refs,
  }));
  
  const confidence: Confidence = {
    score: recommendation.option.p_on_time,
    method: "deterministic",
    evidence_coverage: recommendation.option.evidence_refs.length / (ranked.length * 3),
    tier: recommendation.option.confidence,
    reason: recommendation.reason,
  };
  
  return {
    specialist: RECOVERY_PLANNER_SPECIALIST,
    version: RECOVERY_PLANNER_VERSION,
    input_digest: JSON.stringify(input),
    status: "OK" as Status,
    confidence,
    verdict_confidence: confidence,
    verdict_confidence_reason: recommendation.reason,
    result,
    findings,
    missing_evidence: [],
    model_usage: [], // Deterministic ranking, no LLM calls
    handoff: null,
    presentable: true,
    provenance: "deterministic",
    assertions: [],
  };
}
