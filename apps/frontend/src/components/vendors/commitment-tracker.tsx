"use client";

import { useEffect, useState } from "react";
import { Clock, Warning } from "@phosphor-icons/react";
import { z } from "zod";
import { apiGet } from "@/lib/api";
import { formatDate } from "@/lib/recovery";
import { cn } from "@/lib/utils";

const RevisionSchema = z.object({
  commitment_kind: z.string(),
  promised_arrival_date: z.string(),
  observed_at: z.string(),
  source: z.string(),
  source_event_id: z.string().nullable(),
  source_version: z.number().nullable(),
  evidence_ref: z.string().nullable(),
  taint_status: z.string(),
});

const LineSchema = z.object({
  po_line_id: z.string(),
  po_id: z.string(),
  vendor: z.object({ id: z.string(), name: z.string() }),
  package_id: z.string(),
  quantity: z.number(),
  contractual_arrival_date: z.string().nullable(),
  current_forecast_arrival_date: z.string().nullable(),
  revisions: z.array(RevisionSchema),
  latest_promised_date: z.string().nullable(),
  slip_days: z.number().nullable(),
  actual_arrival_date: z.string().nullable(),
  last_heard_at: z.string().nullable(),
  silence_days: z.number().nullable(),
  stale: z.boolean(),
  slip_ratio: z.number().nullable(),
});

const ViewSchema = z.object({
  source: z.enum(["RECORDED", "SANDBOX_FIXTURE"]),
  replay_path: z.string().nullable(),
  generated_at: z.string(),
  stale_after_days: z.number(),
  lines: z.array(LineSchema),
});

type CommitmentLine = z.infer<typeof LineSchema>;
type CommitmentRevision = z.infer<typeof RevisionSchema>;
type CommitmentsView = z.infer<typeof ViewSchema>;

type State = { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; data: CommitmentsView };

const DAY_MS = 86_400_000;
const dayNumber = (isoDate: string) => Date.parse(`${isoDate}T00:00:00Z`) / DAY_MS;
const plural = (n: number, word: string) => `${n} ${word}${Math.abs(n) === 1 ? "" : "s"}`;

const KIND_LABEL: Record<string, string> = {
  CONTRACTUAL: "Contractual",
  ACKNOWLEDGMENT: "Acknowledgment",
  FORECAST: "Forecast",
  ESTIMATE: "Estimate",
};

const formatInstant = (iso: string) =>
  `${new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" })} UTC`;

/** Slip against the contractual date, in words: the sign is the point, so it is never shown as a bare number. */
function slipLabel(days: number | null): string {
  if (days === null) return "Slip not measurable";
  if (days === 0) return "On the contractual date";
  return days > 0 ? `${plural(days, "day")} late against contract` : `${plural(-days, "day")} early against contract`;
}

/** How one revision moved the promise relative to the one before it. */
function moveLabel(current: CommitmentRevision, previous: CommitmentRevision | undefined): string {
  if (!previous) return "First promise";
  const delta = dayNumber(current.promised_arrival_date) - dayNumber(previous.promised_arrival_date);
  if (delta === 0) return "Date unchanged";
  return delta > 0 ? `Moved ${plural(delta, "day")} later` : `Moved ${plural(-delta, "day")} earlier`;
}

export function CommitmentTracker() {
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    let live = true;
    apiGet<CommitmentsView>("/api/vendor-commitments", { schema: ViewSchema })
      .then((data) => live && setState({ kind: "ready", data }))
      .catch((e: unknown) => live && setState({ kind: "error", message: e instanceof Error ? e.message : String(e) }));
    return () => { live = false; };
  }, []);

  if (state.kind === "loading") return <Notice>Loading vendor commitments…</Notice>;
  if (state.kind === "error") return <Notice tone="fail">Could not load vendor commitments: {state.message}</Notice>;
  return <Tracker data={state.data} />;
}

function Notice({ children, tone }: { children: React.ReactNode; tone?: "fail" }) {
  return (
    <div className="rounded-[var(--radius-lg)] bg-surface p-6 ring-1 ring-inset ring-line">
      <p className={cn("text-[0.9375rem]", tone === "fail" ? "text-fail" : "text-ink-2")}>{children}</p>
    </div>
  );
}

function Tracker({ data }: { data: CommitmentsView }) {
  const stale = data.lines.filter((l) => l.stale).length;
  return (
    <div className="grid gap-6">
      <div className="grid gap-3 text-[0.8125rem] text-ink-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {data.source === "SANDBOX_FIXTURE" ? (
            <span className="rounded-[6px] px-2 py-1 text-[0.75rem] text-ink-2 ring-1 ring-inset ring-line-strong">
              Sandbox fixture data · replay path <span className="t-mono">{data.replay_path}</span>
            </span>
          ) : (
            <span className="rounded-[6px] px-2 py-1 text-[0.75rem] text-ink-2 ring-1 ring-inset ring-line-strong">Recorded vendor commitments</span>
          )}
          <p>
            {plural(data.lines.length, "PO line")} tracked
            {stale > 0 && <>, {stale} stale</>}. Stale means no vendor word for more than {data.stale_after_days} days. Measured at{" "}
            {formatInstant(data.generated_at)}.
          </p>
        </div>
        {data.source === "SANDBOX_FIXTURE" && (
          <p>
            Promises and receipts come from the {data.replay_path} replay of the sandbox fixtures, not supplier records. Dates are as the
            fixture events state them.
          </p>
        )}
      </div>

      {data.lines.length === 0 ? (
        <Notice>No PO lines are tracked yet. Vendor commitments appear here once a PO line has an acknowledgment or a revision.</Notice>
      ) : (
        <ul className="grid gap-5">
          {data.lines.map((line) => <LineCard key={line.po_line_id} line={line} />)}
        </ul>
      )}
    </div>
  );
}

function LineCard({ line }: { line: CommitmentLine }) {
  const untrusted = line.revisions.some((r) => r.taint_status === "untrusted");
  const steps = line.revisions.length - 1;
  const slipped = line.slip_ratio === null ? 0 : Math.round(line.slip_ratio * steps);

  return (
    <li className="grid gap-5 rounded-[var(--radius-lg)] bg-surface p-5 ring-1 ring-inset ring-line sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid min-w-0 gap-1">
          <h3 className="font-display text-[1.35rem] leading-tight font-medium text-ink">{line.vendor.name}</h3>
          <p className="t-mono text-ink-3">
            {line.po_line_id} · {line.po_id} · {line.quantity} {line.quantity === 1 ? "unit" : "units"}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {line.stale && (
            <span className="inline-flex items-center gap-1.5 rounded-[6px] bg-fail/10 px-2 py-1 text-[0.75rem] text-fail ring-1 ring-inset ring-fail/30">
              <Clock size={14} weight="regular" />
              Stale — no word for {plural(line.silence_days ?? 0, "day")}
            </span>
          )}
          {untrusted && (
            <span className="inline-flex items-center gap-1.5 rounded-[6px] bg-unknown/10 px-2 py-1 text-[0.75rem] text-unknown ring-1 ring-inset ring-unknown/30">
              <Warning size={14} weight="regular" />
              Untrusted source
            </span>
          )}
        </div>
      </div>

      <dl className="grid gap-3 sm:grid-cols-3">
        <DateCell label="Contractual" value={line.contractual_arrival_date} empty="Not recorded" note="Original promise" />
        <DateCell
          label="Latest promise"
          value={line.latest_promised_date}
          empty="No promise recorded"
          note={line.latest_promised_date ? slipLabel(line.slip_days) : "Waiting on the vendor"}
        />
        <DateCell label="Actual arrival" value={line.actual_arrival_date} empty="Not received" note={line.actual_arrival_date ? "Earliest receipt" : "Nothing received"} />
      </dl>

      <dl className="grid gap-x-6 gap-y-2 text-[0.8125rem] sm:grid-cols-2">
        <div className="flex flex-wrap gap-x-2">
          <dt className="text-ink-3">Slip ratio</dt>
          <dd className="text-ink">
            {line.slip_ratio === null ? "Needs two revisions to measure" : `Slipped on ${slipped} of ${steps} ${steps === 1 ? "revision" : "revisions"}`}
          </dd>
        </div>
        <div className="flex flex-wrap gap-x-2">
          <dt className="text-ink-3">Last heard</dt>
          <dd className="text-ink">
            {line.last_heard_at && line.silence_days !== null
              ? `${formatInstant(line.last_heard_at)} · ${plural(line.silence_days, "day")} ago`
              : "Never heard from the vendor"}
          </dd>
        </div>
      </dl>

      <div className="grid gap-2">
        <h4 className="t-label">Revision history</h4>
        {line.revisions.length === 0 ? (
          <p className="text-[0.875rem] text-ink-3">No vendor commitment recorded for this line</p>
        ) : (
          <ol className="grid gap-2 rounded-[var(--radius-md)] bg-surface-2/50 p-4">
            {line.revisions.map((revision, i) => (
              <li key={`${revision.observed_at}-${i}`} className="grid gap-1 sm:grid-cols-[7rem_1fr] sm:gap-4">
                <span className="t-mono text-ink">{formatDate(revision.promised_arrival_date)}</span>
                <div className="grid gap-0.5 text-[0.8125rem]">
                  <p className="text-ink">
                    {KIND_LABEL[revision.commitment_kind] ?? revision.commitment_kind}
                    <span className="text-ink-3"> · {moveLabel(revision, line.revisions[i - 1])}</span>
                    {revision.taint_status === "untrusted" && <span className="text-unknown"> · untrusted</span>}
                  </p>
                  <p className="text-ink-3">
                    Observed {formatInstant(revision.observed_at)} · <span className="t-mono">{revision.source}</span>
                    {revision.source_version !== null && <> · version {revision.source_version}</>}
                  </p>
                  {revision.evidence_ref && <EvidenceRef value={revision.evidence_ref} />}
                </div>
              </li>
            ))}
          </ol>
        )}
      </div>
    </li>
  );
}

/** The evidence a promise rests on: monospace, selectable in full, with a copy action. */
function EvidenceRef({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(value).then(() => setCopied(true), () => setCopied(false));
  };
  return (
    <div className="flex flex-wrap items-center gap-2 text-[0.75rem]">
      <span className="text-ink-3">Evidence</span>
      <code className="t-mono min-w-0 break-all select-all rounded-[4px] bg-surface px-1.5 py-0.5 text-ink ring-1 ring-inset ring-line">{value}</code>
      <button type="button" onClick={copy} className="rounded-[4px] px-1.5 py-0.5 text-ink-2 ring-1 ring-inset ring-line-strong hover:text-ink">
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

function DateCell({ label, value, empty, note }: { label: string; value: string | null; empty: string; note: string }) {
  return (
    <div className="grid gap-1 rounded-[var(--radius-md)] bg-surface-2/50 p-4 ring-1 ring-inset ring-line">
      <dt className="t-label">{label}</dt>
      <dd className={cn("font-display text-[1.15rem] leading-tight", value ? "text-ink" : "text-ink-3")}>{value ? formatDate(value) : empty}</dd>
      <p className="text-[0.8125rem] text-ink-3">{note}</p>
    </div>
  );
}
