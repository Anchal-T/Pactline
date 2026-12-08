// Interval coverage against the nominal level, Pactline beside the trust-the-promise baseline. Plain SVG, no chart library.

interface Group {
  label: string;
  nominal: number;
  ours: number | null;
  baseline: number;
}

const W = 640;
const LEFT = 118;
const RIGHT = 56;
const BAR = 16;
const GAP = 4;
const GROUP_GAP = 30;
const TOP = 8;
const AXIS = 26;

const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

export function CoverageChart({ groups, n }: { groups: Group[]; n: number }) {
  const plotW = W - LEFT - RIGHT;
  const x = (v: number) => LEFT + v * plotW;
  const groupH = BAR * 2 + GAP;
  const H = TOP + groups.length * groupH + (groups.length - 1) * GROUP_GAP + AXIS;
  const ticks = [0, 0.25, 0.5, 0.75, 1];

  return (
    <figure className="grid gap-3">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[0.8125rem] text-ink-2">
        <span className="flex items-center gap-2"><span className="inline-block h-2.5 w-4 rounded-[3px] bg-brand" />Pactline interval</span>
        <span className="flex items-center gap-2"><span className="inline-block h-2.5 w-4 rounded-[3px] bg-ink-3/45" />Baseline: promised date, zero width</span>
        <span className="flex items-center gap-2"><span className="inline-block h-3 w-0 border-l-2 border-dashed border-ink-2" />Nominal level</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full max-w-[720px]" role="img" aria-label={`Lead-time interval coverage on ${n} held-out pairs`}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={x(t)} x2={x(t)} y1={TOP - 4} y2={H - AXIS + 4} stroke="var(--line)" strokeWidth={1} />
            <text x={x(t)} y={H - 8} textAnchor="middle" className="fill-ink-3 font-mono text-[11px]">{`${t * 100}%`}</text>
          </g>
        ))}
        {groups.map((g, i) => {
          const y0 = TOP + i * (groupH + GROUP_GAP);
          const bars = [
            { key: "ours", value: g.ours, y: y0, fill: "var(--brand)", name: "Pactline" },
            { key: "base", value: g.baseline, y: y0 + BAR + GAP, fill: "color-mix(in srgb, var(--ink-3) 45%, transparent)", name: "Baseline" },
          ];
          return (
            <g key={g.label}>
              <text x={LEFT - 12} y={y0 + groupH / 2 + 4} textAnchor="end" className="fill-ink text-[13px]">{g.label}</text>
              {bars.map((b) =>
                b.value === null ? (
                  <text key={b.key} x={LEFT + 6} y={b.y + BAR - 4} className="fill-ink-3 font-mono text-[11px]">not computable (too few calibration pairs)</text>
                ) : (
                  <g key={b.key}>
                    <title>{`${b.name}, ${g.label}: ${pct(b.value)} of held-out actuals inside (nominal ${pct(g.nominal)})`}</title>
                    <rect x={LEFT} y={b.y} width={Math.max(b.value * plotW, 2)} height={BAR} rx={4} fill={b.fill} />
                    <text x={x(b.value) + 6} y={b.y + BAR - 4} className="fill-ink font-mono text-[11px]">{pct(b.value)}</text>
                  </g>
                ),
              )}
              <line x1={x(g.nominal)} x2={x(g.nominal)} y1={y0 - 4} y2={y0 + groupH + 4} stroke="var(--ink-2)" strokeWidth={2} strokeDasharray="4 3" />
            </g>
          );
        })}
      </svg>
    </figure>
  );
}
