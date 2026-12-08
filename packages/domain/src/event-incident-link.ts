// Which incident a stored event belongs to (ANC-98). Resolved once at ingest from the identifiers the event names,
// never from correlation_id, and never guessed: an event whose references are missing, contradictory or ambiguous
// stays unlinked.
import type { NormalizedEvent } from "./event-normalizer.js";

/** The identifiers an event names, each from its subject or a known payload field. */
export interface EventIncidentRefs {
  readonly incidentId: string | null;
  readonly poLineId: string | null;
  readonly offerId: string | null;
}

const text = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);

/** The single distinct value, or `undefined` when the event names two different ones. */
function one(...values: Array<string | null>): string | null | undefined {
  const distinct = [...new Set(values.filter((v): v is string => v !== null))];
  return distinct.length > 1 ? undefined : distinct[0] ?? null;
}

/**
 * Pure: the incident, PO line and offer an event names. The subject counts when its type matches; payload fields
 * `incident_id`, `po_line_id`, `for_po_line_id` and `offer_id` count when they are strings. Null when the event
 * names two different values of one kind, because either could be wrong.
 */
export function eventIncidentRefs(event: Pick<NormalizedEvent, "subject_type" | "subject_id" | "payload">): EventIncidentRefs | null {
  const subject = (type: string) => (event.subject_type === type ? text(event.subject_id) : null);
  const p = event.payload;
  const incidentId = one(subject("Incident"), text(p.incident_id));
  const poLineId = one(subject("POLine"), text(p.po_line_id), text(p.for_po_line_id));
  const offerId = one(subject("SupplierOffer"), text(p.offer_id));
  if (incidentId === undefined || poLineId === undefined || offerId === undefined) return null;
  return { incidentId, poLineId, offerId };
}

/** Reads the resolver needs, each scoped to the event's project by the implementation. */
export interface IncidentLinkLookup {
  /** The incident with this exact id in the project, or null. */
  incident(id: string): Promise<{ id: string; poLineId: string | null } | null>;
  /** Distinct `for_po_line_id` values (null included) of the stored offers with this offer id. */
  offerPoLines(offerId: string): Promise<Array<string | null>>;
  /** Ids of the incidents on this PO line that are not CLOSED. Two are enough to know it is ambiguous. */
  openIncidentsOnLine(poLineId: string): Promise<string[]>;
}

/**
 * The incident an event belongs to, or null.
 *
 * 1. The PO line is the one the event names; failing that, the single line every stored offer it names was made for.
 * 2. An incident the event names that exists in the project wins, unless it sits on a different PO line.
 * 3. Otherwise the PO line's only open incident. A fixture or external incident id that ingest never opened
 *    therefore resolves through the PO line to the incident ingest did open.
 */
export async function resolveEventIncidentLink(refs: EventIncidentRefs | null, lookup: IncidentLinkLookup): Promise<string | null> {
  if (!refs) return null;
  let poLineId = refs.poLineId;
  if (poLineId === null && refs.offerId !== null) {
    const lines = await lookup.offerPoLines(refs.offerId);
    poLineId = lines.length === 1 ? lines[0] ?? null : null;
  }
  if (refs.incidentId !== null) {
    const named = await lookup.incident(refs.incidentId);
    if (named) return poLineId === null || named.poLineId === null || named.poLineId === poLineId ? named.id : null;
  }
  if (poLineId === null) return null;
  const open = await lookup.openIncidentsOnLine(poLineId);
  return open.length === 1 ? open[0]! : null;
}
