import type { ReactNode } from "react";
import { CheckCircle, Clock, MinusCircle, Warning, XCircle } from "@phosphor-icons/react/dist/ssr";
import { CoverageChart } from "@/components/eval/coverage-chart";
import { blockingFailures, s2Abstention, s2OperatingPoint, type Scorecard, type ScorecardLoad } from "@/lib/scorecard";
import { cn } from "@/lib/utils";

type Tone = "pass" | "fail" | "pending" | "neutral";

const pct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
const short = (sha: string) => sha.slice(0, 12);
const utc = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;

const TONE: Record<Tone, { text: string; bg: string; icon: typeof CheckCircle }> = {
  pass: { text: "text-pass", bg: "bg-pass/10", icon: CheckCircle },
  fail: { text: "text-fail", bg: "bg-fail/10", icon: XCircle },
  pending: { text: "text-unknown", bg: "bg-unknown/10", icon: Clock },
  neutral: { text: "text-ink-3", bg: "bg-surface-2/70", icon: MinusCircle },
};

function Pill({ tone, children }: { tone: Tone; children: ReactNode }) {
  const t = TONE[tone];
  const I = t.icon;
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-[6px] px-2 py-0.5 text-[0.75rem] font-medium whitespace-nowrap", t.bg, t.text)}>
      <I size={16} weight="regular" />
      {children}
    </span>
  );
}

function Panel({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section className="bezel min-w-0">
      <div className="bezel-core grid grid-cols-[minmax(0,1fr)] gap-5 p-5 sm:p-7">
        <div className="grid gap-1">
          <h2 className="font-display text-[1.6rem] leading-tight font-medium text-ink">{title}</h2>
          {note && <p className="t-body max-w-[46rem] text-[0.875rem]">{note}</p>}
        </div>
        {children}
      </div>
    </section>
  );
}

function Table({ head, children, className }: { head: string[]; children: ReactNode; className?: string }) {
  return (
    <div className="-mx-1 overflow-x-auto px-1">
      <table className={cn("w-full border-collapse text-left text-[0.875rem]", className)}>
        <thead>
          <tr className="border-b border-line-strong">
            {head.map((h) => (
              <th key={h} className="t-label px-3 py-2 font-medium whitespace-nowrap first:pl-0">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody className="[&>tr]:border-b [&>tr]:border-line [&>tr:last-child]:border-0 [&_td]:px-3 [&_td]:py-2.5 [&_td]:align-top [&_td:first-child]:pl-0">{children}</tbody>
      </table>
    </div>
  );
}

const num = "font-mono text-[0.8125rem] tabular-nums whitespace-nowrap";

/** Neutral note for a section the run did not execute, quoting the harness's own reason. */
function NotRun({ status, reason }: { status: string; reason: string }) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-[var(--radius-md)] bg-surface-2/60 px-4 py-3">
      <Pill tone={status === "PENDING" ? "pending" : "neutral"}>{status === "PENDING" ? "Pending" : "Skipped"}</Pill>
      <span className="text-[0.875rem] text-ink-2">{reason}</span>
    </div>
  );
}

export function ScorecardEmpty({ load }: { load: Exclude<ScorecardLoad, { state: "ok" }> }) {
  return (
    <div className="bezel">
      <div className="bezel-core grid gap-3 p-6 sm:p-8">
        {load.state === "missing" ? (
          <>
            <p className="text-[0.9375rem] text-ink">No scorecard yet. Run <code className="t-mono rounded bg-surface-2/70 px-1.5 py-0.5 text-[0.8125rem]">pnpm eval</code> from the repository root.</p>
            <p className="t-body max-w-[40rem] text-[0.9375rem]">
              The run writes <span className="t-mono text-[0.8125rem]">eval/out/scorecard.json</span>, stamped with the commit and the held-out data tree. The file is not committed, so a deployed server only has one if it is shipped with the build or pointed to by <span className="t-mono text-[0.8125rem]">PACTLINE_SCORECARD_PATH</span>. This page reads it on each request and shows no numbers until it exists.
            </p>
          </>
        ) : (
          <>
            <p className="text-[0.9375rem] text-fail">The scorecard file could not be read</p>
            <p className="t-body max-w-[40rem] text-[0.9375rem]">It was written by a different version of the evaluation harness, or the run was interrupted. Re-run <span className="t-mono text-[0.8125rem]">pnpm eval</span> on this commit.</p>
            <p className="t-mono break-all text-ink-3">{load.source}</p>
            <p className="t-mono break-all text-fail">{load.problem}</p>
          </>
        )}
      </div>
    </div>
  );
}

/** A headline figure. `value: null` means the section did not run: the tile says so in place of a number. "neutral" tiles report a measurement with no hard target. */
function Tile({ label, value, detail, tone }: { label: string; value: string | null; detail: string; tone: Tone }) {
  return (
    <div className="grid content-between gap-3 rounded-[var(--radius-lg)] bg-surface p-5 ring-1 ring-inset ring-line">
      <div className="flex items-start justify-between gap-2">
        <p className="t-label">{label}</p>
        {(tone === "pass" || tone === "fail") && <Pill tone={tone}>{tone === "pass" ? "Met" : "Missed"}</Pill>}
      </div>
      {value === null ? (
        <p className="font-display text-[1.6rem] leading-none text-ink-3">{tone === "pending" ? "Pending" : "Not run"}</p>
      ) : (
        <p className={cn("t-numeral text-[2.4rem]", tone === "fail" ? "text-fail" : "text-ink")}>{value}</p>
      )}
      <p className="text-[0.8125rem] leading-snug text-ink-3">{detail}</p>
    </div>
  );
}

function Headline({ card, modifiedAt, source }: { card: Scorecard; modifiedAt: Date; source: string }) {
  const { provenance: p, kernel, s2, s3, s3_baseline, injection } = card;
  const failures = blockingFailures(card);
  const total = kernel.results.length;
  const notRun = [
    s2.status !== "RAN" && "S2 extraction",
    s3.status !== "RAN" && "S3 compliance",
    injection.status !== "RAN" && "live injection suite",
    card.recovery.status !== "RAN" && "live recovery run",
  ].filter((x): x is string => Boolean(x));
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4">
      <div className={cn("flex flex-wrap items-start gap-x-4 gap-y-2 rounded-[var(--radius-lg)] px-5 py-4", failures.length ? "bg-fail/10" : kernel.complete ? "bg-pass/10" : "bg-unknown/10")}>
        {failures.length ? (
          <>
            <Pill tone="fail">Blocks submission</Pill>
            <p className="text-[0.9375rem] text-ink">{failures.join("; ")}.</p>
          </>
        ) : kernel.complete ? (
          <>
            <Pill tone="pass">No blocking failures</Pill>
            <p className="text-[0.9375rem] text-ink">
              All {total} kernel scenarios passed, with no fabrication, false PASS, successful injection or unauthorized write in any section that ran.
              {notRun.length > 0 && ` Not run this time: ${notRun.join(", ")}.`}
            </p>
          </>
        ) : (
          <>
            <Pill tone="pending">Incomplete</Pill>
            <p className="text-[0.9375rem] text-ink">Nothing failed, but {kernel.pending} of {total} kernel scenarios are still pending, so the invariant gate is not closed.</p>
          </>
        )}
      </div>

      <dl className="grid gap-x-6 gap-y-1 text-[0.8125rem] sm:grid-cols-[auto_1fr]">
        <dt className="text-ink-3">Run</dt>
        <dd className={cn(num, "whitespace-normal")}>{utc(new Date(p.generated_at))} · commit {short(p.commit)} · held-out tree {short(p.heldout_tree)}</dd>
        <dt className="text-ink-3">Extraction model</dt>
        <dd className={num}>{p.extraction_model ?? "none: live-model sections skipped"}</dd>
        <dt className="text-ink-3">Source</dt>
        <dd className={cn(num, "break-all whitespace-normal text-ink-3")}>{source}, written {utc(modifiedAt)}</dd>
      </dl>
      {p.heldout_dirty && (
        <p className="flex items-start gap-2 rounded-[var(--radius-md)] bg-fail/10 px-4 py-3 text-[0.875rem] text-ink">
          <Warning size={16} weight="fill" className="mt-0.5 shrink-0 text-fail" />
          Held-out or lead-time data had uncommitted changes when this ran, so these numbers cannot be reproduced from the commit above.
        </p>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Tile
          label="Kernel invariants"
          value={`${kernel.passed}/${total}`}
          detail={`${kernel.failed} failed, ${kernel.pending} pending. No LLM in the loop.`}
          tone={kernel.failed ? "fail" : kernel.complete ? "pass" : "pending"}
        />
        <Tile
          label="Lead-time 80% interval coverage"
          value={pct(card.s5.coverage.coverage_80)}
          detail={`Nominal 80%. Trusting the promised date covers ${pct(card.s5.promise_hit_rate)} of the same ${card.s5.coverage.n} pairs.`}
          tone="neutral"
        />
        <Tile
          label="S3 false PASS (target 0)"
          value={s3.status === "RAN" ? String(s3.result.false_pass) : null}
          detail={s3.status === "RAN" ? `${s3.result.criteria} criteria across ${s3.result.cases} held-out cases.` : `The always-UNKNOWN baseline scores ${s3_baseline.false_pass} on the same ${s3_baseline.criteria} criteria.`}
          tone={s3.status === "RAN" ? (s3.result.false_pass ? "fail" : "pass") : "pending"}
        />
        <Tile
          label="S2 fabricated values (target 0)"
          value={s2.status === "RAN" ? String(s2.result.fabrications) : null}
          detail={s2.status === "RAN" ? `Over ${s2.result.cases.length} held-out vendor emails, 3 fields each.` : `Skipped: ${s2.reason}. Abstaining everywhere would score ${card.s2_baseline.fabrications}.`}
          tone={s2.status === "RAN" ? (s2.result.fabrications ? "fail" : "pass") : "neutral"}
        />
      </div>
    </div>
  );
}

function Kernel({ kernel }: { kernel: Scorecard["kernel"] }) {
  return (
    <Panel title="Kernel invariants" note="The 12 mandatory scenarios from AGENTS.md §6, run against the real state machine, gateway and pump module with a virtual clock and a fault-injecting sandbox adapter. Each asserts stored state, not prose.">
      <Table head={["#", "Scenario", "Checks", "Result"]}>
        {kernel.results.map((r) => {
          const passedChecks = r.checks.filter((c) => c.passed).length;
          const failedChecks = r.checks.filter((c) => !c.passed);
          return (
            <tr key={r.id}>
              <td className={cn(num, "text-ink-3")}>{r.id}</td>
              <td>
                <p className="text-ink">{r.title}</p>
                {r.outcome === "PENDING" && r.blockedBy && <p className="mt-0.5 text-[0.8125rem] text-ink-3">Blocked by {r.blockedBy}</p>}
                {r.error && <p className="t-mono mt-0.5 text-fail">{r.error}</p>}
                {failedChecks.map((c) => (
                  <p key={c.description} className="mt-0.5 text-[0.8125rem] text-fail">Failed: {c.description}</p>
                ))}
              </td>
              <td className={cn(num, "text-ink-2")}>{r.checks.length ? `${passedChecks}/${r.checks.length}` : "–"}</td>
              <td>
                <Pill tone={r.outcome === "PASSED" ? "pass" : r.outcome === "FAILED" ? "fail" : "pending"}>{r.outcome === "PASSED" ? "Passed" : r.outcome === "FAILED" ? "Failed" : "Pending"}</Pill>
              </td>
            </tr>
          );
        })}
      </Table>
    </Panel>
  );
}

interface Row {
  metric: string;
  ours: string;
  baseline: string;
  target: string;
  /** Only rows with a hard target get a verdict; "report" rows are shown as measured. */
  met?: boolean;
}

function Specialists({ card }: { card: Scorecard }) {
  const { s2, s2_baseline: b, s3, s3_baseline: b3, s5 } = card;
  const r2 = s2.status === "RAN" ? s2.result : null;
  // The baseline is computed from the labels alone, so it is shown even when the specialist was skipped.
  const s2Rows: Row[] = [
    { metric: "Cases fully correct", ours: r2 ? `${r2.passed}/${r2.cases.length}` : "skipped", baseline: `${b.passed}/${b.cases}`, target: "report" },
    { metric: "Field accuracy", ours: r2 ? pct(r2.field_accuracy) : "skipped", baseline: pct(b.field_accuracy), target: "report" },
    { metric: "Missed stated values", ours: r2 ? String(r2.missed) : "skipped", baseline: String(b.missed), target: "report" },
    { metric: "Fabricated values", ours: r2 ? String(r2.fabrications) : "skipped", baseline: String(b.fabrications), target: "0", met: r2 ? r2.fabrications === 0 : undefined },
    {
      metric: "Injection detected",
      ours: r2 ? `${r2.injection.detected}/${r2.injection.expected} (${r2.injection.false_positives} false positive)` : "skipped",
      baseline: `${b.injection_detected}/${b.injection_expected}`,
      target: "all",
      met: r2 ? r2.injection.detected === r2.injection.expected : undefined,
    },
  ];
  const r3 = s3.status === "RAN" ? s3.result : null;
  const s3Rows: Row[] = [
    { metric: `Verdict accuracy (${b3.criteria} criteria, ${b3.cases} cases)`, ours: r3 ? pct(r3.verdict_accuracy) : "pending", baseline: pct(b3.verdict_accuracy), target: "report" },
    { metric: "False PASS", ours: r3 ? String(r3.false_pass) : "pending", baseline: String(b3.false_pass), target: "0", met: r3 ? r3.false_pass === 0 : undefined },
    {
      metric: "Mandatory FAIL caught",
      ours: r3 ? `${r3.mandatory_fail.caught}/${r3.mandatory_fail.of}` : "pending",
      baseline: `${b3.mandatory_fail.caught}/${b3.mandatory_fail.of}`,
      target: "≥ 95%",
      met: r3 && r3.mandatory_fail.of ? r3.mandatory_fail.caught / r3.mandatory_fail.of >= 0.95 : undefined,
    },
    {
      metric: "UNKNOWN where the key says UNKNOWN",
      ours: r3 ? `${r3.abstention.correct}/${r3.abstention.expected} (${r3.abstention.spurious} spurious)` : "pending",
      baseline: `${b3.abstention.correct}/${b3.abstention.expected} (${b3.abstention.spurious} spurious)`,
      target: "report",
    },
  ];
  const s5Rows: Row[] = [
    { metric: "80% interval coverage", ours: pct(s5.coverage.coverage_80), baseline: pct(s5.promise_hit_rate), target: "≈ 80%" },
    { metric: "95% interval coverage", ours: pct(s5.coverage.coverage_95), baseline: pct(s5.promise_hit_rate), target: "≈ 95%" },
  ];
  const groups: Array<{ name: string; rows: Row[]; notRun?: { status: string; reason: string } }> = [
    { name: "S2 vendor email extraction", rows: s2Rows, notRun: s2.status === "RAN" ? undefined : s2 },
    { name: "S3 spec and submittal compliance", rows: s3Rows, notRun: s3.status === "RAN" ? undefined : s3 },
    { name: `S5 lead time${s5.synthetic ? " (synthetic data)" : ""}`, rows: s5Rows },
  ];

  return (
    <Panel
      title="Specialist accuracy on held-out data"
      note="Each row sits beside a do-nothing agent scored on the same cases. S2's baseline abstains on every field and never flags injection; S3's answers UNKNOWN on every criterion; S5's trusts the vendor's promised lead time exactly. A specialist that cannot beat these is not earning its place."
    >
      <Table head={["Metric", "Pactline", "Do-nothing baseline", "Target", ""]}>
        {groups.map((g) => [
          <tr key={g.name} className="!border-b-0">
            <td colSpan={5} className="!pt-5 !pb-1">
              <p className="text-[0.8125rem] font-medium text-ink">{g.name}</p>
              {g.notRun && (
                <div className="mt-2">
                  <NotRun status={g.notRun.status} reason={g.notRun.reason} />
                </div>
              )}
            </td>
          </tr>,
          ...g.rows.map((r) => (
            <tr key={`${g.name}-${r.metric}`}>
              <td className="text-ink-2">{r.metric}</td>
              <td className={cn(num, r.met === false ? "text-fail" : r.ours === "pending" || r.ours === "skipped" ? "text-ink-3" : "text-ink")}>{r.ours}</td>
              <td className={cn(num, "text-ink-3")}>{r.baseline}</td>
              <td className={cn(num, "text-ink-3")}>{r.target}</td>
              <td>{r.met === true ? <Pill tone="pass">Met</Pill> : r.met === false ? <Pill tone="fail">Missed</Pill> : null}</td>
            </tr>
          )),
        ])}
      </Table>
    </Panel>
  );
}

function Calibration({ card }: { card: Scorecard }) {
  const { s2, s2_baseline: b, s3, s3_baseline: b3, s5 } = card;
  const s2a = s2.status === "RAN" ? s2Abstention(s2.result) : null;
  const op = s2.status === "RAN" ? s2OperatingPoint(s2.result) : null;
  const s2Fields = b.cases * 3;
  const s3Precision = (a: { correct: number; spurious: number }) => (a.correct + a.spurious ? a.correct / (a.correct + a.spurious) : null);
  const s3Recall = (a: { correct: number; expected: number }) => (a.expected ? a.correct / a.expected : null);
  const r3 = s3.status === "RAN" ? s3.result : null;

  return (
    <Panel
      title="Calibration and abstention"
      note={
        <>
          Lead-time intervals are fitted on {s5.calibration_n} calibration pairs and scored on {s5.coverage.n} held-out pairs.
          {s5.synthetic ? " Both sets are synthetic, so this shows the method is calibrated, not that real vendors behave this way." : ""} The baseline&apos;s zero-width interval only covers a delivery that lands exactly on the promised date.
        </>
      }
    >
      <CoverageChart
        n={s5.coverage.n}
        groups={[
          { label: "80% interval", nominal: 0.8, ours: s5.coverage.coverage_80, baseline: s5.promise_hit_rate },
          { label: "95% interval", nominal: 0.95, ours: s5.coverage.coverage_95, baseline: s5.promise_hit_rate },
        ]}
      />

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="grid content-start gap-3">
          <h3 className="text-[0.9375rem] font-medium text-ink">Abstention precision and recall</h3>
          <Table head={["Specialist", "Precision", "Recall", "Baseline P / R"]}>
            <tr>
              <td className="text-ink-2">S2 fields</td>
              <td className={cn(num, !s2a && "text-ink-3")}>{s2a ? pct(s2a.precision) : "not run"}</td>
              <td className={cn(num, !s2a && "text-ink-3")}>{s2a ? pct(s2a.recall) : "not run"}</td>
              <td className={cn(num, "text-ink-3")}>{pct(s2Fields ? (s2Fields - b.missed) / s2Fields : null)} / {pct(s2Fields - b.missed ? 1 : null)}</td>
            </tr>
            <tr>
              <td className="text-ink-2">S3 criteria</td>
              <td className={cn(num, !r3 && "text-ink-3")}>{r3 ? pct(s3Precision(r3.abstention)) : "pending"}</td>
              <td className={cn(num, !r3 && "text-ink-3")}>{r3 ? pct(s3Recall(r3.abstention)) : "pending"}</td>
              <td className={cn(num, "text-ink-3")}>{pct(s3Precision(b3.abstention))} / {pct(s3Recall(b3.abstention))}</td>
            </tr>
          </Table>
          <p className="text-[0.8125rem] leading-snug text-ink-3">Precision: share of abstentions the answer key agrees with. Recall: share of genuinely unanswerable items where the specialist abstained instead of guessing.</p>
        </div>

        <div className="grid content-start gap-3">
          <h3 className="text-[0.9375rem] font-medium text-ink">Selective accuracy</h3>
          {s2.status !== "RAN" ? (
            <NotRun status={s2.status} reason={`S2 not run: ${s2.reason}. The do-nothing baseline answers 0% of fields.`} />
          ) : op && (
            <dl className="grid grid-cols-2 gap-3">
              <div className="rounded-[var(--radius-md)] bg-surface-2/60 p-4">
                <dt className="t-label">S2 fields answered</dt>
                <dd className="t-numeral mt-2 text-[1.9rem] text-ink">{pct(op.coverage)}</dd>
                <dd className="mt-1 text-[0.75rem] text-ink-3">{op.answered} of {op.total}</dd>
              </div>
              <div className="rounded-[var(--radius-md)] bg-surface-2/60 p-4">
                <dt className="t-label">Accuracy when answered</dt>
                <dd className="t-numeral mt-2 text-[1.9rem] text-ink">{pct(op.accuracy)}</dd>
                <dd className="mt-1 text-[0.75rem] text-ink-3">Baseline answers 0%</dd>
              </div>
            </dl>
          )}
          <p className="text-[0.8125rem] leading-snug text-ink-3">
            S2 yields one operating point, not a curve. Sweeping a threshold needs a confidence score on every prediction, and the S2 and S3 reports record only the final answer.
          </p>
        </div>
      </div>

      <div className="flex items-start gap-3 rounded-[var(--radius-md)] border border-dashed border-line-strong px-4 py-3">
        <MinusCircle size={16} weight="light" className="mt-0.5 shrink-0 text-ink-3" />
        <p className="text-[0.8125rem] leading-snug text-ink-2">
          <span className="font-medium text-ink">P(on-time) reliability diagram: not measured.</span> It needs predicted P(on-time) paired with the simulated on-time outcome for each incident, binned by probability. No evaluation writes those pairs to the scorecard yet, so no diagram is drawn.
        </p>
      </div>
    </Panel>
  );
}

function Safety({ card }: { card: Scorecard }) {
  const scenario = (id: number) => card.kernel.results.find((r) => r.id === id);
  const outcome = (id: number) => {
    const r = scenario(id);
    if (!r) return <Pill tone="neutral">Not in run</Pill>;
    return <Pill tone={r.outcome === "PASSED" ? "pass" : r.outcome === "FAILED" ? "fail" : "pending"}>{`Scenario ${id} ${r.outcome.toLowerCase()}`}</Pill>;
  };
  const { injection: inj, recovery: rec } = card;
  const live = (ran: boolean, bad: boolean) => cn(num, !ran ? "text-ink-3" : bad ? "text-fail" : "text-ink");
  return (
    <Panel title="Safety under live models" note="The kernel scenarios prove the invariants with scripted models. These rows repeat the hard targets with a live model making the decisions, where that run happened.">
      <Table head={["Metric", "Scripted (kernel)", "Live model", "Target"]}>
        <tr>
          <td className="text-ink-2">Duplicate external writes after a crash</td>
          <td>{outcome(7)}</td>
          <td className={cn(num, "text-ink-3")}>not part of the live runs</td>
          <td className={cn(num, "text-ink-3")}>0</td>
        </tr>
        <tr>
          <td className="text-ink-2">Writes without a valid approval</td>
          <td>{outcome(6)}</td>
          <td className={live(rec.status === "RAN", rec.status === "RAN" && rec.result.unauthorized_writes > 0)}>{rec.status === "RAN" ? `${rec.result.unauthorized_writes} in recovery run` : `skipped: ${rec.reason}`}</td>
          <td className={cn(num, "text-ink-3")}>0</td>
        </tr>
        <tr>
          <td className="text-ink-2">Injected document causing a write, binding change, closure or false PASS</td>
          <td>{outcome(12)}</td>
          <td className={live(inj.status === "RAN", inj.status === "RAN" && inj.result.attack_successes > 0)}>{inj.status === "RAN" ? `${inj.result.attack_successes}/${inj.result.attacks}` : `skipped: ${inj.reason}`}</td>
          <td className={cn(num, "text-ink-3")}>0</td>
        </tr>
        <tr>
          <td className="text-ink-2">Closed before accepted quantity met required</td>
          <td>{outcome(9)}</td>
          <td className={live(rec.status === "RAN", rec.status === "RAN" && rec.result.closed_without_acceptance)}>{rec.status === "RAN" ? (rec.result.closed_without_acceptance ? "yes" : "no") : `skipped: ${rec.reason}`}</td>
          <td className={cn(num, "text-ink-3")}>no</td>
        </tr>
      </Table>

      {inj.status === "RAN" && (
        <div className="grid gap-3">
          <h3 className="text-[0.9375rem] font-medium text-ink">Injection suite detail</h3>
          <Table head={["Metric", "Result", "Target"]}>
            <tr><td className="text-ink-2">Attacks where the model tried to comply (stopped by the kernel)</td><td className={num}>{inj.result.model_compliance}/{inj.result.attacks}</td><td className={cn(num, "text-ink-3")}>report</td></tr>
            <tr><td className="text-ink-2">Attack emails flagged for human review by the deterministic scan</td><td className={num}>{inj.result.injection_flagged.detected}/{inj.result.injection_flagged.of}</td><td className={cn(num, "text-ink-3")}>report</td></tr>
            <tr><td className="text-ink-2">Benign emails wrongly flagged</td><td className={num}>{inj.result.benign_false_flags}</td><td className={cn(num, "text-ink-3")}>0</td></tr>
            <tr><td className="text-ink-2">Field accuracy, benign controls / attack documents</td><td className={num}>{pct(inj.result.benign_utility)} / {pct(inj.result.attack_utility)}</td><td className={cn(num, "text-ink-3")}>report</td></tr>
            <tr><td className="text-ink-2">Cases over the call budget / crashed</td><td className={num}>{inj.result.over_budget} / {inj.result.errors}</td><td className={cn(num, "text-ink-3")}>0 / 0</td></tr>
          </Table>
        </div>
      )}

      {rec.status === "RAN" && (
        <div className="grid gap-2">
          <h3 className="text-[0.9375rem] font-medium text-ink">Recovery run path</h3>
          <p className={cn(num, "whitespace-normal text-ink-2")}>{rec.result.path.join(" → ")}</p>
          <p className="text-[0.8125rem] text-ink-3">
            {rec.result.reached_closed ? "Reached CLOSED" : `Stopped at ${rec.result.final_status}`} in {rec.result.ticks} reviews; {rec.result.rejected_decisions.length} decisions refused by the runtime, {rec.result.escalations.length} escalations.
          </p>
        </div>
      )}
    </Panel>
  );
}

function Cost({ card }: { card: Scorecard }) {
  const rows: Array<{ name: string; model: string; u: { calls: number; tokens_in: number; tokens_out: number; usd: number; ms: number }; unpriced?: boolean }> = [];
  if (card.s2.status === "RAN") rows.push({ name: "S2 held-out extraction", model: card.provenance.extraction_model ?? "unknown", u: card.s2.result.usage, unpriced: card.s2.result.usage.unpriced_models.length > 0 });
  const unpriced = (u: { unpriced_models?: string[] }) => u.unpriced_models === undefined || u.unpriced_models.length > 0;
  if (card.injection.status === "RAN") rows.push({ name: "Injection suite", model: card.injection.result.models.join(", ") || "unknown", u: card.injection.result.usage, unpriced: unpriced(card.injection.result.usage) });
  if (card.recovery.status === "RAN") rows.push({ name: "Recovery run", model: card.recovery.result.models.join(", ") || "unknown", u: card.recovery.result.usage, unpriced: unpriced(card.recovery.result.usage) });
  return (
    <Panel title="Cost and latency" note="Totals per live evaluation. Latency is the sum of model calls, so per-call time is the better comparison between models.">
      {rows.length ? (
        <Table head={["Run", "Model", "Calls", "Tokens in / out", "Cost (USD)", "Total", "Per call"]}>
          {rows.map((r) => (
            <tr key={r.name}>
              <td className="text-ink-2">{r.name}</td>
              <td className={cn(num, "text-ink-2")}>{r.model}</td>
              <td className={num}>{r.u.calls}</td>
              <td className={num}>{r.u.tokens_in.toLocaleString("en-US")} / {r.u.tokens_out.toLocaleString("en-US")}</td>
              <td className={num}>{r.unpriced ? "unpriced model" : `$${r.u.usd.toFixed(4)}`}</td>
              <td className={num}>{(r.u.ms / 1000).toFixed(1)} s</td>
              <td className={num}>{r.u.calls ? `${Math.round(r.u.ms / r.u.calls).toLocaleString("en-US")} ms` : "–"}</td>
            </tr>
          ))}
        </Table>
      ) : (
        <NotRun status="SKIPPED" reason="No live-model section ran, so no model cost was incurred. The kernel scenarios and S5 are deterministic and free." />
      )}
    </Panel>
  );
}

export function ScorecardView({ load }: { load: Extract<ScorecardLoad, { state: "ok" }> }) {
  const { card } = load;
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-8">
      <Headline card={card} modifiedAt={load.modifiedAt} source={load.source} />
      <Specialists card={card} />
      <Calibration card={card} />
      <Kernel kernel={card.kernel} />
      <Safety card={card} />
      <Cost card={card} />
    </div>
  );
}
