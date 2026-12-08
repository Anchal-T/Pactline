// IncidentRuntime Tests — Phase 2D
import { describe, it, expect, beforeEach, vi } from "vitest";
import { IncidentRuntime, MemoryEventStore, propagateEvent, type Clock, type EventPropagationDeps, type EventStore } from "./incident-runtime.js";
import type { NormalizedEvent } from "@pactline/domain";

describe("IncidentRuntime", () => {
  let clock: Clock;
  let eventStore: EventStore;
  let runtime: IncidentRuntime;

  // Helper to create a test event
  const createEvent = (overrides: Partial<NormalizedEvent> = {}): NormalizedEvent => ({
    event_id: "550e8400-e29b-41d4-a716-446655440000",
    type: "VendorCommitmentChanged",
    project_id: "proj-001",
    subject_type: "POLine",
    subject_id: "pol-001",
    occurred_at: new Date("2026-12-14T09:00:00Z"),
    received_at: new Date("2026-12-14T09:05:00Z"),
    source: "vendor-email",
    source_event_id: "evt-001",
    source_version: null,
    evidence_ref: null,
    correlation_id: null,
    payload: {
      revised_arrival_date: "2027-01-07",
    },
    tainted_fields: ["payload.revised_arrival_date"],
    ...overrides,
  });

  beforeEach(() => {
    clock = { now: () => new Date("2026-12-14T10:00:00Z") };
    eventStore = new MemoryEventStore();
    runtime = new IncidentRuntime(clock, eventStore);
  });

  const stored = () => (eventStore as MemoryEventStore).events;
  const ev = (id: string | null, version: number | null, source = "vendor-email") => createEvent({ source, source_event_id: id, source_version: version });

  describe("ingestEvent", () => {
    it("stores a new event", async () => {
      const event = createEvent();
      const result = await runtime.ingestEvent(event);
      expect(result).toEqual({ success: true, event_id: event.event_id });
      expect(stored()).toEqual([event]);
    });

    it.each([
      [createEvent({ payload: { revised_arrival_date: "2027-02-30" } }), "revised_arrival_date"],
      [createEvent({ type: "ShipmentReceived", payload: { po_line_id: "pol-001", quantity: -5 } }), "quantity"],
      [createEvent({ occurred_at: new Date("2099-01-01T00:00:00Z") }), "occurred_at"],
    ])("rejects an invalid event before storage (%#)", async (event, field) => {
      expect(await runtime.ingestEvent(event)).toMatchObject({ success: false, error: expect.stringContaining(field) });
      expect(stored()).toHaveLength(0);
    });

    it("rejects an exact redelivery", async () => {
      await runtime.ingestEvent(ev("evt-001", null));
      const result = await runtime.ingestEvent(ev("evt-001", null));
      expect(result.duplicate).toBe(true);
      expect(stored()).toHaveLength(1);
    });

    it("does not deduplicate events without a source_event_id", async () => {
      await runtime.ingestEvent(ev(null, null));
      await runtime.ingestEvent(ev(null, null));
      expect(stored()).toHaveLength(2);
    });

    it("rejects an older revision after a newer one is stored", async () => {
      await runtime.ingestEvent(ev("evt-001-v2", 2));
      const result = await runtime.ingestEvent(ev("evt-001-v1", 1));
      expect(result.out_of_order).toBe(true);
      expect(stored()).toHaveLength(1);
    });

    it("rejects a different delivery of the same version", async () => {
      await runtime.ingestEvent(ev("evt-001-v2", 2));
      expect((await runtime.ingestEvent(ev("evt-001-v2", 2))).duplicate).toBe(true);
    });

    it("accepts a newer revision", async () => {
      await runtime.ingestEvent(ev("evt-001-v2", 2));
      const result = await runtime.ingestEvent(ev("evt-001-v3", 3));
      expect(result.out_of_order).toBeUndefined();
      expect(stored()).toHaveLength(2);
    });

    it("keeps series separate per source and per event", async () => {
      await runtime.ingestEvent(ev("evt-001-v2", 2, "vendor-email"));
      expect((await runtime.ingestEvent(ev("evt-001-v1", 1, "vendor-portal"))).out_of_order).toBeUndefined();
      expect((await runtime.ingestEvent(ev("evt-002-v1", 1, "vendor-email"))).out_of_order).toBeUndefined();
    });

    it("accepts only one of many overlapping deliveries", async () => {
      const results = await Promise.all(Array.from({ length: 5 }, () => runtime.ingestEvent(ev("evt-009", null))));
      expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
      expect(stored()).toHaveLength(1);
    });

    it("never lets an older revision land after a newer one under overlap", async () => {
      await Promise.all([runtime.ingestEvent(ev("evt-007-v1", 1)), runtime.ingestEvent(ev("evt-007-v2", 2))]);
      expect(stored().map((e) => e.source_version)).toContain(2);
      await runtime.ingestEvent(ev("evt-007-v1", 1));
      expect(stored().filter((e) => e.source_version === 1).length).toBeLessThanOrEqual(1);
    });

    it("reports store errors without throwing", async () => {
      eventStore = { storeIfNew: vi.fn().mockRejectedValue(new Error("DB error")) };
      runtime = new IncidentRuntime(clock, eventStore);
      const result = await runtime.ingestEvent(createEvent());
      expect(result.success).toBe(false);
      expect(result.error).toContain("DB error");
    });

    it("applies an ApprovalGranted event through ingestEvent", async () => {
      let status = "AWAITING_APPROVAL";
      const lifecycle: NonNullable<EventPropagationDeps["lifecycle"]> = {
        async applyApprovalGrant(input) {
          expect(input).toMatchObject({ approval_id: "approval-1", incident_id: "inc-1", project_id: "proj-001" });
          status = "EXECUTING";
          return { applied: true };
        },
        async recordShipmentReceived() {
          throw new Error("not used");
        },
      };
      const propagation = {
        clock,
        worldState: {} as EventPropagationDeps["worldState"],
        worldStateWriter: {} as EventPropagationDeps["worldStateWriter"],
        lifecycle,
      } satisfies EventPropagationDeps;
      runtime = new IncidentRuntime(clock, eventStore, null, propagation);

      const event = createEvent({
        event_id: "550e8400-e29b-41d4-a716-446655440001",
        type: "ApprovalGranted",
        subject_type: "Approval",
        subject_id: "approval-1",
        correlation_id: "inc-1",
        payload: { approval_id: "approval-1", incident_id: "inc-1" },
      });

      await expect(runtime.ingestEvent(event)).resolves.toMatchObject({ success: true, event_id: event.event_id });
      expect(status).toBe("EXECUTING");
    });

    it("logs and refuses a stale ApprovalGranted event without transitioning", async () => {
      let status = "AWAITING_APPROVAL";
      const lifecycle: NonNullable<EventPropagationDeps["lifecycle"]> = {
        async applyApprovalGrant() {
          return { applied: false, refusal_reason: "Approval pins plan_rev=plan-old, current is plan-new" };
        },
        async recordShipmentReceived() {
          throw new Error("not used");
        },
      };
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      runtime = new IncidentRuntime(clock, eventStore, null, {
        clock,
        worldState: {} as EventPropagationDeps["worldState"],
        worldStateWriter: {} as EventPropagationDeps["worldStateWriter"],
        lifecycle,
      });
      const event = createEvent({
        event_id: "550e8400-e29b-41d4-a716-446655440002",
        type: "ApprovalGranted",
        subject_type: "Approval",
        subject_id: "approval-1",
        correlation_id: "inc-1",
        payload: { approval_id: "approval-1", incident_id: "inc-1" },
      });

      await expect(runtime.ingestEvent(event)).resolves.toMatchObject({
        success: true,
        event_id: event.event_id,
        action: "approval_refused",
        warning: "Approval pins plan_rev=plan-old, current is plan-new",
      });
      expect(status).toBe("AWAITING_APPROVAL");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Approval pins plan_rev=plan-old"));
      warn.mockRestore();
    });

    it("records partial receipt quantities through ingestEvent without accepting them", async () => {
      let status = "MITIGATED";
      let acceptedQty = 0;
      let recorded: Parameters<NonNullable<EventPropagationDeps["lifecycle"]>["recordShipmentReceived"]>[0] | null = null;
      const lifecycle: NonNullable<EventPropagationDeps["lifecycle"]> = {
        async applyApprovalGrant() {
          throw new Error("not used");
        },
        async recordShipmentReceived(input) {
          recorded = input;
          status = "VERIFYING";
        },
      };
      runtime = new IncidentRuntime(clock, eventStore, null, {
        clock,
        worldState: {} as EventPropagationDeps["worldState"],
        worldStateWriter: {} as EventPropagationDeps["worldStateWriter"],
        lifecycle,
      });
      const event = createEvent({
        event_id: "550e8400-e29b-41d4-a716-446655440003",
        type: "ShipmentReceived",
        subject_type: "POLine",
        subject_id: "pol-001",
        correlation_id: "inc-1",
        payload: { receipt_id: "receipt-1", po_line_id: "pol-001", quantity: 2, shipped_qty: 2, received_qty: 1, accepted_qty: 1 },
      });

      await expect(runtime.ingestEvent(event)).resolves.toMatchObject({ success: true, event_id: event.event_id });
      expect(status).toBe("VERIFYING");
      expect(recorded).toMatchObject({ shipped_qty: 2, received_qty: 1, incident_id: "inc-1", po_line_id: "pol-001" });
      expect(recorded).not.toHaveProperty("accepted_qty");
      expect(acceptedQty).toBe(0);
    });

    it("rejects missing, mismatched, or unknown incident references instead of silently succeeding", async () => {
      const applyApprovalGrant = vi.fn(async () => ({ applied: true }));
      const recordShipmentReceived = vi.fn(async (input: Parameters<NonNullable<EventPropagationDeps["lifecycle"]>["recordShipmentReceived"]>[0]) => {
        if (input.incident_id === "inc-unknown") throw new Error("Incident inc-unknown not found");
      });
      const lifecycle: NonNullable<EventPropagationDeps["lifecycle"]> = { applyApprovalGrant, recordShipmentReceived };
      runtime = new IncidentRuntime(clock, eventStore, null, {
        clock,
        worldState: {} as EventPropagationDeps["worldState"],
        worldStateWriter: {} as EventPropagationDeps["worldStateWriter"],
        lifecycle,
      });

      const missing = createEvent({
        event_id: "550e8400-e29b-41d4-a716-446655440004",
        type: "ShipmentReceived",
        source_event_id: "shipment-missing-reference",
        subject_type: "POLine",
        subject_id: "pol-001",
        correlation_id: null,
        payload: { po_line_id: "pol-001", quantity: 1 },
      });
      const mismatched = createEvent({
        event_id: "550e8400-e29b-41d4-a716-446655440005",
        type: "ApprovalGranted",
        source_event_id: "approval-mismatched-reference",
        subject_type: "Approval",
        subject_id: "approval-1",
        correlation_id: "inc-a",
        payload: { approval_id: "approval-1", incident_id: "inc-b" },
      });
      const unknown = createEvent({
        event_id: "550e8400-e29b-41d4-a716-446655440006",
        source_event_id: "shipment-unknown-incident",
        type: "ShipmentReceived",
        subject_type: "POLine",
        subject_id: "pol-001",
        correlation_id: "inc-unknown",
        payload: { po_line_id: "pol-001", quantity: 1 },
      });

      await expect(runtime.ingestEvent(missing)).resolves.toMatchObject({ success: false, error: expect.stringContaining("requires an incident_id or correlation_id") });
      await expect(runtime.ingestEvent(mismatched)).resolves.toMatchObject({ success: false, error: expect.stringContaining("does not match event correlation") });
      await expect(runtime.ingestEvent(unknown)).resolves.toMatchObject({ success: false, error: "Incident inc-unknown not found" });
      expect(applyApprovalGrant).not.toHaveBeenCalled();
      expect(recordShipmentReceived).toHaveBeenCalledWith(expect.objectContaining({ incident_id: "inc-unknown" }));
    });
  });

  describe("incident links (ANC-98)", () => {
    const linkingStore = (link: (event: NormalizedEvent) => Promise<string | null>) => {
      const memory = new MemoryEventStore();
      return { memory, store: { storeIfNew: memory.storeIfNew.bind(memory), linkIncident: vi.fn(link) } };
    };

    it("links a newly stored event after propagation has written the world facts", async () => {
      const order: string[] = [];
      const { store } = linkingStore(async () => { order.push("link"); return "inc-1"; });
      const propagation = {
        clock,
        worldState: {
          getPOLineForecast: vi.fn().mockResolvedValue({ po_line_id: "pol-001", package_id: "pkg-1", material_need_id: "need-1", contractual_arrival: "2026-12-28", current_forecast_arrival: "2026-12-28", required_usable_date: "2027-01-05", readiness_buffer_days: 2 }),
          getMaterialNeedContext: vi.fn().mockResolvedValue({ material_need_id: "need-1", package_id: "pkg-1", activity_id: "act-1", required_qty: 2, required_usable_date: "2027-01-05", readiness_buffer_days: 2 }),
          getSchedule: vi.fn(),
          getActiveIncidentForNeed: vi.fn(),
        },
        worldStateWriter: {
          updatePOLineForecast: vi.fn(async () => { order.push("forecast"); }),
          recordVendorCommitment: vi.fn(async () => { order.push("commitment"); }),
        },
      };
      runtime = new IncidentRuntime(clock, store, null, propagation as never);
      expect((await runtime.ingestEvent(createEvent())).success).toBe(true);
      expect(order).toEqual(["forecast", "commitment", "link"]);
      expect(store.linkIncident).toHaveBeenCalledWith(createEvent());
    });

    it("does not relink a redelivery or an out-of-order revision", async () => {
      const { store } = linkingStore(async () => null);
      runtime = new IncidentRuntime(clock, store);
      await runtime.ingestEvent(ev("evt-001-v2", 2));
      expect((await runtime.ingestEvent(ev("evt-001-v2", 2))).duplicate).toBe(true);
      expect((await runtime.ingestEvent(ev("evt-001-v1", 1))).out_of_order).toBe(true);
      expect(store.linkIncident).toHaveBeenCalledTimes(1);
    });

    it("reports a failed link as a failed ingestion, so a transactional caller rolls the event back", async () => {
      const { store } = linkingStore(async () => { throw new Error("link lookup failed"); });
      runtime = new IncidentRuntime(clock, store);
      expect(await runtime.ingestEvent(createEvent())).toMatchObject({ success: false, error: "link lookup failed" });
    });
  });

  describe("propagateEvent", () => {
    it.each(["2027-02-30", 12345])("rejects invalid arrival %j before reading or writing world state", async (arrival) => {
      const worldState = {
        getPOLineForecast: vi.fn(),
        getMaterialNeedContext: vi.fn(),
        getSchedule: vi.fn(),
        getActiveIncidentForNeed: vi.fn(),
      };
      const worldStateWriter = {
        updatePOLineForecast: vi.fn(),
        recordVendorCommitment: vi.fn(),
      };
      const result = await propagateEvent(createEvent({ payload: { revised_arrival_date: arrival } }), {
        clock,
        worldState,
        worldStateWriter,
      });

      expect(result).toMatchObject({ success: false, error: expect.stringContaining("revised_arrival_date") });
      expect(worldState.getPOLineForecast).not.toHaveBeenCalled();
      expect(worldStateWriter.updatePOLineForecast).not.toHaveBeenCalled();
      expect(worldStateWriter.recordVendorCommitment).not.toHaveBeenCalled();
    });
  });

  describe("ticks without scheduler wiring", () => {
    it.each(["tickIncidents", "tickTasks", "tickOutbox"] as const)("%s rejects", async (tick) => {
      await expect(runtime[tick]()).rejects.toThrow("without scheduler dependencies");
    });
  });
});
