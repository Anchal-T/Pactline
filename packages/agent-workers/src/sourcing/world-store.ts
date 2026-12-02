import type { WorldStore } from "@pactline/db";
import { SourceRefSchema, type EvidenceSourceId, type PackageId, type ProjectId, type RequirementSetId } from "@pactline/domain";
import { createWorldStoreComplianceLoader } from "../compliance/world-store.js";
import type { DiscoveryCatalog, DiscoverySource, FindEquivalentsRequest } from "./types.js";

type EngineeringReader = Pick<WorldStore["engineering"],
  "getRequirementSet" | "listRequirements" | "listProductConfigurations"
  | "getEvidenceSource" | "getActiveRequirementSet" | "listSupplierOffers">;
type DiscoveryWorld = {
  engineering: EngineeringReader;
  procurement: Pick<WorldStore["procurement"], "getEquipmentPackage">;
};

/** Read-only discovery adapter for one WorldStore. */
export function worldStoreDiscoverySource({ engineering: repo, procurement }: DiscoveryWorld): DiscoverySource {
  return {
    async load(input: FindEquivalentsRequest, now: Date): Promise<DiscoveryCatalog | null> {
      const requirementSetId = input.requirement_set_id as RequirementSetId;
      const set = await repo.getRequirementSet(requirementSetId);
      if (!set || set.status !== "APPROVED" || !set.approvedBy || !set.approvedAt || set.approvedAt > now) return null;
      const [equipmentPackage, activeSet] = await Promise.all([
        procurement.getEquipmentPackage(set.packageId as PackageId),
        repo.getActiveRequirementSet(set.packageId as PackageId),
      ]);
      if (!equipmentPackage || equipmentPackage.projectId !== input.project_id
        || activeSet?.id !== set.id || activeSet.revision !== set.revision) return null;

      const [catalogRows, requirements, offerRows] = await Promise.all([
        repo.listProductConfigurations(500),
        repo.listRequirements(requirementSetId),
        repo.listSupplierOffers(input.project_id as ProjectId),
      ]);
      if (!requirements.length) return null;
      const configs = new Map(catalogRows.filter((row) => row.equipmentType === "CENTRIFUGAL_PUMP").map((row) => [row.id, row]));
      const evidence = new Map<EvidenceSourceId, ReturnType<EngineeringReader["getEvidenceSource"]>>();
      const getEvidenceSource: EngineeringReader["getEvidenceSource"] = (id) => {
        const pending = evidence.get(id) ?? repo.getEvidenceSource(id);
        evidence.set(id, pending);
        return pending;
      };

      let basisProductConfigId: string | undefined;
      if (input.basis_of_design) {
        const exactConfig = configs.get(input.basis_of_design);
        if (exactConfig) basisProductConfigId = exactConfig.id;
        else {
          const submittal = await getEvidenceSource(input.basis_of_design as EvidenceSourceId);
          if (submittal?.kind !== "submittal" || !submittal.retrievedAt || submittal.retrievedAt > now
            || (submittal.expiresAt && submittal.expiresAt <= now)) return null;
          const configId = submittal.metadata?.product_config_id;
          const linked = typeof configId === "string" ? configs.get(configId) : undefined;
          if (!linked || linked.revision !== submittal.metadata?.product_config_revision
            || !linked.sourceRefs.some((ref) => ref === submittal.id
              || (typeof ref === "object" && ref !== null && "ref_id" in ref && ref.ref_id === submittal.id))) return null;
          basisProductConfigId = linked.id;
        }
      }

      // Evaluate the same catalog row and approved requirements already loaded for this request.
      const compliance = createWorldStoreComplianceLoader(() => ({
        getRequirementSet: async () => set,
        getProductConfiguration: async (id) => configs.get(id) ?? null,
        listRequirements: async () => requirements,
        getEvidenceSource,
      }));
      const manufacturers = new Set(input.acceptable_manufacturers.map((name) => name.toLowerCase()));
      const rows = [...configs.values()].filter((row) => row.id !== basisProductConfigId
        && (!manufacturers.size || manufacturers.has(row.manufacturer.toLowerCase())));
      const candidates = await Promise.all(rows.map(async (config) => {
        const offerRowsForConfig = offerRows.filter((offer) => offer.productConfigId === config.id);
        const offers = await Promise.all(offerRowsForConfig.map(async (offer) => {
          const citedEvidence = await getEvidenceSource(offer.evidenceRef as EvidenceSourceId);
          const canonical = citedEvidence && SourceRefSchema.safeParse({
            ref_id: citedEvidence.id,
            kind: citedEvidence.kind,
            uri: citedEvidence.uri,
            title: citedEvidence.title ?? citedEvidence.documentName ?? citedEvidence.id,
            publisher: citedEvidence.publisher ?? undefined,
            retrieved_at: citedEvidence.retrievedAt?.toISOString(),
            expires_at: citedEvidence.expiresAt?.toISOString(),
            content_hash: citedEvidence.contentHash ? (citedEvidence.contentHash.startsWith("sha256:") ? citedEvidence.contentHash : `sha256:${citedEvidence.contentHash}`) : undefined,
            locator: citedEvidence.locator ?? {},
            excerpt: typeof citedEvidence.metadata?.excerpt === "string" ? citedEvidence.metadata.excerpt : "",
            trust_tier: citedEvidence.trustTier,
          }).data;
          const deliveryLocation = canonical && citedEvidence?.metadata?.delivery_location;
          const source = canonical ?? SourceRefSchema.parse({
            ref_id: `offer.${offer.id}.${offer.revision}`,
            kind: "derived",
            uri: offer.evidenceRef,
            title: `Recorded ${offer.isSandbox ? "sandbox " : ""}supplier offer ${offer.id} revision ${offer.revision}`,
            retrieved_at: offer.quotedAt.toISOString(),
            expires_at: offer.expiresAt.toISOString(),
            locator: {},
            excerpt: "",
            trust_tier: "derived",
          });
          return {
            id: offer.id,
            revision: offer.revision,
            supplierId: offer.vendorId,
            quantity: Number(offer.quantity),
            quotedAt: offer.quotedAt.toISOString(),
            expiresAt: offer.expiresAt.toISOString(),
            arrivalDate: offer.quotedArrivalDate,
            leadTimeDays: offer.leadTimeDays !== null && offer.leadTimeDays >= 0 ? offer.leadTimeDays : null,
            unitPrice: offer.unitPrice,
            currency: offer.currency,
            isSandbox: offer.isSandbox,
            ...(typeof deliveryLocation === "string" && deliveryLocation.trim() ? { location: deliveryLocation } : {}),
            source,
          };
        }));
        const snapshot = await compliance({ requirement_set_id: requirementSetId, product_config_id: config.id });
        return {
          productConfigId: config.id,
          manufacturer: config.manufacturer,
          model: config.model,
          snapshot,
          offers,
        };
      }));
      return { requirementRevision: set.revision, ...(basisProductConfigId ? { basisProductConfigId } : {}), candidates };
    },
  };
}
