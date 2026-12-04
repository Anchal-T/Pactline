// P(on-time), median usable date and cost delta per recovery option, beside the current path. Plain SVG, no chart library.
import { daysBetween, formatCost, formatDate, KIND_LABEL, pct, type RecoveryOptions } from "@/lib/recovery";

const W = 880;
const LABEL = 178;
const P0 = LABEL + 8;
const P1 = 390;
const D0 = 432;
const D1 = 660;
const C0 = 692;
const C1 = W - 96;
const ROW = 40;
const TOP = 26;
const AXIS = 28;

interface Row {
  key: string;
  title: string;
  sub: string;
  p: number | null;
  usable: string | null;
  cost: { amount_minor: number; currency: string } | null;
  recommended: boolean;
  baseline: boolean;
}

export function RecoveryChart({ data }: { data: RecoveryOptions }) {
  const { plan } = data;
  const rows: Row[] = [
    ...(plan.baseline ? [{ key: "baseline", title: "Current path", sub: "no recovery action", p: plan.baseline.p_on_time, usable: plan.baseline.usable_date_p50, cost: null, recommended: false, baseline: true }] : []),
    ...plan.options.map((o) => ({ key: o.option_id, title: KIND_LABEL[o.kind], sub: o.option_id, p: o.p_on_time, usable: o.usable_date_p50, cost: o.cost_delta, recommended: o.option_id === plan.recommended, baseline: false })),
  ];
  const required = plan.required_usable_date;
  const dates = [...rows.flatMap((r) => (r.usable ? [r.usable] : [])), ...(required ? [required] : [])].sort();
  const H = TOP + rows.length * ROW + AXIS;

  // Date axis padded by three days either side so the end markers do not sit on the frame.
  const first = dates[0];
  const span = first ? Math.max(daysBetween(first, dates[dates.length - 1]!), 1) + 6 : 1;
  const xd = (d: string) => D0 + ((daysBetween(first!, d) + 3) / span) * (D1 - D0);
  const xp = (v: number) => P0 + v * (P1 - P0);
  // Cost bars share one scale only when every cited cost is in the same currency.
  const costs = rows.flatMap((r) => (r.cost ? [r.cost] : []));
  const currency = costs.length && costs.every((c) => c.currency === costs[0]!.currency) ? costs[0]!.currency : null;
  const maxCost = Math.max(1, ...costs.map((c) => Math.abs(c.amount_minor)));

  return (
    <figure className="grid gap-3">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[0.8125rem] text-ink-2">
        <span className="flex items-center gap-2"><span className="inline-block h-2.5 w-4 rounded-[3px] bg-brand" />Recommended</span>
        <span className="flex items-center gap-2"><span className="inline-block h-2.5 w-4 rounded-[3px] bg-ink-3/45" />Other options</span>
        <span className="flex items-center gap-2"><span className="inline-block h-2.5 w-4 rounded-[3px] border border-dashed border-ink-3" />Current path</span>
        {required && <span className="flex items-center gap-2"><span className="inline-block h-3 w-0 border-l-2 border-dashed border-gold" />Required usable date</span>}
      </div>
      <div className="overflow-x-auto">
        <svg viewBox={`0 0 ${W} ${H}`} className="w-full min-w-[720px] max-w-[1040px]" role="img"
          aria-label="Probability of finishing on time, median usable date and cost delta for each recovery option">
          <text x={P0} y={14} className="fill-ink-3 text-[11px] font-medium">P(on-time), project finish by target</text>
          <text x={D0} y={14} className="fill-ink-3 text-[11px] font-medium">Median usable date (p50)</text>
          <text x={C0} y={14} className="fill-ink-3 text-[11px] font-medium">Cost delta{currency ? ` (${currency})` : ""}</text>

          {[0, 0.5, 1].map((t) => (
            <g key={t}>
              <line x1={xp(t)} x2={xp(t)} y1={TOP - 4} y2={H - AXIS + 2} stroke="var(--line)" strokeWidth={1} />
              <text x={xp(t)} y={H - 8} textAnchor="middle" className="fill-ink-3 font-mono text-[10.5px]">{pct(t)}</text>
            </g>
          ))}

          {first && required && (
            <g>
              <line x1={xd(required)} x2={xd(required)} y1={TOP - 4} y2={H - AXIS + 2} stroke="var(--gold)" strokeWidth={2} strokeDasharray="4 3" />
              <text x={xd(required)} y={H - 8} textAnchor="middle" className="fill-ink-2 font-mono text-[10.5px]">{formatDate(required, false)}</text>
            </g>
          )}
          {first && <line x1={D0} x2={D1} y1={H - AXIS + 2} y2={H - AXIS + 2} stroke="var(--line)" strokeWidth={1} />}
          {first && dates[0] !== required && <text x={xd(dates[0]!)} y={H - 8} textAnchor="middle" className="fill-ink-3 font-mono text-[10.5px]">{formatDate(dates[0]!, false)}</text>}
          {first && dates[dates.length - 1] !== required && (
            <text x={xd(dates[dates.length - 1]!)} y={H - 8} textAnchor="middle" className="fill-ink-3 font-mono text-[10.5px]">{formatDate(dates[dates.length - 1]!, false)}</text>
          )}

          {rows.map((r, i) => {
            const y = TOP + i * ROW;
            const mid = y + ROW / 2;
            const fill = r.recommended ? "var(--brand)" : "color-mix(in srgb, var(--ink-3) 45%, transparent)";
            const late = r.usable && required ? r.usable > required : false;
            return (
              <g key={r.key}>
                {i > 0 && <line x1={0} x2={W} y1={y} y2={y} stroke="var(--line)" strokeWidth={0.5} />}
                <text x={0} y={mid - 2} className={r.recommended ? "fill-brand text-[13px] font-medium" : "fill-ink text-[13px]"}>{r.title}</text>
                <text x={0} y={mid + 12} className="fill-ink-3 font-mono text-[10.5px]">{r.sub}</text>

                {r.p === null ? (
                  <text x={P0 + 4} y={mid + 4} className="fill-ink-3 text-[11.5px] italic">not modelled (see blockers)</text>
                ) : (
                  <g>
                    <title>{`${r.title}: ${pct(r.p)} chance the project finishes by the target date`}</title>
                    {r.baseline ? (
                      <rect x={P0} y={mid - 7} width={Math.max(r.p * (P1 - P0), 2)} height={14} rx={3} fill="none" stroke="var(--ink-3)" strokeDasharray="3 2" />
                    ) : (
                      <rect x={P0} y={mid - 7} width={Math.max(r.p * (P1 - P0), 2)} height={14} rx={3} fill={fill} />
                    )}
                    <text x={Math.min(xp(r.p) + 6, P1 + 4)} y={mid + 4} className="fill-ink font-mono text-[11px]">{pct(r.p)}</text>
                  </g>
                )}

                {r.usable && first ? (
                  <g>
                    <title>{`${r.title}: usable ${formatDate(r.usable)} (median)`}</title>
                    <circle cx={xd(r.usable)} cy={mid} r={5.5} fill={r.baseline ? "var(--surface)" : late ? "var(--fail)" : "var(--pass)"}
                      stroke={r.baseline ? "var(--ink-3)" : "none"} strokeWidth={1.5} strokeDasharray={r.baseline ? "2 1.5" : undefined} />
                  </g>
                ) : (
                  <text x={D0 + 4} y={mid + 4} className="fill-ink-3 text-[11.5px] italic">no projected date</text>
                )}

                {r.baseline ? (
                  <text x={C0} y={mid + 4} className="fill-ink-3 font-mono text-[11px]">—</text>
                ) : !r.cost ? (
                  <text x={C0} y={mid + 4} className="fill-ink-3 text-[11.5px] italic">no cited cost</text>
                ) : currency ? (
                  <g>
                    <title>{`${r.title}: ${formatCost(r.cost)} against the current path`}</title>
                    <rect x={C0} y={mid - 7} width={Math.max((Math.abs(r.cost.amount_minor) / maxCost) * (C1 - C0), 2)} height={14} rx={3}
                      fill={r.recommended ? "var(--brand)" : "color-mix(in srgb, var(--ink-3) 45%, transparent)"} />
                    <text x={C0 + Math.max((Math.abs(r.cost.amount_minor) / maxCost) * (C1 - C0), 2) + 6} y={mid + 4} className="fill-ink font-mono text-[11px]">{formatCost(r.cost)}</text>
                  </g>
                ) : (
                  <text x={C0} y={mid + 4} className="fill-ink font-mono text-[11px]">{formatCost(r.cost)}</text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
      <figcaption className="text-[0.8125rem] text-ink-3">
        Green dots are usable on or before the required date, red after it. Options with blockers still show what the planner could model; they cannot be recommended until the blockers clear. Cost bars share one scale only when every cited cost is in the same currency.
      </figcaption>
    </figure>
  );
}
