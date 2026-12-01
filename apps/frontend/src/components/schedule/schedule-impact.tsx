"use client";

import { useState, useEffect } from "react";
import { Calendar, TrendDown, Warning } from "@phosphor-icons/react";
import { apiGet } from "@/lib/api";
import { cn } from "@/lib/utils";

interface Activity {
  id: string;
  name: string;
  baseline_start: string;
  baseline_finish: string;
  forecast_start: string;
  forecast_finish: string;
  delay_days: number;
  is_critical: boolean;
  total_float: number;
  consumed_float: number;
}

interface ScheduleImpact {
  incident_id: string;
  baseline_completion: string;
  current_forecast: string;
  delay_days: number;
  p_on_time: number;
  affected_activities: Activity[];
  critical_path: string[];
  monte_carlo: {
    p50_completion: string;
    p80_completion: string;
    p95_completion: string;
    runs: number;
  };
}

export function ScheduleImpactView({ incidentId }: { incidentId: string }) {
  const [impact, setImpact] = useState<ScheduleImpact | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const fetchImpact = async () => {
      try {
        setLoading(true);
        const data = await apiGet<ScheduleImpact>(`/api/schedule/impact/${incidentId}`);
        setImpact(data);
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load schedule impact");
      } finally {
        setLoading(false);
      }
    };

    fetchImpact();
  }, [incidentId]);

  if (loading) {
    return (
      <div className="bezel">
        <div className="bezel-core grid place-items-center p-12">
          <p className="text-ink-3">Loading schedule impact...</p>
        </div>
      </div>
    );
  }

  if (error || !impact) {
    return (
      <div className="bezel">
        <div className="bezel-core grid place-items-center p-12">
          <div className="grid gap-3 text-center max-w-md">
            <p className="text-fail">Failed to load schedule impact</p>
            <p className="t-body text-[0.875rem]">{error}</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="grid gap-6">
      {/* Summary Cards */}
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="glass rounded-[var(--radius-lg)] p-5">
          <div className="flex items-center gap-2 mb-2 text-ink-3">
            <Calendar size={16} weight="light" />
            <span className="text-[0.8125rem] font-medium">Delay Impact</span>
          </div>
          <p className="t-numeral text-[2rem] text-fail">{impact.delay_days}d</p>
          <p className="text-[0.8125rem] text-ink-3 mt-1">behind baseline</p>
        </div>

        <div className="glass rounded-[var(--radius-lg)] p-5">
          <div className="flex items-center gap-2 mb-2 text-ink-3">
            <TrendDown size={16} weight="light" />
            <span className="text-[0.8125rem] font-medium">P(on-time)</span>
          </div>
          <p className={cn("t-numeral text-[2rem]", impact.p_on_time < 0.5 ? "text-fail" : impact.p_on_time < 0.8 ? "text-unknown" : "text-pass")}>
            {Math.round(impact.p_on_time * 100)}%
          </p>
          <p className="text-[0.8125rem] text-ink-3 mt-1">probability</p>
        </div>

        <div className="glass rounded-[var(--radius-lg)] p-5">
          <div className="flex items-center gap-2 mb-2 text-ink-3">
            <Warning size={16} weight="light" />
            <span className="text-[0.8125rem] font-medium">Affected Activities</span>
          </div>
          <p className="t-numeral text-[2rem] text-ink">{impact.affected_activities.length}</p>
          <p className="text-[0.8125rem] text-ink-3 mt-1">
            {impact.affected_activities.filter((a) => a.is_critical).length} on critical path
          </p>
        </div>
      </div>

      {/* Date Comparison */}
      <div className="glass rounded-[var(--radius-lg)] p-6">
        <h3 className="text-[1.1rem] font-medium text-ink mb-4">Completion Forecast</h3>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <p className="text-[0.8125rem] text-ink-3 mb-1">Baseline Completion</p>
            <p className="text-[1.25rem] font-medium text-ink">{new Date(impact.baseline_completion).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}</p>
          </div>
          <div>
            <p className="text-[0.8125rem] text-ink-3 mb-1">Current Forecast</p>
            <p className="text-[1.25rem] font-medium text-fail">{new Date(impact.current_forecast).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}</p>
          </div>
        </div>
      </div>

      {/* Monte Carlo Results */}
      <div className="glass rounded-[var(--radius-lg)] p-6">
        <h3 className="text-[1.1rem] font-medium text-ink mb-4">Monte Carlo Simulation ({impact.monte_carlo.runs.toLocaleString()} runs)</h3>
        <div className="grid gap-4 sm:grid-cols-3">
          <div>
            <p className="text-[0.8125rem] text-ink-3 mb-1">P50 (median)</p>
            <p className="text-[1.1rem] font-medium text-ink">{new Date(impact.monte_carlo.p50_completion).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</p>
          </div>
          <div>
            <p className="text-[0.8125rem] text-ink-3 mb-1">P80 (confident)</p>
            <p className="text-[1.1rem] font-medium text-unknown">{new Date(impact.monte_carlo.p80_completion).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</p>
          </div>
          <div>
            <p className="text-[0.8125rem] text-ink-3 mb-1">P95 (conservative)</p>
            <p className="text-[1.1rem] font-medium text-fail">{new Date(impact.monte_carlo.p95_completion).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</p>
          </div>
        </div>
      </div>

      {/* Affected Activities */}
      <div className="glass rounded-[var(--radius-lg)] p-6">
        <h3 className="text-[1.1rem] font-medium text-ink mb-4">Affected Activities</h3>
        <div className="grid gap-3">
          {impact.affected_activities.map((activity) => (
            <div
              key={activity.id}
              className={cn(
                "bezel-core p-4 transition-colors",
                activity.is_critical && "ring-2 ring-inset ring-fail/30"
              )}
            >
              <div className="flex items-start justify-between gap-4 mb-3">
                <div className="flex-1 min-w-0">
                  <h4 className="font-medium text-ink mb-1">{activity.name}</h4>
                  <p className="t-mono text-[0.75rem] text-ink-3">{activity.id}</p>
                </div>
                {activity.is_critical && (
                  <span className="rounded-full px-2.5 py-1 text-[0.75rem] font-medium bg-fail/10 text-fail ring-1 ring-inset ring-fail/30">
                    Critical Path
                  </span>
                )}
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <p className="text-[0.75rem] text-ink-3 mb-1">Baseline</p>
                  <p className="text-[0.875rem] text-ink">
                    {new Date(activity.baseline_start).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} → {new Date(activity.baseline_finish).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                  </p>
                </div>
                <div>
                  <p className="text-[0.75rem] text-ink-3 mb-1">Forecast</p>
                  <p className="text-[0.875rem] text-fail">
                    {new Date(activity.forecast_start).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} → {new Date(activity.forecast_finish).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                  </p>
                </div>
                <div>
                  <p className="text-[0.75rem] text-ink-3 mb-1">Float</p>
                  <p className="text-[0.875rem] text-ink">
                    {activity.consumed_float}d consumed
                    {activity.total_float > 0 && ` / ${activity.total_float}d total`}
                  </p>
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Critical Path */}
      <div className="glass rounded-[var(--radius-lg)] p-6">
        <h3 className="text-[1.1rem] font-medium text-ink mb-4">Critical Path Sequence</h3>
        <div className="flex flex-wrap items-center gap-2">
          {impact.critical_path.map((actId, i) => (
            <div key={actId} className="flex items-center gap-2">
              <span className={cn(
                "rounded-full px-3 py-1.5 text-[0.8125rem] font-medium",
                impact.affected_activities.find(a => a.id === actId) 
                  ? "bg-fail/10 text-fail ring-1 ring-inset ring-fail/30"
                  : "bg-surface-2/70 text-ink-2 ring-1 ring-inset ring-line-strong"
              )}>
                {actId}
              </span>
              {i < impact.critical_path.length - 1 && (
                <span className="text-ink-3">→</span>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
