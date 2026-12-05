"use client";

import { useState, useEffect } from "react";
import { CheckCircle, XCircle, Question, MinusCircle } from "@phosphor-icons/react";
import { apiGet } from "@/lib/api";
import { cn } from "@/lib/utils";

type Result = "PASS" | "FAIL" | "UNKNOWN" | "NOT_APPLICABLE";
type ColumnStatus = "COMPLIANT" | "INCOMPLETE" | "NON_COMPLIANT";

interface EvidenceRef {
  ref_id: string;
  title: string | null;
  /** Null when no source document is linked. */
  uri: string | null;
  page: number | null;
  bbox: [number, number, number, number] | null;
  section: string | null;
  trust_tier: string | null;
}

interface Cell {
  result: Result;
  observed: unknown;
  explanation: string;
  review_status: string | null;
  evidence: EvidenceRef[];
}

interface Column {
  product_config_id: string;
  manufacturer: string;
  model: string;
  family: string | null;
  status: ColumnStatus;
  counts: Record<Result, number>;
}

interface Row {
  requirement_id: string;
  code: string;
  kind: string;
  mandatory: boolean;
  target: string | null;
  evidence_needed: string | null;
  cells: Record<string, Cell>;
}

interface ComplianceData {
  package_id: string;
  source: "RECORDED" | "SANDBOX_FIXTURE";
  requirement_set: { id: string; revision: number; status: string | null };
  columns: Column[];
  rows: Row[];
}

const VERDICT_CONFIG: Record<Result, { icon: typeof CheckCircle; color: string; bg: string; label: string }> = {
  PASS: { icon: CheckCircle, color: "text-pass", bg: "bg-pass/10", label: "Pass" },
  FAIL: { icon: XCircle, color: "text-fail", bg: "bg-fail/10", label: "Fail" },
  UNKNOWN: { icon: Question, color: "text-unknown", bg: "bg-unknown/10", label: "Unknown" },
  NOT_APPLICABLE: { icon: MinusCircle, color: "text-ink-3", bg: "bg-surface-2/50", label: "N/A" },
};

const STATUS_CONFIG: Record<ColumnStatus, { label: string; color: string; ring: string }> = {
  COMPLIANT: { label: "Compliant", color: "text-pass", ring: "ring-pass/30" },
  INCOMPLETE: { label: "Incomplete", color: "text-unknown", ring: "ring-unknown/30" },
  NON_COMPLIANT: { label: "Non-compliant", color: "text-fail", ring: "ring-fail/30" },
};

const SOURCE_LABEL: Record<ComplianceData["source"], string> = {
  RECORDED: "Recorded findings",
  SANDBOX_FIXTURE: "Sandbox fixture",
};

function formatObserved(value: unknown): string {
  if (value === null || value === undefined) return "Not stated";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** Only http(s) links are rendered; anything else (javascript:, data:, relative paths) is shown as plain text. */
function safeHref(uri: string | null): string | null {
  return uri && /^https?:\/\//i.test(uri) ? uri : null;
}

function locationLabel(ref: EvidenceRef): string | null {
  const parts = [ref.page !== null ? `page ${ref.page}` : null, ref.section].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function ComplianceMatrix({ packageId }: { packageId: string }) {
  const [data, setData] = useState<ComplianceData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedCell, setSelectedCell] = useState<{ reqId: string; candId: string } | null>(null);

  useEffect(() => {
    const fetchCompliance = async () => {
      try {
        setLoading(true);
        const result = await apiGet<ComplianceData>(`/api/compliance/${packageId}`);
        setData(result);
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load compliance data");
      } finally {
        setLoading(false);
      }
    };

    fetchCompliance();
  }, [packageId]);

  if (loading) {
    return (
      <div className="bezel">
        <div className="bezel-core grid place-items-center p-12">
          <p className="text-ink-3">Loading compliance matrix...</p>
        </div>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="bezel">
        <div className="bezel-core grid place-items-center p-12">
          <div className="grid gap-3 text-center max-w-md">
            <p className="text-fail">Failed to load compliance data</p>
            <p className="t-body text-[0.875rem]">{error}</p>
          </div>
        </div>
      </div>
    );
  }

  const selectedResult = selectedCell
    ? data.rows.find((r) => r.requirement_id === selectedCell.reqId)?.cells[selectedCell.candId]
    : null;
  const selectedRow = selectedCell ? data.rows.find((r) => r.requirement_id === selectedCell.reqId) : null;
  const selectedColumn = selectedCell ? data.columns.find((c) => c.product_config_id === selectedCell.candId) : null;
  const mandatoryCount = data.rows.filter((r) => r.mandatory).length;

  return (
    <div className="grid gap-6">
      {/* Header */}
      <div className="glass rounded-[var(--radius-lg)] p-5">
        <div className="flex flex-wrap items-start justify-between gap-3 mb-2">
          <h2 className="font-display text-[1.5rem] font-medium text-ink">{data.package_id}</h2>
          <span className="rounded-[6px] px-2 py-0.5 text-[0.75rem] font-medium bg-surface-2 text-ink-2">
            {SOURCE_LABEL[data.source]}
          </span>
        </div>
        <p className="t-mono text-[0.8125rem] text-ink-3">
          {data.requirement_set.id} r{data.requirement_set.revision} · {data.rows.length} requirements ({mandatoryCount} mandatory)
        </p>
        {data.source === "SANDBOX_FIXTURE" && (
          <p className="text-[0.8125rem] text-ink-3 mt-2">
            Sandbox inputs: public pump curves and the published schedule. Verdicts come from the pump evaluator. Pump type
            and motor data are not in the fixture, so those cells stay unknown.
          </p>
        )}
      </div>

      {/* Candidate Scores */}
      <div className="grid gap-4 sm:grid-cols-2">
        {data.columns.map((column) => {
          const status = STATUS_CONFIG[column.status];
          return (
            <div
              key={column.product_config_id}
              className={cn("glass rounded-[var(--radius-lg)] p-5", column.status === "COMPLIANT" && `ring-2 ring-inset ${status.ring}`)}
            >
              <div className="mb-3 min-w-0">
                <h3 className="font-medium text-ink mb-1">{column.manufacturer}</h3>
                <p className="t-mono text-[0.8125rem] text-ink-3 truncate">
                  {column.model}
                  {column.family ? ` · ${column.family}` : ""}
                </p>
              </div>

              <div className="grid grid-cols-4 gap-2 text-center">
                <div>
                  <p className="t-numeral text-[1.5rem] text-pass">{column.counts.PASS}</p>
                  <p className="text-[0.75rem] text-ink-3">Pass</p>
                </div>
                <div>
                  <p className="t-numeral text-[1.5rem] text-fail">{column.counts.FAIL}</p>
                  <p className="text-[0.75rem] text-ink-3">Fail</p>
                </div>
                <div>
                  <p className="t-numeral text-[1.5rem] text-unknown">{column.counts.UNKNOWN}</p>
                  <p className="text-[0.75rem] text-ink-3">Unknown</p>
                </div>
                <div>
                  <p className="t-numeral text-[1.5rem] text-ink-3">{column.counts.NOT_APPLICABLE}</p>
                  <p className="text-[0.75rem] text-ink-3">N/A</p>
                </div>
              </div>

              <div className="mt-3 pt-3 border-t border-line">
                <p className="text-[0.8125rem] text-ink-3">
                  Mandatory status: <span className={cn("font-medium", status.color)}>{status.label}</span>
                </p>
              </div>
            </div>
          );
        })}
      </div>

      {/* Compliance Matrix */}
      <div className="glass rounded-[var(--radius-lg)] p-6 overflow-x-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr className="border-b border-line">
              <th className="text-left p-3 font-medium text-ink text-[0.9375rem]">Requirement</th>
              {data.columns.map((column) => (
                <th key={column.product_config_id} className="text-center p-3 font-medium text-ink text-[0.9375rem] min-w-[120px]">
                  {column.manufacturer}
                  <span className="block t-mono text-[0.75rem] font-normal text-ink-3">{column.model}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.rows.map((req, i) => (
              <tr key={req.requirement_id} className={cn(i > 0 && "border-t border-line")}>
                <td className="p-3 align-top">
                  <div className="max-w-xs">
                    <div className="flex items-center gap-2 mb-1">
                      <p className="font-medium text-ink text-[0.875rem]">{req.code}</p>
                      {req.mandatory ? (
                        <span className="rounded-[6px] px-1.5 py-0.5 text-[0.6875rem] font-medium bg-brand/10 text-brand">
                          Mandatory
                        </span>
                      ) : (
                        <span className="rounded-[6px] px-1.5 py-0.5 text-[0.6875rem] font-medium bg-surface-2 text-ink-3">
                          Optional
                        </span>
                      )}
                    </div>
                    {req.target && <p className="t-mono text-[0.75rem] text-ink-3">{req.target}</p>}
                    <p className="text-[0.75rem] text-ink-3 mt-1">{req.kind.toLowerCase().replace(/_/g, " ")}</p>
                  </div>
                </td>
                {data.columns.map((column) => {
                  const result = req.cells[column.product_config_id];
                  if (!result) return <td key={column.product_config_id} className="p-3 text-center" />;

                  const config = VERDICT_CONFIG[result.result];
                  const Icon = config.icon;
                  const isSelected = selectedCell?.reqId === req.requirement_id && selectedCell?.candId === column.product_config_id;

                  return (
                    <td key={column.product_config_id} className="p-3 align-top">
                      <button
                        onClick={() => setSelectedCell({ reqId: req.requirement_id, candId: column.product_config_id })}
                        className={cn(
                          "w-full rounded-lg p-3 transition-all duration-200",
                          config.bg,
                          "hover:ring-2 hover:ring-inset hover:ring-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand",
                          isSelected && "ring-2 ring-inset ring-brand"
                        )}
                      >
                        <div className="flex flex-col items-center gap-2">
                          <Icon size={20} weight="fill" className={config.color} />
                          <span className={cn("text-[0.75rem] font-medium", config.color)}>{config.label}</span>
                          <span className="text-[0.6875rem] text-ink-3">
                            {result.evidence.length > 0 ? `${result.evidence.length} source${result.evidence.length > 1 ? "s" : ""}` : "no source"}
                          </span>
                        </div>
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Evidence Detail Panel */}
      {selectedCell && selectedResult && selectedRow && selectedColumn && (
        <div className="glass rounded-[var(--radius-lg)] p-6 animate-in fade-in-0 slide-in-from-bottom-2 duration-200">
          <div className="flex items-start justify-between gap-4 mb-4">
            <div>
              <h3 className="text-[1.1rem] font-medium text-ink">Evidence detail</h3>
              <p className="t-mono text-[0.8125rem] text-ink-3">
                {selectedRow.code} · {selectedColumn.manufacturer} {selectedColumn.model}
              </p>
            </div>
            <button
              onClick={() => setSelectedCell(null)}
              className="text-ink-3 hover:text-ink transition-colors"
              aria-label="Close evidence detail"
            >
              ×
            </button>
          </div>

          <div className="grid gap-4">
            <div>
              <p className="text-[0.8125rem] text-ink-3 mb-1">Result</p>
              <p className="text-[0.9375rem] text-ink">{VERDICT_CONFIG[selectedResult.result].label}</p>
            </div>

            <div>
              <p className="text-[0.8125rem] text-ink-3 mb-1">Observed</p>
              <p className="text-[1.1rem] font-medium text-ink">{formatObserved(selectedResult.observed)}</p>
            </div>

            <div>
              <p className="text-[0.8125rem] text-ink-3 mb-1">Explanation</p>
              <p className="text-[0.9375rem] text-ink">{selectedResult.explanation}</p>
            </div>

            <div>
              <p className="text-[0.8125rem] text-ink-3 mb-1">Evidence</p>
              {selectedResult.evidence.length === 0 ? (
                <p className="text-[0.9375rem] text-ink-3">This result cites no evidence reference.</p>
              ) : (
                <ul className="grid gap-3">
                  {selectedResult.evidence.map((ref) => (
                    <li key={ref.ref_id} className="grid gap-1">
                      {safeHref(ref.uri) ? (
                        <a
                          href={safeHref(ref.uri)!}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="t-mono text-[0.875rem] text-brand underline-offset-2 hover:underline break-all"
                        >
                          {ref.title ?? ref.ref_id}
                        </a>
                      ) : (
                        <p className="t-mono text-[0.875rem] text-ink">{ref.title ?? ref.ref_id}</p>
                      )}
                      <p className="text-[0.75rem] text-ink-3">
                        {[locationLabel(ref), ref.trust_tier ? `trust: ${ref.trust_tier.replace(/_/g, " ")}` : null]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                      {!safeHref(ref.uri) && (
                        <p className="text-[0.75rem] text-unknown">No safe source link is available for this evidence reference.</p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <p className="text-[0.8125rem] text-ink-3 mb-1">Review</p>
              <p className="text-[0.9375rem] text-ink">{selectedResult.review_status ? selectedResult.review_status.toLowerCase() : "Not recorded"}</p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
