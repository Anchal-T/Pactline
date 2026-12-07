"use client";

import { useState, useEffect } from "react";
import { Robot, Brain, Eye, Package, CheckCircle, Gavel, ShieldWarning } from "@phosphor-icons/react";
import { apiGet } from "@/lib/api";
import { cn } from "@/lib/utils";

type ActivityKind =
  | "EVENT_RECEIVED"
  | "SPECIALIST_CALL"
  | "OPERATOR_DECISION"
  | "ACTION_RECEIPT"
  | "APPROVAL"
  | "INCIDENT_AUDIT"
  | "RUNTIME_AUDIT";

interface Activity {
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

interface ActivityResponse {
  source: "RECORDED" | "UNAVAILABLE";
  message: string | null;
  activity: Activity[];
  has_more: boolean;
}

interface Stats {
  source: "RECORDED" | "UNAVAILABLE";
  total_entries: number;
  window: { limit: number; truncated: boolean };
  by_role: Record<string, number>;
  by_kind: Record<string, number>;
  cost: { total_usd: number | null; entries_with_cost: number };
  tokens: { total: number | null; entries_with_tokens: number };
  latency: { avg_ms: number | null; entries_with_latency: number };
}

const ROLE_COLORS: Record<string, string> = {
  OPERATOR: "bg-brand/10 text-brand ring-brand/30",
  INVESTIGATION: "bg-sage/10 text-sage ring-sage/30",
  COMPLIANCE_EXTRACTION: "bg-olive/10 text-olive ring-olive/30",
  ALTERNATIVE_SOURCING: "bg-unknown/10 text-unknown ring-unknown/30",
};

const KIND_LABELS: Record<ActivityKind, string> = {
  EVENT_RECEIVED: "Event received",
  SPECIALIST_CALL: "Specialist call",
  OPERATOR_DECISION: "Operator decision",
  ACTION_RECEIPT: "Action receipt",
  APPROVAL: "Approval",
  INCIDENT_AUDIT: "Incident audit",
  RUNTIME_AUDIT: "Runtime audit",
};

const KIND_ICONS: Record<ActivityKind, typeof Robot> = {
  EVENT_RECEIVED: Package,
  SPECIALIST_CALL: Brain,
  OPERATOR_DECISION: Robot,
  ACTION_RECEIPT: CheckCircle,
  APPROVAL: Gavel,
  INCIDENT_AUDIT: Eye,
  RUNTIME_AUDIT: ShieldWarning,
};

const NOT_RECORDED = "Not recorded";

export function ActivityLog() {
  const [activities, setActivities] = useState<Activity[]>([]);
  const [source, setSource] = useState<ActivityResponse["source"] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<{ role?: string; type?: ActivityKind; incident_id?: string }>({});

  useEffect(() => {
    fetchActivity();
    fetchStats();
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      fetchActivity();
      fetchStats();
    }, 15_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters]);

  const fetchActivity = async () => {
    try {
      setLoading(true);
      const params = new URLSearchParams();
      if (filters.role) params.append("role", filters.role);
      if (filters.type) params.append("type", filters.type);
      if (filters.incident_id) params.append("incident_id", filters.incident_id);

      const data = await apiGet<ActivityResponse>(`/api/agents/activity?${params.toString()}`);
      setActivities(data.activity);
      setSource(data.source);
      setMessage(data.message);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load activity");
    } finally {
      setLoading(false);
    }
  };

  const fetchStats = async () => {
    try {
      const data = await apiGet<Stats>("/api/agents/activity/stats");
      setStats(data);
    } catch (err) {
      console.error("Failed to load stats:", err);
    }
  };

  if (loading && activities.length === 0) {
    return (
      <div className="bezel">
        <div className="bezel-core grid place-items-center p-12">
          <p className="text-ink-3">Loading activity log...</p>
        </div>
      </div>
    );
  }

  if (error && activities.length === 0) {
    return (
      <div className="bezel">
        <div className="bezel-core grid place-items-center p-12">
          <div className="grid gap-3 text-center max-w-md">
            <p className="text-fail">Failed to load activity</p>
            <p className="t-body text-[0.875rem]">{error}</p>
          </div>
        </div>
      </div>
    );
  }

  const unavailable = source === "UNAVAILABLE";
  const filtered = filters.role || filters.type || filters.incident_id;

  return (
    <div className="grid gap-6">
      {/* Stats Cards */}
      {stats && (
        <div className="grid gap-4 sm:grid-cols-4">
          <div className="glass rounded-[var(--radius-lg)] p-5">
            <p className="text-[0.8125rem] font-medium text-ink-3 mb-1">Recorded Entries</p>
            <p className="t-numeral text-[2rem] text-ink">{stats.total_entries}</p>
            {stats.window.truncated && (
              <p className="text-[0.75rem] text-ink-3 mt-1">Newest {stats.window.limit} only</p>
            )}
          </div>
          <div className="glass rounded-[var(--radius-lg)] p-5">
            <p className="text-[0.8125rem] font-medium text-ink-3 mb-1">Recorded Cost</p>
            {stats.cost.total_usd === null ? (
              <p className="text-[1.25rem] text-ink-3 mt-2">{NOT_RECORDED}</p>
            ) : (
              <p className="t-numeral text-[2rem] text-ink">${stats.cost.total_usd.toFixed(4)}</p>
            )}
            <p className="text-[0.75rem] text-ink-3 mt-1">{stats.cost.entries_with_cost} entries with cost</p>
          </div>
          <div className="glass rounded-[var(--radius-lg)] p-5">
            <p className="text-[0.8125rem] font-medium text-ink-3 mb-1">Recorded Tokens</p>
            {stats.tokens.total === null ? (
              <p className="text-[1.25rem] text-ink-3 mt-2">{NOT_RECORDED}</p>
            ) : (
              <p className="t-numeral text-[2rem] text-ink">{stats.tokens.total.toLocaleString()}</p>
            )}
            <p className="text-[0.75rem] text-ink-3 mt-1">{stats.tokens.entries_with_tokens} entries with tokens</p>
          </div>
          <div className="glass rounded-[var(--radius-lg)] p-5">
            <p className="text-[0.8125rem] font-medium text-ink-3 mb-1">Avg Latency</p>
            {stats.latency.avg_ms === null ? (
              <p className="text-[1.25rem] text-ink-3 mt-2">{NOT_RECORDED}</p>
            ) : (
              <p className="t-numeral text-[2rem] text-ink">{stats.latency.avg_ms.toLocaleString()}<span className="text-[1rem] text-ink-3">ms</span></p>
            )}
            <p className="text-[0.75rem] text-ink-3 mt-1">{stats.latency.entries_with_latency} entries with latency</p>
          </div>
        </div>
      )}

      {/* Filters */}
      <div className="glass rounded-[var(--radius-lg)] p-4">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-[0.8125rem] font-medium text-ink-3">Filter by:</span>

          {/* Role filter */}
          <select
            value={filters.role || ""}
            onChange={(e) => setFilters({ ...filters, role: e.target.value || undefined })}
            className="rounded-lg px-3 py-1.5 text-[0.8125rem] bg-surface-2/70 text-ink border border-line focus:outline-none focus:ring-2 focus:ring-brand"
          >
            <option value="">All Roles</option>
            <option value="OPERATOR">Operator</option>
            <option value="INVESTIGATION">Investigation</option>
            <option value="COMPLIANCE_EXTRACTION">Compliance</option>
            <option value="ALTERNATIVE_SOURCING">Sourcing</option>
          </select>

          {/* Type filter */}
          <select
            value={filters.type || ""}
            onChange={(e) => setFilters({ ...filters, type: (e.target.value || undefined) as ActivityKind | undefined })}
            className="rounded-lg px-3 py-1.5 text-[0.8125rem] bg-surface-2/70 text-ink border border-line focus:outline-none focus:ring-2 focus:ring-brand"
          >
            <option value="">All Kinds</option>
            {(Object.keys(KIND_LABELS) as ActivityKind[]).map((kind) => (
              <option key={kind} value={kind}>{KIND_LABELS[kind]}</option>
            ))}
          </select>

          {filtered ? (
            <button
              onClick={() => setFilters({})}
              className="text-[0.8125rem] text-ink-3 hover:text-ink transition-colors"
            >
              Clear filters
            </button>
          ) : null}

          <div className="flex-1" />

          <span className="text-[0.8125rem] text-ink-3">
            {activities.length} {activities.length === 1 ? "entry" : "entries"}
          </span>
        </div>
      </div>

      {/* Activity Timeline */}
      {unavailable || activities.length === 0 ? (
        <div className="glass rounded-[var(--radius-lg)] p-8 text-center">
          <p className="text-ink-2">
            {unavailable
              ? message
              : filtered
                ? "No recorded activity matches these filters."
                : "No agent activity has been recorded yet."}
          </p>
        </div>
      ) : (
        <div className="grid gap-3">
          {activities.map((activity) => {
            const Icon = KIND_ICONS[activity.kind] ?? Eye;
            const showMetrics = activity.kind === "SPECIALIST_CALL" || activity.kind === "OPERATOR_DECISION";

            return (
              <div key={activity.id} className="glass rounded-[var(--radius-lg)] p-5">
                <div className="flex items-start gap-4">
                  <div className="shrink-0 mt-1">
                    <div className="size-10 rounded-full bg-surface-2/70 grid place-items-center">
                      <Icon size={20} weight="regular" className="text-ink-2" />
                    </div>
                  </div>

                  <div className="flex-1 min-w-0">
                    <div className="flex items-start justify-between gap-4 mb-2">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap mb-1">
                          <span className="text-[0.75rem] font-medium text-ink-3">{KIND_LABELS[activity.kind]}</span>
                          {activity.role && (
                            <span className={cn(
                              "rounded-full px-2.5 py-0.5 text-[0.75rem] font-medium ring-1 ring-inset",
                              ROLE_COLORS[activity.role] || "bg-surface-2/70 text-ink-2 ring-line-strong"
                            )}>
                              {activity.role.replace(/_/g, " ")}
                            </span>
                          )}
                          {activity.status && (
                            <span className="t-mono text-[0.6875rem] text-ink-3">{activity.status}</span>
                          )}
                        </div>
                        <p className="text-[0.9375rem] font-medium text-ink">{activity.summary}</p>
                      </div>

                      <span className="text-[0.75rem] text-ink-3 tabular-nums whitespace-nowrap">
                        {new Date(activity.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[0.75rem] text-ink-3">
                      {activity.incident_id && <span className="t-mono">{activity.incident_id}</span>}
                      {showMetrics ? (
                        <>
                          <span className="t-mono">{activity.model ?? `Model ${NOT_RECORDED.toLowerCase()}`}</span>
                          <span>{activity.tokens ? `${activity.tokens.total.toLocaleString()} tokens` : `Tokens ${NOT_RECORDED.toLowerCase()}`}</span>
                          <span>{activity.cost_usd !== null ? `$${activity.cost_usd.toFixed(4)}` : `Cost ${NOT_RECORDED.toLowerCase()}`}</span>
                          <span>{activity.latency_ms !== null ? `${activity.latency_ms.toLocaleString()}ms` : `Latency ${NOT_RECORDED.toLowerCase()}`}</span>
                        </>
                      ) : null}
                      {activity.ref && <span className="t-mono">ref {activity.ref}</span>}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
