// Core entity shapes — world model per Phase 3 of AGENTS.md
// These are plain TypeScript types; Drizzle schema lives in @pactline/db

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

export type ComplianceFindingResult = "PASS" | "FAIL" | "UNKNOWN" | "NOT_APPLICABLE";

/** Who answers a specialist task: a framework role or one of the operator's specialists S1-S9 (docs/03). */
export type SpecialistRole =
  | "INVESTIGATION"
  | "COMPLIANCE_EXTRACTION"
  | "ALTERNATIVE_SOURCING"
  | "S1_DELIVERY_RISK"
  | "S2_INVESTIGATION"
  | "S3_COMPLIANCE"
  | "S4_PRODUCT_DISCOVERY"
  | "S5_LEAD_TIME_FORECAST"
  | "S6_RECOVERY_PLANNER"
  | "S7_VENDOR_PREQUAL"
  | "S8_QUOTE_LEVELING"
  | "S9_RECEIVING_VERIFICATION";

export type ActionStatus = "PENDING" | "DISPATCHING" | "CONFIRMED" | "UNCERTAIN" | "FAILED";
