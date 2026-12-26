import { zagrebDateKey } from "../common/zagreb-time";

/**
 * A date as a page typesets it next to an entry: "Nedjelja, 20:00h 27.
 * prosinca 2026.", "30 Siječanj", "pro 25", "28.11.2026. u 17:00 -
 * 10.01.2027. u 22:00", "01/01/27 - 01/01/27 @ 20:00".
 *
 * Read only where a piece of text is nothing but a date, so the short and
 * swapped forms, which would be guesses inside a sentence, are safe here.
 */
export type DateField = {
  /** YYYY-MM-DD, both ends of a range. */
  day: string; until?: string;
  /** HH:MM */
  time?: string; endTime?: string;
  /** The page writes the year itself. */
  yearStated: boolean;
  /** The page calls it the day of publication. */
  posted: boolean;
};

const MONTHS = ["sij", "vel", "ozu", "tra", "svi", "lip", "srp", "kol", "ruj", "lis", "stu", "pro"];
/** Whole month names and their usual short forms, folded: "prosinca", "prosinac", "pro", "velj". */
const MONTH = "(sij(?:ecanj|ecnja|ec)?|vel(?:jac[ae]|j)?|ozu(?:jka|jak|j)?|tra(?:vanj|vnja|v)?|svi(?:banj|bnja|b)?|lip(?:anj|nja)?|srp(?:anj|nja)?|kol(?:ovoza|ovoz)?|ruj(?:an|na)?|lis(?:topada|topad|t)?|stu(?:denoga|denog|deni)?|pro(?:sinac|sinca|s)?)";
const TIME = "([01]?\\d|2[0-3])[:.]([0-5]\\d)(?:[:.][0-5]\\d)?";
const fold = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
const two = (value: number | string) => String(value).padStart(2, "0");

/** What may stand around a date without making it a sentence. */
const NOISE = /\b(?:ponedjelj(?:ak|ka)|utor(?:ak|ka)|srijed[au]|cetvrt(?:ak|ka)|pet(?:ak|ka)|subot[au]|nedjelj[aeu]|pon|uto|sri|cet|sub|ned|u|od|do|h|sat[ia]?|i|datum|kada|vrijeme|pocetak|odrzava se|objavljeno|azurirano|objava|trajanja)\b|[\s,.;:|@•·()[\]\-–—/⏰📅🗓🕐-🕧]+/gu;
const POSTED = /\b(?:objavljeno|objava|azurirano)\b/;

type Part = { at: number; length: number; year?: number; month: number; day: number };
const valid = (year: number, month: number, day: number) => {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};

/** In "27.12. 20h" the last number is the hour, not the year. */
function datesIn(text: string): Part[] {
  const found: Part[] = [];
  const free = (at: number, length: number) => !found.some((part) => at < part.at + part.length && part.at < at + length);
  const collect = (pattern: RegExp, read: (match: RegExpMatchArray) => { year?: string; month: number; day: number }) => {
    for (const match of text.matchAll(pattern)) {
      const { year, month, day } = read(match);
      const full = year ? Number(year.length === 2 ? `20${year}` : year) : undefined;
      if (month < 1 || month > 12 || !valid(full ?? 2028, month, day) || !free(match.index!, match[0].length)) continue;
      found.push({ at: match.index!, length: match[0].length, year: full, month, day });
    }
  };
  const monthOf = (name: string) => MONTHS.indexOf(name.slice(0, 3)) + 1;
  collect(/\b(20\d{2})-(\d{2})-(\d{2})\b/g, (m) => ({ year: m[1], month: +m[2], day: +m[3] }));
  collect(/(?<![\d.:/])(\d{1,2})\s?[./]\s?(\d{1,2})\s?[./]\s?(20\d{2}|(?:2[5-9]|[3-9]\d)(?!\d|[:.]\d)|(?:[01]\d|2[0-4])(?![\d:.]|\s?(?:(?:[-–/,]|do|i|ili)\s?\d{1,2}\s?)?(?:h|sat[ia]?)\b))?\.?/g, (m) => ({ year: m[3], month: +m[2], day: +m[1] }));
  collect(new RegExp(`(?<![\\d.:])(\\d{1,2})\\.?\\s?${MONTH}\\b\\.?,?(?:\\s?(20\\d{2})\\b\\.?)?`, "g"), (m) => ({ year: m[3], month: monthOf(m[2]), day: +m[1] }));
  collect(new RegExp(`\\b${MONTH}\\.?\\s?(\\d{1,2})(?![\\d:])\\.?,?(?:\\s?(20\\d{2})\\b\\.?)?`, "g"), (m) => ({ year: m[3], month: monthOf(m[1]), day: +m[2] }));
  return found.sort((a, b) => a.at - b.at);
}

/** The year a day written without one falls in: the edition nearest to today, at most half a year gone. */
export function nearestYear(month: number, day: number, now = new Date()): number {
  const today = zagrebDateKey(now), year = Number(today.slice(0, 4));
  const gone = Date.parse(`${today}T12:00:00Z`) - Date.parse(`${year}-${two(month)}-${two(day)}T12:00:00Z`);
  return gone > 183 * 86_400_000 ? year + 1 : gone < -183 * 86_400_000 ? year - 1 : year;
}

/** The hours of a text and what is left without them, or null where "17:00 i 20:00" names two performances. */
function clockIn(text: string): { times: string[]; rest: string } | null {
  const times: string[] = [];
  let last = -1, several = false;
  const rest = text.replace(new RegExp(`(?<![\\d.])${TIME}(?!\\d)|(?<![\\d.:])([01]?\\d|2[0-3])\\s?(?:h|sat[ia]?)\\b`, "g"), (match, hour, minute, bare, at: number) => {
    if (last >= 0 && /^\s*(?:h\s*)?(?:i|ili|te|,|;|\/|\+|&)\s*$/.test(text.slice(last, at))) several = true;
    times.push(`${two(hour ?? bare)}:${minute ?? "00"}`);
    last = at + match.length;
    return " ";
  });
  return several ? null : { times, rest };
}

/** The date a text consists of, or null when it says anything more, or names two unconnected days. */
export function readDateField(raw: string, now = new Date()): DateField | null {
  // An all-zero clock is what a broken template prints between the day and the hour.
  const text = fold(raw).replace(/\b0{6}\b/g, " ");
  if (!text || text.length > 120 || !/\d/.test(text)) return null;
  const dates = datesIn(text);
  if (!dates.length || dates.length > 2) return null;
  let rest = text;
  for (const part of [...dates].reverse()) rest = `${rest.slice(0, part.at)} | ${rest.slice(part.at + part.length)}`;
  // "20 do 22 h": the hour word belongs to both.
  rest = rest.replace(/(?<![\d.:])(\d{1,2})\s?(?:[-–]|do)\s?(?=\d{1,2}\s?(?:h|sat[ia]?)\b)/g, "$1 h do ");
  const clock = clockIn(rest);
  // Two performances: more than one field can say.
  if (!clock) return null;
  rest = clock.rest;
  const posted = POSTED.test(rest);
  if (rest.replace(NOISE, "").length) return null;
  const [first, last = first] = dates;
  if (dates.length === 2) {
    const between = text.slice(first.at + first.length, last.at);
    const same = first.month === last.month && first.day === last.day && (first.year ?? last.year) === (last.year ?? first.year);
    if (!same && !/[-–—]|\bdo\b/.test(between)) return null;
    // The day said twice, with "i" between: two performances again.
    if (same && clock.times.length > 1 && /\b(?:i|ili|te)\b|[;+&]/.test(between) && !/[-–—]|\bdo\b/.test(between)) return null;
  }
  const endYear = last.year ?? (first.year !== undefined ? first.year + (last.month < first.month ? 1 : 0) : nearestYear(last.month, last.day, now));
  const startYear = first.year ?? (first === last ? endYear : endYear - (first.month > last.month ? 1 : 0));
  if (!valid(startYear, first.month, first.day) || !valid(endYear, last.month, last.day)) return null;
  const day = `${startYear}-${two(first.month)}-${two(first.day)}`, until = `${endYear}-${two(last.month)}-${two(last.day)}`;
  if (until < day) return null;
  const [time, endTime] = clock.times;
  return {
    day, ...(until > day ? { until } : {}), ...(time ? { time } : {}), ...(endTime && endTime !== time ? { endTime } : {}),
    yearStated: first.year !== undefined || last.year !== undefined, posted,
  };
}

/** "21:00 - 23:59 h", "20:00": a text that is only an hour, or a span of hours. */
export function readTimeField(raw: string): { time: string; endTime?: string } | null {
  const text = fold(raw);
  if (!text || text.length > 40) return null;
  const { times, rest } = clockIn(text) ?? { times: [], rest: "" };
  if (!times.length || times.length > 2 || rest.replace(NOISE, "").length) return null;
  return { time: times[0], ...(times[1] ? { endTime: times[1] } : {}) };
}
