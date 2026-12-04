"use client";

import { useEffect, useState } from "react";
import { Prohibit, SealCheck, Warning } from "@phosphor-icons/react";
import { ApiError, apiGet } from "@/lib/api";
import {
  formatCost, formatDate, KIND_LABEL, pct, points, RecoveryOptionsSchema, ROLE_LABEL, slackLabel,
  type RecoveryOption, type RecoveryOptions,
} from "@/lib/recovery";
import { cn } from "@/lib/utils";
import { RecoveryChart } from "./recovery-chart";

type State = { kind: "loading" } | { kind: "missing" } | { kind: "error"; message: string } | { kind: "ready"; data: RecoveryOptions };

/** Same cadence as the incident page's own poll: a new planner run, or a revision that makes this one stale, shows up within it. */
const REFRESH_MS = 10_000;

export function RecoveryComparison({ incidentId }: { incidentId: string }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const endpoint = `/api/recovery/${encodeURIComponent(incidentId)}/options`;

  useEffect(() => {
    let live = true;
    setState({ kind: "loading" });
    const load = () =>
      apiGet<RecoveryOptions>(endpoint, { schema: RecoveryOptionsSchema })
        .then((data) => live && setState({ kind: "ready", data }))
        .catch((e: unknown) => {
          if (!live) return;
          if (e instanceof ApiError && e.status === 404) setState({ kind: "missing" });
          // A failed refresh keeps the comparison already on screen rather than blanking it.
          else setState((prev) => (prev.kind === "ready" ? prev : { kind: "error", message: e instanceof Error ? e.message : String(e) }));
        });
    void load();
    const timer = setInterval(load, REFRESH_MS);
    return () => { live = false; clearInterval(timer); };
  }, [endpoint]);

  return (
    <section className="grid gap-4" aria-labelledby="recovery-heading">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="recovery-heading" className="text-[1.1rem] font-medium text-ink">Recovery options</h2>
        <p className="t-mono text-ink-3">GET {endpoint}</p>
      </div>
      {state.kind === "loading" && <Notice>Loading the recovery planner&apos;s comparison…</Notice>}
      {state.kind === "missing" && (
        <Notice>
          No recovery comparison has been recorded for this incident. The operator records one when the recovery planner (S6) runs with
          cited options; until then there is nothing to compare.
        </Notice>
      )}
      {state.kind === "error" && <Notice tone="fail">Could not load recovery options: {state.message}</Notice>}
      {state.kind === "ready" && <Comparison data={state.data} />}
    </section>
  );
}

function Notice({ children, tone }: { children: React.ReactNode; tone?: "fail" }) {
  return (
    <div className="bezel">
      <div className={cn("bezel-core p-6 text-[0.9375rem]", tone === "fail" ? "text-fail" : "text-ink-2")}>{children}</div>
    </div>
  );
}

function Comparison({ data }: { data: RecoveryOptions }) {
  const { plan } = data;
  const recommended = plan.options.find((o) => o.option_id === plan.recommended) ?? null;
  const ordered = recommended ? [recommended, ...plan.options.filter((o) => o !== recommended)] : plan.options;
  const blocked = plan.options.filter((o) => o.blockers.length > 0).length;
  const versions = Object.entries(data.input_versions);

  return (
    <div className="grid gap-6">
      <div className="grid gap-2 text-[0.8125rem] text-ink-3">
        <p>
          {plan.options.length + plan.eliminated.length} options assessed: {plan.eliminated.length} eliminated by hard constraints, {blocked} blocked
          on missing evidence or approval, {plan.frontier.length} on the cost / P(on-time) frontier. Planner run as of {formatDateTime(data.generated_at)}.
        </p>
        {versions.length > 0 && (
          <p className="t-mono">{versions.map(([k, v]) => `${k} ${v}`).join("  ·  ")}</p>
        )}
        {data.source === "SANDBOX_FIXTURE" && (
          <p className="w-fit rounded-full bg-gold-soft px-2.5 py-0.5 text-[0.75rem] text-ink-2 ring-1 ring-inset ring-gold-line">
            Sandbox inputs: offers, costs and workday estimates are synthetic. Dates, probabilities and eliminations come from the real planner.
          </p>
        )}
        {data.task?.status === "STALE" && (
          <p className="flex items-start gap-2 rounded-[var(--radius-sm)] bg-fail/10 px-3 py-2 text-fail ring-1 ring-inset ring-fail/30">
            <Warning size={16} weight="bold" className="mt-0.5 shrink-0" />
            <span>
              The incident changed after this run. Kept for audit only; the planner must re-run before anyone acts on it.
              {data.task.stale_reason && <span className="mt-0.5 block t-mono text-[0.75rem]">{data.task.stale_reason}</span>}
            </span>
          </p>
        )}
      </div>

      <Recommendation data={data} option={recommended} />

      <div className="glass rounded-[var(--radius-lg)] p-5 sm:p-6">
        <h3 className="mb-4 text-[1rem] font-medium text-ink">Options against the current path</h3>
        <RecoveryChart data={data} />
      </div>

      {ordered.length > 0 && (
        <div className="grid gap-4 md:grid-cols-2 2xl:grid-cols-4">
          {ordered.map((o) => <OptionCard key={o.option_id} option={o} data={data} />)}
        </div>
      )}

      {plan.eliminated.length > 0 && (
        <div className="grid gap-3">
          <h3 className="text-[1rem] font-medium text-ink">Eliminated before ranking</h3>
          <ul className="grid gap-2">
            {plan.eliminated.map((e) => (
              <li key={e.option_id} className="flex items-start gap-3 rounded-[var(--radius-md)] bg-surface-2/50 p-4 ring-1 ring-inset ring-line">
                <Prohibit size={18} weight="bold" className="mt-0.5 shrink-0 text-fail" />
                <div className="min-w-0">
                  <p className="text-[0.9375rem] text-ink">
                    {e.kind ? KIND_LABEL[e.kind] : "Option"} <span className="t-mono text-ink-3">{e.option_id}</span>
                  </p>
                  {e.reasons.map((r) => <p key={r} className="mt-1 text-[0.875rem] text-ink-2">{r}</p>)}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      <details className="text-[0.8125rem] text-ink-3">
        <summary className="cursor-pointer select-none text-ink-2">Planner assumptions and {data.evidence.length} cited sources</summary>
        <ul className="mt-2 grid list-disc gap-1 pl-5">
          {data.assumptions.map((a) => <li key={a}>{a}</li>)}
        </ul>
        <ul className="mt-3 grid gap-1">
          {data.evidence.map((e) => (
            <li key={e.ref_id}>{e.title} <span className="t-mono">({e.trust_tier})</span></li>
          ))}
        </ul>
      </details>
    </div>
  );
}

function Recommendation({ data, option }: { data: RecoveryOptions; option: RecoveryOption | null }) {
  const { plan } = data;
  if (!option) {
    return (
      <div className="bezel">
        <div className="bezel-core grid gap-2 p-6">
          <p className="text-[1rem] font-medium text-ink">No option can be recommended yet</p>
          <p className="text-[0.9375rem] text-ink-2">{plan.explanation.text}</p>
          {data.handoff_question && <p className="text-[0.875rem] text-ink-3">Open question for procurement: {data.handoff_question}</p>}
        </div>
      </div>
    );
  }
  const reasons: string[] = ["Cleared the hard constraints: mandatory compliance, offer validity and expiry, exact remaining quantity and any budget ceiling."];
  if (option.usable_date_p50 && plan.required_usable_date) {
    reasons.push(`Median usable date ${formatDate(option.usable_date_p50)}, ${slackLabel(option.usable_date_p50, plan.required_usable_date).text} (${formatDate(plan.required_usable_date)}).`);
  }
  if (option.p_on_time !== null && plan.baseline) {
    reasons.push(`P(on-time) ${pct(option.p_on_time)} against ${pct(plan.baseline.p_on_time)} on the current path (${points(option.p_on_time - plan.baseline.p_on_time)}).`);
  }
  reasons.push("Highest P(on-time) among the unblocked, costed options, and the cheapest at that probability.");
  if (option.required_approvals.length) reasons.push(`Needs sign-off from ${option.required_approvals.map((r) => ROLE_LABEL[r].toLowerCase()).join(" and ")} before anything is executed.`);

  return (
    <div className="bezel">
      <div className="bezel-core grid gap-4 p-6">
        <div className="flex flex-wrap items-center gap-3">
          <SealCheck size={22} weight="duotone" className="text-brand" />
          <p className="text-[1.15rem] font-medium text-ink">
            Recommended for review: {KIND_LABEL[option.kind]} <span className="t-mono text-ink-3">{option.option_id}</span>
          </p>
        </div>
        <ul className="grid gap-1.5 pl-1">
          {reasons.map((r) => (
            <li key={r} className="flex gap-2 text-[0.9375rem] text-ink-2"><span className="text-brand">·</span>{r}</li>
          ))}
        </ul>
        <p className="text-[0.8125rem] text-ink-3">
          Planner note ({plan.explanation.provenance === "model" ? "model-written, checked against the figures above" : "template, no model narrative"}): {plan.explanation.text}
        </p>
      </div>
    </div>
  );
}

function OptionCard({ option: o, data }: { option: RecoveryOption; data: RecoveryOptions }) {
  const { plan } = data;
  const isRecommended = o.option_id === plan.recommended;
  const slack = o.usable_date_p50 && plan.required_usable_date ? slackLabel(o.usable_date_p50, plan.required_usable_date) : null;
  const status = isRecommended ? { label: "Recommended", cls: "bg-brand/10 text-brand ring-brand/30" }
    : o.blockers.length ? { label: "Blocked", cls: "bg-unknown/10 text-unknown ring-unknown/30" }
    : plan.frontier.some((f) => f.option_id === o.option_id) ? { label: "On frontier", cls: "bg-surface-2 text-ink-2 ring-line-strong" }
    : { label: "Dominated", cls: "bg-surface-2 text-ink-3 ring-line" };

  return (
    <article className={cn("glass grid content-start gap-4 rounded-[var(--radius-lg)] p-5", isRecommended && "ring-2 ring-inset ring-brand/40")}>
      <header className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h4 className="text-[1rem] font-medium text-ink">{KIND_LABEL[o.kind]}</h4>
          <p className="t-mono text-ink-3">{o.option_id}</p>
        </div>
        <span className={cn("shrink-0 rounded-full px-2.5 py-0.5 text-[0.75rem] font-medium ring-1 ring-inset", status.cls)}>{status.label}</span>
      </header>

      <div>
        <p className="t-label">Usable date (median)</p>
        {o.usable_date_p50 ? (
          <>
            <p className="t-numeral text-[1.6rem] text-ink">{formatDate(o.usable_date_p50)}</p>
            {slack && <p className={cn("text-[0.8125rem]", slack.late ? "text-fail" : "text-pass")}>{slack.text}</p>}
          </>
        ) : (
          <p className="text-[0.9375rem] text-ink-3">Not projected until the blockers below clear</p>
        )}
      </div>

      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-[0.875rem]">
        <div>
          <dt className="t-label">P(on-time)</dt>
          <dd className="text-ink">
            {o.p_on_time === null ? <span className="text-ink-3">Not modelled</span> : pct(o.p_on_time)}
            {o.delta_p_on_time !== null && <span className="ml-1.5 t-mono text-ink-3">{points(o.delta_p_on_time)}</span>}
          </dd>
        </div>
        <div>
          <dt className="t-label">Cost delta</dt>
          <dd className="text-ink">{o.cost_delta ? formatCost(o.cost_delta) : <span className="text-ink-3">No cited cost</span>}</dd>
        </div>
        <div>
          <dt className="t-label">Project finish (median)</dt>
          <dd className="text-ink">{o.project_finish_p50 ? formatDate(o.project_finish_p50) : <span className="text-ink-3">Not modelled</span>}</dd>
        </div>
        <div>
          <dt className="t-label">Schedule risk</dt>
          <dd className={o.risk_notes.length ? "text-unknown" : "text-ink-2"}>
            {o.p_on_time === null ? <span className="text-ink-3">Unassessed</span> : o.risk_notes.length ? o.risk_notes.join(" ") : "None flagged"}
          </dd>
        </div>
      </dl>

      <div>
        <p className="t-label mb-1">Supply</p>
        <ul className="grid gap-0.5 t-mono text-ink-2">
          {o.lots.length === 0 ? <li>Supply unchanged; schedule revision only</li> : o.lots.map((lot, i) => (
            <li key={i}>{lotLabel(lot)}</li>
          ))}
        </ul>
      </div>

      <div>
        <p className="t-label mb-1.5">Approvals required</p>
        <div className="flex flex-wrap gap-1.5">
          {o.required_approvals.map((r) => (
            <span key={r} className="rounded-full bg-surface-2/70 px-2 py-0.5 text-[0.75rem] text-ink-2 ring-1 ring-inset ring-line-strong">{ROLE_LABEL[r]}</span>
          ))}
        </div>
      </div>

      <div>
        <p className="t-label mb-1">Blockers</p>
        {o.blockers.length === 0 ? <p className="text-[0.875rem] text-ink-2">None open</p> : (
          <ul className="grid gap-1">
            {o.blockers.map((b) => (
              <li key={b} className="flex gap-2 text-[0.875rem] text-ink-2"><Warning size={14} weight="bold" className="mt-0.5 shrink-0 text-unknown" />{b}</li>
            ))}
          </ul>
        )}
      </div>

      <details className="text-[0.8125rem] text-ink-3">
        <summary className="cursor-pointer select-none text-ink-2">Steps and completion test</summary>
        <ol className="mt-2 grid list-decimal gap-1 pl-5">{o.steps.map((s) => <li key={s}>{s}</li>)}</ol>
        <p className="mt-2">{o.completion_test}</p>
      </details>
    </article>
  );
}

const rev = (id: string | undefined, revision: number | undefined) => (id ? (revision ? `${id} r${revision}` : id) : null);

function lotLabel(lot: RecoveryOption["lots"][number]): string {
  const parts = lot.offer_id
    ? [`offer ${rev(lot.offer_id, lot.offer_rev)}`, rev(lot.config_id, lot.config_rev)]
    : [lot.po_line_id ? `PO line ${rev(lot.po_line_id, lot.po_line_rev)}` : "original PO line", rev(lot.config_id, lot.config_rev)];
  return `${lot.quantity} × ${parts.filter(Boolean).join(" · ")}`;
}

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
}
