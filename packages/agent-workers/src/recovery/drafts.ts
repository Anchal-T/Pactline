/**
 * Grounded email draft generation for recovery plans
 */

import type { RecoveryOption } from "./types.js";

export interface EmailDraft {
  recipient: string;
  subject: string;
  body: string;
  grounded_values: Record<string, string>;
}

/**
 * Generate vendor follow-up email draft for expedite request
 */
export function generateExpediteFollowUp(
  option: RecoveryOption,
  context: {
    po_line_id: string;
    vendor_name: string;
    product_description: string;
    required_date: string;
    current_arrival: string;
    target_arrival: string;
  }
): EmailDraft {
  const groundedValues = {
    po_line_id: context.po_line_id,
    product: context.product_description,
    required_date: context.required_date,
    current_arrival: context.current_arrival,
    target_arrival: context.target_arrival,
  };
  
  const body = `Dear ${context.vendor_name} Team,

We are following up on PO line ${context.po_line_id} for ${context.product_description}.

Current Status:
- Contractual delivery: ${context.current_arrival}
- Required on-site date: ${context.required_date}

We need to expedite this delivery to arrive by ${context.target_arrival} to meet project critical path requirements.

Can you confirm feasibility and any associated expedite charges?

Please respond within 48 hours.

Best regards`;

  return {
    recipient: context.vendor_name,
    subject: `Expedite Request - PO ${context.po_line_id}`,
    body,
    grounded_values: groundedValues,
  };
}

/**
 * Generate alternative vendor RFQ draft
 */
export function generateAlternativeVendorRFQ(
  option: RecoveryOption,
  context: {
    product_spec: string;
    quantity: number;
    required_date: string;
    target_vendor: string;
  }
): EmailDraft {
  const groundedValues = {
    product_spec: context.product_spec,
    quantity: String(context.quantity),
    required_date: context.required_date,
  };
  
  const body = `Dear ${context.target_vendor} Team,

We are requesting a quote for the following:

Product Specification: ${context.product_spec}
Quantity: ${context.quantity}
Required delivery date: ${context.required_date}

Please provide:
1. Unit price and total cost
2. Confirmed delivery date
3. Lead time
4. Technical submittal package

This is for a time-sensitive project requirement. Please respond within 3 business days.

Best regards`;

  return {
    recipient: context.target_vendor,
    subject: `RFQ - ${context.product_spec}`,
    body,
    grounded_values: groundedValues,
  };
}

/**
 * Generate approval request email for procurement manager
 */
export function generateApprovalRequest(
  option: RecoveryOption,
  context: {
    incident_id: string;
    current_plan: string;
    proposed_change: string;
    cost_impact: number | null;
    schedule_impact: string;
  }
): EmailDraft {
  const groundedValues = {
    incident_id: context.incident_id,
    cost_impact: context.cost_impact ? `$${context.cost_impact.toLocaleString()}` : "No cost change",
  };
  
  const body = `Approval Required - Incident ${context.incident_id}

Current Plan: ${context.current_plan}

Proposed Change: ${context.proposed_change}

Impacts:
- Cost: ${groundedValues.cost_impact}
- Schedule: ${context.schedule_impact}
- P(on-time): ${(option.p_on_time * 100).toFixed(1)}%

Required Approvals: ${option.blocking_approvals.join(", ")}

Recommendation: ${option.description}

Please review and approve/reject within 24 hours.`;

  return {
    recipient: "Procurement Manager",
    subject: `Approval Required - ${context.incident_id}`,
    body,
    grounded_values: groundedValues,
  };
}
