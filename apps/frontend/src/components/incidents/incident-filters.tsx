"use client";

import { X } from "@phosphor-icons/react";
import type { IncidentFilters, IncidentStatus, SortKey, SortOrder } from "@/types/incident";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

const SORT_OPTIONS: Array<{ value: SortKey; label: string }> = [
  { value: "urgency", label: "Urgency" },
  { value: "severity", label: "Severity" },
  { value: "updated", label: "Updated" },
  { value: "created", label: "Created" },
];

const SEVERITY_OPTIONS = [
  { value: "CRITICAL", label: "Critical", color: "bg-fail/10 text-fail hover:bg-fail/20 ring-fail/30" },
  { value: "WARNING", label: "Warning", color: "bg-unknown/10 text-unknown hover:bg-unknown/20 ring-unknown/30" },
  { value: "FLOAT_ABSORBED", label: "Float absorbed", color: "bg-sage/10 text-sage hover:bg-sage/20 ring-sage/30" },
] as const;

interface IncidentFiltersProps {
  filters: IncidentFilters;
  onFiltersChange: (filters: IncidentFilters) => void;
  sortKey: SortKey;
  sortOrder: SortOrder;
  onSortChange: (key: SortKey, order: SortOrder) => void;
  totalCount: number;
  filteredCount: number;
  statusOptions: readonly IncidentStatus[];
  categoryOptions: readonly string[];
}

function toggleIn<T>(list: readonly T[] | undefined, value: T): T[] | undefined {
  const current = list ?? [];
  const updated = current.includes(value) ? current.filter((v) => v !== value) : [...current, value];
  return updated.length > 0 ? updated : undefined;
}

export function IncidentFiltersBar({
  filters,
  onFiltersChange,
  sortKey,
  sortOrder,
  onSortChange,
  totalCount,
  filteredCount,
  statusOptions,
  categoryOptions,
}: IncidentFiltersProps) {
  const hasActiveFilters =
    (filters.status && filters.status.length > 0) ||
    (filters.severity && filters.severity.length > 0) ||
    (filters.category && filters.category.length > 0);

  const clearFilters = () => {
    onFiltersChange({});
  };

  const toggleSeverity = (severity: typeof SEVERITY_OPTIONS[number]["value"]) => {
    onFiltersChange({ ...filters, severity: toggleIn(filters.severity, severity) });
  };

  const toggleStatus = (status: IncidentStatus) => {
    onFiltersChange({ ...filters, status: toggleIn(filters.status, status) });
  };

  const toggleCategory = (category: string) => {
    onFiltersChange({ ...filters, category: toggleIn(filters.category, category) });
  };

  return (
    <div className="panel rounded-[var(--radius-lg)] p-4">
      <div className="flex flex-wrap items-center gap-3">
        {/* Severity filter chips */}
        <div className="flex items-center gap-2">
          <span className="text-[0.8125rem] font-medium text-ink-3">Filter:</span>
          {SEVERITY_OPTIONS.map((opt) => {
            const isActive = filters.severity?.includes(opt.value) ?? false;
            return (
              <button
                key={opt.value}
                onClick={() => toggleSeverity(opt.value)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[0.8125rem] font-medium transition-colors duration-200",
                  "ring-1 ring-inset focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand",
                  isActive 
                    ? opt.color 
                    : "bg-surface-2/70 text-ink-3 hover:bg-surface-2 ring-line-strong hover:text-ink-2"
                )}
              >
                {opt.label}
                {isActive && <div className="size-1.5 rounded-full bg-current" />}
              </button>
            );
          })}
        </div>

        {/* Status and equipment category chips, one per value present in the loaded incidents */}
        {statusOptions.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[0.8125rem] font-medium text-ink-3">Status:</span>
            {statusOptions.map((status) => {
              const isActive = filters.status?.includes(status) ?? false;
              return (
                <button
                  key={status}
                  onClick={() => toggleStatus(status)}
                  aria-pressed={isActive}
                  className={cn(
                    "rounded-full px-3 py-1.5 text-[0.8125rem] font-medium transition-colors duration-200 ring-1 ring-inset",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand",
                    isActive ? "bg-brand/10 text-brand ring-brand/30" : "bg-surface-2/70 text-ink-3 ring-line-strong hover:text-ink-2"
                  )}
                >
                  {status.replace(/_/g, " ").toLowerCase()}
                </button>
              );
            })}
          </div>
        )}
        {categoryOptions.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[0.8125rem] font-medium text-ink-3">Category:</span>
            {categoryOptions.map((category) => {
              const isActive = filters.category?.includes(category) ?? false;
              return (
                <button
                  key={category}
                  onClick={() => toggleCategory(category)}
                  aria-pressed={isActive}
                  className={cn(
                    "rounded-full px-3 py-1.5 text-[0.8125rem] font-medium transition-colors duration-200 ring-1 ring-inset",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand",
                    isActive ? "bg-brand/10 text-brand ring-brand/30" : "bg-surface-2/70 text-ink-3 ring-line-strong hover:text-ink-2"
                  )}
                >
                  {category.replace(/_/g, " ").toLowerCase()}
                </button>
              );
            })}
          </div>
        )}

        {/* Clear button */}
        {hasActiveFilters && (
          <button
            onClick={clearFilters}
            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-[0.8125rem] text-ink-3 transition-colors duration-200 hover:text-ink hover:bg-surface-2/50"
          >
            <X size={14} weight="bold" />
            Clear
          </button>
        )}

        {/* Spacer */}
        <div className="flex-1 min-w-[2rem]" />

        {/* Count */}
        <span className="text-[0.875rem] text-ink-3 tabular-nums">
          {filteredCount === totalCount
            ? `${totalCount} incident${totalCount === 1 ? "" : "s"}`
            : `${filteredCount} of ${totalCount}`}
        </span>

        {/* Sort dropdown */}
        <Select
          value={`${sortKey}-${sortOrder}`}
          onValueChange={(value) => {
            const [key, order] = value.split("-") as [SortKey, SortOrder];
            onSortChange(key, order);
          }}
        >
          <SelectTrigger className="w-[200px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SORT_OPTIONS.map((opt) => (
              <div key={opt.value}>
                <SelectItem value={`${opt.value}-asc`}>
                  {opt.label} (low → high)
                </SelectItem>
                <SelectItem value={`${opt.value}-desc`}>
                  {opt.label} (high → low)
                </SelectItem>
              </div>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}
