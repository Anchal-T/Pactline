import { describe, expect, it } from "vitest";
import {
  buildActivityStats,
  compareEntries,
  decodeCursor,
  encodeCursor,
  eventRelatesToIncident,
  isOlderThanCursor,
  mergePage,
  SOURCE_KINDS,
  sourceAdmits,
  mapApprovalRow,
  mapAuditRow,
  mapDecisionRow,
  mapEventRow,
  mapReceiptRow,
  mapTaskRow,
  parseFeedQuery,
  readModelUsage,
  summarizeUsage,
  type ActivityEntry,
  type FeedCursor,
} from "./agent-activity.js";

const T = new Date("2026-12-05T10:00:00Z");
const usage = (over: Partial<{ model: string; tokens_in: number; tokens_out: number; usd: number; ms: number }> = {}) => ({
  model: "gpt-test", tokens_in: 100, tokens_out: 20, usd: 0.01, ms: 1200, ...over,
});

describe("row mappers", () => {
  it("maps a domain event to EVENT_RECEIVED at its receipt time, with no model fields", () => {
    const e = mapEventRow({
      id: "row-1", eventId: "evt-uuid", type: "VendorCommitmentChanged", subjectId: "pol-1", source: "sandbox-vendor-email",
      receivedAt: T, triggerPending: true, incidentId: "inc-1",
    });
    expect(e).toMatchObject({
      kind: "EVENT_RECEIVED", at: "2026-12-05T10:00:00.000Z", incident_id: "inc-1", status: "TRIGGER_PENDING", role: null,
      model: null, cost_usd: null, latency_ms: null, tokens: null, ref: "evt-uuid",
    });
  });

  it("maps a completed specialist task with recorded model usage", () => {
    const e = mapTaskRow({
      taskId: "t-1", incidentId: "inc-1", role: "INVESTIGATION", objective: "assess delay", status: "COMPLETED",
      createdAt: new Date("2026-12-05T09:59:00Z"), completedAt: T,
      resultEnvelope: { model_usage: [usage({ model: "m-a", tokens_in: 10, tokens_out: 5, usd: 0.5, ms: 300 }), usage({ model: "m-a", tokens_in: 1, tokens_out: 1, usd: 0.25, ms: 100 })] },
    });
    expect(e).toMatchObject({
      kind: "SPECIALIST_CALL", role: "INVESTIGATION", action: "assess delay", status: "COMPLETED",
      at: "2026-12-05T10:00:00.000Z", model: "m-a", cost_usd: 0.75, latency_ms: 400, tokens: { input: 11, output: 6, total: 17 },
    });
    expect(e.summary).toBe("INVESTIGATION finished: assess delay");
  });

  it("keeps a task without recorded model usage null, not zero", () => {
    const e = mapTaskRow({
      taskId: "t-2", incidentId: null, role: "COMPLIANCE_EXTRACTION", objective: "check submittal", status: "COMPLETED",
      createdAt: T, completedAt: T, resultEnvelope: { model_usage: [] },
    });
    expect(e).toMatchObject({ model: null, cost_usd: null, latency_ms: null, tokens: null });
  });

  it("times an open task at its call time and marks stale and failed tasks", () => {
    const queued = mapTaskRow({
      taskId: "t-3", incidentId: null, role: "INVESTIGATION", objective: "o", status: "PENDING",
      createdAt: new Date("2026-12-05T09:00:00Z"), completedAt: null, resultEnvelope: null,
    });
    expect(queued.at).toBe("2026-12-05T09:00:00.000Z");
    expect(queued.summary).toBe("INVESTIGATION queued: o");
    const stale = mapTaskRow({
      taskId: "t-4", incidentId: null, role: "INVESTIGATION", objective: "o", status: "STALE",
      createdAt: T, completedAt: T, resultEnvelope: null,
    });
    expect(stale.summary).toBe("INVESTIGATION went stale: o");
  });

  it("maps operator decision records to OPERATOR_DECISION with the OPERATOR role", () => {
    const e = mapDecisionRow({ recordId: "dec-1", incidentId: "inc-1", kind: "APPROVAL_REQUEST", recordedAt: T });
    expect(e).toMatchObject({ kind: "OPERATOR_DECISION", role: "OPERATOR", action: "APPROVAL_REQUEST", cost_usd: null });
    expect(mapDecisionRow({ recordId: "dec-2", incidentId: "inc-1", kind: "PLAN", recordedAt: T }).summary)
      .toBe("Operator recorded a plan revision");
  });

  it("maps an action receipt and keeps its idempotency key as the reference", () => {
    const e = mapReceiptRow({
      receiptId: "r-1", idempotencyKey: "idem-abc", status: "CONFIRMED", actionType: "SEND_PO_CHANGE", incidentId: "inc-1",
      recipient: "vendor@example.test", subjectId: "pol-1", createdAt: T,
    });
    expect(e).toMatchObject({ kind: "ACTION_RECEIPT", action: "SEND_PO_CHANGE", status: "CONFIRMED", ref: "idem-abc" });
    expect(e.summary).toBe("SEND_PO_CHANGE to vendor@example.test");
  });

  it("maps granted and rejected approvals at their decision time", () => {
    const e = mapApprovalRow({ id: "ap-1", incidentId: "inc-1", scope: "SUBSTITUTION", outcome: "REJECTED", decidedBy: "reviewer", decidedAt: T });
    expect(e).toMatchObject({ kind: "APPROVAL", status: "REJECTED", at: "2026-12-05T10:00:00.000Z", incident_id: "inc-1" });
    expect(e.summary).toBe("Approval rejected for SUBSTITUTION by reviewer");
  });

  it("separates RUNTIME_ audit from incident audit", () => {
    const runtime = mapAuditRow({ id: "a-1", incidentId: "inc-1", eventType: "RUNTIME_STALE_RESULT", toStatus: null, actor: "investigation", reason: "stale", occurredAt: T });
    const incident = mapAuditRow({ id: "a-2", incidentId: "inc-1", eventType: "TRANSITION", toStatus: "MITIGATED", actor: "operator", reason: null, occurredAt: T });
    expect(runtime.kind).toBe("RUNTIME_AUDIT");
    expect(incident).toMatchObject({ kind: "INCIDENT_AUDIT", status: "MITIGATED", summary: "TRANSITION" });
  });
});

describe("usage helpers", () => {
  it("drops malformed model_usage entries instead of guessing", () => {
    const parsed = readModelUsage({ model_usage: [usage(), { model: "x" }, "nope"] });
    expect(parsed).toHaveLength(1);
    expect(readModelUsage(null)).toEqual([]);
    expect(readModelUsage({ model_usage: "not-an-array" })).toEqual([]);
  });

  it("keeps a recorded zero cost as 0 rather than null", () => {
    expect(summarizeUsage([usage({ usd: 0 })]).cost_usd).toBe(0);
  });
});

describe("buildActivityStats", () => {
  const entry = (over: Partial<ActivityEntry>): ActivityEntry => ({
    id: "e", at: "2026-12-05T10:00:00.000Z", kind: "EVENT_RECEIVED", role: null, action: null, incident_id: null,
    summary: "", status: null, model: null, cost_usd: null, latency_ms: null, tokens: null, ref: null, ...over,
  });

  it("ignores null cost, token and latency entries and reports how many had them", () => {
    const stats = buildActivityStats([
      entry({ role: "INVESTIGATION", kind: "SPECIALIST_CALL", cost_usd: 0.2, latency_ms: 1000, tokens: { input: 1, output: 1, total: 2 } }),
      entry({ role: "INVESTIGATION", kind: "SPECIALIST_CALL", cost_usd: 0.1, latency_ms: 500, tokens: { input: 3, output: 1, total: 4 } }),
      entry({ kind: "EVENT_RECEIVED" }),
    ], false);
    expect(stats.total_entries).toBe(3);
    expect(stats.by_role).toEqual({ INVESTIGATION: 2 });
    expect(stats.by_kind).toEqual({ SPECIALIST_CALL: 2, EVENT_RECEIVED: 1 });
    expect(stats.cost).toEqual({ total_usd: expect.closeTo(0.3, 10), entries_with_cost: 2 });
    expect(stats.tokens).toEqual({ total: 6, entries_with_tokens: 2 });
    expect(stats.latency).toEqual({ avg_ms: 750, entries_with_latency: 2 });
  });

  it("reports null totals, not zero, when nothing recorded a cost or latency", () => {
    const stats = buildActivityStats([entry({})], true);
    expect(stats.cost.total_usd).toBeNull();
    expect(stats.latency.avg_ms).toBeNull();
    expect(stats.window.truncated).toBe(true);
  });
});

describe("parseFeedQuery", () => {
  it("defaults the limit and accepts filters", () => {
    const r = parseFeedQuery({ role: "INVESTIGATION", type: "SPECIALIST_CALL", incident_id: "inc-1" });
    expect(r).toEqual({ ok: true, filters: { role: "INVESTIGATION", type: "SPECIALIST_CALL", incident_id: "inc-1", limit: 50, before: undefined, action: undefined } });
  });

  it("rejects a limit outside 1 to 500, a bad cursor, and an unknown type", () => {
    expect(parseFeedQuery({ limit: "501" }).ok).toBe(false);
    expect(parseFeedQuery({ limit: "0" }).ok).toBe(false);
    expect(parseFeedQuery({ limit: "abc" }).ok).toBe(false);
    expect(parseFeedQuery({ before: "yesterday-ish" }).ok).toBe(false);
    expect(parseFeedQuery({ type: "MOCK_ENTRY" }).ok).toBe(false);
  });

  it("parses a next_before cursor and rejects a raw timestamp", () => {
    const cursor = encodeCursor({ at: "2026-12-05T10:00:00.000Z", id: "task-1" });
    const r = parseFeedQuery({ before: cursor, limit: "10" });
    expect(r.ok && r.filters.before).toEqual({ at: "2026-12-05T10:00:00.000Z", id: "task-1" });
    expect(parseFeedQuery({ before: "2026-12-05T10:00:00Z" }).ok).toBe(false);
  });
});

describe("compareEntries", () => {
  it("orders newest first with a stable id tie-break", () => {
    const a = { at: "2026-12-05T10:00:00.000Z", id: "a" } as ActivityEntry;
    const b = { at: "2026-12-05T11:00:00.000Z", id: "b" } as ActivityEntry;
    const c = { at: "2026-12-05T11:00:00.000Z", id: "c" } as ActivityEntry;
    expect([a, b, c].sort(compareEntries).map((e) => e.id)).toEqual(["c", "b", "a"]);
  });
});

const entry = (id: string, at: string, kind: ActivityEntry["kind"] = "SPECIALIST_CALL"): ActivityEntry => ({
  id, at, kind, role: null, action: null, incident_id: null, summary: "", status: null,
  model: null, cost_usd: null, latency_ms: null, tokens: null, ref: null,
});

// Mirrors what every source query does: rows strictly after the cursor, newest first, capped at limit + 1.
function sourcePage(rows: ActivityEntry[], limit: number, cursor?: FeedCursor): ActivityEntry[] {
  return rows
    .filter((r) => !cursor || isOlderThanCursor(r, cursor))
    .sort(compareEntries)
    .slice(0, limit + 1);
}

describe("paging across sources (ANC-50 review: no skips at a shared timestamp)", () => {
  const SAME = "2026-12-05T10:00:00.000Z";
  // Several rows share one timestamp across three sources, plus rows on either side.
  const sources: ActivityEntry[][] = [
    [entry("task-b", SAME), entry("task-a", SAME), entry("task-z", "2026-12-05T11:00:00.000Z")],
    [entry("dec-c", SAME, "OPERATOR_DECISION"), entry("dec-a", "2026-12-05T09:00:00.000Z", "OPERATOR_DECISION")],
    [entry("aud-b", SAME, "INCIDENT_AUDIT"), entry("aud-d", SAME, "INCIDENT_AUDIT"), entry("rcpt-x", SAME, "ACTION_RECEIPT")],
  ];
  const everything = sources.flat().sort(compareEntries).map((e) => e.id);

  it("pages through every row with limit 1 and no skips or duplicates", () => {
    const seen: string[] = [];
    let cursor: FeedCursor | undefined;
    for (let guard = 0; guard < 50; guard++) {
      const lists = sources.map((rows) => sourcePage(rows, 1, cursor));
      const page = mergePage(lists, { limit: 1 });
      seen.push(...page.entries.map((e) => e.id));
      if (!page.hasMore) break;
      // The cursor travels through the opaque token, as it would over HTTP.
      cursor = decodeCursor(encodeCursor(page.entries.at(-1)!)) ?? undefined;
    }
    expect(seen).toEqual(everything);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it("reports has_more only from the merged, truncated list", () => {
    const page = mergePage(sources.map((rows) => sourcePage(rows, 2)), { limit: 2 });
    expect(page.entries).toHaveLength(2);
    expect(page.hasMore).toBe(true);
    const last = mergePage(sources.map((rows) => sourcePage(rows, 20, { at: SAME, id: "zzz" })), { limit: 20 });
    expect(last.hasMore).toBe(false);
  });

  it("rejects a cursor that is not a token", () => {
    expect(decodeCursor("not a cursor")).toBeNull();
  });
});

describe("kind filters (ANC-50 review: unrelated rows)", () => {
  it("admits a source only when the requested type is unset or one of its kinds", () => {
    const specialist = { type: "SPECIALIST_CALL" as const };
    expect(sourceAdmits(specialist, SOURCE_KINDS.tasks)).toBe(true);
    for (const kinds of [SOURCE_KINDS.events, SOURCE_KINDS.decisions, SOURCE_KINDS.receipts, SOURCE_KINDS.approvals, SOURCE_KINDS.audit]) {
      expect(sourceAdmits(specialist, kinds)).toBe(false);
    }
    expect(sourceAdmits({}, SOURCE_KINDS.audit)).toBe(true);
    expect(sourceAdmits({ type: "RUNTIME_AUDIT" }, SOURCE_KINDS.audit)).toBe(true);
    expect(sourceAdmits({ type: "RUNTIME_AUDIT" }, SOURCE_KINDS.tasks)).toBe(false);
  });

  it("drops a newer audit row from a specialist-type feed so it cannot push a call off the page", () => {
    const lists = [
      [entry("task-1", "2026-12-05T09:00:00.000Z")],
      [entry("aud-9", "2026-12-05T10:00:00.000Z", "INCIDENT_AUDIT")],
    ];
    const page = mergePage(lists, { type: "SPECIALIST_CALL", limit: 1 });
    expect(page.entries.map((e) => e.id)).toEqual(["task-1"]);
    expect(page.hasMore).toBe(false);
  });
});

describe("incident filter (ANC-50 review: later events)", () => {
  const incident = { triggerEventId: "evt-open", poLineId: "pol-7" };

  it("includes the trigger event and a later event on the same PO line", () => {
    expect(eventRelatesToIncident({ eventId: "evt-open", subjectType: "POLine", subjectId: "pol-7" }, incident)).toBe(true);
    expect(eventRelatesToIncident({ eventId: "evt-later", subjectType: "POLine", subjectId: "pol-7" }, incident)).toBe(true);
  });

  it("excludes events on other PO lines and non-PO subjects", () => {
    expect(eventRelatesToIncident({ eventId: "evt-x", subjectType: "POLine", subjectId: "pol-8" }, incident)).toBe(false);
    expect(eventRelatesToIncident({ eventId: "evt-y", subjectType: "Package", subjectId: "pol-7" }, incident)).toBe(false);
    expect(eventRelatesToIncident({ eventId: "evt-z", subjectType: "POLine", subjectId: "pol-7" }, { triggerEventId: "evt-open", poLineId: null })).toBe(false);
  });
});
