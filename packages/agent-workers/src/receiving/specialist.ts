import {
  canonicalJson,
  normalizeText,
  type Assertion,
  type Confidence,
  type EntityRef,
  type Finding,
  type HumanHandoff,
  type SourceRef,
  type SpecialistResult,
} from "@pactline/domain";
import { idempotencyKey, sha256Hex } from "@pactline/domain/server";
import { convert, EFFICIENCY_CLASSES, type EfficiencyClass } from "@pactline/equipment-module";
import type { ModelUsage } from "../framework/agent-runner.js";
import { unpricedModels } from "../framework/model-pricing.js";
import { detectInjection } from "../investigation/extraction/injection-detector.js";
import { newRunId } from "../investigation/specialist.js";
import { nameplatePrompt, NAMEPLATE_SCHEMA, type NameplateReader } from "./reader.js";
import {
  CANONICAL_UNITS,
  COMPARED_FIELDS,
  NAMEPLATE_FIELDS,
  NameplateExtractionSchema,
  ReceivingEnvelopeSchema,
  ReceivingInputSchema,
  type ComparedField,
  type Disposition,
  type FieldMatch,
  type NameplateExtraction,
  type NameplateField,
  type NameplatePhoto,
  type NumericField,
  type ReceivingDeps,
  type ReceivingInput,
  type ReceivingResult,
  type ReceivingSnapshot,
} from "./types.js";

const SPECIALIST = "receiving_verification";
const VERSION = "1.0.0";
const IDENTITY_FIELDS = new Set<ComparedField>(["manufacturer", "model", "config_reference"]);
/** Supply fields a unit cannot be accepted without, even when the approved record omits them. */
const ALWAYS_REQUIRED = new Set<ComparedField>(["voltage", "phases", "frequency"]);
/** Absolute or relative tolerance per numeric field, in its canonical unit. */
const TOLERANCE: Record<NumericField, { abs?: number; rel?: number }> = {
  impeller_diameter: { abs: 1 },
  speed: { rel: 0.03 },
  motor_power: { rel: 0.01 },
  voltage: { abs: 0.5 },
  phases: { abs: 0 },
  frequency: { abs: 0 },
  rated_flow: { rel: 0.05 },
  rated_head: { rel: 0.05 },
};
const UNIT_ALIASES: Record<string, string> = {
  hp: "hp", bhp: "hp", kw: "kW", v: "V", vac: "V", volt: "V", volts: "V", hz: "Hz",
  ph: "ph", phase: "ph", phases: "ph", "~": "ph",
  rpm: "rpm", "r/min": "rpm", "min-1": "rpm", "1/min": "rpm", in: "in", inch: "in", inches: "in", '"': "in", mm: "mm",
  gpm: "gpm", usgpm: "gpm", "m3/h": "m3/h", "m³/h": "m3/h", ft: "ft", feet: "ft", m: "m",
};

type Reading = { value: string | number; unit?: string; excerpt: string };
type UnknownReason = NonNullable<FieldMatch["unknown_reason"]>;
/** One field across a unit's photos: an agreed reading with its photo citations, nothing printed, or an UNKNOWN cause. */
type Observation =
  | { kind: "read"; reading: Reading; refs: string[] }
  | { kind: "absent" }
  | { kind: "unknown"; reason: UnknownReason };

interface PhotoReading {
  readonly fields: Map<NameplateField, { kind: "read"; reading: Reading } | { kind: "absent" } | { kind: "unknown"; reason: UnknownReason }>;
  readonly agreed: number;
  readonly usage: ModelUsage[];
  readonly injection: string[];
}

/**
 * S9 Receiving Verification. A vision model only reads the nameplate (k runs, unanimous fields, verbatim excerpts);
 * every comparison, unit disposition and the recommended accepted quantity are deterministic. Read-only: it never
 * records a receipt, inspection or acceptance.
 */
export async function verifyReceipt(rawInput: ReceivingInput, deps: ReceivingDeps): Promise<SpecialistResult<ReceivingResult>> {
  const started = Date.now();
  const input = ReceivingInputSchema.parse(rawInput);
  const now = deps.now?.() ?? new Date();
  const loaded = await deps.load(input.po_line_id);
  const snapshot = loaded?.po_line.id === input.po_line_id ? loaded : null;
  // The delivery is verified only against a revision an Engineer of Record approved, and only when the expected
  // values describe that exact revision. A caller's pin, when given, must agree with it too.
  const approved = snapshot?.approved_config.approved_revision ?? null;
  const unapproved = snapshot !== null && approved === null;
  const stalePin = snapshot !== null && !unapproved && (approved !== snapshot.approved_config.revision
    || (input.approved_config_rev !== undefined && input.approved_config_rev !== snapshot.approved_config.revision));
  const subject: EntityRef = { type: "po_line", id: `pl:po_line:${input.po_line_id.replace(/[^A-Za-z0-9._~-]/g, "_")}` };
  const base = {
    specialist: SPECIALIST,
    version: VERSION,
    run_id: deps.runId?.() ?? newRunId(now.getTime()),
    case_id: input.case_id ?? null,
    idempotency_key: idempotencyKey({
      specialist: SPECIALIST,
      version: VERSION,
      input: {
        ...input,
        units: input.units.map((unit) => ({
          unit_id: unit.unit_id,
          photos: unit.photos.map(({ image_url, transcript, ...photo }) => ({
            ...photo,
            image: image_url ? sha256Hex(image_url) : null,
            transcript: transcript === undefined ? null : sha256Hex(transcript),
          })),
        })),
        snapshot: snapshot && { po: snapshot.po_line, config: snapshot.approved_config, expected: snapshot.expected },
        reader: deps.reader ? deps.reader.schema ?? "unnamed" : null,
        runs: deps.runs ?? 3,
      },
    }),
    input_versions: snapshot
      ? { config_rev: String(snapshot.approved_config.revision), po_line_rev: String(snapshot.po_line.revision) }
      : {},
    generated_at: now.toISOString(),
    next_suggested: [],
  };

  if (!snapshot || unapproved || stalePin) {
    const pinned = input.approved_config_rev !== undefined && input.approved_config_rev !== snapshot?.approved_config.revision
      ? input.approved_config_rev : approved;
    const question = !snapshot
      ? `Provide the PO line ${input.po_line_id} and the approved configuration it was ordered against.`
      : unapproved
        ? `No Engineer of Record approval pins configuration ${snapshot.approved_config.id}. Approve the configuration before receiving against it.`
        : `The approval pinned configuration revision ${pinned}, but revision ${snapshot.approved_config.revision} is current. Re-approve the configuration before receiving against it.`;
    return ReceivingEnvelopeSchema.parse({
      ...base,
      status: "ABSTAINED",
      result: {
        po_line_id: input.po_line_id,
        product_config_id: snapshot?.approved_config.id ?? null,
        approved_config_rev: approved,
        units: [],
        quantity: quantity(snapshot?.po_line.quantity ?? 0, input.units.length, 0),
        disposition_recommendation: "HOLD",
        reopen_recommended: true,
        latency_ms: Date.now() - started,
      },
      findings: [],
      evidence: [],
      confidence: confidence("INSUFFICIENT_EVIDENCE", 0, 0, question),
      handoff: handoff(stalePin ? "CONFLICTING_SOURCES" : "MISSING_EVIDENCE", question, [], now, "ENGINEER_OF_RECORD"),
      model_usage: [],
      assumptions: [],
      assertions: [],
    });
  }

  const evidence = new Map<string, SourceRef>(snapshot.sources.map((ref) => [ref.ref_id, ref]));
  const usage: ModelUsage[] = [];
  const units = [];
  for (const unit of input.units) {
    const readings = [];
    for (const photo of unit.photos) {
      const reading = await readPhoto(photo, deps.reader, deps.runs ?? 3);
      usage.push(...reading.usage);
      readings.push({ photo, reading });
    }
    units.push({ unit_id: unit.unit_id, readings });
  }

  // Serial numbers identify physical units; the same serial on two units cannot be counted twice.
  const serialCount = new Map<string, number>();
  const observedUnits = units.map((unit) => {
    const observations = new Map<NameplateField, Observation>();
    for (const field of NAMEPLATE_FIELDS) observations.set(field, mergePhotos(field, unit.readings, evidence));
    const serial = observations.get("serial")!;
    if (serial.kind === "read") {
      const key = serialKey(String(serial.reading.value));
      serialCount.set(key, (serialCount.get(key) ?? 0) + 1);
    }
    return { ...unit, observations };
  });

  const resultUnits = observedUnits.map((unit) => {
    const injection = [...new Set(unit.readings.flatMap(({ reading }) => reading.injection))];
    // Text read only from an image has not been scanned for instructions, so the unit cannot be accepted on it.
    const unscanned = unit.readings.filter(({ photo }) => !photo.transcript?.trim()).map(({ photo }) => photo.evidence_ref);
    const matches: FieldMatch[] = COMPARED_FIELDS.map((field) =>
      compare(field, unit.observations.get(field)!, snapshot.expected[field], injection.length > 0));
    const serial = unit.observations.get("serial")!;
    const duplicate = serial.kind === "read" && (serialCount.get(serialKey(String(serial.reading.value))) ?? 0) > 1;
    matches.push({
      field: "serial",
      expected: null,
      observed: serial.kind === "read" ? serial.reading.value : null,
      verdict: serial.kind === "read" && !duplicate && !injection.length ? "MATCH" : "UNKNOWN",
      required: true,
      ...(serial.kind === "read" && !duplicate && !injection.length ? {}
        : { unknown_reason: injection.length ? "INJECTION_SUSPECTED" : duplicate ? "DUPLICATE_SERIAL" : unknownReason(serial) }),
      expected_ref: null,
      observed_refs: serial.kind === "read" ? serial.refs : [],
    });
    const verdictOf = (field: NameplateField) => matches.find((match) => match.field === field)?.verdict;
    const identity = verdictOf("config_reference") === "MATCH"
      || (verdictOf("manufacturer") === "MATCH" && verdictOf("model") === "MATCH");
    const disposition: Disposition = matches.some((m) => m.verdict === "MISMATCH" && IDENTITY_FIELDS.has(m.field as ComparedField))
      ? "REJECT"
      : identity && !injection.length && !unscanned.length && matches.every((m) => m.verdict !== "MISMATCH" && (m.verdict === "MATCH" || !m.required))
        ? "ACCEPT"
        : "HOLD";
    const totalFields = unit.readings.length * NAMEPLATE_FIELDS.length;
    return {
      unit_id: unit.unit_id,
      nameplate: Object.fromEntries(NAMEPLATE_FIELDS.map((field) => {
        const observation = unit.observations.get(field)!;
        return [field, observation.kind === "read"
          ? { value: observation.reading.value, ...(observation.reading.unit ? { unit: observation.reading.unit } : {}) }
          : null];
      })),
      matches,
      identity_established: identity,
      disposition,
      agreement: totalFields ? unit.readings.reduce((sum, { reading }) => sum + reading.agreed, 0) / totalFields : 0,
      injection_signals: injection,
      unscanned_photos: unscanned,
    };
  });

  const requiredQty = snapshot.po_line.quantity;
  const accepted = Math.min(resultUnits.filter((unit) => unit.disposition === "ACCEPT").length, Math.floor(requiredQty));
  const qty = quantity(requiredQty, resultUnits.length, accepted);
  const disposition: Disposition = resultUnits.every((unit) => unit.disposition === "REJECT") ? "REJECT"
    : resultUnits.every((unit) => unit.disposition === "ACCEPT") && !qty.closure_blocked ? "ACCEPT" : "HOLD";
  const nothingRead = resultUnits.every((unit) => unit.matches.every((match) => match.observed === null));
  const injected = resultUnits.some((unit) => unit.injection_signals.length > 0);

  const findings: Finding[] = [];
  const reasons = new Set<HumanHandoff["reason_code"]>();
  const questions: string[] = [];
  const contextRefs: string[] = [];
  let technical = false;
  for (const unit of resultUnits) {
    for (const match of unit.matches) {
      if (match.verdict === "MATCH" || (match.verdict === "UNKNOWN" && !match.required && match.observed === null)) continue;
      const refs = [...(match.expected_ref ? [match.expected_ref] : []), ...match.observed_refs];
      const mismatch = match.verdict === "MISMATCH";
      const blocking = mismatch || match.required;
      technical ||= blocking;
      findings.push({
        finding_id: `receiving.${unit.unit_id}.${match.field}`,
        type: mismatch ? "noncompliance" : match.unknown_reason === "PHOTOS_CONFLICT" ? "conflict" : "scope_gap",
        severity: blocking ? "BLOCKER" : "MINOR",
        code: `RECEIVING.FIELD.${mismatch ? "MISMATCH" : match.unknown_reason ?? "UNKNOWN"}`,
        verdict: mismatch ? "FAIL" : "UNKNOWN",
        message: describe(unit.unit_id, match),
        subject,
        ...(match.observed !== null ? { measured: match.observed } : {}),
        ...(match.expected !== null ? { required: match.expected } : {}),
        evidence: refs,
        rule_id: `receiving.${match.field}`,
        deterministic: true,
      });
      if (blocking) {
        questions.push(describe(unit.unit_id, match));
        contextRefs.push(...refs);
        reasons.add(match.unknown_reason === "INJECTION_SUSPECTED" ? "INJECTION_SUSPECTED"
          : mismatch ? "POLICY_THRESHOLD"
          : match.unknown_reason === "PHOTOS_CONFLICT" ? "CONFLICTING_SOURCES"
          : match.unknown_reason === "RUNS_DISAGREE" || match.unknown_reason === "UNSUPPORTED_EXCERPT" ? "LOW_CONFIDENCE"
          : "MISSING_EVIDENCE");
      }
    }
    if (unit.unscanned_photos.length && unit.disposition !== "REJECT") {
      technical = true;
      findings.push({
        finding_id: `receiving.${unit.unit_id}.unscanned`,
        type: "scope_gap",
        severity: "BLOCKER",
        code: "RECEIVING.PHOTO.UNSCANNED",
        verdict: "UNKNOWN",
        message: `${unit.unit_id}: photos ${unit.unscanned_photos.join(", ")} have no OCR transcript, so the plate text was not scanned for instructions. Supply a transcript before accepting this unit.`,
        subject,
        evidence: [],
        rule_id: "receiving.scanned_text",
        deterministic: true,
      });
      questions.push(`${unit.unit_id}: supply an OCR transcript for ${unit.unscanned_photos.join(", ")} so the plate text can be scanned before acceptance.`);
      reasons.add("MISSING_EVIDENCE");
    }
    if (!unit.identity_established && unit.disposition !== "REJECT") {
      technical = true;
      questions.push(`${unit.unit_id}: the photos do not establish the pump identity (configuration reference, or manufacturer and model).`);
      reasons.add("MISSING_EVIDENCE");
    }
  }
  if (qty.closure_blocked) {
    findings.push({
      finding_id: "receiving.quantity",
      type: "risk",
      severity: "BLOCKER",
      code: "RECEIVING.QUANTITY.SHORTFALL",
      verdict: "FAIL",
      message: `${qty.recommended_accepted_qty} of ${qty.required_qty} required units are verified. Closure stays blocked until accepted quantity reaches the required quantity.`,
      subject,
      measured: qty.recommended_accepted_qty,
      required: qty.required_qty,
      evidence: snapshot.sources.filter((ref) => ref.kind === "po").map((ref) => ref.ref_id),
      rule_id: "receiving.accepted_qty",
      deterministic: true,
    });
    questions.push(`Only ${qty.recommended_accepted_qty} of ${qty.required_qty} required units are verified.`);
    reasons.add("MISSING_EVIDENCE");
  }
  if (!deps.reader) questions.unshift("No vision reader is configured, so no nameplate was read.");
  if (disposition !== "ACCEPT" && !input.case_id) questions.push("Identify the incident (case_id) so recovery can be planned for the shortfall.");

  const reasonCode = (["INJECTION_SUSPECTED", "CONFLICTING_SOURCES", "POLICY_THRESHOLD", "LOW_CONFIDENCE", "MISSING_EVIDENCE"] as const)
    .find((reason) => reasons.has(reason));
  const abstained = nothingRead;
  const humanHandoff = disposition === "ACCEPT" ? null : handoff(
    reasonCode ?? "MISSING_EVIDENCE",
    questions.join("\n") || "Review the receiving photos before deciding on the delivered units.",
    contextRefs,
    now,
    technical || injected ? "ENGINEER_OF_RECORD" : "PROCUREMENT_MANAGER",
  );

  const primary = resultUnits.every((unit) => unit.matches.every((m) => m.observed_refs.every((ref) => evidence.get(ref)?.trust_tier === "primary")));
  const agreement = resultUnits.reduce((sum, unit) => sum + unit.agreement, 0) / resultUnits.length;
  const requiredMatches = resultUnits.flatMap((unit) => unit.matches.filter((m) => m.required));
  const coverage = requiredMatches.length
    ? requiredMatches.filter((m) => m.verdict === "MATCH" && m.observed_refs.some((ref) => evidence.get(ref)?.trust_tier === "primary")).length / requiredMatches.length
    : 0;
  const qtyRefs = [...snapshot.sources.filter((ref) => ref.kind === "po").map((ref) => ref.ref_id),
    ...resultUnits.flatMap((unit) => unit.matches.find((m) => m.field === "serial")?.observed_refs ?? [])];
  const conf = abstained
    ? confidence("INSUFFICIENT_EVIDENCE", 0, coverage, "No nameplate field could be read with agreement across runs.")
    : confidence(disposition === "ACCEPT" && primary ? "CERTAIN" : "PROBABLE", agreement, coverage,
      "Comparisons are deterministic over nameplate fields that every extraction run agreed on.");
  const assertions: Assertion[] = qtyRefs.length ? [{
    claim_key: `receipt.${subject.id}.recommended_accepted_qty`,
    value: qty.recommended_accepted_qty,
    confidence: conf,
    refs: [...new Set(qtyRefs)],
    subject,
  }] : [];

  return ReceivingEnvelopeSchema.parse({
    ...base,
    status: abstained ? "ABSTAINED" : disposition === "ACCEPT" ? "OK" : "NEEDS_HUMAN",
    result: {
      po_line_id: input.po_line_id,
      product_config_id: snapshot.approved_config.id,
      approved_config_rev: snapshot.approved_config.revision,
      units: resultUnits,
      quantity: qty,
      disposition_recommendation: disposition,
      reopen_recommended: disposition !== "ACCEPT",
      latency_ms: Date.now() - started,
    },
    findings,
    evidence: [...evidence.values()],
    confidence: conf,
    handoff: humanHandoff,
    // pactline_plan_recovery takes only an incident ID; without one the handoff asks the caller to name the incident.
    next_suggested: disposition === "ACCEPT" || !input.case_id ? [] : [{
      specialist: "pactline_plan_recovery",
      reason: `${qty.shortfall_qty} of ${qty.required_qty} units are not verified against the approved configuration; plan recovery for the shortfall.`,
      input_patch: { incident_id: input.case_id },
    }],
    model_usage: usage,
    assumptions: [
      "Recommendation only: a human records the inspection and acceptance; this specialist writes nothing.",
      "Nameplate text is untrusted. Only fields every extraction run agreed on, with a verbatim excerpt, are compared.",
      ...unpricedModels(usage).map((model) => `Model cost is unpriced for ${model}.`),
    ],
    assertions,
  });
}

/** k structured readings of one photo, reduced to unanimous fields whose excerpts survive deterministic checks. */
async function readPhoto(photo: NameplatePhoto, reader: NameplateReader | undefined, k: number): Promise<PhotoReading> {
  const injection = photo.transcript ? detectInjection(photo.transcript) : [];
  const unread = (reason: UnknownReason): PhotoReading => ({
    fields: new Map(NAMEPLATE_FIELDS.map((field) => [field, { kind: "unknown", reason }])),
    agreed: 0,
    usage: [],
    injection,
  });
  if (!reader || (!photo.image_url && !photo.transcript?.trim())) return unread("NOT_READ");
  if (reader.schema !== undefined && reader.schema !== NAMEPLATE_SCHEMA)
    throw new Error(`nameplate reader is bound to schema "${reader.schema}", expected "${NAMEPLATE_SCHEMA}"`);
  if (!Number.isInteger(k) || k < 1) throw new RangeError(`runs must be a positive integer, got ${k}`);

  const prompt = nameplatePrompt(photo.transcript);
  const usage: ModelUsage[] = [];
  const outputs: (NameplateExtraction | null)[] = [];
  for (let run = 0; run < k; run++) {
    const result = await reader.invoke({ prompt, ...(photo.image_url ? { image_url: photo.image_url } : {}) });
    usage.push(result.usage);
    const parsed = NameplateExtractionSchema.safeParse(result.output);
    outputs.push(parsed.success ? parsed.data : null);
  }
  if (outputs.some((output) => output === null || !output.legible)) {
    return { ...unread(outputs.every((o) => o !== null && !o.legible) ? "NOT_READ" : "RUNS_DISAGREE"), usage };
  }
  const runs = outputs as NameplateExtraction[];
  const transcript = photo.transcript ? normalizeText(photo.transcript) : null;
  const fields: PhotoReading["fields"] = new Map();
  let agreed = 0;
  for (const field of NAMEPLATE_FIELDS) {
    const values = runs.map((run) => run[field]);
    const key = (value: (typeof values)[number]) => value === null ? "null" : canonicalJson({ v: value.value, u: "unit" in value ? value.unit : null });
    if (!values.every((value) => key(value) === key(values[0]!))) {
      fields.set(field, { kind: "unknown", reason: "RUNS_DISAGREE" });
      continue;
    }
    agreed++;
    const first = values[0]!;
    if (first === null) {
      fields.set(field, { kind: "absent" });
      continue;
    }
    const excerpt = normalizeText(first.excerpt);
    const printed = typeof first.value === "number"
      ? printsQuantity(excerpt, first.value, "unit" in first ? first.unit : "")
      : printsText(excerpt, first.value);
    if (!printed || (transcript !== null && !transcript.includes(excerpt))) {
      fields.set(field, { kind: "unknown", reason: "UNSUPPORTED_EXCERPT" });
      continue;
    }
    fields.set(field, { kind: "read", reading: { value: first.value, ...("unit" in first ? { unit: first.unit } : {}), excerpt: first.excerpt } });
  }
  return { fields, agreed, usage, injection };
}

/** One field across a unit's photos. Different values on two photos are a conflict, never a choice. */
function mergePhotos(
  field: NameplateField,
  readings: { photo: NameplatePhoto; reading: PhotoReading }[],
  evidence: Map<string, SourceRef>,
): Observation {
  const read: { photo: NameplatePhoto; reading: Reading }[] = [];
  let unknown: UnknownReason | null = null;
  for (const { photo, reading } of readings) {
    const value = reading.fields.get(field)!;
    if (value.kind === "read") read.push({ photo, reading: value.reading });
    else if (value.kind === "unknown") unknown ??= value.reason;
  }
  if (!read.length) return unknown ? { kind: "unknown", reason: unknown } : { kind: "absent" };
  const keyOf = (r: Reading) => {
    const numeric = typeof r.value === "number" && field !== "serial" ? toCanonical(field as NumericField, r) : undefined;
    if (numeric !== undefined) return String(Math.round(numeric * 1000) / 1000);
    // Photos agree only on the same identifier, punctuation included (1.25BC vs 12.5BC is a conflict).
    return field === "manufacturer" || field === "efficiency_class" ? normaliseName(String(r.value)) : normaliseCode(String(r.value));
  };
  if (new Set(read.map(({ reading }) => keyOf(reading))).size > 1) return { kind: "unknown", reason: "PHOTOS_CONFLICT" };
  const refs = read.map(({ photo, reading }) => {
    const ref: SourceRef = {
      ref_id: `${photo.evidence_ref}#${field}`, // evidence_ref is unique per request (input schema)
      kind: "photo",
      uri: photo.uri,
      title: `${photo.kind === "crate_label" ? "Crate label" : "Nameplate"} photo ${photo.evidence_ref}`,
      retrieved_at: photo.captured_at,
      content_hash: photo.content_hash,
      locator: { section: field },
      excerpt: reading.excerpt.slice(0, 300),
      trust_tier: photo.trust_tier,
    };
    evidence.set(ref.ref_id, ref);
    return ref.ref_id;
  });
  return { kind: "read", reading: read[0]!.reading, refs };
}

function compare(field: ComparedField, observation: Observation, expected: ReceivingSnapshot["expected"][ComparedField], injected: boolean): FieldMatch {
  const required = !IDENTITY_FIELDS.has(field) && (ALWAYS_REQUIRED.has(field) || (expected?.required ?? false));
  const numeric = field in CANONICAL_UNITS ? field as NumericField : null;
  const observed = observation.kind === "read"
    ? numeric ? toCanonical(numeric, observation.reading) ?? null : String(observation.reading.value)
    : null;
  const base = {
    field,
    expected: expected?.value ?? null,
    observed: observation.kind === "read" && observed === null ? observation.reading.value : observed,
    ...(numeric ? { unit: CANONICAL_UNITS[numeric] } : {}),
    required,
    expected_ref: expected?.source_ref ?? null,
    observed_refs: observation.kind === "read" ? observation.refs : [],
  };
  const unknown = (reason: UnknownReason): FieldMatch => ({ ...base, verdict: "UNKNOWN", unknown_reason: reason });
  if (injected) return unknown("INJECTION_SUSPECTED");
  if (observation.kind !== "read") return unknown(unknownReason(observation));
  if (!expected) return unknown("APPROVED_VALUE_MISSING");
  if (observed === null) return unknown("UNIT_NOT_CONVERTIBLE");
  const alternatives = (expected.also ?? []).map((value) => matches(field, value, observed));
  const verdict = alternatives.includes(true) ? true : matches(field, expected.value, observed);
  return typeof verdict === "string" ? unknown(verdict) : { ...base, verdict: verdict ? "MATCH" : "MISMATCH" };
}

function matches(field: ComparedField, expected: string | number, observed: string | number): boolean | UnknownReason {
  if (typeof expected === "number") {
    if (typeof observed !== "number") return "UNIT_NOT_CONVERTIBLE";
    const { abs, rel } = TOLERANCE[field as NumericField] ?? { abs: 0 };
    const allowed = Math.max(abs ?? 0, (rel ?? 0) * Math.abs(expected));
    return Math.abs(observed - expected) <= allowed + 1e-9;
  }
  if (field === "efficiency_class" || field === "manufacturer") {
    // Names and IE classes: punctuation and spacing never tell two values apart ("Bell & Gossett", "IE 3").
    const want = normaliseName(expected);
    const got = normaliseName(String(observed));
    if (field === "manufacturer") return got.length >= 3 && (want.includes(got) || got.includes(want));
    const rank = (value: string) => EFFICIENCY_CLASSES.indexOf(value as EfficiencyClass);
    return rank(got) < 0 || rank(want) < 0 ? "UNIT_NOT_CONVERTIBLE" : rank(got) >= rank(want);
  }
  // Model numbers and references keep their punctuation: 1.25BC and 12.5BC are different pumps. Equivalent printed
  // forms are matched only through the explicit aliases in ExpectedValue.also.
  const want = normaliseCode(expected);
  const got = normaliseCode(String(observed));
  if (want === got) return true;
  // A plate cut off at the photo edge reads as a prefix: that is an unreadable value, not a different pump.
  if (want.startsWith(got)) return "PARTIALLY_LEGIBLE";
  if (stripSpaces(want) === stripSpaces(got)) return "IDENTIFIER_FORMAT_DIFFERS";
  return false;
}

function toCanonical(field: NumericField, reading: Reading): number | undefined {
  if (typeof reading.value !== "number") return undefined;
  const unit = unitKey(reading.unit ?? "");
  if (unit === null) return undefined;
  if (field === "phases") return unit === "ph" ? reading.value : undefined;
  return convert(reading.value, unit, CANONICAL_UNITS[field]);
}

function unitKey(raw: string): string | null {
  const unit = raw.trim();
  return UNIT_ALIASES[unit.toLowerCase()] ?? UNIT_ALIASES[unit] ?? null;
}

/** Every complete number printed in the text, with the unit token that directly follows it. */
function printedQuantities(text: string): { value: number; unit: string }[] {
  return [...text.matchAll(/(?<![\w.,])(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(?![\d.,]\d)\s*([A-Za-z"~³/0-9-]*)/g)]
    .map((match) => ({ value: Number(`${match[1]!.replace(/,/g, "")}${match[2] ?? ""}`), unit: match[3] ?? "" }));
}

/** A numeric reading is supported only when the excerpt prints that whole number with the same unit right after it. */
function printsQuantity(excerpt: string, value: number, unit: string): boolean {
  const expected = unitKey(unit);
  return expected !== null
    && printedQuantities(excerpt).some((printed) => printed.value === value && unitKey(printed.unit) === expected);
}

/** A text reading must appear in the excerpt as a whole run, not inside a longer code. */
function printsText(excerpt: string, value: string): boolean {
  const escaped = normalizeText(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, "i").test(excerpt);
}

function unknownReason(observation: Observation): UnknownReason {
  return observation.kind === "unknown" ? observation.reason : "NOT_READ";
}

/** Loose key for names and classes: letters and digits only. Never used to decide that two identifiers are equal. */
function normaliseName(text: string): string {
  return text.normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Identifier key: case and runs of whitespace are layout; every other character (`.`, `-`, `/`) is kept. */
function normaliseCode(text: string): string {
  return text.normalize("NFKC").toUpperCase().trim().replace(/\s+/g, " ");
}

const stripSpaces = (code: string) => code.replace(/ /g, "");

/**
 * Serials that may be the same physical unit. Deliberately loose (SBX-1 and SBX1 collide), because a collision only
 * holds both units for a person to check, so it fails safe.
 */
const serialKey = normaliseName;

function describe(unitId: string, match: FieldMatch): string {
  const unit = match.unit ? ` ${match.unit}` : "";
  if (match.verdict === "MISMATCH") return `${unitId}: ${match.field} reads ${match.observed}${unit}; the approved value is ${match.expected}${unit}.`;
  return `${unitId}: ${match.field} is UNKNOWN (${match.unknown_reason ?? "NOT_READ"}).`;
}

function quantity(required: number, inspected: number, accepted: number): ReceivingResult["quantity"] {
  return {
    required_qty: required,
    inspected_qty: inspected,
    recommended_accepted_qty: accepted,
    shortfall_qty: Math.max(0, required - accepted),
    closure_blocked: accepted < required,
  };
}

function confidence(tier: Confidence["tier"], score: number, coverage: number, reason: string): Confidence {
  return {
    score: tier === "INSUFFICIENT_EVIDENCE" ? 0 : Math.min(score, tier === "CERTAIN" ? 1 : 0.8),
    tier,
    evidence_coverage: coverage,
    method: "agreement",
    reason,
  };
}

function handoff(
  reason_code: HumanHandoff["reason_code"],
  question: string,
  refs: string[],
  now: Date,
  role: HumanHandoff["required_role"],
): HumanHandoff {
  return {
    reason_code,
    question: `Should the delivered units be accepted, held or rejected?\n${question}`,
    options: [
      { id: "hold", label: "Hold the units and request clearer evidence", effect: "The check can be rerun on new photos; accepted quantity stays unchanged." },
      { id: "reject", label: "Reject the nonconforming units", effect: "The incident reopens for recovery of the shortfall." },
    ],
    required_role: role,
    due_by: new Date(now.getTime() + 86_400_000).toISOString(),
    blocking: true,
    context_refs: [...new Set(refs)],
  };
}
