// ANC-52: registry entries for the merged specialists (docs/03 S1, S2, S3, S5, S6, S7). Each entry builds the task
// input from the incident view and calls the specialist with its read-only dependencies. A specialist is registered
// only when its dependencies are supplied, so a deployment wires what it has and tests inject fakes instead.
import {
  assessDeliveryRisk,
  forecastLeadTimeSpecialist,
  investigate,
  planRecovery,
  prequalifyVendor,
  runCompliance,
  type ComplianceDeps,
  type DeliveryRiskInput,
  type DeliveryRiskSnapshot,
  type ForecastLeadTimeDeps,
  type ForecastLeadTimeInput,
  type InvestigateDeps,
  type InvestigateInput,
  type PlanRecoveryInput,
  type PrequalifyVendorDeps,
  type PrequalifyVendorInput,
  type RecoveryPlannerDeps,
} from "@pactline/agent-workers";
import type { ComplianceInput } from "@pactline/agent-workers";
import type { SpecialistEntry, SpecialistRegistry } from "./pipeline.js";

type WithoutClock<T> = Omit<T, "now">;

export interface LiveSpecialistDeps {
  /** The runtime Clock, so every specialist and the runtime agree on the time. */
  readonly now: () => Date;
  readonly deliveryRisk?: { snapshot(input: DeliveryRiskInput): Promise<DeliveryRiskSnapshot | null> };
  readonly investigation?: WithoutClock<InvestigateDeps>;
  readonly compliance?: WithoutClock<ComplianceDeps>;
  readonly leadTime?: WithoutClock<ForecastLeadTimeDeps>;
  readonly recovery?: WithoutClock<RecoveryPlannerDeps>;
  readonly vendorPrequal?: WithoutClock<PrequalifyVendorDeps>;
}

export function liveSpecialists(deps: LiveSpecialistDeps): SpecialistRegistry {
  const { now } = deps;
  const registry: Partial<Record<keyof SpecialistRegistry, SpecialistEntry>> = {};
  const s1 = deps.deliveryRisk;
  if (s1) {
    registry.S1_DELIVERY_RISK = {
      prepare: (view): DeliveryRiskInput | null =>
        view.po_line_id && view.pins.schedule_rev ? { po_line_id: view.po_line_id, schedule_rev: view.pins.schedule_rev } : null,
      run: async (task) => {
        const input = task.input as DeliveryRiskInput;
        return assessDeliveryRisk(input, await s1.snapshot(input), now);
      },
    };
  }
  const s2 = deps.investigation;
  if (s2) {
    registry.S2_INVESTIGATION = {
      prepare: (view, incident): InvestigateInput | null => (view.po_line_id ? { po_line_id: view.po_line_id, case_id: incident.id } : null),
      run: (task) => investigate(task.input as InvestigateInput, { ...s2, now }),
    };
  }
  const s3 = deps.compliance;
  if (s3) {
    registry.S3_COMPLIANCE = {
      prepare: (view, incident): ComplianceInput | null => {
        const { requirement_set_id, product_config_id } = view.refs ?? {};
        return requirement_set_id && product_config_id ? { requirement_set_id, product_config_id, case_id: incident.id } : null;
      },
      run: (task) => runCompliance(task.input as ComplianceInput, { ...s3, now }),
    };
  }
  const s5 = deps.leadTime;
  if (s5) {
    registry.S5_LEAD_TIME_FORECAST = {
      prepare: (view, incident): ForecastLeadTimeInput | null =>
        view.refs?.product_class
          ? { product_class: view.refs.product_class, ...(view.po_line_id ? { po_line_id: view.po_line_id } : {}), case_id: incident.id }
          : null,
      run: (task) => forecastLeadTimeSpecialist(task.input as ForecastLeadTimeInput, { ...s5, now }),
    };
  }
  const s6 = deps.recovery;
  if (s6) {
    registry.S6_RECOVERY_PLANNER = {
      prepare: (_view, incident): PlanRecoveryInput => ({ incident_id: incident.id }),
      run: (task) => planRecovery(task.input as PlanRecoveryInput, { ...s6, now }),
    };
  }
  const s7 = deps.vendorPrequal;
  if (s7) {
    registry.S7_VENDOR_PREQUAL = {
      prepare: (view, incident): PrequalifyVendorInput | null => {
        const vendor = view.refs?.vendor;
        return vendor
          ? { vendor: { type: "vendor", id: `pl:vendor:${vendor.id}` }, jurisdiction: vendor.jurisdiction, scope: vendor.scope, case_id: incident.id }
          : null;
      },
      run: (task) => prequalifyVendor(task.input as PrequalifyVendorInput, { ...s7, now }),
    };
  }
  return registry;
}
