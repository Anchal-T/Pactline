// Frontend types for incident dashboard
// Matches API responses, not full domain entities

export type IncidentStatus =
  | "DETECTED"
  | "INVESTIGATING"
  | "PLANNING"
  | "AWAITING_APPROVAL"
  | "EXECUTING"
  | "MITIGATED"
  | "VERIFYING"
  | "CLOSED"
  | "ESCALATED"
  | "BLOCKED";

export type IncidentSeverity = "CRITICAL" | "WARNING" | "FLOAT_ABSORBED" | "NONE";

export type ConfidenceTier = "HIGH" | "MEDIUM" | "LOW" | "ABSTAINED";

export interface IncidentSummary {
  readonly id: string;
  readonly project_id: string;
  readonly package_id: string;
  readonly package_name: string;
  readonly equipment_type: string;
  readonly material_need_id: string;
  readonly required_qty: number;
  readonly status: IncidentStatus;
  readonly severity: IncidentSeverity;
  readonly owner?: string | null;
  readonly next_review_at?: string | null;
  readonly need_date: string;
  readonly days_until_need: number;
  /** Null means not modelled: no completed S1 delivery-risk result exists for the incident. */
  readonly p_on_time: number | null;
  /** True when the S1 result predates revisions that changed since; p_on_time is then null. */
  readonly p_on_time_stale: boolean;
  /** Null means not modelled, the same as p_on_time. */
  readonly confidence: ConfidenceTier | null;
  readonly synthetic?: boolean;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface IncidentTimelineEntry {
  readonly id: string;
  readonly timestamp: string;
  readonly type: "event" | "delegation" | "finding" | "approval" | "receipt" | "plan_step";
  readonly summary: string;
  readonly source_link?: string;
  readonly confidence?: ConfidenceTier | null;
  readonly confidence_reason?: string | null;
  readonly metadata?: Record<string, unknown>;
}

export interface IncidentDetail extends IncidentSummary {
  readonly timeline: readonly IncidentTimelineEntry[];
  readonly current_plan?: {
    readonly plan_id: string;
    readonly version: number;
    readonly steps: readonly {
      readonly step_id: string;
      readonly description: string;
      readonly status: string;
      readonly assigned_to?: string | null;
    }[];
    /** Step diff against the previous plan revision; null when there is no earlier revision. */
    readonly changes_from_previous?: {
      readonly added: readonly string[];
      readonly removed: readonly string[];
      readonly changed: readonly string[];
    } | null;
  };
}

export interface IncidentFilters {
  readonly status?: IncidentStatus[];
  readonly severity?: IncidentSeverity[];
  readonly category?: string[];
}

export type SortKey = "urgency" | "severity" | "updated" | "created";
export type SortOrder = "asc" | "desc";
