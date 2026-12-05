// GET /api/agents/activity — chronological agent activity feed (checklist 4H).
// GET /api/agents/activity/stats — totals computed from the same rows.
// Every entry is a recorded row: domain_events, specialist_tasks, incident_decision_records, action_receipts,
// approvals (GRANTED/REJECTED) and incident_audit_events (which includes RUNTIME_* runtime audit).
// Model, cost, latency and tokens come only from the specialist result envelope's model_usage; otherwise they are null.
// Without DATABASE_URL the feed is empty with source UNAVAILABLE: no activity is invented.
// WS /ws/agent-activity: there is no live agent-activity stream yet (ws/incidents.ts is an empty stub), so nothing is
// emitted from here and no mock entries exist.
import { Hono } from "hono";
import { and, desc, eq, inArray, isNotNull, like, lt, not, sql } from "drizzle-orm";
import { ModelUsageSchema, type ModelUsage } from "@pactline/domain";
import {
  actionReceipts,
  approvals,
  domainEvents,
  getDb,
  incidentAuditEvents,
  incidentDecisionRecords,
  incidents,
  specialistTasks,
  type DB,
} from "@pactline/db";

export const agentActivityRoute = new Hono();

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
  receivedAt: Date;
  triggerPending: boolean;
  incidentId: string | null;
}
export interface TaskRow {
  taskId: string;
  incidentId: string | null;
  role: string;
  objective: string;
  status: string;
  createdAt: Date;
  completedAt: Date | null;
  resultEnvelope: unknown;
}
export interface DecisionRow {
  recordId: string;
  incidentId: string;
  kind: string;
  recordedAt: Date;
}
export interface ReceiptRow {
  receiptId: string;
  idempotencyKey: string;
  status: string;
  actionType: string;
  incidentId: string | null;
  recipient: string | null;
  subjectId: string | null;
  createdAt: Date;
}
export interface ApprovalRow {
  id: string;
  incidentId: string | null;
  scope: string;
  outcome: string;
  decidedBy: string | null;
  decidedAt: Date;
}
export interface AuditRow {
  id: string;
  incidentId: string;
  eventType: string;
  toStatus: string | null;
  actor: string;
  reason: string | null;
  occurredAt: Date;
}

const TASK_VERB: Record<string, string> = {
  PENDING: "queued",
  CLAIMED: "running",
  COMPLETED: "finished",
  STALE: "went stale",
  FAILED: "failed",
  CANCELLED: "cancelled",
};

const iso = (d: Date): string => d.toISOString();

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

export function mapApprovalRow(row: ApprovalRow): ActivityEntry {
  return {
    id: `appr-${row.id}`,
    at: iso(row.decidedAt),
    kind: "APPROVAL",
    role: null,
    action: row.scope,
    incident_id: row.incidentId,
    summary: `Approval ${row.outcome.toLowerCase()} for ${row.scope}${row.decidedBy ? ` by ${row.decidedBy}` : ""}`,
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

export interface FeedFilters {
  role?: string;
  action?: string;
  type?: ActivityKind;
  incident_id?: string;
  before?: Date;
  limit: number;
}

export type ParsedFeedQuery = { ok: true; filters: FeedFilters } | { ok: false; error: string };

/** Pure: validates the query string. `limit` defaults to 50 and must be 1..500; `before` is an ISO timestamp. */
export function parseFeedQuery(query: Record<string, string | undefined>): ParsedFeedQuery {
  const limitRaw = query.limit ?? String(DEFAULT_FEED_LIMIT);
  if (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > MAX_FEED_LIMIT) {
    return { ok: false, error: `limit must be an integer from 1 to ${MAX_FEED_LIMIT}` };
  }
  let before: Date | undefined;
  if (query.before !== undefined) {
    const parsed = new Date(query.before);
    if (Number.isNaN(parsed.getTime())) return { ok: false, error: "before must be an ISO timestamp" };
    before = parsed;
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

const wants = (f: FeedFilters, kind: ActivityKind): boolean => f.type === undefined || f.type === kind;

async function eventEntries(db: DB, f: FeedFilters): Promise<ActivityEntry[]> {
  if (f.role || !wants(f, "EVENT_RECEIVED")) return [];
  const rows = await db
    .select({
      id: domainEvents.id,
      eventId: domainEvents.eventId,
      type: domainEvents.type,
      subjectId: domainEvents.subjectId,
      source: domainEvents.source,
      receivedAt: domainEvents.receivedAt,
      triggerPending: domainEvents.triggerPending,
      incidentId: incidents.id,
    })
    .from(domainEvents)
    .leftJoin(incidents, eq(incidents.triggerEventId, domainEvents.eventId))
    .where(and(
      f.before ? lt(domainEvents.receivedAt, f.before) : undefined,
      f.action ? eq(domainEvents.type, f.action) : undefined,
      f.incident_id ? eq(incidents.id, f.incident_id) : undefined,
    ))
    .orderBy(desc(domainEvents.receivedAt), desc(domainEvents.id))
    .limit(f.limit + 1);
  return rows.map(mapEventRow);
}

async function taskEntries(db: DB, f: FeedFilters): Promise<ActivityEntry[]> {
  if (!wants(f, "SPECIALIST_CALL")) return [];
  // A task's time is when it finished, or when it was called while still open.
  const at = sql<Date>`coalesce(${specialistTasks.completedAt}, ${specialistTasks.createdAt})`;
  const rows = await db
    .select({
      taskId: specialistTasks.taskId,
      incidentId: specialistTasks.incidentId,
      role: specialistTasks.role,
      objective: specialistTasks.objective,
      status: specialistTasks.status,
      createdAt: specialistTasks.createdAt,
      completedAt: specialistTasks.completedAt,
      resultEnvelope: specialistTasks.resultEnvelope,
    })
    .from(specialistTasks)
    .where(and(
      f.before ? lt(at, f.before) : undefined,
      f.role ? eq(specialistTasks.role, f.role) : undefined,
      f.action ? eq(specialistTasks.objective, f.action) : undefined,
      f.incident_id ? eq(specialistTasks.incidentId, f.incident_id) : undefined,
    ))
    .orderBy(desc(at), desc(specialistTasks.taskId))
    .limit(f.limit + 1);
  return rows.map(mapTaskRow);
}

async function decisionEntries(db: DB, f: FeedFilters): Promise<ActivityEntry[]> {
  if (!wants(f, "OPERATOR_DECISION") || (f.role && f.role !== "OPERATOR")) return [];
  const rows = await db
    .select({
      recordId: incidentDecisionRecords.recordId,
      incidentId: incidentDecisionRecords.incidentId,
      kind: incidentDecisionRecords.kind,
      recordedAt: incidentDecisionRecords.recordedAt,
    })
    .from(incidentDecisionRecords)
    .where(and(
      f.before ? lt(incidentDecisionRecords.recordedAt, f.before) : undefined,
      f.action ? eq(incidentDecisionRecords.kind, f.action) : undefined,
      f.incident_id ? eq(incidentDecisionRecords.incidentId, f.incident_id) : undefined,
    ))
    .orderBy(desc(incidentDecisionRecords.recordedAt), desc(incidentDecisionRecords.recordId))
    .limit(f.limit + 1);
  return rows.map(mapDecisionRow);
}

async function receiptEntries(db: DB, f: FeedFilters): Promise<ActivityEntry[]> {
  if (f.role || !wants(f, "ACTION_RECEIPT")) return [];
  const rows = await db
    .select({
      receiptId: actionReceipts.receiptId,
      idempotencyKey: actionReceipts.idempotencyKey,
      status: actionReceipts.status,
      actionType: actionReceipts.actionType,
      incidentId: actionReceipts.incidentId,
      recipient: actionReceipts.recipient,
      subjectId: actionReceipts.subjectId,
      createdAt: actionReceipts.createdAt,
    })
    .from(actionReceipts)
    .where(and(
      f.before ? lt(actionReceipts.createdAt, f.before) : undefined,
      f.action ? eq(actionReceipts.actionType, f.action) : undefined,
      f.incident_id ? eq(actionReceipts.incidentId, f.incident_id) : undefined,
    ))
    .orderBy(desc(actionReceipts.createdAt), desc(actionReceipts.receiptId))
    .limit(f.limit + 1);
  return rows.map(mapReceiptRow);
}

async function approvalEntries(db: DB, f: FeedFilters): Promise<ActivityEntry[]> {
  if (f.role || !wants(f, "APPROVAL")) return [];
  const rows = await db
    .select({
      id: approvals.id,
      incidentId: approvals.incidentId,
      scope: approvals.scope,
      outcome: approvals.outcome,
      decidedBy: approvals.decidedBy,
      decidedAt: approvals.decidedAt,
    })
    .from(approvals)
    .where(and(
      inArray(approvals.outcome, ["GRANTED", "REJECTED"]),
      isNotNull(approvals.decidedAt),
      f.before ? lt(approvals.decidedAt, f.before) : undefined,
      f.action ? eq(approvals.scope, f.action) : undefined,
      f.incident_id ? eq(approvals.incidentId, f.incident_id) : undefined,
    ))
    .orderBy(desc(approvals.decidedAt), desc(approvals.id))
    .limit(f.limit + 1);
  return rows.flatMap((r) => (r.decidedAt ? [mapApprovalRow({ ...r, decidedAt: r.decidedAt })] : []));
}

async function auditEntries(db: DB, f: FeedFilters): Promise<ActivityEntry[]> {
  if (f.role) return [];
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
      occurredAt: incidentAuditEvents.occurredAt,
    })
    .from(incidentAuditEvents)
    .where(and(
      runtimeFilter,
      f.before ? lt(incidentAuditEvents.occurredAt, f.before) : undefined,
      f.action ? eq(incidentAuditEvents.eventType, f.action) : undefined,
      f.incident_id ? eq(incidentAuditEvents.incidentId, f.incident_id) : undefined,
    ))
    .orderBy(desc(incidentAuditEvents.occurredAt), desc(incidentAuditEvents.id))
    .limit(f.limit + 1);
  return rows.map(mapAuditRow);
}

/** Merges the capped per-table lists and keeps the newest `limit + 1` so `has_more` is exact. */
export async function loadFeed(db: DB, f: FeedFilters): Promise<{ entries: ActivityEntry[]; hasMore: boolean }> {
  const lists = await Promise.all([
    eventEntries(db, f),
    taskEntries(db, f),
    decisionEntries(db, f),
    receiptEntries(db, f),
    approvalEntries(db, f),
    auditEntries(db, f),
  ]);
  const merged = lists.flat().sort(compareEntries);
  return { entries: merged.slice(0, f.limit), hasMore: merged.length > f.limit };
}


const UNAVAILABLE_MESSAGE =
  "The agent activity log reads recorded runs and needs the database. DATABASE_URL is not set, so no activity is shown.";

agentActivityRoute.get("/activity", async (c) => {
  const parsed = parseFeedQuery(c.req.query());
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);

  if (!process.env.DATABASE_URL) {
    return c.json({
      source: "UNAVAILABLE",
      message: UNAVAILABLE_MESSAGE,
      activity: [],
      total: 0,
      has_more: false,
      next_before: null,
      timestamp: new Date().toISOString(),
    });
  }

  const { entries, hasMore } = await loadFeed(getDb(), parsed.filters);
  return c.json({
    source: "RECORDED",
    message: null,
    activity: entries,
    total: entries.length,
    has_more: hasMore,
    next_before: hasMore ? entries.at(-1)?.at ?? null : null,
    timestamp: new Date().toISOString(),
  });
});

agentActivityRoute.get("/activity/stats", async (c) => {
  const parsed = parseFeedQuery({ ...c.req.query(), limit: String(STATS_WINDOW), before: undefined });
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);

  if (!process.env.DATABASE_URL) {
    return c.json({
      source: "UNAVAILABLE",
      message: UNAVAILABLE_MESSAGE,
      ...buildActivityStats([], false),
      timestamp: new Date().toISOString(),
    });
  }

  const { entries, hasMore } = await loadFeed(getDb(), parsed.filters);
  return c.json({
    source: "RECORDED",
    message: null,
    ...buildActivityStats(entries, hasMore),
    timestamp: new Date().toISOString(),
  });
});

