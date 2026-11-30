// Read-only world-store adapter for S2: maps Postgres rows onto the investigation contract.
import type { POLineId, PurchaseOrderId, VendorId } from "@pactline/domain";
import type { ProcurementRepo } from "@pactline/db";
import type { InvestigationSource } from "./specialist.js";
import type { CommitmentRecord, DeliveryOutcome } from "./types.js";

type Repo = Pick<ProcurementRepo, "listVendorCommitments" | "getPoLine" | "getPurchaseOrder" | "listVendorDeliveryHistory">;

const isoDay = (d: Date): string => d.toISOString().slice(0, 10);

export function worldStoreInvestigationSource(repo: Repo): InvestigationSource {
  return {
    async listCommitments(poLineId) {
      const rows = await repo.listVendorCommitments(poLineId as POLineId);
      return rows.map(
        (r): CommitmentRecord => ({
          id: r.id,
          po_line_id: r.poLineId,
          commitment_kind: r.commitmentKind as CommitmentRecord["commitment_kind"],
          promised_arrival_date: r.promisedArrivalDate,
          observed_at: r.observedAt.toISOString(),
          recorded_at: r.createdAt.toISOString(),
          source: r.source,
          source_event_id: r.sourceEventId,
          source_version: r.sourceVersion,
          evidence_ref: r.evidenceRef,
          taint_status: r.taintStatus as CommitmentRecord["taint_status"],
        }),
      );
    },
    async listVendorDeliveries(poLineId) {
      const line = await repo.getPoLine(poLineId as POLineId);
      if (!line) return [];
      const po = await repo.getPurchaseOrder(line.poId as PurchaseOrderId);
      if (!po) return [];
      const rows = await repo.listVendorDeliveryHistory(po.vendorId as VendorId);
      return rows.map(
        (r): DeliveryOutcome => ({
          po_line_id: r.poLineId,
          vendor_id: r.vendorId,
          ordered_at: r.releasedOn ?? isoDay(r.poCreatedAt),
          promised_arrival_date: r.contractualArrivalDate,
          actual_arrival_date: isoDay(r.firstReceivedAt),
          evidence_ref: r.evidenceRef,
        }),
      );
    },
  };
}
