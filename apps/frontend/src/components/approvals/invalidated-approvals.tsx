"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowRight, ClockCountdown, GitDiff, SealCheck } from "@phosphor-icons/react";
import { apiGet } from "@/lib/api";
import { cn } from "@/lib/utils";

type Kind = "REVISED" | "EXPIRED" | "REQUEST_STALE" | "REQUEST_EXPIRED";

interface PinChange {
  pin: string;
  label: string;
  approved: string | null;
  current: string | null;
}

interface InvalidatedApproval {
  approval_id: string;
  incident_id: string | null;
  kind: Kind;
  scope: string;
  subject_id: string;
  required_role: string | null;
  requested_at: string;
  granted_by: string | null;
  granted_role: string | null;
  granted_at: string | null;
  expires_at: string | null;
  invalidated_at: string | null;
  explanation: string;
  recorded_reason: string | null;
  changed_pins: PinChange[];
  pinned_revisions: Array<{ pin: string; label: string; value: string }>;
  trigger: { record_id: string; recorded_at: string; reason: string | null } | null;
}

const KIND: Record<Kind, { label: string; at: string; tone: string }> = {
  REVISED: { label: "Revision changed", at: "Invalidated", tone: "bg-fail/10 text-fail ring-fail/30" },
  EXPIRED: { label: "Approval expired", at: "Expired", tone: "bg-unknown/10 text-unknown ring-unknown/30" },
  REQUEST_STALE: { label: "Request out of date", at: "Detected", tone: "bg-fail/10 text-fail ring-fail/30" },
  REQUEST_EXPIRED: { label: "Request expired", at: "Expired", tone: "bg-unknown/10 text-unknown ring-unknown/30" },
};

const humanize = (code: string) => {
  const words = code.replace(/_/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const FALLBACK_CAUSE: Record<Kind, string> = {
  REVISED: "The revision writer recorded no reason; the comparison above shows what moved",
  EXPIRED: "The approval window closed with no confirmed action",
  REQUEST_STALE: "A revision landed while the request was waiting for a decision",
  REQUEST_EXPIRED: "Nobody decided the request before it expired",
};

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** Approvals that can no longer authorize their action (invariant 4), with the revisions that moved under them. */
export function InvalidatedApprovals({ refreshKey }: { refreshKey: number }) {
  const [items, setItems] = useState<InvalidatedApproval[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    apiGet<{ approvals: InvalidatedApproval[] }>("/api/approvals/invalidated")
      .then((data) => {
        if (!live) return;
        setItems(data.approvals);
        setError(null);
      })
      .catch((err: unknown) => {
        if (live) setError(err instanceof Error ? err.message : "The API did not return invalidated approvals");
      });
    return () => {
      live = false;
    };
  }, [refreshKey]);

  return (
    <section aria-labelledby="invalidated-heading" className="grid gap-4">
      <div className="grid gap-1">
        <h2 id="invalidated-heading" className="flex items-baseline gap-3 font-display text-[1.6rem] leading-tight text-ink">
          No longer valid
          {items && items.length > 0 && <span className="t-mono text-[0.8125rem] text-ink-3">{items.length}</span>}
        </h2>
        <p className="t-body max-w-[42rem] text-[0.9375rem]">
          An approval covers one exact requirement set, configuration, offer and plan revision. When any of them changes, or the
          approval window closes, the gateway refuses to act on it and it is listed here. None of these can be approved again; the
          operator raises a new request against the current revisions.
        </p>
      </div>

      {error ? (
        <div className="bezel">
          <div className="bezel-core grid gap-2 p-6">
            <p className="text-fail">Could not load invalidated approvals</p>
            <p className="t-body text-[0.875rem]">{error}</p>
          </div>
        </div>
      ) : items === null ? (
        <div className="bezel">
          <div className="bezel-core p-6">
            <p className="text-ink-3">Loading invalidated approvals…</p>
          </div>
        </div>
      ) : items.length === 0 ? (
        <div className="bezel">
          <div className="bezel-core flex items-start gap-4 p-6">
            <SealCheck size={28} weight="light" className="shrink-0 text-pass" />
            <div className="grid gap-1">
              <p className="text-[0.9375rem] text-ink">Every approval still matches its revisions</p>
              <p className="t-body text-[0.875rem]">
                No granted approval has been invalidated by a requirement, configuration, offer or plan revision, and none has expired
                unused.
              </p>
            </div>
          </div>
        </div>
      ) : (
        <ul className="grid gap-4">
          {items.map((a) => (
            <InvalidatedCard key={a.approval_id} approval={a} />
          ))}
        </ul>
      )}
    </section>
  );
}

function InvalidatedCard({ approval: a }: { approval: InvalidatedApproval }) {
  const kind = KIND[a.kind];
  const changed = new Map(a.changed_pins.map((c) => [c.pin, c]));
  const rows = [
    ...a.pinned_revisions.map((p) => changed.get(p.pin) ?? { pin: p.pin, label: p.label, approved: p.value, current: p.value }),
    ...a.changed_pins.filter((c) => c.approved === null),
  ];
  const isGrant = a.kind === "REVISED" || a.kind === "EXPIRED";

  return (
    <li className="bezel">
      <article className="bezel-core grid gap-5 p-6" aria-label={`${humanize(a.scope)} for ${a.subject_id}, ${kind.label}`}>
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="grid min-w-0 gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className={cn("inline-flex items-center gap-1.5 rounded-[6px] px-2 py-0.5 text-[0.75rem] font-medium ring-1 ring-inset", kind.tone)}>
                {a.kind === "EXPIRED" || a.kind === "REQUEST_EXPIRED" ? <ClockCountdown size={16} weight="regular" /> : <GitDiff size={16} weight="regular" />}
                {kind.label}
              </span>
              <span className="t-mono text-ink-3">{a.approval_id}</span>
            </div>
            <h3 className="font-display text-[1.2rem] leading-tight font-medium text-ink">
              {humanize(a.scope)} <span className="t-mono text-[0.875rem] font-normal text-ink-3">for {a.subject_id}</span>
            </h3>
          </div>
          {a.incident_id && (
            <Link
              href={`/incidents/${a.incident_id}`}
              className="group inline-flex items-center gap-1.5 text-[0.8125rem] font-medium text-brand hover:text-brand-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
            >
              Incident <span className="t-mono text-[0.8125rem]">{a.incident_id}</span>
              <ArrowRight size={14} weight="bold" className="transition-transform group-hover:translate-x-0.5" />
            </Link>
          )}
        </header>

        <p className="text-[0.9375rem] leading-relaxed text-ink">{a.explanation}</p>

        {rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[28rem] text-left text-[0.8125rem]">
              <caption className="sr-only">Pinned revisions at approval compared with the current revisions</caption>
              <thead>
                <tr className="border-b border-line text-ink-3">
                  <th scope="col" className="py-2 pr-4 font-medium">Pinned revision</th>
                  <th scope="col" className="py-2 pr-4 font-medium">{isGrant ? "When approved" : "When requested"}</th>
                  <th scope="col" className="py-2 font-medium">Current</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const moved = changed.has(r.pin);
                  return (
                    <tr key={r.pin} className="border-b border-line/60 last:border-0">
                      <th scope="row" className={cn("py-2 pr-4 font-normal", moved ? "text-ink" : "text-ink-3")}>{r.label}</th>
                      <td className={cn("t-mono py-2 pr-4", moved ? "text-ink-2 line-through decoration-fail/60" : "text-ink-3")}>{r.approved ?? "none"}</td>
                      <td className={cn("t-mono py-2", moved ? "font-medium text-fail" : "text-ink-3")}>
                        {moved ? (r.current ?? "withdrawn") : "unchanged"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <dl className="grid gap-x-6 gap-y-3 border-t border-line pt-4 text-[0.8125rem] sm:grid-cols-3">
          <div className="grid gap-0.5">
            <dt className="text-ink-3">{isGrant ? "Approved by" : "Awaiting"}</dt>
            <dd className="text-ink">
              {isGrant ? (a.granted_by ?? "not recorded") : humanize(a.required_role ?? "ANY_APPROVER")}
              {isGrant && a.granted_role && <span className="text-ink-3"> · {humanize(a.granted_role)}</span>}
            </dd>
            <dd className="text-ink-3">{isGrant && a.granted_at ? when(a.granted_at) : `requested ${when(a.requested_at)}`}</dd>
          </div>
          <div className="grid gap-0.5">
            <dt className="text-ink-3">{kind.at}</dt>
            <dd className="text-ink">{a.invalidated_at ? when(a.invalidated_at) : "Not recorded; found by comparing with the current revisions"}</dd>
          </div>
          <div className="grid gap-0.5">
            <dt className="text-ink-3">Cause on record</dt>
            {a.trigger ? (
              <>
                <dd className="text-ink">{a.trigger.reason ?? "Operator committed a new plan"}</dd>
                <dd className="t-mono text-ink-3">{a.trigger.record_id}</dd>
              </>
            ) : (
              <dd className={a.recorded_reason ? "text-ink" : "text-ink-3"}>{a.recorded_reason ?? FALLBACK_CAUSE[a.kind]}</dd>
            )}
          </div>
        </dl>
      </article>
    </li>
  );
}
