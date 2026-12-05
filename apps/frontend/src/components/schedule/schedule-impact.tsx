"use client";

import { useState, useEffect } from "react";
import { Calendar, TrendDown, Warning } from "@phosphor-icons/react";
import { apiGet } from "@/lib/api";
import { ScheduleImpactSchema, type ScheduleImpact } from "@/lib/schedule";
import { cn } from "@/lib/utils";

const NOT_MODELLED = "not modelled";

const IMPACT_LABEL: Record<ScheduleImpact["impact"], string> = {
  NONE: "No impact",
  FLOAT_ABSORBED: "Float absorbs the delay",
  WARNING: "Float nearly exhausted",
  CRITICAL: "Breaches the schedule",
};

/** Dates are calendar dates (YYYY-MM-DD): format them in UTC so they do not shift by a day. */
function formatDate(iso: string, options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric" }) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", ...options });
}

function formatPercent(p: number) {
  return `${Math.round(p * 100)}%`;
}

export function ScheduleImpactView({ incidentId }: { incidentId: string }) {
  const [impact, setImpact] = useState<ScheduleImpact | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const fetchImpact = async () => {
      try {
        setLoading(true);
        const data = await apiGet<ScheduleImpact>(`/api/schedule/impact/${encodeURIComponent(incidentId)}`, { schema: ScheduleImpactSchema });
        if (!live) return;
        setImpact(data);
        setError(null);
      } catch (err) {
        if (!live) return;
        setError(err instanceof Error ? err.message : "Failed to load schedule impact");
      } finally {
        if (live) setLoading(false);
      }
    };

    fetchImpact();
    return () => {
      live = false;
    };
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

  const critical = impact.affected_activities.filter((a) => a.is_critical).length;
  const p = impact.p_on_time;
  const stale = impact.s1_stale_reason;

  return (
    <div className="grid gap-6">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[0.8125rem] text-ink-3">
        {impact.source === "SANDBOX_FIXTURE" ? (
          <span className="rounded-[6px] px-2 py-1 text-[0.75rem] text-ink-2 ring-1 ring-inset ring-line-strong">Sandbox fixture</span>
        ) : (
          <span className="rounded-[6px] px-2 py-1 text-[0.75rem] text-ink-2 ring-1 ring-inset ring-line-strong">Recorded schedule</span>
        )}
        <p>
          Baseline revision <span className="t-mono">{impact.schedule_revision_id}</span>. Delivery forecast for{" "}
          <span className="t-mono">{impact.delivery.activity_id}</span> moved from {formatDate(impact.delivery.baseline_finish)} to{" "}
          {formatDate(impact.delivery.forecast_finish)}. {IMPACT_LABEL[impact.impact]}.
        </p>
      </div>

      {/* Summary Cards */}
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="glass rounded-[var(--radius-lg)] p-5">
          <div className="flex items-center gap-2 mb-2 text-ink-3">
            <Calendar size={16} weight="light" />
            <span className="text-[0.8125rem] font-medium">Completion slip</span>
          </div>
          <p className={cn("t-numeral text-[2rem]", impact.completion.slip_workdays > 0 ? "text-fail" : "text-ink")}>
            {impact.completion.slip_workdays} workdays
          </p>
          <p className="text-[0.8125rem] text-ink-3 mt-1">{IMPACT_LABEL[impact.impact]}</p>
        </div>

        <div className="glass rounded-[var(--radius-lg)] p-5">
          <div className="flex items-center gap-2 mb-2 text-ink-3">
            <TrendDown size={16} weight="light" />
            <span className="text-[0.8125rem] font-medium">P(on-time)</span>
          </div>
          {p === null ? (
            <p className="t-numeral text-[2rem] text-ink-3">{stale ? "outdated" : NOT_MODELLED}</p>
          ) : (
            <p className={cn("t-numeral text-[2rem]", p < 0.5 ? "text-fail" : p < 0.8 ? "text-unknown" : "text-pass")}>{formatPercent(p)}</p>
          )}
          <p className="text-[0.8125rem] text-ink-3 mt-1">
            {stale ? `${stale}. Re-run S1.` : p === null ? "no S1 delivery-risk result" : "from the S1 delivery-risk run"}
          </p>
        </div>

        <div className="glass rounded-[var(--radius-lg)] p-5">
          <div className="flex items-center gap-2 mb-2 text-ink-3">
            <Warning size={16} weight="light" />
            <span className="text-[0.8125rem] font-medium">Affected Activities</span>
          </div>
          <p className="t-numeral text-[2rem] text-ink">{impact.affected_activities.length}</p>
          <p className="text-[0.8125rem] text-ink-3 mt-1">{critical} on critical path</p>
        </div>
      </div>

      {/* Need and completion */}
      <div className="glass rounded-[var(--radius-lg)] p-6">
        <h3 className="text-[1.1rem] font-medium text-ink mb-4">Need date and completion</h3>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <p className="text-[0.8125rem] text-ink-3 mb-1">Usable on site (arrival + {impact.need.readiness_buffer_days}d readiness)</p>
            <p className={cn("text-[1.25rem] font-medium", impact.need.usable_date_met ? "text-ink" : "text-fail")}>
              {formatDate(impact.need.forecast_usable_date, { month: "long", day: "numeric", year: "numeric" })}
            </p>
            <p className="text-[0.8125rem] text-ink-3 mt-1">
              Need date {formatDate(impact.need.required_usable_date, { month: "long", day: "numeric", year: "numeric" })}
              {impact.need.usable_date_met ? ", met" : ", missed"}
            </p>
          </div>
          <div>
            <p className="text-[0.8125rem] text-ink-3 mb-1">Project finish</p>
            <p className="text-[0.8125rem] text-ink-3">
              Baseline{" "}
              <span className="text-ink font-medium">{formatDate(impact.completion.baseline, { month: "long", day: "numeric", year: "numeric" })}</span>
            </p>
            <p className="text-[0.8125rem] text-ink-3">
              Forecast{" "}
              <span className={cn("font-medium", impact.completion.slip_workdays > 0 ? "text-fail" : "text-ink")}>
                {formatDate(impact.completion.forecast, { month: "long", day: "numeric", year: "numeric" })}
              </span>
            </p>
          </div>
        </div>
      </div>

      {/* Monte Carlo Results */}
      <div className="glass rounded-[var(--radius-lg)] p-6">
        <h3 className="text-[1.1rem] font-medium text-ink mb-4">
          Monte Carlo simulation{impact.monte_carlo ? ` (${impact.monte_carlo.runs.toLocaleString("en-US")} runs)` : ""}
        </h3>
        {impact.monte_carlo === null ? (
          <p className="text-[0.875rem] text-ink-3">
            {stale
              ? `Withheld: the latest S1 run is outdated (${stale}). Re-run S1 for current completion dates.`
              : "Not modelled: no S1 delivery-risk result is recorded for this incident."}
          </p>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <p className="text-[0.8125rem] text-ink-3 mb-1">P50 completion (median)</p>
              <p className="text-[1.1rem] font-medium text-ink">
                {impact.monte_carlo.p50_completion ? formatDate(impact.monte_carlo.p50_completion) : NOT_MODELLED}
              </p>
            </div>
            <div>
              <p className="text-[0.8125rem] text-ink-3 mb-1">P80 completion (confident)</p>
              <p className="text-[1.1rem] font-medium text-unknown">
                {impact.monte_carlo.p80_completion ? formatDate(impact.monte_carlo.p80_completion) : NOT_MODELLED}
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Affected Activities */}
      <div className="glass rounded-[var(--radius-lg)] p-6">
        <h3 className="text-[1.1rem] font-medium text-ink mb-4">Affected Activities</h3>
        {impact.affected_activities.length === 0 ? (
          <p className="text-[0.875rem] text-ink-3">No activity finish moves under this forecast.</p>
        ) : (
          <div className="grid gap-3">
            {impact.affected_activities.map((activity) => (
              <div
                key={activity.activity_id}
                className={cn(
                  "bezel-core p-4 transition-colors",
                  activity.is_critical && "ring-2 ring-inset ring-fail/30"
                )}
              >
                <div className="flex items-start justify-between gap-4 mb-3">
                  <div className="flex-1 min-w-0">
                    <h4 className="font-medium text-ink mb-1">{activity.name}</h4>
                    <p className="t-mono text-[0.75rem] text-ink-3">{activity.activity_id}</p>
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
                      {formatDate(activity.baseline_start, { month: "short", day: "numeric" })} → {formatDate(activity.baseline_finish, { month: "short", day: "numeric" })}
                    </p>
                  </div>
                  <div>
                    <p className="text-[0.75rem] text-ink-3 mb-1">Forecast</p>
                    <p className="text-[0.875rem] text-fail">
                      {formatDate(activity.forecast_start, { month: "short", day: "numeric" })} → {formatDate(activity.forecast_finish, { month: "short", day: "numeric" })}
                    </p>
                  </div>
                  <div>
                    <p className="text-[0.75rem] text-ink-3 mb-1">Float</p>
                    <p className="text-[0.875rem] text-ink">
                      {activity.float_consumed_workdays}d consumed
                      {activity.total_float_workdays > 0 && ` / ${activity.total_float_workdays}d total`}
                    </p>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Critical Path */}
      <div className="glass rounded-[var(--radius-lg)] p-6">
        <h3 className="text-[1.1rem] font-medium text-ink mb-4">Critical path after the delay</h3>
        <div className="flex flex-wrap items-center gap-2">
          {impact.critical_path.map((actId, i) => (
            <div key={actId} className="flex items-center gap-2">
              <span className={cn(
                "rounded-full px-3 py-1.5 text-[0.8125rem] font-medium",
                impact.affected_activities.some((a) => a.activity_id === actId)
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
