// ANC-98: an event addressed to an incident resolves to the incident ingest opened, or stays unlinked.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { eventIncidentRefs, resolveEventIncidentLink, type IncidentLinkLookup } from "./event-incident-link.js";

const event = (subject_type: string, subject_id: string, payload: Record<string, unknown> = {}) => ({ subject_type, subject_id, payload });

interface World {
  incidents: Array<{ id: string; poLineId: string | null; status: string }>;
  offers: Array<{ offerId: string; poLineId: string | null }>;
}

function lookup(world: World): IncidentLinkLookup {
  return {
    incident: async (id) => world.incidents.find((i) => i.id === id) ?? null,
    offerPoLines: async (offerId) => [...new Set(world.offers.filter((o) => o.offerId === offerId).map((o) => o.poLineId))],
    openIncidentsOnLine: async (line) => world.incidents.filter((i) => i.poLineId === line && i.status !== "CLOSED").map((i) => i.id).slice(0, 2),
  };
}

const opened = { id: "inc-need-pump-001-1765702800000", poLineId: "pol-1", status: "INVESTIGATING" };
const resolve = (e: ReturnType<typeof event>, world: World) => resolveEventIncidentLink(eventIncidentRefs(e), lookup(world));

describe("eventIncidentRefs", () => {
  it("reads the subject and the known payload fields", () => {
    expect(eventIncidentRefs(event("Incident", "inc-x", { po_line_id: "pol-1" }))).toEqual({ incidentId: "inc-x", poLineId: "pol-1", offerId: null });
    expect(eventIncidentRefs(event("SupplierOffer", "offer-a", { for_po_line_id: "pol-1" }))).toEqual({ incidentId: null, poLineId: "pol-1", offerId: "offer-a" });
    expect(eventIncidentRefs(event("Approval", "ap-1", { incident_id: "inc-x", offer_id: "offer-a" }))).toEqual({ incidentId: "inc-x", poLineId: null, offerId: "offer-a" });
  });

  it("never reads correlation_id, and ignores values that are not strings", () => {
    const refs = eventIncidentRefs({ ...event("Package", "pkg-1", { po_line_id: 7, incident_id: { id: "inc-x" } }), correlation_id: "inc-victim" } as never);
    expect(refs).toEqual({ incidentId: null, poLineId: null, offerId: null });
  });

  it("returns null when the event names two different values of one kind", () => {
    expect(eventIncidentRefs(event("POLine", "pol-1", { po_line_id: "pol-2" }))).toBeNull();
    expect(eventIncidentRefs(event("Incident", "inc-a", { incident_id: "inc-b" }))).toBeNull();
    expect(eventIncidentRefs(event("SupplierOffer", "offer-a", { offer_id: "offer-b" }))).toBeNull();
    expect(eventIncidentRefs(event("POLine", "pol-1", { po_line_id: "pol-1" }))).toEqual({ incidentId: null, poLineId: "pol-1", offerId: null });
  });
});

describe("resolveEventIncidentLink", () => {
  const world: World = { incidents: [opened], offers: [{ offerId: "offer-a", poLineId: "pol-1" }] };

  it("maps an incident id ingest never opened to the PO line's open incident", async () => {
    expect(await resolve(event("Incident", "inc-demo-pump-001", { po_line_id: "pol-1" }), world)).toBe(opened.id);
  });

  it("links an approval through the PO line of the offer it names", async () => {
    expect(await resolve(event("Approval", "ap-1", { incident_id: "inc-demo-pump-001", offer_id: "offer-a" }), world)).toBe(opened.id);
  });

  it("links an event that names a real incident in the project directly", async () => {
    const closed = { id: "inc-closed", poLineId: "pol-1", status: "CLOSED" };
    expect(await resolve(event("Incident", "inc-closed"), { ...world, incidents: [opened, closed] })).toBe("inc-closed");
  });

  it("refuses a named incident on a different PO line instead of falling back", async () => {
    const other = { id: "inc-other", poLineId: "pol-2", status: "DETECTED" };
    expect(await resolve(event("Incident", "inc-other", { po_line_id: "pol-1" }), { ...world, incidents: [opened, other] })).toBeNull();
  });

  it("stays unlinked when the PO line has no open incident or more than one", async () => {
    expect(await resolve(event("POLine", "pol-1"), { ...world, incidents: [{ ...opened, status: "CLOSED" }] })).toBeNull();
    const second = { id: "inc-second", poLineId: "pol-1", status: "DETECTED" };
    expect(await resolve(event("POLine", "pol-1"), { ...world, incidents: [opened, second] })).toBeNull();
  });

  it("stays unlinked when the offer is unknown or was made for more than one PO line", async () => {
    expect(await resolve(event("Approval", "ap-1", { offer_id: "offer-unknown" }), world)).toBeNull();
    const split: World = { ...world, offers: [{ offerId: "offer-a", poLineId: "pol-1" }, { offerId: "offer-a", poLineId: "pol-2" }] };
    expect(await resolve(event("Approval", "ap-1", { offer_id: "offer-a" }), split)).toBeNull();
    const lineless: World = { ...world, offers: [{ offerId: "offer-a", poLineId: null }] };
    expect(await resolve(event("Approval", "ap-1", { offer_id: "offer-a" }), lineless)).toBeNull();
  });

  it("stays unlinked when the event names nothing it can be placed by", async () => {
    expect(await resolve(event("Package", "pkg-1", { message: "see inc-demo-pump-001" }), world)).toBeNull();
    expect(await resolve(event("Incident", "inc-unknown"), world)).toBeNull();
  });
});

describe("demo fixtures", () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "data", "fixtures", "demo-events");
  const fixtures = readdirSync(dir)
    .filter((f) => /^\d{2}[a-z]?-.*\.json$/.test(f))
    .map((f) => ({ file: f, ...(JSON.parse(readFileSync(join(dir, f), "utf8")) as { type: string; subject_type: string; subject_id: string; payload: Record<string, unknown> }) }));
  // The demo load: ingest opens its own incident ids for the pump line (01) and the anchor line (10).
  const demo: World = {
    incidents: [
      { id: "inc-need-pump-001-1", poLineId: "pol-pump-001", status: "AWAITING_APPROVAL" },
      { id: "inc-need-anchor-001-1", poLineId: "pol-pump-anchor-001", status: "DETECTED" },
    ],
    offers: fixtures.filter((f) => f.type === "OfferReceived").map((f) => ({ offerId: f.subject_id, poLineId: (f.payload.for_po_line_id as string) ?? null })),
  };

  it("links every fixture event, those addressed to inc-demo-pump-001 included, to an incident ingest opened", async () => {
    expect(fixtures.length).toBe(15);
    for (const f of fixtures) {
      const expected = f.subject_id === "pol-pump-anchor-001" ? "inc-need-anchor-001-1" : "inc-need-pump-001-1";
      expect([f.file, await resolve(f, demo)]).toEqual([f.file, expected]);
    }
  });
});
