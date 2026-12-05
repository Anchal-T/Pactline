import { CheckCircle, Question, WarningCircle, XCircle } from "@phosphor-icons/react";
import { cn } from "@/lib/utils";

/* Mirrors the S9 specialist envelope (packages/agent-workers/src/receiving). Only the fields this card shows are typed. */

type Verdict = "MATCH" | "MISMATCH" | "UNKNOWN";
type Disposition = "ACCEPT" | "HOLD" | "REJECT";
type Scalar = string | number;

interface FieldMatch {
  field: string;
  expected: Scalar | null;
  observed: Scalar | null;
  unit?: string;
  verdict: Verdict;
  required: boolean;
  unknown_reason?: string;
  expected_ref: string | null;
  observed_refs: string[];
}

interface UnitResult {
  unit_id: string;
  matches: FieldMatch[];
  identity_established: boolean;
  disposition: Disposition;
  agreement: number;
  injection_signals: string[];
  unscanned_photos: string[];
}

interface ReceivingResult {
  units: UnitResult[];
  quantity: {
    required_qty: number;
    inspected_qty: number;
    recommended_accepted_qty: number;
    shortfall_qty: number;
    closure_blocked: boolean;
  };
  disposition_recommendation: Disposition;
  reopen_recommended: boolean;
}

export interface ReceivingEnvelope {
  status: string;
  result: ReceivingResult;
  evidence: Array<{ ref_id: string; title: string }>;
  handoff: {
    question: string;
    required_role: string;
    blocking: boolean;
    options: Array<{ id: string; label: string; effect: string }>;
  } | null;
  assumptions: string[];
}

const FIELD_LABEL: Record<string, string> = {
  manufacturer: "Manufacturer",
  model: "Model",
  config_reference: "Configuration reference",
  serial: "Serial number",
  impeller_diameter: "Impeller diameter",
  speed: "Speed",
  motor_power: "Motor power",
  voltage: "Voltage",
  phases: "Phases",
  frequency: "Frequency",
  efficiency_class: "Efficiency class",
  rated_flow: "Rated flow",
  rated_head: "Rated head",
};

const UNKNOWN_REASON: Record<string, string> = {
  NOT_READ: "No photo could be read for this field.",
  RUNS_DISAGREE: "Independent readings of the same photo disagreed.",
  UNSUPPORTED_EXCERPT: "The reading had no printed text to support it.",
  PHOTOS_CONFLICT: "Photos of this unit show different values.",
  UNIT_NOT_CONVERTIBLE: "The printed unit cannot be converted to the compared unit.",
  PARTIALLY_LEGIBLE: "Part of the plate is unreadable.",
  IDENTIFIER_FORMAT_DIFFERS: "Same characters as the approved value, different spacing. A person checks it.",
  APPROVED_VALUE_MISSING: "No approved value exists to compare against.",
  DUPLICATE_SERIAL: "This serial number appears on another unit.",
  INJECTION_SUSPECTED: "Text on the plate looked like an instruction and was ignored.",
};

const DISPOSITION: Record<Disposition, { label: string; className: string }> = {
  ACCEPT: { label: "Accept", className: "bg-brand-soft text-brand ring-brand/30" },
  HOLD: { label: "Hold", className: "bg-gold-soft text-gold ring-gold-line" },
  REJECT: { label: "Reject", className: "bg-fail/10 text-fail ring-fail/30" },
};

function humanize(value: string): string {
  const words = value.replace(/_/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function formatValue(value: Scalar | null, unit?: string): string {
  if (value === null) return "Not read";
  return unit ? `${value} ${unit}` : String(value);
}

function DispositionBadge({ value }: { value: Disposition }) {
  const style = DISPOSITION[value];
  return (
    <span className={cn("inline-flex h-9 items-center rounded-full px-4 text-[0.9375rem] font-medium ring-1 ring-inset", style.className)}>
      {style.label}
    </span>
  );
}

/** MATCH, MISMATCH and UNKNOWN differ in icon and outline as well as colour, so they read without colour. */
function VerdictChip({ verdict }: { verdict: Verdict }) {
  if (verdict === "MATCH") {
    return (
      <span className="inline-flex items-center gap-1.5 text-[0.9375rem] font-medium text-pass">
        <CheckCircle size={18} weight="fill" aria-hidden />
        Match
      </span>
    );
  }
  if (verdict === "MISMATCH") {
    return (
      <span className="inline-flex items-center gap-1.5 text-[0.9375rem] font-medium text-fail">
        <XCircle size={18} weight="fill" aria-hidden />
        Mismatch
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-[0.9375rem] font-medium text-unknown">
      <Question size={18} weight="bold" aria-hidden />
      Unknown
    </span>
  );
}

function FieldRow({ match, sources }: { match: FieldMatch; sources: Map<string, string> }) {
  const unknown = match.verdict === "UNKNOWN";
  const source = match.expected_ref ? sources.get(match.expected_ref) : undefined;
  return (
    <li
      className={cn(
        "grid gap-3 rounded-[var(--radius-md)] p-3.5 sm:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-center sm:gap-4",
        unknown ? "border border-dashed border-unknown/60 bg-transparent" : "bg-paper ring-1 ring-inset ring-line",
      )}
    >
      <div className="grid min-w-0 gap-0.5">
        <p className="text-[0.9375rem] text-ink">
          {FIELD_LABEL[match.field] ?? humanize(match.field)}
          {match.required && <span className="t-label"> · required</span>}
        </p>
        {source && <p className="t-label truncate">Expected from {source}</p>}
      </div>
      <div className="grid min-w-0 gap-0.5">
        <span className="t-label sm:hidden">Expected</span>
        <p className="t-mono break-words text-[0.8125rem] text-ink-2">{formatValue(match.expected, match.unit)}</p>
      </div>
      <div className="grid min-w-0 gap-0.5">
        <span className="t-label sm:hidden">Read</span>
        <p className={cn("t-mono break-words text-[0.8125rem]", match.observed === null ? "text-ink-3" : "text-ink")}>
          {/* S9 returns an unconvertible reading as printed, so match.unit (the compared unit) does not describe it. */}
          {formatValue(match.observed, match.unknown_reason === "UNIT_NOT_CONVERTIBLE" ? undefined : match.unit)}
        </p>
      </div>
      <div className="grid gap-1 sm:justify-items-end">
        <VerdictChip verdict={match.verdict} />
        {unknown && <p className="t-label max-w-[18rem] sm:text-right">{UNKNOWN_REASON[match.unknown_reason ?? ""] ?? "Not verified."}</p>}
      </div>
    </li>
  );
}

function UnitCard({ unit, sources }: { unit: UnitResult; sources: Map<string, string> }) {
  const notes = [
    ...unit.unscanned_photos.map((ref) => `Photo ${ref} has no text transcript, so its plate text was not scanned for instructions. Accepting this unit needs one.`),
    ...(unit.injection_signals.length > 0 ? ["Text in the photos looked like instructions. It was treated as data and ignored."] : []),
  ];
  return (
    <section aria-label={`Unit ${unit.unit_id}`} className="grid gap-5 rounded-[var(--radius-xl)] bg-surface p-5 ring-1 ring-line sm:p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid gap-1">
          <h3 className="t-mono text-[1rem] text-ink">{unit.unit_id}</h3>
          <p className="t-label">
            {unit.identity_established ? "Identity established" : "Identity not established"} · {Math.round(unit.agreement * 100)}% of readings agreed
          </p>
        </div>
        <DispositionBadge value={unit.disposition} />
      </header>

      {notes.length > 0 && (
        <ul className="grid gap-2 rounded-[var(--radius-md)] bg-gold-soft p-3.5 text-[0.9375rem] text-ink-2">
          {notes.map((note) => (
            <li key={note} className="flex gap-2">
              <WarningCircle size={18} className="mt-0.5 shrink-0 text-gold" aria-hidden />
              <span>{note}</span>
            </li>
          ))}
        </ul>
      )}

      <div className="grid gap-2">
        <div className="hidden px-3.5 sm:grid sm:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)_auto] sm:gap-4">
          <span className="t-label">Field</span>
          <span className="t-label">Expected</span>
          <span className="t-label">Read</span>
          <span className="t-label sm:text-right">Verdict</span>
        </div>
        <ul className="grid gap-2">
          {unit.matches.map((match) => (
            <FieldRow key={match.field} match={match} sources={sources} />
          ))}
        </ul>
      </div>
    </section>
  );
}

/** The S9 recommendation for a delivery. Read-only: nothing here is recorded. */
export function ReceivingResult({ envelope }: { envelope: ReceivingEnvelope }) {
  const { result, evidence, handoff, assumptions } = envelope;
  const sources = new Map(evidence.map((ref) => [ref.ref_id, ref.title]));
  const { quantity } = result;

  return (
    <section aria-labelledby="result-heading" className="grid gap-6">
      <div className="grid gap-4 rounded-[var(--radius-xl)] bg-surface p-5 ring-1 ring-line sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="result-heading" className="font-display text-[1.6rem] leading-tight text-ink">
            Recommendation
          </h2>
          <DispositionBadge value={result.disposition_recommendation} />
        </div>
        <p className="text-[1rem] text-ink">
          Accept {quantity.recommended_accepted_qty} of {quantity.required_qty} required. {quantity.inspected_qty} inspected.
          {quantity.shortfall_qty > 0 && ` ${quantity.shortfall_qty} short.`}
        </p>
        {quantity.closure_blocked && <p className="t-body text-[0.9375rem]">The incident cannot close until accepted quantity covers the requirement.</p>}
        {result.reopen_recommended && <p className="t-body text-[0.9375rem]">This delivery does not clear the shortfall. Reopen the incident.</p>}
        <p className="t-label border-t border-line pt-4">
          Recommendation only. Nothing is recorded: no receipt, inspection or acceptance is written.
        </p>
      </div>

      {result.units.map((unit) => (
        <UnitCard key={unit.unit_id} unit={unit} sources={sources} />
      ))}

      {handoff && (
        <section aria-labelledby="handoff-heading" className="grid gap-3 rounded-[var(--radius-xl)] bg-gold-soft p-5 ring-1 ring-gold-line sm:p-6">
          <h2 id="handoff-heading" className="text-[1rem] font-medium text-ink">
            Question for a person
          </h2>
          <p className="text-[1rem] text-ink">{handoff.question}</p>
          <ul className="grid gap-2">
            {handoff.options.map((option) => (
              <li key={option.id} className="grid gap-0.5">
                <span className="text-[0.9375rem] text-ink">{option.label}</span>
                <span className="t-label">{option.effect}</span>
              </li>
            ))}
          </ul>
          <p className="t-label">
            Answered by {humanize(handoff.required_role).toLowerCase()}
            {handoff.blocking ? ". Blocks acceptance until answered." : "."}
          </p>
        </section>
      )}

      {assumptions.length > 0 && (
        <section aria-labelledby="assumptions-heading" className="grid gap-2">
          <h2 id="assumptions-heading" className="t-label">
            Assumptions
          </h2>
          <ul className="grid list-disc gap-1 pl-5 text-[0.9375rem] text-ink-2">
            {assumptions.map((assumption) => (
              <li key={assumption}>{assumption}</li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
