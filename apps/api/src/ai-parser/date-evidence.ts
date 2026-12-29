import { zagrebDateKey } from "../common/zagreb-time";

const months: Record<string, number> = {
  sijecanj: 1, sijecnja: 1, veljaca: 2, veljace: 2, ozujak: 3, ozujka: 3,
  travanj: 4, travnja: 4, svibanj: 5, svibnja: 5, lipanj: 6, lipnja: 6,
  srpanj: 7, srpnja: 7, kolovoz: 8, kolovoza: 8, rujan: 9, rujna: 9,
  listopad: 10, listopada: 10, studeni: 11, studenog: 11, studenoga: 11,
  prosinac: 12, prosinca: 12,
};

/** Poster shorthand ("13. stu 2026."). Several of these are also ordinary
 *  words (`svi`, `tra`, `lis`), so a trailing dot or a year is required. */
const shortMonths: Record<string, number> = {
  sij: 1, velj: 2, ozu: 3, tra: 4, svi: 5, lip: 6,
  srp: 7, kol: 8, ruj: 9, lis: 10, stu: 11, pro: 12,
};

/** Club and festival posters in Osijek are often typeset in English
 *  ("THURSDAY | 12/NOV/2026"). The model reads them fine; it was this gate,
 *  knowing only Croatian months, that threw the date away. */
const englishMonths: Record<string, number> = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4,
  may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8,
  september: 9, sept: 9, sep: 9, october: 10, oct: 10,
  november: 11, nov: 11, december: 12, dec: 12,
};

const fold = (text: string) => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const monthNames = Object.keys(months).join("|");
const shortNames = Object.keys(shortMonths).join("|");
const DASH = "[-–—]";
/** A range is a dash or the Croatian "od 27. do 30.": the same span in words. */
const RANGE = `(?:${DASH}|do\\b)`;

const written = new RegExp(`\\b(\\d{1,2})\\.?\\s+(${monthNames})\\b(?:\\s+(20\\d{2})\\.?)?`, "gi");
const writtenShort = new RegExp(`\\b(\\d{1,2})\\.?\\s*(${shortNames})(?:\\.(?:\\s*(20\\d{2})\\.?)?|\\s+(20\\d{2})\\.?)`, "gi");
const numeric = /\b(\d{1,2})\.\s*(\d{1,2})\.(?:\s*(20\d{2})\.?)?/g;
const slashed = /\b(\d{1,2})[/](\d{1,2})(?:[/](20\d{2}))?\b/g;
const dashed = /\b(\d{1,2})-(\d{1,2})-(20\d{2})\b/g;
const iso = /\b(20\d{2})-(\d{2})-(\d{2})\b/g;

/** Ranges share one month: "13.–29. studenoga 2026.", "3.-4.7.2026." Without
 *  this the opening day carries no month of its own and looks unsupported. */
// The lookbehind keeps the day of an earlier full date ("12.10.-13.10.2026")
// from being read as the start of a range.
const writtenRange = new RegExp(`(?<![\\d.])(\\d{1,2})\\.?\\s*${RANGE}\\s*(\\d{1,2})\\.?\\s+(${monthNames})\\b(?:\\s+(20\\d{2})\\.?)?`, "gi");
const numericRange = new RegExp(`(?<![\\d.])(\\d{1,2})\\.?\\s*${RANGE}\\s*(\\d{1,2})\\.\\s*(\\d{1,2})\\.(?:\\s*(20\\d{2})\\.?)?`, "g");
/** "12.10.-13.10.2027.", "30.12.-2.1." — a year at the end also dates the
 *  opening day (the year before, when the span crosses the new year). */
const numericSpan = new RegExp(`(?<![\\d.])(?<!\\bdo\\s{0,3})(\\d{1,2})\\.\\s*(\\d{1,2})\\.\\s*${RANGE}\\s*(\\d{1,2})\\.\\s*(\\d{1,2})\\.(?:\\s*(20\\d{2})\\.?)?`, "g");
/** "od 28. studenoga do 3. prosinca", "30. prosinca 2026. – 2. siječnja 2027.":
 *  each end has its own month, and either may carry the year. Neither span
 *  starts at a date that itself follows "do": "prijave do 5. prosinca do
 *  1. siječnja" is a deadline and a second date, not four weeks of events. */
const writtenSpan = new RegExp(`(?<![\\d.])(?<!\\bdo\\s{0,3})(\\d{1,2})\\.?\\s+(${monthNames})\\b(?:\\s+(20\\d{2})\\.?)?\\s*${RANGE}\\s*(\\d{1,2})\\.?\\s+(${monthNames})\\b(?:\\s+(20\\d{2})\\.?)?`, "gi");

/** "22., 23. i 24. siječnja 2027.": every day of a list takes the month and
 *  year written once at its end. Bare numbers need the "i" before the last day,
 *  so the hall in "Dvorana 5, 20. siječnja" is not read as a day.
 *  No month has more days than the bound; without it a page of numbers takes minutes. */
const LISTED_DAYS = "(?<![\\d.]\\s{0,3})((?:\\d{1,2}\\.?\\s*,\\s*){0,31}\\d{1,2}(?:\\.?\\s*(?:\\bi\\b|\\bte\\b|&)|\\.\\s*,)\\s*\\d{1,2})";
const writtenList = new RegExp(`${LISTED_DAYS}\\.?\\s+(${monthNames})\\b(?:\\s+(20\\d{2})\\.?)?`, "gi");
const numericList = new RegExp(`${LISTED_DAYS}\\.\\s*(\\d{1,2})\\.(?:\\s*(20\\d{2})\\.?)?`, "g");

/** Longest first, so "sept" is not consumed as "sep" and "march" as "mar". */
const englishNames = Object.keys(englishMonths).sort((a, b) => b.length - a.length).join("|");
/** An alphabetic month makes the order unambiguous, so both are accepted:
 *  "12/NOV/2026" and "NOV/12/2026" mean the same day. A bare month word with
 *  no day next to it stays unread — "march of the penguins" is not a date. */
const englishDayFirst = new RegExp(`\\b(\\d{1,2})\\s*[/\\s-]\\s*(${englishNames})\\b(?:\\s*[/\\s,-]\\s*(20\\d{2}))?`, "gi");
const englishMonthFirst = new RegExp(`\\b(${englishNames})\\s*[/\\s-]\\s*(\\d{1,2})\\b(?:\\s*[/\\s,-]\\s*(20\\d{2}))?`, "gi");

/** "start 5 pm", "doors 5PM", "11.30pm", "8 a.m." — the 24-hour pattern below
 *  reads none of these, and would misread "11.30pm" as 11:30. */
const meridiem = /\b(1[0-2]|0?[1-9])(?:[:.]([0-5]\d))?\s*([ap])\.?\s?m\.?(?![a-z])/gi;

const datePatterns = [iso, numericSpan, numericRange, numericList, numeric, slashed, dashed, writtenSpan, writtenRange, writtenList, written, writtenShort, englishDayFirst, englishMonthFirst];

/** How far back a yearless date may fall before it is read as next year's.
 *  A poster printed in December announcing "5. siječnja" means the January
 *  a few weeks ahead, not the one eleven months gone — that one would be
 *  dropped as a past event and the listing would disappear silently. Six
 *  months keeps every ordinary "last month" reading in the current year. */
const ROLLOVER_MONTHS = 6;

/** Every day of a range is stated ("13.–15." states the 14th), up to this
 *  many days; a longer or reversed span keeps its two ends only. */
const MAX_RANGE_DAYS = 62;
const DAY_MS = 86_400_000;

function assumedYear(currentYear: string, month: number, day: number, now: Date): string {
  const candidate = `${currentYear}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const today = zagrebDateKey(now);
  if (candidate >= today) return currentYear;
  const cutoff = new Date(`${today}T12:00:00Z`);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - ROLLOVER_MONTHS);
  return candidate >= cutoff.toISOString().slice(0, 10) ? currentYear : String(+currentYear + 1);
}

export function sourceDates(text: string, now = new Date()): string[] {
  const { dated, assumed } = collectDates(text, now);
  const dayMonths = new Set([...dated].map((key) => key.slice(5)));
  for (const key of assumed) if (!dayMonths.has(key.slice(5))) dated.add(key);
  return [...dated].sort();
}

/** Only the days the text dates with a year of their own, a range's days
 *  included. A day written without a year is not here: its year would be a
 *  guess, and a guess is not evidence for anything. */
export function explicitlyDatedDays(text: string): string[] {
  return [...collectDates(text, new Date()).dated].sort();
}

/** "12.veljače": the space people leave out. */
const glued = new RegExp(`((?<!\\d)\\d{1,2}\\.)(?=(?:${monthNames})\\b)`, "gi");
/** "otvara se 15. siječnja i trajat će do 12. veljače 2027.": one span, told in a sentence. */
const lasting = new RegExp(`(\\d{1,2}\\.\\s*(?:${monthNames}|\\d{1,2}\\.)(?:\\s*20\\d{2}\\.?)?)\\s*,?\\s+(?:i|te|a)\\s+(?:traj\\p{L}*(?:\\s+ce)?|ostaje?\\s+otvoren\\p{L}*|moze\\s+se\\s+(?:po|raz)gledati)\\s+(?:sve\\s+)?do\\s`, "giu");

function collectDates(text: string, now: Date): { dated: Set<string>; assumed: Set<string> } {
  const folded = fold(text);
  // Every date has a digit, and most lines of a page have none.
  if (!/\d/.test(folded)) return { dated: new Set(), assumed: new Set() };
  // "23. siječnja 1934." is history: read without its year it would be next January.
  const normalized = folded.replace(/\d{1,2}\s*\.\s*(?:\d{1,2}\s*\.|\p{L}+)\s*1[5-9]\d{2}(?=\.|\s*god|\s*[),;–-]|\s*$)/gimu, " ")
    .replace(glued, "$1 ").replace(lasting, "$1 do ");
  const year = zagrebDateKey(now).slice(0, 4);
  // A day written without a year is only assumed to fall in the current one;
  // the same day dated elsewhere in the text wins over that assumption.
  const dated = new Set<string>();
  const assumed = new Set<string>();
  // Days a yearless span has already dated: the same day read again on its
  // own ("30. prosinca" inside "30. prosinca do 2. siječnja") must not get a
  // second, guessed year of its own.
  const spanned = new Set<string>();
  const add = (y: string | undefined, m: number, d: number): string | undefined => {
    if (!m || !d) return undefined;
    if (!y && spanned.has(`${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`)) return undefined;
    const key = `${y || assumedYear(year, m, d, now)}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const date = new Date(`${key}T12:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== key) return undefined;
    (y ? dated : assumed).add(key);
    return key;
  };
  const addRange = (y: string | undefined, from: [number, number], to: [number, number]) => {
    const first = add(y, from[0], from[1]);
    const last = add(y, to[0], to[1]);
    if (!first || !last || first >= last) return;
    const end = Date.parse(`${last}T12:00:00Z`);
    if ((end - Date.parse(`${first}T12:00:00Z`)) / DAY_MS > MAX_RANGE_DAYS) return;
    for (let t = Date.parse(`${first}T12:00:00Z`) + DAY_MS; t < end; t += DAY_MS) (y ? dated : assumed).add(new Date(t).toISOString().slice(0, 10));
  };
  /** A span whose ends name their own months. Without a year on either end
   *  the closing day's year is assumed, and an opening month later than the
   *  closing one is the year before: "30. prosinca do 2. siječnja". */
  const addSpan = (fromYear: string | undefined, from: [number, number], toYear: string | undefined, to: [number, number]) => {
    if (!from[0] || !to[0]) return;
    const crosses = to[0] < from[0] ? 1 : 0;
    // With no year at all, the closing day is dated first: read in January,
    // "30. prosinca do 2. siječnja" is the run that is ending now, and the
    // opening day alone would be pushed to next December.
    const closing = toYear || (fromYear ? String(+fromYear + crosses) : assumedYear(year, to[0], to[1], now));
    const first = fromYear || String(+closing - crosses);
    const last = closing;
    const target = fromYear || toYear ? dated : assumed;
    const key = (y: string, [m, d]: [number, number]) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const [a, b] = [key(first, from), key(last, to)];
    const [start, end] = [Date.parse(`${a}T12:00:00Z`), Date.parse(`${b}T12:00:00Z`)];
    // Impossible days ("31.11.") and reversed or overlong spans state nothing beyond their ends.
    if (!Number.isFinite(start) || !Number.isFinite(end) || new Date(start).toISOString().slice(0, 10) !== a || new Date(end).toISOString().slice(0, 10) !== b) return;
    if (start > end || (end - start) / DAY_MS > MAX_RANGE_DAYS) return;
    for (let t = start; t <= end; t += DAY_MS) {
      const day = new Date(t).toISOString().slice(0, 10);
      target.add(day);
      if (target === assumed) spanned.add(day.slice(5));
    }
  };
  for (const match of normalized.matchAll(iso)) add(match[1], +match[2], +match[3]);
  for (const match of normalized.matchAll(numericSpan)) addSpan(undefined, [+match[2], +match[1]], match[5], [+match[4], +match[3]]);
  for (const match of normalized.matchAll(writtenSpan)) addSpan(match[3], [months[match[2]], +match[1]], match[6], [months[match[5]], +match[4]]);
  for (const match of normalized.matchAll(numericRange)) addRange(match[4], [+match[3], +match[1]], [+match[3], +match[2]]);
  const addList = (y: string | undefined, month: number, days: string) => { for (const day of days.match(/\d+/g) ?? []) add(y, month, +day); };
  for (const match of normalized.matchAll(numericList)) addList(match[3], +match[2], match[1]);
  for (const match of normalized.matchAll(writtenList)) addList(match[3], months[match[2]], match[1]);
  for (const match of normalized.matchAll(numeric)) add(match[3], +match[2], +match[1]);
  for (const match of normalized.matchAll(slashed)) add(match[3], +match[2], +match[1]);
  for (const match of normalized.matchAll(dashed)) add(match[3], +match[2], +match[1]);
  for (const match of normalized.matchAll(writtenRange)) addRange(match[4], [months[match[3]], +match[1]], [months[match[3]], +match[2]]);
  for (const match of normalized.matchAll(written)) add(match[3], months[match[2]], +match[1]);
  for (const match of normalized.matchAll(writtenShort)) add(match[3] || match[4], shortMonths[match[2]], +match[1]);
  for (const match of normalized.matchAll(englishDayFirst)) add(match[3], englishMonths[match[2]], +match[1]);
  for (const match of normalized.matchAll(englishMonthFirst)) add(match[3], englishMonths[match[1]], +match[2]);
  return { dated, assumed };
}

/** Mask complete dates before considering clock tokens, including 12.10.2026
 * and yearless 12.10. Dotted values without a final dot need time context when
 * they could also mean day/month (12.10). */
/** "U trajanju od 5 sati", "traje 2 h": how long, not when. "Traje od 10 do 18 sati" says when. */
const LASTING = /\btraj(?:anj\w{1,3}|e|u|at ce)(?:\s{0,3}:)?\s{1,3}(?:(?:oko|cca|otprilike|ukupno)\s{1,3})?\d{1,2}(?:[.,:]\d{1,2})?\s{0,3}(?:h|sat[ai]?)\b(?!\s{0,3}(?:do\b|[-–]))|\btrajanj\w{1,3}(?:\s{0,3}:)?\s{1,3}od\s{1,3}\d{1,2}(?:[.,:]\d{1,2})?\s{0,3}(?:h|sat[ai]?)\b(?!\s{0,3}(?:do\b|[-–]))/gi;
export function sourceTimes(text: string): string[] {
  const folded = fold(text);
  if (!/\d/.test(folded)) return [];
  const dateless = datePatterns.reduce((value, pattern) => value.replace(pattern, " "), folded).replace(LASTING, " ");
  const times: string[] = [];
  // 12-hour clocks resolve first, then drop out of the text: left in place,
  // "11.30pm" would also match the 24-hour pattern and add a wrong 11:30.
  for (const match of dateless.matchAll(meridiem)) {
    const hour = +match[1] % 12 + (match[3].toLowerCase() === "p" ? 12 : 0);
    times.push(`${String(hour).padStart(2, "0")}:${match[2] || "00"}`);
  }
  const masked = dateless.replace(meridiem, " ");
  // "od 10 do 18 sati", "10-18 h": the hour word belongs to both numbers.
  // Read first, so the opening hour comes before the closing one.
  // Not after ":", "." or ",": the minutes of "10:00 do 18 sati" are not an hour.
  const hourRange = new RegExp(`(?<![\\w:.,])([01]?\\d|2[0-3])\\s*${RANGE}\\s*([01]?\\d|2[0-3])\\s*(?:h|sat[ia]?)\\b`, "gi");
  for (const match of masked.matchAll(hourRange)) times.push(`${match[1].padStart(2, "0")}:00`, `${match[2].padStart(2, "0")}:00`);
  // "u 17 i 20 h": two performances, and one hour word for both.
  for (const match of masked.matchAll(/(?<![\w:.,])([01]?\d|2[0-3])\s{0,3}(?:i|ili|te|\/)\s{0,3}(?:[01]?\d|2[0-3])\s{0,3}(?:h|sati|sat)\b/gi)) times.push(`${match[1].padStart(2, "0")}:00`);
  // "u 23 sata": after two, three and four the hour word ends in -a. Without "u" the small ones are how long something lasts.
  for (const match of masked.matchAll(/\b(0?[234]|2[23])\s{0,3}sata\b/gi)) if ((+match[1] > 20 ? /\b(?:u|od|do|oko|iza|nakon|poslije)\s{1,3}$/ : /\bu\s{1,3}$/).test(masked.slice(Math.max(0, match.index! - 12), match.index))) times.push(`${match[1].padStart(2, "0")}:00`);
  const pattern = /\b([01]?\d|2[0-3])(?:(:|\.|,)([0-5]\d)(\s*(?:h|sati|sat))?|\s*(h|sati|sat))\b/gi;
  for (const match of masked.matchAll(pattern)) {
    // "19,30 h" is a clock; "12,50" alone is as likely a price. A comma needs
    // the hour word after it or "u/od/do" before it.
    if (match[2] === "," && !match[4]) {
      const before = masked.slice(Math.max(0, match.index! - 15), match.index);
      const after = masked.slice(match.index! + match[0].length);
      if (!/(?:\bu|\bod|\bdo|pocetkom|vrijeme\s*:)\s*$/.test(before)) continue;
      // "u širini od 1,50 metara": a measure.
      if (/^\s*(?:(?:do|[-–—])\s*\d{1,4}(?:,\d{1,2})?\s*)?(?:%|posto\b|(?:k|c|m)?m2?\b|met(?:ar|r[aei])\w*|kilomet\w*|kg\b|kilogram\w*|t\b|ton[aeu]\b|l\b|litr\w*|ha\b|hektar\w*|milij\w*|tisu\w*)/.test(after)) continue;
      // "od 12,50 EUR", "od 10,00 do 15,00 kn": prices read the same way.
      if (/^\s*(?:(?:do|[-–—])\s*\d{1,4}(?:,\d{1,2})?\s*)?(?:eur(?:a|o|i)?\b|€|kn\b|kun[aeiu]?\b|hrk\b)/.test(after)) continue;
    }
    if (match[2] === "." && !match[4] && +match[1] <= 31 && +match[3] >= 1 && +match[3] <= 12) {
      const before = masked.slice(Math.max(0, match.index! - 15), match.index);
      const after = masked.slice(match.index! + match[0].length);
      if (!/(?:u|od|do|vrijeme\s*:)\s*$/.test(before) && !/^\s*(?:h|sat)/.test(after)) continue;
    }
    times.push(`${match[1].padStart(2, "0")}:${match[3] || "00"}`);
  }
  return [...new Set(times)];
}

/** "17:30 – 19:00" states a start and an end; "20:00 ili 21:00" states two
 *  candidate starts. Only the first kind lets the opening time be taken
 *  without asking the model which one it meant. */
export function isTimeRange(text: string): boolean {
  return new RegExp(`\\d\\s*(?::|\\.)?\\s*\\d*\\s*${RANGE}\\s*\\d`).test(fold(text));
}

/** Date-only listings and assumed years need attention even when required
 * fields are structurally present in the legacy candidate contract. */
export function candidateNeedsReview(candidate: { missingFields: string[]; warnings: string[] }): boolean {
  return candidate.missingFields.length > 0 || candidate.warnings.some((warning) => /vrijeme|datum|godin|raspored|termin|promjen.*sata/i.test(warning));
}

/** Wording that takes days out of a stated run (folded, so no diacritics). */
const EXCLUSION = /\b(?:osim|izuzev|nema\s+(?:predstav|program|izvedb|projekcij|koncert)|ne\s+(?:radi|igra|odrzava)|zatvoren|otkazan|pauza|bez\s+(?:predstav|program|izvedb))/;

/**
 * A quote the model wrote in its own words, not copied from the source: each
 * night of "od 27. do 30. prosinca" comes back as "27. prosinca", "28.
 * prosinca"… It is evidence only when it names at least one date (or time),
 * and every one it names is a date (or time) the source itself states. A day
 * outside the range, a year the source does not give, or an hour it never
 * mentions is still not, and nor is any day of a run the source shortens
 * with an exclusion ("osim", "nema predstave").
 */
/**
 * The dates a quote names, read in the source's context. A quote without a
 * year of its own takes the year the source gives that day: read in January,
 * "31. prosinca" out of "od 30. prosinca do 2. siječnja" is the 31st just
 * gone, not next December's. A day the source states with a year, in several
 * years, or not at all keeps the year it would have on its own.
 */
export function quoteDates(quote: string, source: string, now = new Date()): string[] {
  const own = sourceDates(quote, now);
  if (/20\d{2}/.test(quote)) return own;
  // Only days the source itself writes without a year: their year comes from
  // the source's own context (a run across the new year). A day the source
  // dates explicitly stays a separate fact, so a contradicting year is still
  // flagged by the plausibility check, not silently taken over (AI-1).
  const { dated, assumed } = collectDates(source, now);
  const stated = [...assumed].filter((key) => !dated.has(key));
  return [...new Set(own.map((day) => {
    const same = stated.filter((key) => key.slice(5) === day.slice(5));
    return same.length === 1 ? same[0] : day;
  }))].sort();
}

export function quoteStatedBySource(quote: string, source: string, kind: "date" | "time", now = new Date()): boolean {
  // "od 27. do 30. prosinca, osim utorka": the range's days are no longer all
  // stated, and reading which ones drop out is the model's job, not this
  // gate's. Such a source gets the verbatim rule back.
  if (kind === "date" && EXCLUSION.test(fold(source))) return false;
  const quoted = kind === "date" ? quoteDates(quote, source, now) : sourceTimes(quote);
  if (!quoted.length) return false;
  const stated = new Set(kind === "date" ? sourceDates(source, now) : sourceTimes(source));
  return quoted.every((value) => stated.has(value));
}
