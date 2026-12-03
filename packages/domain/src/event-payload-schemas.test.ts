import { describe, expect, it } from "vitest";
import { EventNormalizer } from "./event-normalizer.js";

function delivery(type: string, payload: Record<string, unknown>) {
  return {
    event_id: "550e8400-e29b-41d4-a716-446655440000",
    type,
    project_id: "proj-001",
    subject_type: "POLine",
    subject_id: "pol-001",
    occurred_at: "2026-12-14T09:00:00Z",
    received_at: "2026-12-14T09:05:00Z",
    source: "vendor-email",
    source_event_id: "msg-77812@vendor.sandbox",
    payload,
  };
}

function validatePayload(type: string, payload: Record<string, unknown>) {
  const result = EventNormalizer.normalize(delivery(type, payload));
  if (!result.event) throw new Error(result.error);
  return EventNormalizer.validatePayload(result.event);
}

describe("domain event payload schemas", () => {
  it.each(["2027-02-30", "not-a-date", 12345])("rejects invalid revised arrival %j", (revised_arrival_date) => {
    expect(validatePayload("VendorCommitmentChanged", { revised_arrival_date })).toContain("revised_arrival_date");
  });

  it.each([0, -1, Infinity, NaN, "2"])("rejects invalid shipment quantity %j", (quantity) => {
    expect(validatePayload("ShipmentReceived", { po_line_id: "pol-001", quantity })).toContain("quantity");
  });

  it("validates payload identifiers and timestamps", () => {
    expect(validatePayload("OfferReceived", { supplier_id: "not an ID", product_config_id: "cfg-1" })).toContain("supplier_id");
    expect(validatePayload("OfferExpired", { offer_id: "offer-1", expires_at: "2026-12-22T16:00:00+9999" })).toContain("expires_at");
    expect(validatePayload("ApprovalRejected", { approval_id: "approval-1" })).toContain("reason");
  });

  it("accepts zero accepted units and opaque approval revision pins", () => {
    expect(validatePayload("ShipmentReceived", { po_line_id: "pol-001", quantity: 2, accepted_qty: 0 })).toBeNull();
    expect(validatePayload("ApprovalGranted", {
      approval_id: "approval-1",
      pins: { requirement_rev: "req-pump-chw-001@1", offer_rev: null },
    })).toBeNull();
  });

  it("preserves payload extensions and custom event types", () => {
    const payload = { revised_arrival_date: "2027-01-07", vendor_note: "Revised production date" };
    const result = EventNormalizer.normalize(delivery("VendorCommitmentChanged", payload));
    expect(result.event?.payload).toEqual(payload);
    expect(validatePayload("VendorCommitmentChanged", payload)).toBeNull();
    expect(validatePayload("VendorEmailReceived", { message: "Order received" })).toBeNull();
  });

  it("allows up to five minutes of source clock skew", () => {
    const event = delivery("VendorCommitmentChanged", { revised_arrival_date: "2027-01-07" });
    expect(EventNormalizer.normalize({ ...event, occurred_at: "2026-12-14T09:10:00Z" }).success).toBe(true);
    expect(EventNormalizer.normalize({ ...event, occurred_at: "2026-12-14T09:10:00.001Z" })).toMatchObject({
      success: false,
      error: expect.stringContaining("occurred_at"),
    });
  });
});
