export const PUMP_MANUFACTURERS = ["BELL_GOSSETT", "TACO"] as const;
export type PumpManufacturer = (typeof PUMP_MANUFACTURERS)[number];

export const PUMP_MODEL_FIELDS = ["manufacturer", "series", "model", "suctionIn", "dischargeIn", "impellerIn"] as const;
export type PumpModelField = (typeof PUMP_MODEL_FIELDS)[number];

/** `MFR/SERIES/MODEL/SUCTIONxDISCHARGExIMPELLER`, with `?` for every unresolved part. */
export type CanonicalModelKey = string & { readonly _brand: "CanonicalModelKey" };

export interface CanonicalPumpModel {
  raw: string;
  /** UNKNOWN: no manufacturer, series or model was recognised. COMPLETE: every field resolved without contradiction. */
  status: "COMPLETE" | "PARTIAL" | "UNKNOWN";
  manufacturer: PumpManufacturer | null;
  series: string | null;
  model: string | null;
  suctionIn: number | null;
  dischargeIn: number | null;
  impellerIn: number | null;
  /** Fields that are absent or contradictory, in PUMP_MODEL_FIELDS order. */
  unresolved: PumpModelField[];
  /** Fields whose sources disagreed; such a field is null rather than either value. */
  conflicts: PumpModelField[];
  key: CanonicalModelKey;
}

/** Facts held outside the model string, e.g. the configuration's trim or a dimension drawing's connection sizes. */
export interface PumpModelFacts {
  manufacturer?: string;
  series?: string;
  suctionIn?: number;
  dischargeIn?: number;
  impellerIn?: number;
}

const NUM = String.raw`\d+(?:\.\d+)?(?:(?:-|\s)\d+\/\d+)?`;
const TRIM = new RegExp(String.raw`(?:(${NUM})\s*(?:"|IN\.?|INCH(?:ES)?)?\s*(?:IMPELLER|IMP\.?|TRIM|DIA\.?)(?![A-Z]))|(?:(?:IMPELLER|TRIM)\s*(?:DIA\.?)?\s*[:=]?\s*(${NUM}))`, "g");
const CONNECTIONS = new RegExp(String.raw`(${NUM})\s*(?:"|IN\.?)?\s*[X×]\s*(${NUM})(?!\s*[A-Z]{2}\b)`, "g");
const BG_MODEL = new RegExp(String.raw`(?<![\d.])(${NUM})\s*([A-E]{2})(?![A-Z])`, "g");
const TACO_FI = /\bFI\s*-?\s*(\d{2})(\d{2})([A-Z]?)(?![A-Z0-9])/g;
const E1510 = /\bE\s*-?\s*1510\b/;
const SERIES_MANUFACTURER: Readonly<Record<string, PumpManufacturer>> = { FI: "TACO", "e-1510": "BELL_GOSSETT" };

/** Taco FI discharge size codes, read from the first two digits of the model number (FI1206D: 12 = 1-1/4 in). */
const TACO_DISCHARGE_IN: Readonly<Record<string, number>> = { "12": 1.25, "15": 1.5, "20": 2, "25": 2.5, "30": 3, "40": 4, "50": 5, "60": 6, "80": 8 };

/**
 * Canonicalises a centrifugal pump model string. Fields the text and facts do not state stay null and are
 * listed as unresolved; nothing is inferred from catalogue knowledge beyond the model number's own encoding.
 */
export function canonicalizePumpModel(raw: string, facts: PumpModelFacts = {}): CanonicalPumpModel {
  let text = normalize([facts.manufacturer, facts.series, raw].filter(Boolean).join(" "));
  const conflicts = new Set<PumpModelField>();
  const merge = (field: PumpModelField, ...values: Array<number | null | undefined>): number | null => {
    const known = [...new Set(values.filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0))];
    if (known.length > 1) conflicts.add(field);
    return known.length === 1 ? known[0]! : null;
  };
  const single = <T>(field: PumpModelField, values: T[]): T | null => {
    const known = [...new Set(values)];
    if (known.length > 1) conflicts.add(field);
    return known.length === 1 ? known[0]! : null;
  };
  const take = (pattern: RegExp): RegExpMatchArray[] => {
    const found = [...text.matchAll(pattern)];
    text = text.replace(pattern, " ");
    return found;
  };

  const trims = take(TRIM).map((m) => parseSize(m[1] ?? m[2]!));

  const seriesNamed = new Set<string>();
  if (text.search(TACO_FI) >= 0) seriesNamed.add("FI");
  if (E1510.test(text)) seriesNamed.add("e-1510");
  if (facts.series?.trim()) seriesNamed.add(seriesOf(normalize(facts.series)));

  const named = new Set<PumpManufacturer | "UNRECOGNISED">(namedManufacturers(normalize(raw)));
  if (facts.manufacturer?.trim()) {
    const fromFacts = namedManufacturers(normalize(facts.manufacturer));
    if (fromFacts.length) fromFacts.forEach((m) => named.add(m));
    else named.add("UNRECOGNISED");
  }
  if (named.size) for (const s of seriesNamed) if (SERIES_MANUFACTURER[s]) named.add(SERIES_MANUFACTURER[s]);
  if (named.size > 1) conflicts.add("manufacturer");
  const only = named.size === 1 ? [...named][0]! : null;
  const manufacturer: PumpManufacturer | null = only === "BELL_GOSSETT" || only === "TACO" ? only : null;

  let series: string | null = null;
  let model: string | null = null;
  let modelDischarge: number | null = null;
  if (seriesNamed.size > 1) {
    conflicts.add("series");
    conflicts.add("model");
  } else if (seriesNamed.has("FI")) {
    series = "FI";
    model = single("model", take(TACO_FI).map((m) => `FI${m[1]}${m[2]}${m[3]}`));
    if (model) modelDischarge = TACO_DISCHARGE_IN[model.slice(2, 4)] ?? null;
  } else if (seriesNamed.has("e-1510") || (seriesNamed.size === 0 && manufacturer === "BELL_GOSSETT")) {
    if (seriesNamed.has("e-1510")) series = "e-1510";
    text = text.replace(E1510, " ");
    const sizes = take(BG_MODEL).map((m) => {
      const size = parseSize(m[1]!);
      return size === null ? null : `${formatSize(size)}${m[2]}`;
    });
    if (!sizes.includes(null)) model = single("model", sizes as string[]);
    if (model) modelDischarge = parseSize(model.slice(0, -2));
  }

  const connections = take(CONNECTIONS);
  const suctionIn = merge("suctionIn", ...connections.map((c) => parseSize(c[1]!)), facts.suctionIn);
  const dischargeIn = merge("dischargeIn", modelDischarge, ...connections.map((c) => parseSize(c[2]!)), facts.dischargeIn);
  const impellerIn = merge("impellerIn", ...trims, facts.impellerIn);

  const values: Record<PumpModelField, unknown> = { manufacturer, series, model, suctionIn, dischargeIn, impellerIn };
  const unresolved = PUMP_MODEL_FIELDS.filter((f) => values[f] === null);
  const status = manufacturer === null && series === null && model === null ? "UNKNOWN" : unresolved.length === 0 ? "COMPLETE" : "PARTIAL";
  const part = (v: string | number | null) => (v === null ? "?" : typeof v === "number" ? formatSize(v) : v);
  const key = `${part(manufacturer)}/${part(series)}/${part(model)}/${part(suctionIn)}x${part(dischargeIn)}x${part(impellerIn)}` as CanonicalModelKey;

  return { raw, status, manufacturer, series, model, suctionIn, dischargeIn, impellerIn, unresolved, conflicts: PUMP_MODEL_FIELDS.filter((f) => conflicts.has(f)), key };
}

const MANUFACTURER_NAMES: ReadonlyArray<[PumpManufacturer, RegExp]> = [
  ["BELL_GOSSETT", /\bB\s*&\s*G\b|\bBELL\s*(?:&|AND)\s*GOSSETT\b|\bXYLEM\b/],
  ["TACO", /\bTACO\b/],
];

/** Every manufacturer one source names; more than one is a contradiction, not a choice. */
function namedManufacturers(text: string): PumpManufacturer[] {
  return MANUFACTURER_NAMES.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
}

function normalize(text: string): string {
  return text
    .normalize("NFKC")
    .toUpperCase()
    .replace(/[″“”]/g, '"')
    .replace(/[‐-―]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

/** "1-1/4", "1 1/4" and "1.25" all read as 1.25; anything that is not a positive finite size reads as null. */
function parseSize(token: string): number | null {
  const mixed = /^(\d+)(?:-|\s)(\d+)\/(\d+)$/.exec(token.trim());
  const value = mixed ? Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]) : Number(token);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function seriesOf(text: string): string {
  return E1510.test(text) ? "e-1510" : /\bFI(?![A-Z])/.test(text) ? "FI" : "UNRECOGNISED";
}

function formatSize(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}
