"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ApiError, apiGet } from "@/lib/api";
import { ScheduleImpactSchema } from "@/lib/schedule";
import type { IncidentSummary } from "@/types/incident";
import { cn } from "@/lib/utils";
import { ScheduleImpactView } from "./schedule-impact";

/** Sandbox mode (no database) serves this one incident from the schedule fixtures. */
const SANDBOX_INCIDENT_ID = "inc-demo-001";

type Resolved =
  | { kind: "loading" }
  | { kind: "ready"; incidentId: string; incidents: IncidentSummary[] }
  | { kind: "unavailable" }
  | { kind: "empty" };

/** The most urgent open incident: fewest days until need, CLOSED excluded. */
export function mostUrgentOpen(incidents: readonly IncidentSummary[]): IncidentSummary | undefined {
  return incidents
    .filter((i) => i.status !== "CLOSED")
    .reduce<IncidentSummary | undefined>((best, i) => (!best || i.days_until_need < best.days_until_need ? i : best), undefined);
}

/** Choose the most urgent open incident that has a complete delivery-to-need path in the baseline schedule. */
async function mostUrgentSchedulableOpen(incidents: readonly IncidentSummary[]): Promise<IncidentSummary | undefined> {
  const candidates = incidents
    .filter((incident) => incident.status !== "CLOSED")
    .toSorted((a, b) => a.days_until_need - b.days_until_need);

  for (const incident of candidates) {
    try {
      await apiGet(`/api/schedule/impact/${encodeURIComponent(incident.id)}`, { schema: ScheduleImpactSchema });
      return incident;
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 422)) continue;
      throw error;
    }
  }
}

/**
 * Schedule screen for one incident. The id comes from `?incident=`; without it, the most urgent open incident with a
 * complete delivery-to-need path in the baseline schedule. The sandbox incident is used only when that list is empty
 * and the impact API reports the sandbox.
 */
export function ScheduleWorkspace({ requestedIncidentId }: { requestedIncidentId?: string }) {
  const [resolved, setResolved] = useState<Resolved>({ kind: "loading" });

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const { incidents } = await apiGet<{ incidents: IncidentSummary[] }>("/api/incidents");
        if (!live) return;
        if (requestedIncidentId) {
          setResolved({ kind: "ready", incidentId: requestedIncidentId, incidents });
          return;
        }
        if (incidents.length > 0) {
          const schedulable = await mostUrgentSchedulableOpen(incidents);
          if (!live) return;
          setResolved(schedulable
            ? { kind: "ready", incidentId: schedulable.id, incidents }
            : { kind: "empty" });
          return;
        }
        // Empty list: fall back to the sandbox incident only if the API serves sandbox data for it.
        const probe = await apiGet<{ source: string }>(`/api/schedule/impact/${encodeURIComponent(SANDBOX_INCIDENT_ID)}`).catch(() => null);
        if (!live) return;
        setResolved(probe?.source === "SANDBOX_FIXTURE" ? { kind: "ready", incidentId: SANDBOX_INCIDENT_ID, incidents } : { kind: "empty" });
      } catch {
        if (!live) return;
        setResolved(requestedIncidentId ? { kind: "ready", incidentId: requestedIncidentId, incidents: [] } : { kind: "unavailable" });
      }
    })();
    return () => {
      live = false;
    };
  }, [requestedIncidentId]);

  if (resolved.kind === "loading") {
    return <p className="text-ink-3">Loading schedule…</p>;
  }
  if (resolved.kind === "empty") {
    return (
      <div className="panel rounded-[var(--radius-lg)] grid gap-2 p-6">
        <p className="text-[0.9375rem] text-ink">No schedulable incident</p>
        <p className="t-body text-[0.9375rem]">Schedule impact needs an open incident with a delivery activity feeding its material need.</p>
      </div>
    );
  }
  if (resolved.kind === "unavailable") {
    return (
      <div className="panel rounded-[var(--radius-lg)] grid gap-2 p-6" role="status">
        <p className="text-[0.9375rem] text-ink">Schedule data unavailable</p>
        <p className="t-body text-[0.9375rem]">The incident list could not be loaded. Retry when the API is available.</p>
      </div>
    );
  }

  const { incidentId, incidents } = resolved;
  const open = incidents.filter((i) => i.status !== "CLOSED");
  return (
    <div className="grid gap-6">
      {open.length > 1 && (
        <nav aria-label="Incidents" className="flex flex-wrap gap-2">
          {open.map((i) => (
            <Link
              key={i.id}
              href={`/schedule?incident=${encodeURIComponent(i.id)}`}
              aria-current={i.id === incidentId ? "page" : undefined}
              className={cn(
                "rounded-[6px] px-2.5 py-1.5 text-[0.8125rem] ring-1 ring-inset",
                i.id === incidentId ? "text-ink ring-line-strong bg-surface-2/70" : "text-ink-2 ring-line hover:text-ink",
              )}
            >
              <span className="t-mono">{i.id}</span> · {i.package_name}
            </Link>
          ))}
        </nav>
      )}
      <ScheduleImpactView incidentId={incidentId} />
    </div>
  );
}
