import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CalibrationPairSchema, type CalibrationPair } from "../types.js";

const REQUIRED_COLUMNS = ["record_id", "label", "observed_date", "promised_lead_days", "actual_lead_days"] as const;
/** Optional redundant column; when present it must equal actual − promised. */
const ERROR_COLUMN = "error_days_actual_minus_promise";

const toInt = (raw: string): number => (/^-?\d+$/.test(raw) ? Number(raw) : Number.NaN);

/** Parses a promise/actual calibration CSV. Every row is Zod-validated; any malformed row throws with its line number. */
export function parseCalibrationCsv(text: string): CalibrationPair[] {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  const header = lines[0]?.split(",").map((h) => h.trim());
  if (!header) throw new Error("calibration CSV: empty input");
  const unknown = header.filter((h) => !(REQUIRED_COLUMNS as readonly string[]).includes(h) && h !== ERROR_COLUMN);
  const missing = REQUIRED_COLUMNS.filter((c) => !header.includes(c));
  if (unknown.length > 0 || missing.length > 0 || new Set(header).size !== header.length) {
    throw new Error(`calibration CSV header invalid (missing: [${missing.join(", ")}], unknown: [${unknown.join(", ")}])`);
  }
  const col = (name: string): number => header.indexOf(name);
  const seen = new Set<string>();

  return lines.slice(1).map((line, i) => {
    const lineNo = i + 2;
    const cells = line.split(",").map((c) => c.trim());
    if (cells.length !== header.length) throw new Error(`calibration CSV line ${lineNo}: expected ${header.length} cells, got ${cells.length}`);
    const cell = (name: string): string => cells[col(name)] ?? "";
    const parsed = CalibrationPairSchema.safeParse({
      record_id: cell("record_id"),
      label: cell("label"),
      observed_date: cell("observed_date"),
      promised_lead_days: toInt(cell("promised_lead_days")),
      actual_lead_days: toInt(cell("actual_lead_days")),
    });
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
      throw new Error(`calibration CSV line ${lineNo}: ${issues}`);
    }
    const pair = parsed.data;
    if (header.includes(ERROR_COLUMN) && toInt(cell(ERROR_COLUMN)) !== pair.actual_lead_days - pair.promised_lead_days) {
      throw new Error(`calibration CSV line ${lineNo}: ${ERROR_COLUMN} does not equal actual_lead_days − promised_lead_days`);
    }
    if (seen.has(pair.record_id)) throw new Error(`calibration CSV line ${lineNo}: duplicate record_id ${pair.record_id}`);
    seen.add(pair.record_id);
    return pair;
  });
}

const EVAL_DIR = fileURLToPath(new URL("../../../../../data/eval/lead-time/", import.meta.url));

/** Loads the repo's synthetic calibration and held-out sets. `heldout` is for scoring only — never fit on it. */
export function loadLeadTimeEvalData(dir: string = EVAL_DIR): { calibration: CalibrationPair[]; heldout: CalibrationPair[] } {
  const read = (file: string): CalibrationPair[] => parseCalibrationCsv(readFileSync(`${dir.replace(/[\\/]$/, "")}/${file}`, "utf8"));
  return { calibration: read("calibration.csv"), heldout: read("heldout.csv") };
}
