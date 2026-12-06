// ANC-97: the demo path's compliance trigger. No demo event dispatches S3 (the deterministic operator never asks for
// it and OfferReceived is not projected into supplier_offers), so after a load the package's approved requirement
// set is evaluated against every pump configuration in the catalog: the same candidates the no-database compliance
// fixture shows. Each verdict is S3's own (runCompliance, no extraction model, so fully deterministic) and is
// recorded through the same mapping the runtime uses when an S3 task completes. Missing evidence stays UNKNOWN.
import type { EngineeringRepo } from "@pactline/db";
import type { PackageId } from "@pactline/domain";
import { createWorldStoreComplianceLoader, runCompliance } from "@pactline/agent-workers";

export type ComplianceSweepRepo = Pick<
  EngineeringRepo,
  | "getActiveRequirementSet"
  | "listProductConfigurations"
  | "recordComplianceResult"
  | "getRequirementSet"
  | "listRequirements"
  | "getProductConfiguration"
  | "getEvidenceSource"
>;

export interface ComplianceSweepResult {
  readonly requirement_set_id: string | null;
  /** Configurations evaluated, with the findings recorded for each (0 when already recorded or nothing to cite). */
  readonly configurations: ReadonlyArray<{ readonly product_config_id: string; readonly recorded: number }>;
}

const PAGE = 200;

/**
 * Evaluates the package's approved requirement set against each CENTRIFUGAL_PUMP configuration and records the
 * findings once per (set revision, configuration revision, evaluator version), so a repeated load adds nothing.
 */
export async function recordPackageCompliance(repo: ComplianceSweepRepo, packageId: string, now: () => Date): Promise<ComplianceSweepResult> {
  const set = await repo.getActiveRequirementSet(packageId as PackageId);
  if (!set) return { requirement_set_id: null, configurations: [] };
  const load = createWorldStoreComplianceLoader(() => repo);
  const configurations: Array<{ product_config_id: string; recorded: number }> = [];
  let after: Awaited<ReturnType<ComplianceSweepRepo["listProductConfigurations"]>>[number] | undefined;
  for (;;) {
    const page = await repo.listProductConfigurations(PAGE, after);
    for (const config of page) {
      if (config.equipmentType !== "CENTRIFUGAL_PUMP") continue;
      const result = await runCompliance({ requirement_set_id: set.id, product_config_id: config.id }, { load, now });
      configurations.push({ product_config_id: config.id, recorded: await repo.recordComplianceResult(result, { once: true }) });
    }
    if (page.length < PAGE) break;
    after = page.at(-1);
  }
  return { requirement_set_id: set.id, configurations };
}
