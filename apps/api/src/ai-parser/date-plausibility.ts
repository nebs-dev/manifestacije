import { zagrebDateKey } from "../common/zagreb-time";
import { explicitlyDatedDays } from "./date-evidence";

/** How far ahead a date may sit before its year has to be stated. */
const FAR_FUTURE_MONTHS = 6;

export type DatePlausibilityInput = {
  /** The Zagreb calendar day the parser settled on (YYYY-MM-DD), one per occurrence. */
  date: string;
  /** The date quote the model gave for this occurrence. */
  dateText: string;
  /** The submitted source text; empty for a poster image. */
  sourceText: string;
  /** When the source was read. */
  now: Date;
};

function sixMonthsAhead(now: Date): string {
  const limit = new Date(`${zagrebDateKey(now)}T12:00:00Z`);
  const day = limit.getUTCDate();
  limit.setUTCDate(1);
  limit.setUTCMonth(limit.getUTCMonth() + FAR_FUTURE_MONTHS);
  const lastDay = new Date(Date.UTC(limit.getUTCFullYear(), limit.getUTCMonth() + 1, 0)).getUTCDate();
  limit.setUTCDate(Math.min(day, lastDay));
  return limit.toISOString().slice(0, 10);
}

/**
 * Advisory only: reasons to doubt the YEAR of a resolved date. The date is
 * never changed and nothing is blocked; an editor reads the sentence.
 *
 * Only years that are part of a date expression for the same day and month
 * count, so "od 1998.", "2026 kn" or a previous edition cannot raise it.
 */
export function datePlausibilityWarnings({ date, dateText, sourceText, now }: DatePlausibilityInput): string[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
  const dated = new Set([...explicitlyDatedDays(dateText), ...explicitlyDatedDays(sourceText)]);
  if (dated.has(date)) return [];
  const year = date.slice(0, 4);
  const monthDay = date.slice(5);
  const otherYears = [...new Set([...dated].filter((key) => key.slice(5) === monthDay).map((key) => key.slice(0, 4)))];
  if (otherYears.length) {
    return [`Godina datuma ${date.slice(8)}.${date.slice(5, 7)}. nije potvrđena izvorom: parser je odabrao ${year}., a izvor navodi ${otherYears.join(", ")}. Provjerite godinu.`];
  }
  if (date > sixMonthsAhead(now)) {
    return [`Datum ${date.slice(8)}.${date.slice(5, 7)}.${year}. je više od 6 mjeseci unaprijed, a godina se ne spominje u izvoru. Provjerite godinu.`];
  }
  return [];
}
