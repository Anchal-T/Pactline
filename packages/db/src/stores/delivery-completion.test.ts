import { describe, expect, it } from "vitest";
import { completedDeliveries, type ReceiptRow } from "./delivery-completion.js";

const base = { vendorId: "v-1", releasedOn: "2026-06-01", poCreatedAt: new Date("2026-06-01T00:00:00Z"), contractualArrivalDate: "2026-08-01" };
const row = (poLineId: string, quantity: string, receivedQty: string, at: string | null, evidenceRef: string): ReceiptRow => ({
  ...base,
  poLineId,
  quantity,
  receivedQty,
  receivedAt: at ? new Date(at) : null,
  evidenceRef,
});

describe("completedDeliveries", () => {
  it("dates a partly-early order by the receipt that completed it, not the first one", () => {
    const out = completedDeliveries([row("l-1", "10.000", "1.000", "2026-07-20T00:00:00Z", "early"), row("l-1", "10.000", "9.000", "2026-09-10T00:00:00Z", "rest")]);
    expect(out).toEqual([{ ...base, poLineId: "l-1", completedAt: new Date("2026-09-10T00:00:00Z"), evidenceRef: "rest" }]);
  });

  it("excludes a line that has not received its full quantity", () => {
    expect(completedDeliveries([row("l-1", "10.000", "4.000", "2026-07-20T00:00:00Z", "a")])).toEqual([]);
  });

  it("never completes a line on a zero-quantity or undated receipt", () => {
    expect(completedDeliveries([row("l-1", "1.000", "0.000", "2026-07-20T00:00:00Z", "zero"), row("l-1", "1.000", "1.000", null, "undated")])).toEqual([]);
  });

  it("ignores receipts after the one that completed the line, and handles fractional quantities exactly", () => {
    const out = completedDeliveries([
      row("l-1", "0.300", "0.100", "2026-07-01T00:00:00Z", "a"),
      row("l-1", "0.300", "0.200", "2026-07-02T00:00:00Z", "b"),
      row("l-1", "0.300", "5.000", "2026-07-03T00:00:00Z", "c"),
    ]);
    expect(out.map((d) => d.evidenceRef)).toEqual(["b"]);
  });
});
