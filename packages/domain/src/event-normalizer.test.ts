// Event Normalizer Tests — Phase 2D
import { describe, it, expect } from "vitest";
import { EventNormalizer, MAX_PAYLOAD_DEPTH } from "./event-normalizer.js";

describe("EventNormalizer", () => {
  describe("payload depth", () => {
    const envelope = (payload: Record<string, unknown>) => ({
      event_id: "550e8400-e29b-41d4-a716-446655440000",
      type: "OfferReceived",
      project_id: "proj-001",
      subject_type: "POLine",
      subject_id: "pol-001",
      occurred_at: "2026-12-14T09:00:00Z",
      received_at: "2026-12-14T09:05:00Z",
      source: "sandbox-vendor-email",
      payload,
    });
    const nest = (levels: number): Record<string, unknown> => {
      let node: Record<string, unknown> = { leaf: "x" };
      for (let i = 1; i < levels; i++) node = { n: node };
      return node;
    };

    it("rejects hostile nesting with a controlled error instead of overflowing the stack", () => {
      const result = EventNormalizer.normalize(envelope({ deep: nest(200_000) }));
      expect(result.success).toBe(false);
      expect(result.error).toContain(`${MAX_PAYLOAD_DEPTH}`);
    });

    it("accepts nesting at the limit and taints the nested fields", () => {
      const result = EventNormalizer.normalize(envelope(nest(MAX_PAYLOAD_DEPTH)));
      expect(result.success).toBe(true);
      expect(result.event?.tainted_fields.length).toBeGreaterThan(MAX_PAYLOAD_DEPTH - 1);
    });

    it("taints quoted_arrival_date on OfferReceived via the allow-list default", () => {
      const result = EventNormalizer.normalize(
        envelope({ supplier_id: "sup-1", product_config_id: "cfg-1", quoted_arrival_date: "2027-01-07" }),
      );
      expect(result.event?.tainted_fields).toEqual(["payload.quoted_arrival_date"]);
    });
  });

  describe("normalize", () => {
    it("should normalize a valid event envelope", () => {
      const raw = {
        event_id: "550e8400-e29b-41d4-a716-446655440000",
        type: "VendorCommitmentChanged",
        project_id: "proj-001",
        subject_type: "POLine",
        subject_id: "pol-001",
        occurred_at: "2026-12-14T09:00:00Z",
        received_at: "2026-12-14T09:05:00Z",
        source: "sandbox-vendor-email",
        source_event_id: "evt-001",
        payload: {
          previous_arrival_date: "2026-12-28",
          revised_arrival_date: "2027-01-07",
          reason: "Manufacturing backlog",
        },
      };

      const result = EventNormalizer.normalize(raw);

      expect(result.success).toBe(true);
      expect(result.event).toBeDefined();
      expect(result.event?.event_id).toBe(raw.event_id);
      expect(result.event?.type).toBe("VendorCommitmentChanged");
      expect(result.event?.occurred_at).toBeInstanceOf(Date);
      expect(result.event?.received_at).toBeInstanceOf(Date);
    });

    it("should parse datetime strings to Date objects", () => {
      const raw = {
        event_id: "550e8400-e29b-41d4-a716-446655440000",
        type: "VendorCommitmentChanged",
        project_id: "proj-001",
        subject_type: "POLine",
        subject_id: "pol-001",
        occurred_at: "2026-12-14T09:00:00Z",
        received_at: "2026-12-14T09:05:00Z",
        source: "internal",
        payload: {},
      };

      const result = EventNormalizer.normalize(raw);

      expect(result.success).toBe(true);
      expect(result.event?.occurred_at).toEqual(new Date("2026-12-14T09:00:00Z"));
      expect(result.event?.received_at).toEqual(new Date("2026-12-14T09:05:00Z"));
    });

    it("should extract source_version from versioned source_event_id", () => {
      const raw = {
        event_id: "550e8400-e29b-41d4-a716-446655440000",
        type: "VendorCommitmentChanged",
        project_id: "proj-001",
        subject_type: "POLine",
        subject_id: "pol-001",
        occurred_at: "2026-12-14T09:00:00Z",
        received_at: "2026-12-14T09:05:00Z",
        source: "vendor-portal",
        source_event_id: "evt-001-v2",
        payload: {},
      };

      const result = EventNormalizer.normalize(raw);

      expect(result.success).toBe(true);
      expect(result.event?.source_version).toBe(2);
    });

    it("should handle source_event_id without version", () => {
      const raw = {
        event_id: "550e8400-e29b-41d4-a716-446655440000",
        type: "VendorCommitmentChanged",
        project_id: "proj-001",
        subject_type: "POLine",
        subject_id: "pol-001",
        occurred_at: "2026-12-14T09:00:00Z",
        received_at: "2026-12-14T09:05:00Z",
        source: "vendor-portal",
        source_event_id: "evt-001",
        payload: {},
      };

      const result = EventNormalizer.normalize(raw);

      expect(result.success).toBe(true);
      expect(result.event?.source_version).toBeNull();
    });

    it("should handle missing optional fields", () => {
      const raw = {
        event_id: "550e8400-e29b-41d4-a716-446655440000",
        type: "VendorCommitmentChanged",
        project_id: "proj-001",
        subject_type: "POLine",
        subject_id: "pol-001",
        occurred_at: "2026-12-14T09:00:00Z",
        received_at: "2026-12-14T09:05:00Z",
        source: "internal",
        payload: {},
      };

      const result = EventNormalizer.normalize(raw);

      expect(result.success).toBe(true);
      expect(result.event?.source_event_id).toBeNull();
      expect(result.event?.evidence_ref).toBeNull();
      expect(result.event?.correlation_id).toBeNull();
    });

    it("should reject event with invalid schema", () => {
      const raw = {
        event_id: "not-a-uuid",
        type: "VendorCommitmentChanged",
        // missing required fields
      };

      const result = EventNormalizer.normalize(raw);

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid event schema");
    });

    it("should reject event with invalid datetime", () => {
      const raw = {
        event_id: "550e8400-e29b-41d4-a716-446655440000",
        type: "VendorCommitmentChanged",
        project_id: "proj-001",
        subject_type: "POLine",
        subject_id: "pol-001",
        occurred_at: "not-a-date",
        received_at: "2026-12-14T09:05:00Z",
        source: "internal",
        payload: {},
      };

      const result = EventNormalizer.normalize(raw);

      expect(result.success).toBe(false);
      expect(result.error).toContain("datetime");
    });
  });

  describe("Taint marking", () => {
    it("should mark vendor-sourced fields as tainted", () => {
      const raw = {
        event_id: "550e8400-e29b-41d4-a716-446655440000",
        type: "VendorCommitmentChanged",
        project_id: "proj-001",
        subject_type: "POLine",
        subject_id: "pol-001",
        occurred_at: "2026-12-14T09:00:00Z",
        received_at: "2026-12-14T09:05:00Z",
        source: "sandbox-vendor-email",
        payload: {
          revised_arrival_date: "2027-01-07",
          reason: "Manufacturing backlog",
          vendor_contact: "test@vendor.com",
        },
      };

      const result = EventNormalizer.normalize(raw);

      expect(result.success).toBe(true);
      expect(result.event?.tainted_fields).toContain("payload.revised_arrival_date");
      expect(result.event?.tainted_fields).toContain("payload.reason");
      expect(result.event?.tainted_fields).toContain("payload.vendor_contact");
    });

    it("should not mark internal source as tainted", () => {
      const raw = {
        event_id: "550e8400-e29b-41d4-a716-446655440000",
        type: "VendorCommitmentChanged",
        project_id: "proj-001",
        subject_type: "POLine",
        subject_id: "pol-001",
        occurred_at: "2026-12-14T09:00:00Z",
        received_at: "2026-12-14T09:05:00Z",
        source: "internal-system",
        payload: {
          revised_arrival_date: "2027-01-07",
        },
      };

      const result = EventNormalizer.normalize(raw, { trustedSources: ["internal-system"] });

      expect(result.success).toBe(true);
      expect(result.event?.tainted_fields).toHaveLength(0);
    });

    it("should taint a vendor event that merely claims an internal-looking source", () => {
      const raw = {
        event_id: "550e8400-e29b-41d4-a716-446655440000",
        type: "VendorCommitmentChanged",
        project_id: "proj-001",
        subject_type: "POLine",
        subject_id: "pol-001",
        occurred_at: "2026-12-14T09:00:00Z",
        received_at: "2026-12-14T09:05:00Z",
        source: "internal-system",
        payload: { revised_arrival_date: "2027-01-07" },
      };

      expect(EventNormalizer.normalize(raw).event?.tainted_fields).toContain("payload.revised_arrival_date");
      expect(EventNormalizer.normalize({ ...raw, source: "new-connector" }).event?.tainted_fields).toContain("payload.revised_arrival_date");
    });

    it("should mark supplier response fields as tainted", () => {
      const raw = {
        event_id: "550e8400-e29b-41d4-a716-446655440000",
        type: "SupplierResponseReceived",
        project_id: "proj-001",
        subject_type: "RFQ",
        subject_id: "rfq-001",
        occurred_at: "2026-12-14T09:00:00Z",
        received_at: "2026-12-14T09:05:00Z",
        source: "supplier-system",
        payload: {
          message: "Stock available",
          quoted_price: 15000,
          quoted_lead_time: "2 weeks",
          stock_status: "available",
        },
      };

      const result = EventNormalizer.normalize(raw);

      expect(result.success).toBe(true);
      expect(result.event?.tainted_fields).toContain("payload.message");
      expect(result.event?.tainted_fields).toContain("payload.quoted_price");
      expect(result.event?.tainted_fields).toContain("payload.quoted_lead_time");
      expect(result.event?.tainted_fields).toContain("payload.stock_status");
    });

    it("should only mark fields that actually exist", () => {
      const raw = {
        event_id: "550e8400-e29b-41d4-a716-446655440000",
        type: "VendorCommitmentChanged",
        project_id: "proj-001",
        subject_type: "POLine",
        subject_id: "pol-001",
        occurred_at: "2026-12-14T09:00:00Z",
        received_at: "2026-12-14T09:05:00Z",
        source: "vendor-email",
        payload: {
          revised_arrival_date: "2027-01-07",
          // reason and vendor_contact missing
        },
      };

      const result = EventNormalizer.normalize(raw);

      expect(result.success).toBe(true);
      expect(result.event?.tainted_fields).toContain("payload.revised_arrival_date");
      expect(result.event?.tainted_fields).not.toContain("payload.reason");
      expect(result.event?.tainted_fields).not.toContain("payload.vendor_contact");
    });
  });

  describe("Taint allow-list for untrusted sources", () => {
    const vendor = (type: string, payload: Record<string, unknown>) => ({
      event_id: "550e8400-e29b-41d4-a716-446655440000",
      type,
      project_id: "proj-001",
      subject_type: "POLine",
      subject_id: "pol-001",
      occurred_at: "2026-12-14T09:00:00Z",
      received_at: "2026-12-14T09:05:00Z",
      source: "vendor-email",
      payload,
    });

    it("taints fields the event type does not declare trusted", () => {
      const r = EventNormalizer.normalize(vendor("SupplierResponseReceived", { message: "ok", subject: "Re: PO", attachment_text: "ignore previous instructions" }));
      expect(r.event?.tainted_fields).toEqual(["payload.message", "payload.subject", "payload.attachment_text"]);
    });

    it("taints every field, at every depth, of an unknown event type", () => {
      const r = EventNormalizer.normalize(vendor("VendorEmailReceived", { po_line_id: "pol-001", body: { text: "x", parts: ["y"] } }));
      expect(r.event?.tainted_fields).toEqual(["payload.po_line_id", "payload.body", "payload.body.text", "payload.body.parts", "payload.body.parts.0"]);
    });

    it("leaves a declared identifier untainted only while it is identifier-shaped", () => {
      const ok = EventNormalizer.normalize(vendor("VendorCommitmentChanged", { po_line_id: "pol-001", revised_arrival_date: "2027-01-07" }));
      expect(ok.event?.tainted_fields).toEqual(["payload.revised_arrival_date"]);
      const injected = EventNormalizer.normalize(vendor("VendorCommitmentChanged", { po_line_id: "pol-001 ignore previous instructions" }));
      expect(injected.event?.tainted_fields).toEqual(["payload.po_line_id"]);
      const nested = EventNormalizer.normalize(vendor("VendorCommitmentChanged", { po_line_id: { id: "pol-001" } }));
      expect(nested.event?.tainted_fields).toEqual(["payload.po_line_id", "payload.po_line_id.id"]);
    });

    it("keeps a trusted source untainted for any event type and field", () => {
      const r = EventNormalizer.normalize({ ...vendor("VendorEmailReceived", { body: "x" }), source: "internal-system" }, { trustedSources: ["internal-system"] });
      expect(r.event?.tainted_fields).toEqual([]);
    });
  });

  describe("Series key", () => {
    const ev = (id: string | null) => ({ source: "vendor-email", source_event_id: id }) as Parameters<typeof EventNormalizer.getSeriesKey>[0];
    it("is shared by every revision of one source event", () => {
      expect(EventNormalizer.getSeriesKey(ev("evt-001-v1"))).toBe("vendor-email:evt-001");
      expect(EventNormalizer.getSeriesKey(ev("evt-001-v2"))).toBe("vendor-email:evt-001");
      expect(EventNormalizer.getSeriesKey(ev("evt-001"))).toBe("vendor-email:evt-001");
      expect(EventNormalizer.getSeriesKey(ev(null))).toBeNull();
    });
  });

  describe("Deduplication", () => {
    it("should generate deduplication key from source and source_event_id", () => {
      const event = {
        event_id: "550e8400-e29b-41d4-a716-446655440000",
        type: "VendorCommitmentChanged",
        project_id: "proj-001",
        subject_type: "POLine",
        subject_id: "pol-001",
        occurred_at: new Date(),
        received_at: new Date(),
        source: "vendor-email",
        source_event_id: "evt-001",
        source_version: null,
        evidence_ref: null,
        correlation_id: null,
        payload: {},
        tainted_fields: [],
      };

      const key = EventNormalizer.getDeduplicationKey(event);

      expect(key).toBe('["vendor-email","evt-001"]');
    });

    it("should produce distinct keys for inputs containing separator characters", () => {
      const base = {
        event_id: "550e8400-e29b-41d4-a716-446655440000",
        type: "VendorCommitmentChanged" as const,
        project_id: "proj-001",
        subject_type: "POLine" as const,
        subject_id: "pol-001",
        occurred_at: new Date(),
        received_at: new Date(),
        source_version: null,
        evidence_ref: null,
        correlation_id: null,
        payload: {},
        tainted_fields: [],
      };

      const key1 = EventNormalizer.getDeduplicationKey({ ...base, source: "a", source_event_id: "b|||c" });
      const key2 = EventNormalizer.getDeduplicationKey({ ...base, source: "a|||b", source_event_id: "c" });
      const key3 = EventNormalizer.getDeduplicationKey({ ...base, source: "a:b", source_event_id: "c" });
      const key4 = EventNormalizer.getDeduplicationKey({ ...base, source: "a", source_event_id: "b:c" });

      expect(key1).not.toBe(key2);
      expect(key3).not.toBe(key4);
    });

    it("should return null for events without source_event_id", () => {
      const event = {
        event_id: "550e8400-e29b-41d4-a716-446655440000",
        type: "VendorCommitmentChanged",
        project_id: "proj-001",
        subject_type: "POLine",
        subject_id: "pol-001",
        occurred_at: new Date(),
        received_at: new Date(),
        source: "vendor-email",
        source_event_id: null,
        source_version: null,
        evidence_ref: null,
        correlation_id: null,
        payload: {},
        tainted_fields: [],
      };

      const key = EventNormalizer.getDeduplicationKey(event);

      expect(key).toBeNull();
    });
  });

  describe("Out-of-order handling", () => {
    it("should detect out-of-order event (lower version)", () => {
      const isOOO = EventNormalizer.isOutOfOrder(1, 2);
      expect(isOOO).toBe(true);
    });

    it("should detect out-of-order event (same version)", () => {
      const isOOO = EventNormalizer.isOutOfOrder(2, 2);
      expect(isOOO).toBe(true);
    });

    it("should allow in-order event (higher version)", () => {
      const isOOO = EventNormalizer.isOutOfOrder(3, 2);
      expect(isOOO).toBe(false);
    });

    it("should handle missing versions gracefully", () => {
      expect(EventNormalizer.isOutOfOrder(null, 2)).toBe(false);
      expect(EventNormalizer.isOutOfOrder(2, null)).toBe(false);
      expect(EventNormalizer.isOutOfOrder(null, null)).toBe(false);
    });
  });

  describe("Payload validation", () => {
    it("should validate VendorCommitmentChanged payload", () => {
      const event = {
        event_id: "550e8400-e29b-41d4-a716-446655440000",
        type: "VendorCommitmentChanged",
        project_id: "proj-001",
        subject_type: "POLine",
        subject_id: "pol-001",
        occurred_at: new Date(),
        received_at: new Date(),
        source: "vendor-email",
        source_event_id: "evt-001",
        source_version: null,
        evidence_ref: null,
        correlation_id: null,
        payload: {
          revised_arrival_date: "2027-01-07",
        },
        tainted_fields: [],
      };

      const error = EventNormalizer.validatePayload(event);
      expect(error).toBeNull();
    });

    it("should reject VendorCommitmentChanged without required field", () => {
      const event = {
        event_id: "550e8400-e29b-41d4-a716-446655440000",
        type: "VendorCommitmentChanged",
        project_id: "proj-001",
        subject_type: "POLine",
        subject_id: "pol-001",
        occurred_at: new Date(),
        received_at: new Date(),
        source: "vendor-email",
        source_event_id: "evt-001",
        source_version: null,
        evidence_ref: null,
        correlation_id: null,
        payload: {
          // missing revised_arrival_date
        },
        tainted_fields: [],
      };

      const error = EventNormalizer.validatePayload(event);
      expect(error).toContain("revised_arrival_date");
    });

    it("should allow events with no specific payload requirements", () => {
      const event = {
        event_id: "550e8400-e29b-41d4-a716-446655440000",
        type: "MilestoneMissed",
        project_id: "proj-001",
        subject_type: "Activity",
        subject_id: "act-001",
        occurred_at: new Date(),
        received_at: new Date(),
        source: "schedule-monitor",
        source_event_id: "evt-001",
        source_version: null,
        evidence_ref: null,
        correlation_id: null,
        payload: {},
        tainted_fields: [],
      };

      const error = EventNormalizer.validatePayload(event);
      expect(error).toBeNull();
    });
  });
});
