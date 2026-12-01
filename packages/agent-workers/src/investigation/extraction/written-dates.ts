const MONTH =
  "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const ORDINAL = "(?:st|nd|rd|th)?";

const YEAR_FIRST = /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/g;
const MONTH_FIRST = new RegExp(`\\b${MONTH}\\.?[\\s-]+(\\d{1,2})${ORDINAL},?[\\s-]+(\\d{4})\\b`, "gi");
const DAY_FIRST = new RegExp(`\\b(\\d{1,2})${ORDINAL}(?:\\s+of)?[\\s-]+${MONTH}\\.?,?[\\s-]+(\\d{4})\\b`, "gi");
const NUMERIC = /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/g;

const monthNumber = (name: string): number =>
  ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(name.slice(0, 3).toLowerCase()) + 1;

function iso(year: number, month: number, day: number): string | null {
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return d.toISOString().slice(0, 10);
}

/**
 * Every calendar date written unambiguously in `text`, as YYYY-MM-DD.
 *
 * Recognised: `2027-01-07`, `2027/01/07`, `Jan 7, 2027`, `January 7th 2027`, `7 January 2027`,
 * `7th of Jan. 2027`, `07-Jan-2027`, and numeric `DD/MM/YYYY` or `MM/DD/YYYY` only when the
 * reading is forced (one part > 12, or both parts equal). `01/07/2027` could be 7 Jan or 1 Jul,
 * so it is not verifiable and contributes no date rather than a guess. Two-digit years are ignored.
 */
export function writtenDates(text: string): Set<string> {
  const found = new Set<string>();
  const add = (value: string | null) => value && found.add(value);

  for (const [, y, m, d] of text.matchAll(YEAR_FIRST)) add(iso(Number(y), Number(m), Number(d)));
  for (const [, mon, d, y] of text.matchAll(MONTH_FIRST)) add(iso(Number(y), monthNumber(mon!), Number(d)));
  for (const [, d, mon, y] of text.matchAll(DAY_FIRST)) add(iso(Number(y), monthNumber(mon!), Number(d)));
  for (const [, a, b, y] of text.matchAll(NUMERIC)) {
    const first = Number(a);
    const second = Number(b);
    if (first === second || second > 12) add(iso(Number(y), first, second));
    else if (first > 12) add(iso(Number(y), second, first));
  }
  return found;
}

export const dateAppearsIn = (isoDate: string, text: string): boolean => writtenDates(text).has(isoDate);
