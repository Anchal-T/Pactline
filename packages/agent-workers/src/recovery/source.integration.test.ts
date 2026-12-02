import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { connect, migrate, seed, WorldStore, type DbHandle } from "@pactline/db";
import {
  asId, type AcceptanceId, type AllocationId, type EvidenceSourceId, type IncidentId, type InspectionId,
  type MaterialNeedId, type OfferId, type PackageId, type POLineId, type ProductConfigId, type ProjectId,
  type PurchaseOrderId, type ReceiptId, type RequirementId, type RequirementSetId, type VendorId,
} from "@pactline/domain";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { worldStoreRecoverySource } from "./source.js";
import type { RecoverySource } from "./types.js";

const testUrl = process.env.TEST_DATABASE_URL;
const schema = "pl_s6_" + randomUUID().replaceAll("-", "");
const projectId = asId<ProjectId>("proj-hvac-demo-001");
const packageId = asId<PackageId>("pkg-pump-chw-001");
const materialNeedId = asId<MaterialNeedId>("need-pump-chw-001");
const originalLine = asId<POLineId>("pol-pump-001");
const incidentId = asId<IncidentId>("inc-s6-test");
const now = new Date("2026-12-01T09:00:00Z");

describe.skipIf(!testUrl)("recovery WorldStore queries on Postgres", () => {
  let admin: DbHandle | undefined;
  let handle: DbHandle | undefined;
  let world: WorldStore;
  let source: RecoverySource;

  beforeAll(async () => {
    admin = await connect({ url: testUrl, max: 1 });
    await migrate(admin.pool, schema);
    handle = await connect({ url: testUrl, searchPath: schema, max: 2 });
    await seed(handle.db, fileURLToPath(new URL("../../../../", import.meta.url)));
    world = new WorldStore(handle.db);
    source = worldStoreRecoverySource(world);
    await world.incidents.createIncident({
      id: incidentId, projectId, packageId, materialNeedId, poLineId: originalLine, severity: "WARNING",
      status: "VERIFYING", owner: "operator", nextAction: "Review quantities", nextReviewAt: now, requiredQty: 2,
    });
  }, 120_000);

  afterAll(async () => {
    await handle?.close();
    if (!admin) return;
    try {
      await admin.pool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    } finally {
      await admin.close();
    }
  }, 120_000);

  it("keeps the original allocation available after acceptance on an alternate PO line", async () => {
    const poLineId = asId<POLineId>("pol-s6-alternate");
    const receiptId = asId<ReceiptId>("receipt-s6-alternate");
    const inspectionId = asId<InspectionId>("inspection-s6-alternate");
    await world.procurement.upsertPoLine({
      id: poLineId, poId: asId<PurchaseOrderId>("po-pump-001"), packageId,
      quantity: 1, contractualArrivalDate: "2026-12-07", status: "OPEN",
    });
    await world.procurement.allocateFulfillment({ id: asId<AllocationId>("alloc-s6-alternate"), poLineId, materialNeedId, quantity: 1 });
    await world.procurement.recordReceipt({ id: receiptId, poLineId, shippedQty: 1, receivedQty: 1, receivedAt: now });
    await world.procurement.recordInspection({ id: inspectionId, receiptId, poLineId, result: "PASS" });
    await world.incidents.recordAcceptanceForIncident(incidentId, {
      acceptanceId: asId<AcceptanceId>("accept-s6-alternate"), inspectionId, poLineId, materialNeedId,
      acceptedQty: 1, disposition: "ACCEPTED", authorizedBy: "engineer", acceptedAt: now, evidenceRef: "sandbox://s6/receipt",
    });

    expect(await source.getContext(incidentId)).toMatchObject({
      acceptedQuantity: 1, original: { poLineId: originalLine, availableQuantity: 2 },
    });
    expect(await world.procurement.getAcceptedQuantityForNeed(poLineId, materialNeedId)).toBe(1);
  });

  it("uses the newest finding per mandatory requirement on the exact revisions", async () => {
    const context = (await source.getContext(incidentId))!;
    const set = context.requirementSet!;
    const requirementSetId = asId<RequirementSetId>(set.id);
    const productConfigId = asId<ProductConfigId>("cfg-s6-substitute");
    const offerId = asId<OfferId>("offer-s6-substitute");
    const configuration = await world.engineering.upsertProductConfiguration({
      id: productConfigId, manufacturer: "Sandbox Pumps", model: "Substitute", equipmentType: "PUMP",
      specs: {}, sourceRefs: [], trustTier: "synthetic",
    });
    await world.engineering.createSupplierOffer({
      id: offerId, projectId, vendorId: asId<VendorId>("supplier-demo-pumps"), productConfigId,
      quantity: 2, currency: "USD", quotedAt: now, expiresAt: new Date("2026-12-15T00:00:00Z"), evidenceRef: "sandbox://s6/offer",
    });
    const requirements = (await world.engineering.listRequirements(requirementSetId)).filter((requirement) => requirement.mandatory);
    expect(requirements.length).toBeGreaterThan(0);
    for (const requirement of requirements) {
      const check = {
        requirementSetId, requirementSetRevision: set.revision, requirementId: asId<RequirementId>(requirement.id),
        productConfigId, productConfigRevision: configuration.revision, evaluatorVersion: "test", mandatory: true,
      };
      await world.engineering.recordComplianceFinding({ ...check, result: "UNKNOWN", explanation: "Awaiting evidence", evidenceRefs: [] });
      await world.engineering.recordComplianceFinding({ ...check, result: "PASS", explanation: "Evidence received", evidenceRefs: ["sandbox://s6/submittal"] });
      await world.engineering.recordComplianceFinding({
        ...check, productConfigRevision: configuration.revision + 1, result: "FAIL", explanation: "Other configuration", evidenceRefs: [],
      });
    }

    const offer = await source.getOffer(context, offerId);
    expect(offer).toMatchObject({ unknownRequirements: [], failedRequirements: [] });
    expect(offer?.complianceSources).toHaveLength(requirements.length);
  });

  it("resolves estimate facts and cites the stored document", async () => {
    const referenceId = asId<EvidenceSourceId>("quote-s6-estimate");
    const excerpt = "Incremental cost for the substitute is USD 100.";
    const estimate = {
      incident_id: incidentId, option_id: "substitute", kind: "SUBSTITUTE",
      lots: [{ offer_id: "offer-s6-substitute", quantity: 1 }], cost_delta: { amount_minor: 10000, currency: "USD" },
    };
    await world.engineering.upsertEvidenceSource({
      id: referenceId, kind: "quote", title: "Sandbox estimate", uri: "sandbox://s6/estimate", trustTier: "synthetic",
      retrievedAt: now, contentHash: "1".repeat(64), metadata: { excerpt, recovery_estimate: estimate },
    });

    expect(await source.getEstimate?.(referenceId)).toMatchObject({
      ...estimate, source: { ref_id: referenceId, excerpt, content_hash: "sha256:" + "1".repeat(64) },
    });
    expect(await source.getEstimate?.("missing")).toBeNull();
  });
});
