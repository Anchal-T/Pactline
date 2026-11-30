"use client";

import { useState, useEffect } from "react";
import { CheckCircle, XCircle, Question, MinusCircle } from "@phosphor-icons/react";
import { apiGet } from "@/lib/api";
import { cn } from "@/lib/utils";

type Verdict = "PASS" | "FAIL" | "UNKNOWN" | "NOT_APPLICABLE";

interface RequirementResult {
  verdict: Verdict;
  confidence: "HIGH" | "MEDIUM" | "LOW";
  value: string | null;
  source_ref: string | null;
  notes: string;
}

interface Requirement {
  requirement_id: string;
  category: string;
  description: string;
  mandatory: boolean;
  target: string;
  results: Record<string, RequirementResult>;
}

interface Candidate {
  candidate_id: string;
  manufacturer: string;
  model: string;
  status: string;
}

interface ComplianceData {
  package_id: string;
  package_name: string;
  requirement_set_id: string;
  requirement_set_version: number;
  candidates: Candidate[];
  requirements: Requirement[];
  summary: {
    total_requirements: number;
    mandatory_requirements: number;
    optional_requirements: number;
    candidate_scores: Record<string, {
      pass: number;
      fail: number;
      unknown: number;
      not_applicable: number;
      total_mandatory_pass: number;
    }>;
  };
}

const VERDICT_CONFIG: Record<Verdict, { icon: typeof CheckCircle; color: string; bg: string; label: string }> = {
  PASS: { icon: CheckCircle, color: "text-pass", bg: "bg-pass/10", label: "Pass" },
  FAIL: { icon: XCircle, color: "text-fail", bg: "bg-fail/10", label: "Fail" },
  UNKNOWN: { icon: Question, color: "text-unknown", bg: "bg-unknown/10", label: "Unknown" },
  NOT_APPLICABLE: { icon: MinusCircle, color: "text-ink-3", bg: "bg-surface-2/50", label: "N/A" },
};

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
    ? data.requirements.find((r) => r.requirement_id === selectedCell.reqId)?.results[selectedCell.candId]
    : null;

  return (
    <div className="grid gap-6">
      {/* Header */}
      <div className="glass rounded-[var(--radius-lg)] p-5">
        <h2 className="font-display text-[1.5rem] font-medium text-ink mb-2">{data.package_name}</h2>
        <p className="t-mono text-[0.8125rem] text-ink-3">
          {data.requirement_set_id} v{data.requirement_set_version} · {data.summary.total_requirements} requirements ({data.summary.mandatory_requirements} mandatory)
        </p>
      </div>

      {/* Candidate Scores */}
      <div className="grid gap-4 sm:grid-cols-3">
        {data.candidates.map((candidate) => {
          const score = data.summary.candidate_scores[candidate.candidate_id];
          const isRecommended = candidate.status === "RECOMMENDED";
          const isRejected = candidate.status === "REJECTED";

          return (
            <div
              key={candidate.candidate_id}
              className={cn(
                "glass rounded-[var(--radius-lg)] p-5",
                isRecommended && "ring-2 ring-inset ring-pass/30",
                isRejected && "opacity-60"
              )}
            >
              <div className="flex items-start justify-between gap-2 mb-3">
                <div className="flex-1 min-w-0">
                  <h3 className="font-medium text-ink mb-1">{candidate.manufacturer}</h3>
                  <p className="t-mono text-[0.8125rem] text-ink-3 truncate">{candidate.model}</p>
                </div>
                {isRecommended && (
                  <span className="rounded-full px-2 py-0.5 text-[0.75rem] font-medium bg-pass/10 text-pass">
                    Recommended
                  </span>
                )}
                {isRejected && (
                  <span className="rounded-full px-2 py-0.5 text-[0.75rem] font-medium bg-fail/10 text-fail">
                    Rejected
                  </span>
                )}
              </div>

              <div className="grid grid-cols-4 gap-2 text-center">
                <div>
                  <p className="t-numeral text-[1.5rem] text-pass">{score?.pass || 0}</p>
                  <p className="text-[0.75rem] text-ink-3">Pass</p>
                </div>
                <div>
                  <p className="t-numeral text-[1.5rem] text-fail">{score?.fail || 0}</p>
                  <p className="text-[0.75rem] text-ink-3">Fail</p>
                </div>
                <div>
                  <p className="t-numeral text-[1.5rem] text-unknown">{score?.unknown || 0}</p>
                  <p className="text-[0.75rem] text-ink-3">Unknown</p>
                </div>
                <div>
                  <p className="t-numeral text-[1.5rem] text-ink-3">{score?.not_applicable || 0}</p>
                  <p className="text-[0.75rem] text-ink-3">N/A</p>
                </div>
              </div>

              <div className="mt-3 pt-3 border-t border-line">
                <p className="text-[0.8125rem] text-ink-3">
                  Mandatory: <span className="font-medium text-ink">{score?.total_mandatory_pass || 0} / {data.summary.mandatory_requirements}</span>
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
              {data.candidates.map((candidate) => (
                <th key={candidate.candidate_id} className="text-center p-3 font-medium text-ink text-[0.9375rem] min-w-[120px]">
                  {candidate.manufacturer}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.requirements.map((req, i) => (
              <tr key={req.requirement_id} className={cn(i > 0 && "border-t border-line")}>
                <td className="p-3 align-top">
                  <div className="max-w-xs">
                    <div className="flex items-center gap-2 mb-1">
                      <p className="font-medium text-ink text-[0.875rem]">{req.description}</p>
                      {req.mandatory && (
                        <span className="rounded-full px-1.5 py-0.5 text-[0.6875rem] font-medium bg-brand/10 text-brand">
                          Required
                        </span>
                      )}
                    </div>
                    <p className="t-mono text-[0.75rem] text-ink-3">{req.target}</p>
                    <p className="text-[0.75rem] text-ink-3 mt-1">{req.category}</p>
                  </div>
                </td>
                {data.candidates.map((candidate) => {
                  const result = req.results[candidate.candidate_id];
                  if (!result) return <td key={candidate.candidate_id} className="p-3 text-center" />;

                  const config = VERDICT_CONFIG[result.verdict];
                  const Icon = config.icon;

                  return (
                    <td key={candidate.candidate_id} className="p-3 align-top">
                      <button
                        onClick={() => setSelectedCell({ reqId: req.requirement_id, candId: candidate.candidate_id })}
                        className={cn(
                          "w-full rounded-lg p-3 transition-all duration-200",
                          config.bg,
                          "hover:ring-2 hover:ring-inset hover:ring-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand",
                          selectedCell?.reqId === req.requirement_id && selectedCell?.candId === candidate.candidate_id && "ring-2 ring-inset ring-brand"
                        )}
                      >
                        <div className="flex flex-col items-center gap-2">
                          <Icon size={20} weight="fill" className={config.color} />
                          <span className={cn("text-[0.75rem] font-medium", config.color)}>
                            {config.label}
                          </span>
                          {result.confidence && (
                            <span className="text-[0.6875rem] text-ink-3">
                              {result.confidence.toLowerCase()}
                            </span>
                          )}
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
      {selectedCell && selectedResult && (
        <div className="glass rounded-[var(--radius-lg)] p-6 animate-in fade-in-0 slide-in-from-bottom-2 duration-200">
          <div className="flex items-start justify-between gap-4 mb-4">
            <h3 className="text-[1.1rem] font-medium text-ink">Evidence Detail</h3>
            <button
              onClick={() => setSelectedCell(null)}
              className="text-ink-3 hover:text-ink transition-colors"
            >
              ×
            </button>
          </div>

          <div className="grid gap-4">
            <div>
              <p className="text-[0.8125rem] text-ink-3 mb-1">Value</p>
              <p className="text-[1.1rem] font-medium text-ink">{selectedResult.value || "N/A"}</p>
            </div>

            {selectedResult.source_ref && (
              <div>
                <p className="text-[0.8125rem] text-ink-3 mb-1">Source</p>
                <p className="t-mono text-[0.875rem] text-brand">{selectedResult.source_ref}</p>
              </div>
            )}

            <div>
              <p className="text-[0.8125rem] text-ink-3 mb-1">Notes</p>
              <p className="text-[0.9375rem] text-ink">{selectedResult.notes}</p>
            </div>

            <div>
              <p className="text-[0.8125rem] text-ink-3 mb-1">Confidence</p>
              <span className={cn(
                "inline-block rounded-full px-2.5 py-1 text-[0.8125rem] font-medium",
                selectedResult.confidence === "HIGH" ? "bg-pass/10 text-pass" :
                selectedResult.confidence === "MEDIUM" ? "bg-unknown/10 text-unknown" :
                "bg-fail/10 text-fail"
              )}>
                {selectedResult.confidence}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
