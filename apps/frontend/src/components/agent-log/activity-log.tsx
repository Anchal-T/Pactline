"use client";

import { useState, useEffect } from "react";
import { Robot, Brain, Eye, Package, Calendar, CheckCircle } from "@phosphor-icons/react";
import { apiGet } from "@/lib/api";
import { cn } from "@/lib/utils";

interface Activity {
  id: string;
  timestamp: string;
  incident_id?: string;
  type: string;
  role?: string;
  specialist?: string;
  action: string;
  model?: string;
  tokens?: { prompt: number; completion: number; total: number };
  cost_usd?: number;
  latency_ms?: number;
  result: string;
  confidence?: string;
}

interface Stats {
  total_activities: number;
  total_cost_usd: number;
  total_tokens: number;
  avg_latency_ms: number;
  by_role: Record<string, number>;
  by_type: Record<string, number>;
}

const ROLE_COLORS: Record<string, string> = {
  OPERATOR: "bg-brand/10 text-brand ring-brand/30",
  INVESTIGATION: "bg-sage/10 text-sage ring-sage/30",
  COMPLIANCE_EXTRACTION: "bg-olive/10 text-olive ring-olive/30",
  ALTERNATIVE_SOURCING: "bg-unknown/10 text-unknown ring-unknown/30",
};

const TYPE_ICONS: Record<string, typeof Robot> = {
  SPECIALIST_CALL: Brain,
  OPERATOR_DECISION: Robot,
  APPROVAL_REQUEST: CheckCircle,
  EVENT_INGRESS: Package,
  SCHEDULE_ANALYSIS: Calendar,
};

export function ActivityLog() {
  const [activities, setActivities] = useState<Activity[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<{ role?: string; type?: string; incident_id?: string }>({});

  useEffect(() => {
    fetchActivity();
    fetchStats();
  }, [filters]);

  const fetchActivity = async () => {
    try {
      setLoading(true);
      const params = new URLSearchParams();
      if (filters.role) params.append("role", filters.role);
      if (filters.type) params.append("type", filters.type);
      if (filters.incident_id) params.append("incident_id", filters.incident_id);

      const data = await apiGet<{ activity: Activity[] }>(`/api/agents/activity?${params.toString()}`);
      setActivities(data.activity);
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

  return (
    <div className="grid gap-6">
      {/* Stats Cards */}
      {stats && (
        <div className="grid gap-4 sm:grid-cols-4">
          <div className="glass rounded-[var(--radius-lg)] p-5">
            <p className="text-[0.8125rem] font-medium text-ink-3 mb-1">Total Activities</p>
            <p className="t-numeral text-[2rem] text-ink">{stats.total_activities}</p>
          </div>
          <div className="glass rounded-[var(--radius-lg)] p-5">
            <p className="text-[0.8125rem] font-medium text-ink-3 mb-1">Total Cost</p>
            <p className="t-numeral text-[2rem] text-ink">${stats.total_cost_usd.toFixed(2)}</p>
          </div>
          <div className="glass rounded-[var(--radius-lg)] p-5">
            <p className="text-[0.8125rem] font-medium text-ink-3 mb-1">Total Tokens</p>
            <p className="t-numeral text-[2rem] text-ink">{stats.total_tokens.toLocaleString()}</p>
          </div>
          <div className="glass rounded-[var(--radius-lg)] p-5">
            <p className="text-[0.8125rem] font-medium text-ink-3 mb-1">Avg Latency</p>
            <p className="t-numeral text-[2rem] text-ink">{stats.avg_latency_ms.toFixed(0)}<span className="text-[1rem] text-ink-3">ms</span></p>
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
            onChange={(e) => setFilters({ ...filters, type: e.target.value || undefined })}
            className="rounded-lg px-3 py-1.5 text-[0.8125rem] bg-surface-2/70 text-ink border border-line focus:outline-none focus:ring-2 focus:ring-brand"
          >
            <option value="">All Types</option>
            <option value="SPECIALIST_CALL">Specialist Call</option>
            <option value="OPERATOR_DECISION">Operator Decision</option>
            <option value="APPROVAL_REQUEST">Approval Request</option>
            <option value="EVENT_INGRESS">Event Ingress</option>
            <option value="SCHEDULE_ANALYSIS">Schedule Analysis</option>
          </select>

          {filters.role || filters.type ? (
            <button
              onClick={() => setFilters({})}
              className="text-[0.8125rem] text-ink-3 hover:text-ink transition-colors"
            >
              Clear filters
            </button>
          ) : null}

          <div className="flex-1" />

          <span className="text-[0.8125rem] text-ink-3">
            {activities.length} {activities.length === 1 ? "activity" : "activities"}
          </span>
        </div>
      </div>

      {/* Activity Timeline */}
      <div className="grid gap-3">
        {activities.map((activity) => {
          const Icon = TYPE_ICONS[activity.type] || Eye;
          
          return (
            <div key={activity.id} className="glass rounded-[var(--radius-lg)] p-5">
              <div className="flex items-start gap-4">
                {/* Icon */}
                <div className="shrink-0 mt-1">
                  <div className="size-10 rounded-full bg-surface-2/70 grid place-items-center">
                    <Icon size={20} weight="regular" className="text-ink-2" />
                  </div>
                </div>

                {/* Content */}
                <div className="flex-1 min-w-0">
                  {/* Header */}
                  <div className="flex items-start justify-between gap-4 mb-2">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap mb-1">
                        {activity.role && (
                          <span className={cn(
                            "rounded-full px-2.5 py-0.5 text-[0.75rem] font-medium ring-1 ring-inset",
                            ROLE_COLORS[activity.role] || "bg-surface-2/70 text-ink-2 ring-line-strong"
                          )}>
                            {activity.role.replace(/_/g, ' ')}
                          </span>
                        )}
                        {activity.specialist && (
                          <span className="t-mono text-[0.75rem] text-ink-3">
                            {activity.specialist}
                          </span>
                        )}
                        {activity.confidence && (
                          <span className={cn(
                            "rounded-full px-2 py-0.5 text-[0.6875rem] font-medium",
                            activity.confidence === "HIGH" ? "bg-pass/10 text-pass" :
                            activity.confidence === "MEDIUM" ? "bg-unknown/10 text-unknown" :
                            "bg-fail/10 text-fail"
                          )}>
                            {activity.confidence}
                          </span>
                        )}
                      </div>
                      <p className="text-[0.9375rem] font-medium text-ink">{activity.action}</p>
                    </div>

                    <span className="text-[0.75rem] text-ink-3 tabular-nums whitespace-nowrap">
                      {new Date(activity.timestamp).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}
                    </span>
                  </div>

                  {/* Metadata */}
                  {(activity.model || activity.tokens || activity.cost_usd || activity.latency_ms) && (
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[0.75rem] text-ink-3">
                      {activity.model && (
                        <span className="t-mono">{activity.model}</span>
                      )}
                      {activity.tokens && (
                        <span>{activity.tokens.total.toLocaleString()} tokens</span>
                      )}
                      {activity.cost_usd !== undefined && (
                        <span>${activity.cost_usd.toFixed(4)}</span>
                      )}
                      {activity.latency_ms !== undefined && (
                        <span>{activity.latency_ms.toLocaleString()}ms</span>
                      )}
                      {activity.incident_id && (
                        <span className="t-mono">{activity.incident_id}</span>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
