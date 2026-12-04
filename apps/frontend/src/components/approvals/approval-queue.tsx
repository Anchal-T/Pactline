"use client";

import { useState, useEffect } from "react";
import Link from "next/link";
import { ArrowRight, Clock, CheckCircle, XCircle, Info } from "@phosphor-icons/react";
import { ApiError, apiGet, apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface Approval {
  approval_id: string;
  incident_id: string;
  type: string;
  status: string;
  requested_at: string;
  requested_by: string;
  approver_role: string;
  title: string;
  description: string;
  pinned_revisions: Record<string, string>;
  evidence_summary: Record<string, any>;
  recommendation: {
    verdict: string;
    confidence: string;
    reason: string;
  };
  expires_at: string;
  /** Set while the reviewer waits for an answer to their question; the request stays decidable. */
  info_request?: { question: string | null; asked_by: string | null; asked_at: string | null } | null;
}

const AWAITING_DECISION = new Set(["PENDING", "REQUEST_INFO"]);

type Decision = "APPROVE" | "REJECT" | "REQUEST_INFO";

const DECIDED: Record<Decision, string> = {
  APPROVE: "Approved",
  REJECT: "Rejected",
  REQUEST_INFO: "More information requested for",
};

/** The API answers errors with JSON ({ error, details }); show its words, not the raw body. */
function apiMessage(err: unknown): string {
  if (!(err instanceof Error)) return "The decision was not recorded";
  if (err instanceof ApiError) {
    try {
      const body = JSON.parse(err.message) as { error?: string; details?: unknown };
      return [body.error, typeof body.details === "string" ? body.details : null].filter(Boolean).join(": ") || err.message;
    } catch {
      return err.message;
    }
  }
  return err.message;
}

export function ApprovalQueue({ onDecided }: { onDecided?: () => void }) {
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [deciding, setDeciding] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "ok" | "fail"; text: string } | null>(null);

  useEffect(() => {
    fetchApprovals();
  }, []);

  const fetchApprovals = async () => {
    try {
      setLoading(true);
      const data = await apiGet<{ approvals: Approval[] }>("/api/approvals?status=PENDING,REQUEST_INFO");
      setApprovals(data.approvals);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load approvals");
    } finally {
      setLoading(false);
    }
  };

  const handleDecision = async (approval: Approval, decision: Decision, reason?: string) => {
    try {
      setDeciding(approval.approval_id);
      setNotice(null);
      const result = await apiPost<{ decided_at: string; decided_by: string }>(`/api/approvals/${approval.approval_id}/decide`, {
        decision,
        reason,
      });
      const at = new Date(result.decided_at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
      setNotice({ tone: "ok", text: `${DECIDED[decision]} ${approval.title}. Recorded for ${result.decided_by} at ${at}.` });
    } catch (err) {
      setNotice({ tone: "fail", text: `${approval.title}: ${apiMessage(err)}` });
    } finally {
      setDeciding(null);
      // A refused decision can mean the request went stale; both lists re-read the server's state.
      await fetchApprovals();
      onDecided?.();
    }
  };

  const noticeBanner = notice && (
    <p
      role="status"
      className={cn(
        "rounded-[var(--radius-md)] px-4 py-3 text-[0.875rem] ring-1 ring-inset",
        notice.tone === "ok" ? "bg-pass/10 text-pass ring-pass/30" : "bg-fail/10 text-fail ring-fail/30",
      )}
    >
      {notice.text}
    </p>
  );

  if (loading) {
    return (
      <div className="bezel">
        <div className="bezel-core grid place-items-center p-12">
          <p className="text-ink-3">Loading approvals...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="bezel">
        <div className="bezel-core grid place-items-center p-12">
          <div className="grid gap-3 text-center max-w-md">
            <p className="text-fail">Failed to load approvals</p>
            <p className="t-body text-[0.875rem]">{error}</p>
          </div>
        </div>
      </div>
    );
  }

  if (approvals.length === 0) {
    return (
      <div className="grid gap-4">
      {noticeBanner}
      <div className="bezel">
        <div className="bezel-core grid place-items-center p-12">
          <div className="grid gap-3 text-center max-w-md">
            <CheckCircle size={48} weight="light" className="text-pass mx-auto" />
            <p className="text-[0.9375rem] text-ink">No pending approvals</p>
            <p className="t-body text-[0.875rem]">All approval requests have been processed.</p>
          </div>
        </div>
      </div>
      </div>
    );
  }

  return (
    <div className="grid gap-5">
      {noticeBanner}
      {approvals.map((approval) => {
        const hoursUntilExpiry = Math.round((new Date(approval.expires_at).getTime() - Date.now()) / (1000 * 60 * 60));
        const isUrgent = hoursUntilExpiry < 24;

        return (
          <div
            key={approval.approval_id}
            className={cn(
              "glass gold-edge rounded-[var(--radius-lg)] p-6",
              isUrgent && "ring-2 ring-inset ring-unknown/30"
            )}
          >
            {/* Header */}
            <div className="flex items-start justify-between gap-4 mb-4">
              <div className="flex-1 min-w-0">
                <h3 className="font-display text-[1.35rem] leading-tight font-medium text-ink mb-2">
                  {approval.title}
                </h3>
                <p className="text-[0.9375rem] text-ink-2 mb-2">{approval.description}</p>
                <div className="flex flex-wrap items-center gap-3 text-[0.8125rem]">
                  {approval.incident_id && (
                    <>
                      <Link
                        href={`/incidents/${approval.incident_id}`}
                        className="inline-flex items-center gap-1 font-medium text-brand hover:text-brand-hover"
                      >
                        <span className="t-mono text-[0.8125rem]">{approval.incident_id}</span>
                        <ArrowRight size={12} weight="bold" />
                      </Link>
                      <span className="text-ink-3">•</span>
                    </>
                  )}
                  <span className="text-ink-3">
                    Requested by <span className="text-ink font-medium">{approval.requested_by}</span>
                  </span>
                  <span className="text-ink-3">•</span>
                  <span className="text-ink-3">
                    {new Date(approval.requested_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
                  </span>
                </div>
              </div>

              <div className="flex flex-col items-end gap-2">
                <span className="rounded-full px-3 py-1 text-[0.8125rem] font-medium bg-brand/10 text-brand ring-1 ring-inset ring-brand/30">
                  {approval.approver_role}
                </span>
                {isUrgent && (
                  <div className="flex items-center gap-1.5 text-unknown">
                    <Clock size={14} weight="fill" />
                    <span className="text-[0.75rem] font-medium">{hoursUntilExpiry}h left</span>
                  </div>
                )}
              </div>
            </div>

            {approval.info_request && (
              <div className="rounded-[var(--radius-md)] bg-unknown/10 ring-1 ring-inset ring-unknown/30 p-4 mb-4">
                <div className="flex items-center gap-2 mb-1.5 text-unknown">
                  <Info size={16} weight="fill" />
                  <span className="text-[0.8125rem] font-medium">
                    Information requested
                    {approval.info_request.asked_by && <> by {approval.info_request.asked_by}</>}
                    {approval.info_request.asked_at && (
                      <> · {new Date(approval.info_request.asked_at).toLocaleDateString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</>
                    )}
                  </span>
                </div>
                <p className="text-[0.875rem] text-ink">{approval.info_request.question ?? "No question was recorded."}</p>
                <p className="text-[0.8125rem] text-ink-3 mt-1.5">Approve or reject once the operator has answered, or ask a follow-up.</p>
              </div>
            )}

            {/* Evidence Summary */}
            <div className="bezel-core p-4 mb-4">
              <h4 className="text-[0.9375rem] font-medium text-ink mb-3">Evidence Summary</h4>
              <div className="grid gap-2">
                {Object.entries(approval.evidence_summary).map(([key, value]) => {
                  if (Array.isArray(value)) {
                    return (
                      <div key={key}>
                        <p className="text-[0.8125rem] text-ink-3 mb-1 capitalize">{key.replace(/_/g, ' ')}</p>
                        <ul className="list-disc list-inside space-y-1">
                          {value.map((item, i) => (
                            <li key={i} className="text-[0.875rem] text-ink ml-2">{item}</li>
                          ))}
                        </ul>
                      </div>
                    );
                  }
                  return (
                    <div key={key} className="flex items-baseline gap-2">
                      <span className="text-[0.8125rem] text-ink-3 capitalize">{key.replace(/_/g, ' ')}:</span>
                      <span className="text-[0.875rem] text-ink font-medium">{String(value)}</span>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Pinned Revisions */}
            <div className="mb-4">
              <h4 className="text-[0.8125rem] font-medium text-ink-3 mb-2">Pinned Revisions</h4>
              <div className="flex flex-wrap gap-2">
                {Object.entries(approval.pinned_revisions).map(([key, value]) => (
                  <span key={key} className="t-mono text-[0.75rem] text-ink-2 bg-surface-2/70 px-2 py-1 rounded">
                    {key}: {value}
                  </span>
                ))}
              </div>
            </div>

            {/* Operator Recommendation */}
            <div className={cn(
              "bezel-core p-4 mb-4",
              approval.recommendation.verdict === "APPROVE" && "ring-2 ring-inset ring-pass/30",
              approval.recommendation.verdict === "REJECT" && "ring-2 ring-inset ring-fail/30"
            )}>
              <div className="flex items-start gap-3">
                <div className="flex-1">
                  <div className="flex items-center gap-2 mb-2">
                    <span className="text-[0.8125rem] font-medium text-ink-3">Operator Recommendation:</span>
                    <span className={cn(
                      "text-[0.875rem] font-medium",
                      approval.recommendation.verdict === "APPROVE" && "text-pass",
                      approval.recommendation.verdict === "REJECT" && "text-fail",
                      approval.recommendation.verdict === "CONSIDER" && "text-unknown"
                    )}>
                      {approval.recommendation.verdict}
                    </span>
                    <span className={cn(
                      "rounded-full px-2 py-0.5 text-[0.6875rem] font-medium",
                      approval.recommendation.confidence === "HIGH" ? "bg-pass/10 text-pass" :
                      approval.recommendation.confidence === "MEDIUM" ? "bg-unknown/10 text-unknown" :
                      "bg-fail/10 text-fail"
                    )}>
                      {approval.recommendation.confidence}
                    </span>
                  </div>
                  <p className="text-[0.875rem] text-ink">{approval.recommendation.reason}</p>
                </div>
              </div>
            </div>

            {/* Action Buttons */}
            {AWAITING_DECISION.has(approval.status) && (
              <div className="flex items-center gap-3">
                <Button
                  variant="primary"
                  onClick={() => handleDecision(approval, "APPROVE")}
                  disabled={deciding === approval.approval_id}
                >
                  <CheckCircle size={16} weight="fill" />
                  Approve
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => {
                    const reason = prompt("Enter rejection reason:");
                    if (reason) {
                      handleDecision(approval, "REJECT", reason);
                    }
                  }}
                  disabled={deciding === approval.approval_id}
                >
                  <XCircle size={16} weight="fill" />
                  Reject
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => {
                    const info = prompt("What does the operator need to provide before you can decide?");
                    if (info) {
                      handleDecision(approval, "REQUEST_INFO", info);
                    }
                  }}
                  disabled={deciding === approval.approval_id}
                >
                  <Info size={16} weight="regular" />
                  {approval.info_request ? "Ask Follow-up" : "Request Info"}
                </Button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
