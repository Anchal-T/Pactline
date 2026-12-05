"use client";

import { useState, useEffect, useMemo, useCallback } from "react";
import { IncidentCard } from "./incident-card";
import { IncidentFiltersBar } from "./incident-filters";
import type { IncidentSummary, IncidentFilters, IncidentStatus, SortKey, SortOrder } from "@/types/incident";
import { apiGet } from "@/lib/api";
import { useIncidentWebSocket } from "@/lib/websocket";
import { cn } from "@/lib/utils";

export function IncidentList() {
  const [incidents, setIncidents] = useState<IncidentSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<IncidentFilters>({});
  const [sortKey, setSortKey] = useState<SortKey>("urgency");
  const [sortOrder, setSortOrder] = useState<SortOrder>("asc");

  // Fetch incidents
  const fetchIncidents = useCallback(async () => {
    try {
      const data = await apiGet<{ incidents: IncidentSummary[] }>("/api/incidents");
      setIncidents(data.incidents);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load incidents");
    } finally {
      setLoading(false);
    }
  }, []);

  // Initial load, then a 15s poll while the tab is visible. The WebSocket below is subscribed but the API
  // never broadcasts on /ws/incidents yet, so polling is what keeps the list current.
  useEffect(() => {
    fetchIncidents();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") fetchIncidents();
    }, 15_000);
    return () => clearInterval(timer);
  }, [fetchIncidents]);

  // WebSocket real-time updates
  useIncidentWebSocket(
    useCallback((update) => {
      console.log("Incident update received:", update);
      
      if (update.type === "incident_created" || update.type === "incident_updated") {
        // Refresh the full list (or update single incident if data provided)
        fetchIncidents();
      } else if (update.type === "incident_deleted" && update.incidentId) {
        setIncidents((prev) => prev.filter((i) => i.id !== update.incidentId));
      }
    }, [fetchIncidents])
  );

  // Filter and sort
  const filteredAndSorted = useMemo(() => {
    let result = [...incidents];

    // Apply filters
    if (filters.status && filters.status.length > 0) {
      result = result.filter((i) => filters.status!.includes(i.status));
    }
    if (filters.severity && filters.severity.length > 0) {
      result = result.filter((i) => filters.severity!.includes(i.severity));
    }
    if (filters.status && filters.status.length > 0) {
      result = result.filter((i) => filters.status!.includes(i.status));
    }
    if (filters.category && filters.category.length > 0) {
      result = result.filter((i) => filters.category!.includes(i.equipment_type));
    }

    // Sort
    result.sort((a, b) => {
      let comparison = 0;

      switch (sortKey) {
        case "urgency":
          comparison = a.days_until_need - b.days_until_need;
          break;
        case "severity": {
          const severityOrder = { CRITICAL: 3, WARNING: 2, FLOAT_ABSORBED: 1, NONE: 0 };
          comparison = severityOrder[a.severity] - severityOrder[b.severity];
          break;
        }
        case "updated":
          comparison =
            new Date(a.updated_at).getTime() - new Date(b.updated_at).getTime();
          break;
        case "created":
          comparison =
            new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
          break;
      }

      return sortOrder === "asc" ? comparison : -comparison;
    });

    return result;
  }, [incidents, filters, sortKey, sortOrder]);

  // Filter options come from the loaded data, so no value is offered that no incident has.
  const statusOptions = useMemo(
    () => [...new Set(incidents.map((i) => i.status))].sort() as IncidentStatus[],
    [incidents]
  );
  const categoryOptions = useMemo(
    () => [...new Set(incidents.map((i) => i.equipment_type))].sort(),
    [incidents]
  );

  // Containment counter (recovered vs at-risk)
  const containmentStats = useMemo(() => {
    const critical = incidents.filter((i) => i.severity === "CRITICAL");
    const recovered = critical.filter(
      (i) => i.status === "CLOSED" || i.status === "MITIGATED"
    );
    return { total: critical.length, recovered: recovered.length };
  }, [incidents]);

  if (loading && incidents.length === 0) {
    return (
      <div className="bezel">
        <div className="bezel-core grid place-items-center p-12">
          <div className="grid gap-2 text-center">
            <p className="text-[0.9375rem] text-ink animate-pulse">Loading incidents...</p>
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="bezel">
        <div className="bezel-core grid place-items-center p-12">
          <div className="grid gap-3 text-center max-w-md">
            <p className="text-[0.9375rem] text-fail">Failed to load incidents</p>
            <p className="t-body text-[0.875rem]">{error}</p>
            <p className="t-mono text-ink-3">GET /api/incidents</p>
          </div>
        </div>
      </div>
    );
  }

  if (incidents.length === 0) {
    return (
      <div className="bezel">
        <div className="bezel-core grid place-items-center p-12">
          <div className="grid gap-3 text-center max-w-md">
            <p className="text-[0.9375rem] text-ink">No incidents to show</p>
            <p className="t-body text-[0.875rem]">
              Incidents appear here once the operator detects a procurement delay or compliance
              issue.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="grid gap-6">
      {/* Containment counter */}
      {containmentStats.total > 0 && (
        <div
          className={cn(
            "glass rounded-[var(--radius-lg)] p-5",
            "animate-in fade-in-0 slide-in-from-top-1 duration-300"
          )}
        >
          <div className="flex items-baseline gap-3">
            <p className="t-numeral text-[2.2rem] text-ink">
              {containmentStats.recovered}
              <span className="text-ink-3"> / </span>
              {containmentStats.total}
            </p>
            <p className="text-[0.9375rem] text-ink-2">
              critical {containmentStats.total === 1 ? "package" : "packages"} recovered
            </p>
          </div>
        </div>
      )}

      {/* Filters */}
      <IncidentFiltersBar
        filters={filters}
        onFiltersChange={setFilters}
        statusOptions={statusOptions}
        categoryOptions={categoryOptions}
        sortKey={sortKey}
        sortOrder={sortOrder}
        onSortChange={(key, order) => {
          setSortKey(key);
          setSortOrder(order);
        }}
        totalCount={incidents.length}
        filteredCount={filteredAndSorted.length}
      />

      {/* Grid */}
      {filteredAndSorted.length === 0 ? (
        <div className="bezel">
          <div className="bezel-core grid place-items-center p-12">
            <p className="t-body text-center">No incidents match the current filters</p>
          </div>
        </div>
      ) : (
        <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {filteredAndSorted.map((incident) => (
            <IncidentCard key={incident.id} incident={incident} />
          ))}
        </div>
      )}
    </div>
  );
}
