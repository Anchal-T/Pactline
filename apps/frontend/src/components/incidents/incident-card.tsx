"use client";

import { useMemo } from "react";
import Link from "next/link";
import { ArrowRight, Clock, CheckCircle, WarningCircle, X, Pause } from "@phosphor-icons/react";
import type { IncidentSummary, IncidentSeverity, IncidentStatus } from "@/types/incident";
import { cn } from "@/lib/utils";

const SEVERITY_CONFIG: Record<
  IncidentSeverity,
  { label: string; color: string; ring: string; bg: string; icon: typeof WarningCircle }
> = {
  CRITICAL: {
    label: "Critical",
    color: "text-fail",
    ring: "ring-fail/20",
    bg: "bg-fail/5",
    icon: WarningCircle,
  },
  WARNING: {
    label: "Warning",
    color: "text-unknown",
    ring: "ring-unknown/20",
    bg: "bg-unknown/5",
    icon: WarningCircle,
  },
  FLOAT_ABSORBED: {
    label: "Float absorbed",
    color: "text-sage",
    ring: "ring-sage/20",
    bg: "bg-sage/5",
    icon: Clock,
  },
  NONE: {
    label: "None",
    color: "text-ink-3",
    ring: "ring-line-strong",
    bg: "bg-transparent",
    icon: CheckCircle,
  },
};

const STATUS_CONFIG: Record<IncidentStatus, { label: string; color: string }> = {
  DETECTED: { label: "Detected", color: "text-unknown" },
  INVESTIGATING: { label: "Investigating", color: "text-brand" },
  PLANNING: { label: "Planning", color: "text-brand" },
  AWAITING_APPROVAL: { label: "Awaiting approval", color: "text-olive" },
  EXECUTING: { label: "Executing", color: "text-brand" },
  MITIGATED: { label: "Mitigated", color: "text-sage" },
  VERIFYING: { label: "Verifying", color: "text-sage" },
  CLOSED: { label: "Closed", color: "text-pass" },
  ESCALATED: { label: "Escalated", color: "text-fail" },
  BLOCKED: { label: "Blocked", color: "text-fail" },
};

function Badge({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[0.8125rem] font-medium ring-1 ring-inset",
        className
      )}
    >
      {children}
    </span>
  );
}

export function IncidentCard({ incident }: { incident: IncidentSummary }) {
  const severity = SEVERITY_CONFIG[incident.severity];
  const status = STATUS_CONFIG[incident.status];
  const SeverityIcon = severity.icon;

  const urgencyLabel = useMemo(() => {
    if (incident.days_until_need < 0) return "Overdue";
    if (incident.days_until_need === 0) return "Due today";
    if (incident.days_until_need === 1) return "Due tomorrow";
    return `${incident.days_until_need}d until need`;
  }, [incident.days_until_need]);

  const urgencyClass = useMemo(() => {
    if (incident.days_until_need < 0) return "text-fail";
    if (incident.days_until_need <= 7) return "text-unknown";
    return "text-ink-2";
  }, [incident.days_until_need]);

  const pOnTimeFormatted = useMemo(() => {
    if (incident.p_on_time === null) return null;
    return `${Math.round(incident.p_on_time * 100)}%`;
  }, [incident.p_on_time]);

  const confidenceClass = incident.confidence === "HIGH"
    ? "bg-pass/10 text-pass"
    : incident.confidence === "MEDIUM"
      ? "bg-unknown/10 text-unknown"
      : incident.confidence === "ABSTAINED"
        ? "bg-surface-2 text-ink-3"
        : "bg-fail/10 text-fail";

  return (
    <Link
      href={`/incidents/${incident.id}`}
      className="group/card glass gold-edge block transition-all duration-300 hover:shadow-[var(--glass-shadow),0_8px_32px_-12px_var(--brand)] focus-visible:shadow-[var(--glass-shadow),0_8px_32px_-12px_var(--brand)] focus-visible:outline-none"
    >
      <div className="grid gap-4 p-6">
        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="flex-1 min-w-0 space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <Badge className={cn(severity.bg, severity.ring, severity.color)}>
                <SeverityIcon size={14} weight="fill" />
                {severity.label}
              </Badge>
              <Badge className="bg-surface-2/70 ring-line-strong text-ink-2">
                {status.label}
              </Badge>
              {incident.synthetic === true && (
                <span className="rounded-full border border-line px-2.5 py-1 text-xs text-ink-3">Synthetic data</span>
              )}
            </div>
            <div className="space-y-1">
              <h3 className="font-display text-[1.25rem] leading-tight font-medium tracking-[-0.012em] text-ink line-clamp-2">
                {incident.package_name}
              </h3>
              <p className="t-mono text-[0.8125rem] text-ink-3 truncate">{incident.package_id}</p>
            </div>
          </div>
          <ArrowRight
            size={20}
            weight="bold"
            className="shrink-0 mt-1 text-ink-3 transition-all duration-300 group-hover/card:translate-x-1 group-hover/card:text-brand"
          />
        </div>

        {/* Metrics */}
        <div className="grid grid-cols-2 gap-4 pt-4 border-t border-line">
          <div className="min-w-0">
            <p className="text-[0.8125rem] text-ink-3 mb-1">Need date</p>
            <p className={cn("text-[0.9375rem] font-medium leading-snug", urgencyClass)}>
              {urgencyLabel}
            </p>
          </div>
          <div className="min-w-0">
            <p className="mb-1 text-[0.8125rem] text-ink-3">P(on-time)</p>
            <div className="flex flex-wrap items-baseline gap-2">
              <p className={cn("t-numeral leading-none text-ink", pOnTimeFormatted === null ? "text-sm" : "text-[1.5rem]")}>{pOnTimeFormatted ?? (incident.p_on_time_stale ? "Outdated, re-run S1" : "Not modelled")}</p>
              {incident.confidence !== null && (
                <span className={cn("rounded-full px-1.5 py-0.5 text-xs", confidenceClass)}>{incident.confidence.toLowerCase()}</span>
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="grid grid-cols-2 gap-4 pt-3 text-[0.8125rem] text-ink-3">
          <span className="truncate">Owner: {incident.owner || "Unassigned"}</span>
          <span className="tabular-nums text-right">
            Updated {new Date(incident.updated_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
          </span>
        </div>
      </div>
    </Link>
  );
}
