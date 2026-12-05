"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { apiGet } from "@/lib/api";
import type { IncidentSummary } from "@/types/incident";
import { cn } from "@/lib/utils";
import { ScheduleImpactView } from "./schedule-impact";

/** Sandbox mode (no database) serves this one incident from the schedule fixtures. */
const SANDBOX_INCIDENT_ID = "inc-demo-001";

type Resolved =
  | { kind: "loading" }
  | { kind: "ready"; incidentId: string; incidents: IncidentSummary[] }
  | { kind: "empty" };

/** The most urgent open incident: fewest days until need, CLOSED excluded. */
export function mostUrgentOpen(incidents: readonly IncidentSummary[]): IncidentSummary | undefined {
  return incidents
    .filter((i) => i.status !== "CLOSED")
    .reduce<IncidentSummary | undefined>((best, i) => (!best || i.days_until_need < best.days_until_need ? i : best), undefined);
}

/**
 * Schedule screen for one incident. The id comes from `?incident=`; without it, the most urgent open incident from
 * GET /api/incidents. The sandbox incident is used only when that list is empty and the impact API reports the sandbox.
 */
export function ScheduleWorkspace({ requestedIncidentId }: { requestedIncidentId?: string }) {
  const [resolved, setResolved] = useState<Resolved>({ kind: "loading" });

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const { incidents } = await apiGet<{ incidents: IncidentSummary[] }>("/api/incidents");
        if (!live) return;
        const urgent = mostUrgentOpen(incidents);
        const chosen = requestedIncidentId ?? urgent?.id;
        if (chosen) {
          setResolved({ kind: "ready", incidentId: chosen, incidents });
          return;
        }
        // Empty list: fall back to the sandbox incident only if the API serves sandbox data for it.
        const probe = await apiGet<{ source: string }>(`/api/schedule/impact/${encodeURIComponent(SANDBOX_INCIDENT_ID)}`).catch(() => null);
        if (!live) return;
        setResolved(probe?.source === "SANDBOX_FIXTURE" ? { kind: "ready", incidentId: SANDBOX_INCIDENT_ID, incidents } : { kind: "empty" });
      } catch {
        if (!live) return;
        setResolved(requestedIncidentId ? { kind: "ready", incidentId: requestedIncidentId, incidents: [] } : { kind: "empty" });
      }
    })();
    return () => {
      live = false;
    };
  }, [requestedIncidentId]);

  if (resolved.kind === "loading") {
    return <p className="text-ink-3">Loading schedule...</p>;
  }
  if (resolved.kind === "empty") {
    return (
      <div className="bezel">
        <div className="bezel-core grid gap-2 p-6">
          <p className="text-[0.9375rem] text-ink">No incident to show</p>
          <p className="t-body text-[0.9375rem]">Schedule impact appears once an incident exists for a PO line.</p>
        </div>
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
