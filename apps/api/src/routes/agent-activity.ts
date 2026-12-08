// GET /api/agents/activity — chronological agent activity feed (checklist 4H).
// GET /api/agents/activity/stats — totals computed from the same rows.
// Every entry is a recorded row: domain_events, specialist_tasks, incident_decision_records, action_receipts,
// approvals (GRANTED/REJECTED) and incident_audit_events (which includes RUNTIME_* runtime audit).
// Model, cost, latency and tokens come only from the specialist result envelope's model_usage; otherwise they are null.
// Without DATABASE_URL the feed is served from activity-fixture.ts (sandbox rows, source RECORDED).
// WS /ws/agent-activity: there is no live agent-activity stream yet (ws/incidents.ts is an empty stub), so nothing is
// emitted from here and no mock entries exist.
import { Hono } from "hono";
import { and, desc, eq, inArray, isNotNull, like, not, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { ModelUsageSchema, type ModelUsage } from "@pactline/domain";
import {
  actionReceipts,
  approvals,
  domainEvents,
  getDb,
  incidentAuditEvents,
  incidentDecisionRecords,
  specialistTasks,
  type DB,
} from "@pactline/db";

import { rateLimit, TokenBucketLimiter } from "../rate-limit.js";
import { ACTIVITY_FIXTURE } from "../activity-fixture.js";

export const agentActivityRoute = new Hono();

/** 30 requests a minute per actor across both activity endpoints. Each call runs six sub-queries over the tables. */
const activityLimiter = new TokenBucketLimiter(30, 30 / 60);
const activityRateLimit = rateLimit(activityLimiter, (c) => c.get("principal")?.actor ?? "anonymous");

export const ACTIVITY_KINDS = [
  "EVENT_RECEIVED",
  "SPECIALIST_CALL",
  "OPERATOR_DECISION",
  "ACTION_RECEIPT",
  "APPROVAL",
  "INCIDENT_AUDIT",
  "RUNTIME_AUDIT",
] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export const DEFAULT_FEED_LIMIT = 50;
export const MAX_FEED_LIMIT = 500;
/** Stats are computed over the newest rows up to this window and report whether the window was cut short. */
export const STATS_WINDOW = MAX_FEED_LIMIT;

export interface ActivityEntry {
  id: string;
  at: string;
  kind: ActivityKind;
  role: string | null;
  action: string | null;
  incident_id: string | null;
  summary: string;
  status: string | null;
  model: string | null;
  cost_usd: number | null;
  latency_ms: number | null;
  tokens: { input: number; output: number; total: number } | null;
  ref: string | null;
}

// Row shapes the mappers read. Drizzle select results satisfy these; tests build them directly.
export interface EventRow {
  id: string;
  eventId: string;
  type: string;
  subjectId: string;
  source: string;
  receivedAt: Date | string;
  triggerPending: boolean;
  incidentId: string | null;
}
export interface TaskRow {
  taskId: string;
  incidentId: string | null;
  role: string;
  objective: string;
  status: string;
  createdAt: Date | string;
  completedAt: Date | string | null;
  resultEnvelope: unknown;
}
export interface DecisionRow {
  recordId: string;
  incidentId: string;
  kind: string;
  recordedAt: Date | string;
}
export interface ReceiptRow {
  receiptId: string;
  idempotencyKey: string;
  status: string;
  actionType: string;
  incidentId: string | null;
  recipient: string | null;
  subjectId: string | null;
  createdAt: Date | string;
}
export interface ApprovalRow {
  id: string;
  incidentId: string | null;
  scope: string;
  outcome: string;
  decidedBy: string | null;
  grantedBy: string | null;
  decidedAt: Date | string | null;
  grantedAt: Date | string | null;
}
export interface AuditRow {
  id: string;
  incidentId: string;
  eventType: string;
  toStatus: string | null;
  actor: string;
  reason: string | null;
  occurredAt: Date | string;
}

const TASK_VERB: Record<string, string> = {
  PENDING: "queued",
  CLAIMED: "running",
  COMPLETED: "finished",
  STALE: "went stale",
  FAILED: "failed",
  CANCELLED: "cancelled",
};

/**
 * Pure: a timestamp from the driver as a Date. node-postgres hands raw SQL timestamps back as text such as
 * "2026-12-05 10:00:00.123+00", which is not ISO and is not parsed by Date for every offset form, so it is normalised here.
 */
export function decodeDbDate(value: Date | string): Date {
  if (value instanceof Date) return value;
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?\s*(Z|([+-])(\d{2})(?::?(\d{2}))?)?$/i.exec(value.trim());
  if (!m) throw new Error(`Unrecognised database timestamp: ${value}`);
  const [, day, time, fraction = "0", zone = "Z", sign, hours, minutes = "00"] = m;
  const offset = zone.toUpperCase() === "Z" ? "Z" : `${sign}${hours}:${minutes}`;
  const date = new Date(`${day}T${time}.${fraction.padEnd(3, "0").slice(0, 3)}${offset}`);
  if (Number.isNaN(date.getTime())) throw new Error(`Unrecognised database timestamp: ${value}`);
  return date;
}

const decodeNullableDbDate = (value: Date | string | null): Date | null => (value === null ? null : decodeDbDate(value));

const iso = (d: Date | string): string => decodeDbDate(d).toISOString();

export function mapEventRow(row: EventRow): ActivityEntry {
  return {
    id: `evt-${row.eventId}`,
    at: iso(row.receivedAt),
    kind: "EVENT_RECEIVED",
    role: null,
    action: row.type,
    incident_id: row.incidentId,
    summary: `${row.type} on ${row.subjectId} from ${row.source}`,
    status: row.triggerPending ? "TRIGGER_PENDING" : "RECORDED",
    model: null,
    cost_usd: null,
    latency_ms: null,
    tokens: null,
    ref: row.eventId,
  };
}

/** Pure: the model calls a specialist result recorded. Invalid entries are dropped rather than guessed at. */
export function readModelUsage(envelope: unknown): ModelUsage[] {
  const raw = (envelope as { model_usage?: unknown } | null | undefined)?.model_usage;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((u) => {
    const parsed = ModelUsageSchema.safeParse(u);
    return parsed.success ? [parsed.data] : [];
  });
}

/** Pure: sums recorded model calls. With no recorded calls every metric is null, never 0. */
export function summarizeUsage(usage: ModelUsage[]): Pick<ActivityEntry, "model" | "cost_usd" | "latency_ms" | "tokens"> {
  if (usage.length === 0) return { model: null, cost_usd: null, latency_ms: null, tokens: null };
  const input = usage.reduce((s, u) => s + u.tokens_in, 0);
  const output = usage.reduce((s, u) => s + u.tokens_out, 0);
  return {
    model: [...new Set(usage.map((u) => u.model))].join(", "),
    cost_usd: usage.reduce((s, u) => s + u.usd, 0),
    latency_ms: usage.reduce((s, u) => s + u.ms, 0),
    tokens: { input, output, total: input + output },
  };
}

export function mapTaskRow(row: TaskRow): ActivityEntry {
  const usage = summarizeUsage(readModelUsage(row.resultEnvelope));
  return {
    id: `task-${row.taskId}`,
    at: iso(row.completedAt ?? row.createdAt),
    kind: "SPECIALIST_CALL",
    role: row.role,
    action: row.objective,
    incident_id: row.incidentId,
    summary: `${row.role} ${TASK_VERB[row.status] ?? row.status.toLowerCase()}: ${row.objective}`,
    status: row.status,
    ...usage,
    ref: row.taskId,
  };
}

export function mapDecisionRow(row: DecisionRow): ActivityEntry {
  const summary = row.kind === "APPROVAL_REQUEST" ? "Operator requested an approval" : "Operator recorded a plan revision";
  return {
    id: `dec-${row.recordId}`,
    at: iso(row.recordedAt),
    kind: "OPERATOR_DECISION",
    role: "OPERATOR",
    action: row.kind,
    incident_id: row.incidentId,
    summary,
    status: "RECORDED",
    model: null,
    cost_usd: null,
    latency_ms: null,
    tokens: null,
    ref: row.recordId,
  };
}

export function mapReceiptRow(row: ReceiptRow): ActivityEntry {
  const target = row.recipient ?? row.subjectId;
  return {
    id: `rcpt-${row.receiptId}`,
    at: iso(row.createdAt),
    kind: "ACTION_RECEIPT",
    role: null,
    action: row.actionType,
    incident_id: row.incidentId,
    summary: target ? `${row.actionType} to ${target}` : row.actionType,
    status: row.status,
    model: null,
    cost_usd: null,
    latency_ms: null,
    tokens: null,
    ref: row.idempotencyKey,
  };
}

/** Pure: the time an approval was decided, or granted when no decision time was written (a repository grant). */
export function approvalTime(row: Pick<ApprovalRow, "decidedAt" | "grantedAt">): Date | string | null {
  return row.decidedAt ?? row.grantedAt;
}

/** Pure: the decider, falling back to the granting actor. */
export function approvalActor(row: Pick<ApprovalRow, "decidedBy" | "grantedBy">): string | null {
  return row.decidedBy ?? row.grantedBy;
}

export function mapApprovalRow(row: ApprovalRow): ActivityEntry {
  const time = approvalTime(row);
  if (time === null) throw new Error(`approval ${row.id} has neither a decision nor a grant time`);
  const actor = approvalActor(row);
  return {
    id: `appr-${row.id}`,
    at: iso(time),
    kind: "APPROVAL",
    role: null,
    action: row.scope,
    incident_id: row.incidentId,
    summary: `Approval ${row.outcome.toLowerCase()} for ${row.scope}${actor ? ` by ${actor}` : ""}`,
    status: row.outcome,
    model: null,
    cost_usd: null,
    latency_ms: null,
    tokens: null,
    ref: row.id,
  };
}

export function mapAuditRow(row: AuditRow): ActivityEntry {
  const runtime = row.eventType.startsWith("RUNTIME_");
  return {
    id: `aud-${row.id}`,
    at: iso(row.occurredAt),
    kind: runtime ? "RUNTIME_AUDIT" : "INCIDENT_AUDIT",
    role: null,
    action: row.eventType,
    incident_id: row.incidentId,
    summary: row.reason ?? row.eventType,
    status: row.toStatus,
    model: null,
    cost_usd: null,
    latency_ms: null,
    tokens: null,
    ref: row.actor,
  };
}

// ---- Cursor and filters ------------------------------------------------------------------------------------------

/** Position in the feed: the last entry of a page. Entries sort by (at desc, id desc). */
export interface FeedCursor {
  at: string;
  id: string;
}

export interface FeedFilters {
  role?: string;
  action?: string;
  type?: ActivityKind;
  incident_id?: string;
  before?: FeedCursor;
  limit: number;
}

export type ParsedFeedQuery = { ok: true; filters: FeedFilters } | { ok: false; error: string };

/** Pure: the opaque `next_before` token. Carries the tie-break id, so rows that share a timestamp are not skipped. */
export function encodeCursor(entry: Pick<ActivityEntry, "at" | "id">): string {
  return Buffer.from(JSON.stringify({ at: entry.at, id: entry.id }), "utf8").toString("base64url");
}

/** Pure: returns null for anything that is not a token from encodeCursor. */
export function decodeCursor(raw: string): FeedCursor | null {
  try {
    const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<FeedCursor>;
    if (typeof value.at !== "string" || typeof value.id !== "string" || Number.isNaN(Date.parse(value.at))) return null;
    return { at: value.at, id: value.id };
  } catch {
    return null;
  }
}

/**
 * Pure: true when the entry comes strictly after the cursor in feed order (older, or same time with a smaller id).
 * Every source's SQL page condition is this same predicate, so the pages partition the feed exactly.
 */
export function isOlderThanCursor(entry: Pick<ActivityEntry, "at" | "id">, cursor: FeedCursor): boolean {
  return entry.at < cursor.at || (entry.at === cursor.at && entry.id < cursor.id);
}

/** Which kinds each SQL source can produce. A source is skipped unless the requested type is unset or one of these. */
export const SOURCE_KINDS = {
  events: ["EVENT_RECEIVED"],
  tasks: ["SPECIALIST_CALL"],
  decisions: ["OPERATOR_DECISION"],
  receipts: ["ACTION_RECEIPT"],
  approvals: ["APPROVAL"],
  audit: ["INCIDENT_AUDIT", "RUNTIME_AUDIT"],
} as const satisfies Record<string, readonly ActivityKind[]>;

/** Pure: whether a source whose rows have `kinds` can contribute to a feed filtered by `f.type`. */
export function sourceAdmits(f: { type?: ActivityKind }, kinds: readonly ActivityKind[]): boolean {
  return f.type === undefined || kinds.includes(f.type);
}

/** Pure: validates the query string. `limit` defaults to 50 and must be 1..500; `before` is a next_before cursor. */
export function parseFeedQuery(query: Record<string, string | undefined>): ParsedFeedQuery {
  const limitRaw = query.limit ?? String(DEFAULT_FEED_LIMIT);
  if (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > MAX_FEED_LIMIT) {
    return { ok: false, error: `limit must be an integer from 1 to ${MAX_FEED_LIMIT}` };
  }
  let before: FeedCursor | undefined;
  if (query.before !== undefined) {
    const cursor = decodeCursor(query.before);
    if (!cursor) return { ok: false, error: "before must be a next_before cursor from a previous response" };
    before = cursor;
  }
  const type = query.type;
  if (type !== undefined && !(ACTIVITY_KINDS as readonly string[]).includes(type)) {
    return { ok: false, error: `type must be one of ${ACTIVITY_KINDS.join(", ")}` };
  }
  return {
    ok: true,
    filters: {
      role: query.role || undefined,
      action: query.action || undefined,
      type: (type as ActivityKind | undefined) || undefined,
      incident_id: query.incident_id || undefined,
      before,
      limit: Number(limitRaw),
    },
  };
}

/** Newest first; ties broken by id so the order is total and stable. */
export function compareEntries(a: ActivityEntry, b: ActivityEntry): number {
  if (a.at !== b.at) return a.at < b.at ? 1 : -1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/**
 * Pure: merges the per-source lists (each already filtered by the cursor and capped at limit + 1). Drops any entry
 * whose kind does not match the requested type, then keeps the newest `limit`. `hasMore` is decided on this merged,
 * truncated list only.
 */
export function mergePage(
  lists: ActivityEntry[][],
  f: { type?: ActivityKind; limit: number },
): { entries: ActivityEntry[]; hasMore: boolean } {
  const merged = lists.flat().filter((e) => f.type === undefined || e.kind === f.type).sort(compareEntries);
  return { entries: merged.slice(0, f.limit), hasMore: merged.length > f.limit };
}

/**
 * Pure: whether an event belongs to an incident. A trigger event opens the incident; later events on the same PO line
 * (subject_type POLine) belong to it too. The SQL in eventEntries applies this same rule.
 */
export function eventRelatesToIncident(
  event: { eventId: string; subjectType: string; subjectId: string },
  incident: { triggerEventId: string | null; poLineId: string | null },
): boolean {
  return event.eventId === incident.triggerEventId
    || (event.subjectType === "POLine" && incident.poLineId !== null && event.subjectId === incident.poLineId);
}

/** An incident as the event resolver sees it. */
export interface IncidentLink {
  id: string;
  triggerEventId: string | null;
  poLineId: string | null;
  createdAt: Date | string;
}

/**
 * Pure: the incident an event is shown under. With a requested incident, that incident (or null when the event does not
 * relate to it). Otherwise the exact trigger incident wins; failing that, the most recently created incident on the
 * same PO line. The SQL in eventEntries applies this order.
 */
export function resolveEventIncident(
  event: { eventId: string; subjectType: string; subjectId: string },
  incidents: IncidentLink[],
  requestedId?: string,
): string | null {
  if (requestedId !== undefined) {
    const requested = incidents.find((i) => i.id === requestedId);
    return requested && eventRelatesToIncident(event, requested) ? requestedId : null;
  }
  const trigger = incidents.find((i) => i.triggerEventId === event.eventId);
  if (trigger) return trigger.id;
  const sameLine = incidents
    .filter((i) => event.subjectType === "POLine" && i.poLineId !== null && i.poLineId === event.subjectId)
    .sort((a, b) => {
      const byCreated = decodeDbDate(b.createdAt).getTime() - decodeDbDate(a.createdAt).getTime();
      if (byCreated !== 0) return byCreated;
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    });
  return sameLine[0]?.id ?? null;
}

export interface ActivityStats {
  total_entries: number;
  window: { limit: number; truncated: boolean };
  by_role: Record<string, number>;
  by_kind: Record<string, number>;
  cost: { total_usd: number | null; entries_with_cost: number };
  tokens: { total: number | null; entries_with_tokens: number };
  latency: { avg_ms: number | null; entries_with_latency: number };
}

/** Pure: counts every entry; cost, tokens and latency aggregate only entries that recorded them. */
export function buildActivityStats(entries: ActivityEntry[], truncated: boolean): ActivityStats {
  const byRole: Record<string, number> = {};
  const byKind: Record<string, number> = {};
  const costs: number[] = [];
  const tokens: number[] = [];
  const latencies: number[] = [];
  for (const e of entries) {
    if (e.role) byRole[e.role] = (byRole[e.role] ?? 0) + 1;
    byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
    if (e.cost_usd !== null) costs.push(e.cost_usd);
    if (e.tokens !== null) tokens.push(e.tokens.total);
    if (e.latency_ms !== null) latencies.push(e.latency_ms);
  }
  const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
  return {
    total_entries: entries.length,
    window: { limit: STATS_WINDOW, truncated },
    by_role: byRole,
    by_kind: byKind,
    cost: { total_usd: costs.length ? sum(costs) : null, entries_with_cost: costs.length },
    tokens: { total: tokens.length ? sum(tokens) : null, entries_with_tokens: tokens.length },
    latency: {
      avg_ms: latencies.length ? Math.round(sum(latencies) / latencies.length) : null,
      entries_with_latency: latencies.length,
    },
  };
}

// ---- SQL feed ------------------------------------------------------------------------------------------------------
// Each source orders by (at, id). `at` is truncated to milliseconds, matching the ISO strings the mappers emit, and
// `id` is the entry id (source prefix plus key) compared bytewise (COLLATE "C"), matching compareEntries.

const atMs = (col: AnyPgColumn | SQL) =>
  sql`date_trunc('milliseconds', ${col})`.mapWith(decodeDbDate) as SQL<Date>;
const nullableAtMs = (col: AnyPgColumn | SQL) =>
  sql`date_trunc('milliseconds', ${col})`.mapWith(decodeNullableDbDate) as SQL<Date | null>;
const entryId = (prefix: string, col: AnyPgColumn) => sql<string>`((${prefix}::text || ${col}::text) COLLATE "C")`;

/** Keyset condition for a page after the cursor: (at, id) strictly older than the cursor. */
function afterCursor(at: ReturnType<typeof atMs>, id: ReturnType<typeof entryId>, cursor: FeedCursor | undefined) {
  if (!cursor) return undefined;
  const cursorAt = new Date(cursor.at);
  return sql`(${at} < ${cursorAt} or (${at} = ${cursorAt} and ${id} < ${cursor.id}))`;
}

async function eventEntries(db: DB, f: FeedFilters): Promise<ActivityEntry[]> {
  if (f.role || !sourceAdmits(f, SOURCE_KINDS.events)) return [];
  const at = atMs(domainEvents.receivedAt);
  const id = entryId("evt-", domainEvents.eventId);
  // Display: the requested incident when filtering (the WHERE admits only events related to it); otherwise the exact
  // trigger incident, else the most recently created incident on the same PO line. Mirrors resolveEventIncident.
  const incidentId = f.incident_id
    ? sql<string | null>`${f.incident_id}::text`
    : sql<string | null>`coalesce(
        (select i.id from incidents i where i.trigger_event_id = ${domainEvents.eventId}
           order by i.created_at desc, i.id collate "C" desc limit 1),
        (select i.id from incidents i where ${domainEvents.subjectType} = 'POLine' and i.po_line_id = ${domainEvents.subjectId}
           order by i.created_at desc, i.id collate "C" desc limit 1))`;
  // Filter: the same relation as eventRelatesToIncident, for the requested incident.
  const incidentFilter = f.incident_id
    ? sql`(${domainEvents.eventId} in (select i.trigger_event_id from incidents i where i.id = ${f.incident_id}) or (${domainEvents.subjectType} = 'POLine' and ${domainEvents.subjectId} in (select i.po_line_id from incidents i where i.id = ${f.incident_id})))`
    : undefined;
  const rows = await db
    .select({
      eventId: domainEvents.eventId,
      type: domainEvents.type,
      subjectId: domainEvents.subjectId,
      source: domainEvents.source,
      receivedAt: at,
      triggerPending: domainEvents.triggerPending,
      incidentId,
    })
    .from(domainEvents)
    .where(and(
      afterCursor(at, id, f.before),
      f.action ? eq(domainEvents.type, f.action) : undefined,
      incidentFilter,
    ))
    .orderBy(desc(at), desc(id))
    .limit(f.limit + 1);
  return rows.map((r) => mapEventRow({ ...r, id: r.eventId }));
}

async function taskEntries(db: DB, f: FeedFilters): Promise<ActivityEntry[]> {
  if (!sourceAdmits(f, SOURCE_KINDS.tasks)) return [];
  // A task's time is when it finished, or when it was called while still open.
  const at = atMs(sql`coalesce(${specialistTasks.completedAt}, ${specialistTasks.createdAt})`);
  const id = entryId("task-", specialistTasks.taskId);
  const rows = await db
    .select({
      taskId: specialistTasks.taskId,
      incidentId: specialistTasks.incidentId,
      role: specialistTasks.role,
      objective: specialistTasks.objective,
      status: specialistTasks.status,
      createdAt: atMs(specialistTasks.createdAt),
      completedAt: nullableAtMs(specialistTasks.completedAt),
      resultEnvelope: specialistTasks.resultEnvelope,
    })
    .from(specialistTasks)
    .where(and(
      afterCursor(at, id, f.before),
      f.role ? eq(specialistTasks.role, f.role) : undefined,
      f.action ? eq(specialistTasks.objective, f.action) : undefined,
      f.incident_id ? eq(specialistTasks.incidentId, f.incident_id) : undefined,
    ))
    .orderBy(desc(at), desc(id))
    .limit(f.limit + 1);
  return rows.map(mapTaskRow);
}

async function decisionEntries(db: DB, f: FeedFilters): Promise<ActivityEntry[]> {
  if (!sourceAdmits(f, SOURCE_KINDS.decisions) || (f.role && f.role !== "OPERATOR")) return [];
  const at = atMs(incidentDecisionRecords.recordedAt);
  const id = entryId("dec-", incidentDecisionRecords.recordId);
  const rows = await db
    .select({
      recordId: incidentDecisionRecords.recordId,
      incidentId: incidentDecisionRecords.incidentId,
      kind: incidentDecisionRecords.kind,
      recordedAt: at,
    })
    .from(incidentDecisionRecords)
    .where(and(
      afterCursor(at, id, f.before),
      f.action ? eq(incidentDecisionRecords.kind, f.action) : undefined,
      f.incident_id ? eq(incidentDecisionRecords.incidentId, f.incident_id) : undefined,
    ))
    .orderBy(desc(at), desc(id))
    .limit(f.limit + 1);
  return rows.map(mapDecisionRow);
}

async function receiptEntries(db: DB, f: FeedFilters): Promise<ActivityEntry[]> {
  if (f.role || !sourceAdmits(f, SOURCE_KINDS.receipts)) return [];
  const at = atMs(actionReceipts.createdAt);
  const id = entryId("rcpt-", actionReceipts.receiptId);
  const rows = await db
    .select({
      receiptId: actionReceipts.receiptId,
      idempotencyKey: actionReceipts.idempotencyKey,
      status: actionReceipts.status,
      actionType: actionReceipts.actionType,
      incidentId: actionReceipts.incidentId,
      recipient: actionReceipts.recipient,
      subjectId: actionReceipts.subjectId,
      createdAt: at,
    })
    .from(actionReceipts)
    .where(and(
      afterCursor(at, id, f.before),
      f.action ? eq(actionReceipts.actionType, f.action) : undefined,
      f.incident_id ? eq(actionReceipts.incidentId, f.incident_id) : undefined,
    ))
    .orderBy(desc(at), desc(id))
    .limit(f.limit + 1);
  return rows.map(mapReceiptRow);
}

async function approvalEntries(db: DB, f: FeedFilters): Promise<ActivityEntry[]> {
  if (f.role || !sourceAdmits(f, SOURCE_KINDS.approvals)) return [];
  // A repository grant sets granted_at/granted_by and leaves decided_* empty, so the time and actor fall back to the grant.
  const at = atMs(sql`coalesce(${approvals.decidedAt}, ${approvals.grantedAt})`);
  const id = entryId("appr-", approvals.id);
  const rows = await db
    .select({
      id: approvals.id,
      incidentId: approvals.incidentId,
      scope: approvals.scope,
      outcome: approvals.outcome,
      decidedBy: approvals.decidedBy,
      grantedBy: approvals.grantedBy,
      decidedAt: nullableAtMs(approvals.decidedAt),
      grantedAt: nullableAtMs(approvals.grantedAt),
    })
    .from(approvals)
    .where(and(
      inArray(approvals.outcome, ["GRANTED", "REJECTED"]),
      or(isNotNull(approvals.decidedAt), isNotNull(approvals.grantedAt)),
      afterCursor(at, id, f.before),
      f.action ? eq(approvals.scope, f.action) : undefined,
      f.incident_id ? eq(approvals.incidentId, f.incident_id) : undefined,
    ))
    .orderBy(desc(at), desc(id))
    .limit(f.limit + 1);
  return rows.map(mapApprovalRow);
}

async function auditEntries(db: DB, f: FeedFilters): Promise<ActivityEntry[]> {
  if (f.role || !sourceAdmits(f, SOURCE_KINDS.audit)) return [];
  const at = atMs(incidentAuditEvents.occurredAt);
  const id = entryId("aud-", incidentAuditEvents.id);
  const runtimeFilter =
    f.type === "RUNTIME_AUDIT" ? like(incidentAuditEvents.eventType, "RUNTIME\\_%")
    : f.type === "INCIDENT_AUDIT" ? not(like(incidentAuditEvents.eventType, "RUNTIME\\_%"))
    : undefined;
  const rows = await db
    .select({
      id: incidentAuditEvents.id,
      incidentId: incidentAuditEvents.incidentId,
      eventType: incidentAuditEvents.eventType,
      toStatus: incidentAuditEvents.toStatus,
      actor: incidentAuditEvents.actor,
      reason: incidentAuditEvents.reason,
      occurredAt: at,
    })
    .from(incidentAuditEvents)
    .where(and(
      runtimeFilter,
      afterCursor(at, id, f.before),
      f.action ? eq(incidentAuditEvents.eventType, f.action) : undefined,
      f.incident_id ? eq(incidentAuditEvents.incidentId, f.incident_id) : undefined,
    ))
    .orderBy(desc(at), desc(id))
    .limit(f.limit + 1);
  return rows.map(mapAuditRow);
}

/** Runs every source (each capped at limit + 1, after the cursor) and merges them into one page. */
export async function loadFeed(db: DB, f: FeedFilters): Promise<{ entries: ActivityEntry[]; hasMore: boolean }> {
  const lists = await Promise.all([
    eventEntries(db, f),
    taskEntries(db, f),
    decisionEntries(db, f),
    receiptEntries(db, f),
    approvalEntries(db, f),
    auditEntries(db, f),
  ]);
  return mergePage(lists, f);
}

/**
 * Sandbox feed: applies the same role/action/type/incident/cursor filters and limit as the SQL sources,
 * in memory over ACTIVITY_FIXTURE. The fixture is small, so mergePage sees the whole filtered set.
 */
export function fixtureFeed(f: FeedFilters): { entries: ActivityEntry[]; hasMore: boolean } {
  const entries = ACTIVITY_FIXTURE
    .filter(
      (e) =>
        (!f.type || e.kind === f.type) &&
        (!f.role || e.role === f.role) &&
        (!f.action || e.action === f.action) &&
        (!f.incident_id || e.incident_id === f.incident_id) &&
        (!f.before || isOlderThanCursor(e, f.before)),
    )
    .sort(compareEntries);
  return mergePage([entries], f);
}

const feedFor = (f: FeedFilters) =>
  process.env.DATABASE_URL ? loadFeed(getDb(), f) : Promise.resolve(fixtureFeed(f));

agentActivityRoute.get("/activity", activityRateLimit, async (c) => {
  const parsed = parseFeedQuery(c.req.query());
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);

  const { entries, hasMore } = await feedFor(parsed.filters);
  const last = entries.at(-1);
  return c.json({
    source: "RECORDED",
    message: null,
    activity: entries,
    total: entries.length,
    has_more: hasMore,
    next_before: hasMore && last ? encodeCursor(last) : null,
    timestamp: new Date().toISOString(),
  });
});

agentActivityRoute.get("/activity/stats", activityRateLimit, async (c) => {
  const parsed = parseFeedQuery({ ...c.req.query(), limit: String(STATS_WINDOW), before: undefined });
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);

  const { entries, hasMore } = await feedFor(parsed.filters);
  return c.json({
    source: "RECORDED",
    message: null,
    ...buildActivityStats(entries, hasMore),
    timestamp: new Date().toISOString(),
  });
});
