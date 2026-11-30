export interface ReceiptRow {
  poLineId: string;
  /** Ordered quantity, numeric(12,3) as returned by Postgres. */
  quantity: string;
  vendorId: string;
  releasedOn: string | null;
  poCreatedAt: Date;
  contractualArrivalDate: string;
  receivedQty: string;
  receivedAt: Date | null;
  evidenceRef: string | null;
}

export interface CompletedDelivery {
  poLineId: string;
  vendorId: string;
  releasedOn: string | null;
  poCreatedAt: Date;
  contractualArrivalDate: string;
  /** When the cumulative received quantity first reached the ordered quantity. */
  completedAt: Date;
  /** Evidence of the receipt that completed the line. */
  evidenceRef: string | null;
}

const thousandths = (n: string): number => Math.round(Number(n) * 1000);

/**
 * Lines whose dated receipts add up to the ordered quantity, dated by the receipt that completed them.
 * `rows` must be ordered by line, then received_at, then receipt id. Undated or zero-quantity receipts never complete a line.
 */
export function completedDeliveries(rows: readonly ReceiptRow[]): CompletedDelivery[] {
  const completed = new Map<string, CompletedDelivery>();
  const received = new Map<string, number>();
  for (const r of rows) {
    if (completed.has(r.poLineId) || !r.receivedAt) continue;
    const qty = thousandths(r.receivedQty);
    const total = (received.get(r.poLineId) ?? 0) + qty;
    received.set(r.poLineId, total);
    if (qty > 0 && total >= thousandths(r.quantity))
      completed.set(r.poLineId, {
        poLineId: r.poLineId,
        vendorId: r.vendorId,
        releasedOn: r.releasedOn,
        poCreatedAt: r.poCreatedAt,
        contractualArrivalDate: r.contractualArrivalDate,
        completedAt: r.receivedAt,
        evidenceRef: r.evidenceRef,
      });
  }
  return [...completed.values()];
}
