"use client";

import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { ArrowLeft, Clock, TrendUp, Package } from "@phosphor-icons/react";
import type { IncidentDetail } from "@/types/incident";
import { IncidentTimeline } from "./incident-timeline";
import { RecoveryComparison } from "@/components/recovery/recovery-comparison";
import { Button } from "@/components/ui/button";
import { apiGet } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useIncidentWebSocket } from "@/lib/websocket";

const SEVERITY_COLORS = {
  CRITICAL: "text-fail",
  WARNING: "text-unknown",
  FLOAT_ABSORBED: "text-sage",
  NONE: "text-ink-3",
};

const STATUS_COLORS = {
  DETECTED: "text-unknown",
  INVESTIGATING: "text-brand",
  PLANNING: "text-brand",
  AWAITING_APPROVAL: "text-olive",
  EXECUTING: "text-brand",
  MITIGATED: "text-sage",
  VERIFYING: "text-sage",
  CLOSED: "text-pass",
  ESCALATED: "text-fail",
  BLOCKED: "text-fail",
};

export function IncidentDetailView({ incidentId }: { incidentId: string }) {
  const [incident, setIncident] = useState<IncidentDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchIncident = useCallback(async () => {
    try {
      setLoading(true);
      const data = await apiGet<IncidentDetail>(`/api/incidents/${incidentId}`);
      setIncident(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load incident");
    } finally {
      setLoading(false);
    }
  }, [incidentId]);

  useEffect(() => {
    fetchIncident();

    // Keep a visible-tab fallback for deployments where the notification listener or socket is unavailable.
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") void fetchIncident();
    }, 10000);
    return () => clearInterval(interval);
  }, [fetchIncident]);

  useIncidentWebSocket(useCallback((update) => {
    if (update.incidentId === incidentId) void fetchIncident();
  }, [incidentId, fetchIncident]));

  if (loading && !incident) {
    return (
      <div className="grid gap-8">
        <Button variant="ghost" size="md" asChild>
          <Link href="/dashboard">
            <ArrowLeft size={16} weight="bold" />
            Back to dashboard
          </Link>
        </Button>
        <div className="bezel">
          <div className="bezel-core grid place-items-center p-12">
            <p className="text-[0.9375rem] text-ink animate-pulse">Loading incident...</p>
          </div>
        </div>
      </div>
    );
  }

  if (error || !incident) {
    return (
      <div className="grid gap-8">
        <Button variant="ghost" size="md" asChild>
          <Link href="/dashboard">
            <ArrowLeft size={16} weight="bold" />
            Back to dashboard
          </Link>
        </Button>
        <div className="bezel">
          <div className="bezel-core grid place-items-center p-12">
            <div className="grid gap-3 text-center max-w-md">
              <p className="text-[0.9375rem] text-fail">Failed to load incident</p>
              <p className="t-body text-[0.875rem]">{error}</p>
              <p className="t-mono text-ink-3">GET /api/incidents/{incidentId}</p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const needDate = new Date(incident.need_date);
  const urgencyLabel =
    incident.days_until_need < 0
      ? "Overdue"
      : incident.days_until_need === 0
        ? "Due today"
        : incident.days_until_need === 1
          ? "Due tomorrow"
          : `${incident.days_until_need}d until need`;

  return (
    <div className="grid gap-8">
      {/* Back button */}
      <Button variant="ghost" size="md" asChild>
        <Link href="/dashboard">
          <ArrowLeft size={16} weight="bold" />
          Back to dashboard
        </Link>
      </Button>

      {/* Header */}
      <div className="grid gap-4">
        <div className="flex items-start justify-between gap-4">
          <div className="flex-1 min-w-0">
            <h1 className="font-display text-[2.4rem] leading-[1.05] font-normal tracking-[-0.02em] text-ink sm:text-[2.8rem]">
              {incident.package_name}
            </h1>
            <p className="t-mono mt-2 text-ink-3">{incident.id}</p>
            <Link href={`/schedule?incident=${encodeURIComponent(incident.id)}`} className="mt-2 inline-block text-[0.8125rem] text-ink-2 underline-offset-4 hover:underline">
              Schedule impact
            </Link>
            {incident.synthetic === true && (
              <span className="mt-3 inline-flex rounded-full border border-line px-2.5 py-1 text-xs text-ink-3">Synthetic data</span>
            )}
          </div>
        </div>

        {/* Key metrics */}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="glass rounded-[var(--radius-md)] p-4">
            <div className="flex items-center gap-2 mb-2 text-ink-3">
              <Clock size={16} weight="regular" />
              <p className="text-[0.8125rem]">Need date</p>
            </div>
            <p className={cn("text-[1.1rem] font-medium", SEVERITY_COLORS[incident.severity])}>
              {urgencyLabel}
            </p>
            <p className="t-mono mt-1 text-[0.75rem] text-ink-3">
              {needDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
            </p>
          </div>

          <div className="glass rounded-[var(--radius-md)] p-4">
            <div className="mb-2 flex items-center gap-2 text-ink-3">
              <TrendUp size={16} weight="regular" />
              <p className="text-[0.8125rem]">P(on-time)</p>
            </div>
            <div className="flex flex-wrap items-baseline gap-2">
              <p className={cn("t-numeral text-ink", incident.p_on_time === null ? "text-sm" : "text-[1.75rem]")}>{incident.p_on_time === null ? (incident.p_on_time_stale ? "Outdated, re-run S1" : "Not modelled") : `${Math.round(incident.p_on_time * 100)}%`}</p>
              {incident.confidence !== null && (
                <span className={cn(
                  "rounded-full px-1.5 py-0.5 text-xs",
                  incident.confidence === "HIGH" ? "bg-pass/10 text-pass" :
                    incident.confidence === "MEDIUM" ? "bg-unknown/10 text-unknown" :
                      incident.confidence === "ABSTAINED" ? "bg-surface-2 text-ink-3" : "bg-fail/10 text-fail"
                )}>{incident.confidence.toLowerCase()}</span>
              )}
            </div>
          </div>

          <div className="glass rounded-[var(--radius-md)] p-4">
            <div className="flex items-center gap-2 mb-2 text-ink-3">
              <Package size={16} weight="regular" />
              <p className="text-[0.8125rem]">Status</p>
            </div>
            <p className={cn("text-[1.1rem] font-medium", STATUS_COLORS[incident.status])}>
              {incident.status.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase())}
            </p>
          </div>

          <div className="glass rounded-[var(--radius-md)] p-4">
            <div className="flex items-center gap-2 mb-2 text-ink-3">
              <p className="text-[0.8125rem]">Owner</p>
            </div>
            <p className="text-[1.1rem] font-medium text-ink">{incident.owner || "Unassigned"}</p>
            <p className="t-mono mt-1 text-[0.75rem] text-ink-3">
              Next review: {incident.next_review_at ? new Date(incident.next_review_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : "Not scheduled"}
            </p>
          </div>
        </div>
      </div>

      {/* Current plan */}
      {incident.current_plan && (
        <div>
          <h2 className="text-[1.1rem] font-medium text-ink mb-4">Current Plan</h2>
          <div className="glass rounded-[var(--radius-lg)] p-6">
            <div className="flex items-center gap-2 mb-4">
              <p className="text-[0.9375rem] text-ink-2">
                Plan v{incident.current_plan.version}
              </p>
              <span className="t-mono text-ink-3">{incident.current_plan.plan_id}</span>
            </div>
            {incident.current_plan.changes_from_previous === null || incident.current_plan.changes_from_previous === undefined ? (
              <p className="text-[0.8125rem] text-ink-3 mb-4">No earlier revision to compare</p>
            ) : (
              <div className="mb-4 grid gap-1 text-[0.8125rem] text-ink-2">
                {incident.current_plan.changes_from_previous.added.map((d) => (
                  <p key={`added-${d}`}>Added: {d}</p>
                ))}
                {incident.current_plan.changes_from_previous.removed.map((d) => (
                  <p key={`removed-${d}`}>Removed: {d}</p>
                ))}
                {incident.current_plan.changes_from_previous.changed.map((d) => (
                  <p key={`changed-${d}`}>Changed: {d}</p>
                ))}
                {[...incident.current_plan.changes_from_previous.added, ...incident.current_plan.changes_from_previous.removed, ...incident.current_plan.changes_from_previous.changed].length === 0 && (
                  <p>No step changes from the previous revision</p>
                )}
              </div>
            )}
            <div className="grid gap-2">
              {incident.current_plan.steps.map((step, index) => (
                <div
                  key={step.step_id}
                  className="flex items-start gap-3 p-3 rounded-[var(--radius-sm)] bg-surface-2/50"
                >
                  <span className="t-mono text-[0.75rem] text-ink-3 mt-0.5">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <div className="flex-1 min-w-0">
                    <p className="text-[0.9375rem] text-ink-2">{step.description}</p>
                    {step.assigned_to && (
                      <p className="text-[0.8125rem] text-ink-3 mt-1">
                        Assigned: {step.assigned_to}
                      </p>
                    )}
                  </div>
                  <span
                    className={cn(
                      "text-[0.75rem] rounded-full px-2 py-0.5 shrink-0",
                      step.status === "completed"
                        ? "bg-pass/10 text-pass"
                        : step.status === "in_progress"
                          ? "bg-brand/10 text-brand"
                          : "bg-surface-2 text-ink-3"
                    )}
                  >
                    {step.status}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      <RecoveryComparison incidentId={incident.id} />

      {/* Timeline */}
      <div>
        <h2 className="text-[1.1rem] font-medium text-ink mb-4">Timeline</h2>
        <IncidentTimeline entries={incident.timeline} />
      </div>
    </div>
  );
}
