import { describe, expect, it, vi } from "vitest";
import { dispatchIncidentChange, type IncidentNotifier } from "./incidents.js";

describe("dispatchIncidentChange", () => {
  it.each([
    ["incident_created", "notifyIncidentCreated"],
    ["incident_updated", "notifyIncidentUpdated"],
    ["incident_deleted", "notifyIncidentDeleted"],
  ] as const)("dispatches %s to the incident WebSocket manager", (type, method) => {
    const notifier: Record<keyof IncidentNotifier, ReturnType<typeof vi.fn>> = {
      notifyIncidentCreated: vi.fn(),
      notifyIncidentUpdated: vi.fn(),
      notifyIncidentDeleted: vi.fn(),
    };

    expect(dispatchIncidentChange(JSON.stringify({ type, incidentId: "inc-1" }), notifier)).toBe(true);
    expect(notifier[method]).toHaveBeenCalledOnce();
    expect(notifier[method]).toHaveBeenCalledWith("inc-1");
    expect(Object.entries(notifier).filter(([name]) => name !== method).every(([, call]) => call.mock.calls.length === 0)).toBe(true);
  });

  it.each([
    "not json",
    "{}",
    JSON.stringify({ type: "incident_updated" }),
    JSON.stringify({ type: "unknown", incidentId: "inc-1" }),
  ])("ignores invalid notifications: %s", (payload) => {
    const notifier: IncidentNotifier = {
      notifyIncidentCreated: vi.fn(),
      notifyIncidentUpdated: vi.fn(),
      notifyIncidentDeleted: vi.fn(),
    };

    expect(dispatchIncidentChange(payload, notifier)).toBe(false);
    expect(notifier.notifyIncidentCreated).not.toHaveBeenCalled();
    expect(notifier.notifyIncidentUpdated).not.toHaveBeenCalled();
    expect(notifier.notifyIncidentDeleted).not.toHaveBeenCalled();
  });
});
