"use client";

import { useState, useEffect, type FormEvent } from "react";
import Link from "next/link";
import { ArrowRight, Clock, CheckCircle, XCircle, Info } from "@phosphor-icons/react";
import { ApiError, apiGet, apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
  /** Null when no agent recommended anything for this request; the card then shows none. */
  recommendation: {
    verdict: string;
    confidence: string;
    reason: string;
  } | null;
  expires_at: string;
  /** Set while the reviewer waits for an answer to their question; the request stays decidable. */
  info_request?: { question: string | null; asked_by: string | null; asked_at: string | null } | null;
}

const AWAITING_DECISION = new Set(["PENDING", "REQUEST_INFO"]);

const PIN_LABEL: Record<string, string> = {
  requirement_set: "Requirement set",
  config: "Configuration",
  offer: "Supplier offer",
  plan: "Recovery plan",
  schedule: "Schedule",
};

/** `ENGINEER_OF_RECORD` / `cost_delta` → `Engineer of record` / `Cost delta`. */
function humanize(key: string): string {
  const words = key.replace(/_/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A pinned revision as a revision stamp: what it is, then the exact revision in mono. */
export function RevisionStamp({ label, value }: { label: string; value: string }) {
  return (
    <span className="inline-flex items-baseline gap-2 rounded-[6px] px-2 py-1 ring-1 ring-inset ring-line-strong">
      <span className="text-[0.75rem] text-ink-3">{label}</span>
      <span className="t-mono text-ink">{value}</span>
    </span>
  );
}

type Decision = "APPROVE" | "REJECT" | "REQUEST_INFO";

const DECIDED: Record<Decision, string> = {
  APPROVE: "Approved",
  REJECT: "Rejected",
  REQUEST_INFO: "More information requested for",
};

/** The two decisions that need a written answer, shown in the dialog instead of a native prompt. */
const TEXT_DECISIONS = {
  REJECT: {
    title: "Reject this request",
    blurb: "Record why the request is being rejected. The operator sees this reason.",
    fieldLabel: "Reason for rejection",
    placeholder: "e.g. The evidence does not cover the pinned plan revision",
    submit: "Reject request",
  },
  REQUEST_INFO: {
    title: "Request more information",
    blurb: "Tell the operator what is needed before this request can be decided. The request stays open.",
    fieldLabel: "Question for the operator",
    placeholder: "What does the operator need to provide before you can decide?",
    submit: "Send request",
  },
} as const;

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
  const [pending, setPending] = useState<{ approval: Approval; decision: "REJECT" | "REQUEST_INFO" } | null>(null);
  const [draft, setDraft] = useState("");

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

  const openTextDecision = (approval: Approval, decision: "REJECT" | "REQUEST_INFO") => {
    setDraft("");
    setPending({ approval, decision });
  };

  const submitTextDecision = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = draft.trim();
    if (!pending || !text) return;
    const { approval, decision } = pending;
    setPending(null);
    void handleDecision(approval, decision, text);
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
          <p className="text-ink-3">Loading approvals…</p>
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
          <div key={approval.approval_id} className="rounded-[var(--radius-lg)] bg-surface p-6 ring-1 ring-inset ring-line">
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
                <span className="text-[0.8125rem] text-ink-3">
                  Approver <span className="font-medium text-ink">{humanize(approval.approver_role)}</span>
                </span>
                {isUrgent && (
                  <div className="flex items-center gap-1.5 text-unknown">
                    <Clock size={16} weight="regular" />
                    <span className="t-mono">{hoursUntilExpiry}h left</span>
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

            <div className="mb-4 grid gap-2">
              <h4 className="t-label">Evidence summary</h4>
              {Object.keys(approval.evidence_summary).length === 0 ? (
                <p className="text-[0.875rem] text-ink-3">No evidence summary recorded for this request</p>
              ) : (
                <dl className="grid gap-2 rounded-[var(--radius-md)] bg-surface-2/50 p-4">
                  {Object.entries(approval.evidence_summary).map(([key, value]) =>
                    Array.isArray(value) ? (
                      <div key={key}>
                        <dt className="mb-1 text-[0.8125rem] text-ink-3">{humanize(key)}</dt>
                        <dd>
                          <ul className="grid gap-1">
                            {value.map((item, i) => (
                              <li key={i} className="text-[0.875rem] text-ink">{String(item)}</li>
                            ))}
                          </ul>
                        </dd>
                      </div>
                    ) : (
                      <div key={key} className="grid gap-0.5 sm:grid-cols-[minmax(8rem,12rem)_1fr] sm:items-baseline sm:gap-4">
                        <dt className="text-[0.8125rem] text-ink-3">{humanize(key)}</dt>
                        <dd className={cn("text-[0.875rem] text-ink", key.endsWith("_ref") && "t-mono break-all")}>{String(value)}</dd>
                      </div>
                    ),
                  )}
                </dl>
              )}
            </div>

            <div className="mb-4 grid gap-2">
              <h4 className="t-label">Pinned revisions</h4>
              <div className="flex flex-wrap gap-2">
                {Object.entries(approval.pinned_revisions).map(([key, value]) => (
                  <RevisionStamp key={key} label={PIN_LABEL[key] ?? humanize(key)} value={value} />
                ))}
              </div>
            </div>

            {approval.recommendation && (
              <div className="mb-4 grid gap-1 border-l-2 border-line-strong pl-4">
                <p className="text-[0.8125rem] text-ink-3">
                  Operator recommendation{" "}
                  <span
                    className={cn(
                      "font-medium",
                      approval.recommendation.verdict === "APPROVE" && "text-pass",
                      approval.recommendation.verdict === "REJECT" && "text-fail",
                      approval.recommendation.verdict === "CONSIDER" && "text-unknown",
                    )}
                  >
                    {humanize(approval.recommendation.verdict)}
                  </span>
                  <span className="text-ink-3"> · {approval.recommendation.confidence.toLowerCase()} confidence</span>
                </p>
                <p className="text-[0.875rem] text-ink">{approval.recommendation.reason}</p>
              </div>
            )}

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
                  onClick={() => openTextDecision(approval, "REJECT")}
                  disabled={deciding === approval.approval_id}
                >
                  <XCircle size={16} weight="fill" />
                  Reject
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => openTextDecision(approval, "REQUEST_INFO")}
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

      <Dialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null);
        }}
      >
        {pending && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{TEXT_DECISIONS[pending.decision].title}</DialogTitle>
              <DialogDescription>
                {pending.approval.title}. {TEXT_DECISIONS[pending.decision].blurb}
              </DialogDescription>
            </DialogHeader>
            <form onSubmit={submitTextDecision} className="grid gap-5">
              <div className="grid gap-2">
                <label htmlFor="decision-text" className="t-label">
                  {TEXT_DECISIONS[pending.decision].fieldLabel}
                </label>
                <textarea
                  id="decision-text"
                  autoFocus
                  rows={4}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  placeholder={TEXT_DECISIONS[pending.decision].placeholder}
                  className="w-full rounded-[var(--radius-md)] bg-surface px-4 py-3 text-[0.9375rem] text-ink ring-1 ring-input ring-inset outline-none transition-[box-shadow] duration-200 placeholder:text-ink-3/80 hover:ring-line-strong focus-visible:ring-2 focus-visible:ring-brand"
                />
              </div>
              <div className="flex items-center justify-end gap-3">
                <DialogClose asChild>
                  <Button type="button" variant="ghost">
                    Cancel
                  </Button>
                </DialogClose>
                <Button
                  type="submit"
                  variant={pending.decision === "REJECT" ? "secondary" : "primary"}
                  disabled={!draft.trim() || deciding !== null}
                >
                  {TEXT_DECISIONS[pending.decision].submit}
                </Button>
              </div>
            </form>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}
