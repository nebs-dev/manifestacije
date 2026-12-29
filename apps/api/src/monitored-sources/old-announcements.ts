import type { ParsedEventCandidate } from "../ai-parser/ai-event-parser.service";
import { zagrebDateKey } from "../common/zagreb-time";
import { newYearsEve, NO_YEAR } from "./detail-page";

/**
 * How long an announcement without a day still to come may be of use. A page
 * put up earlier than this is neither put to a model nor shown: what it told
 * of has been. A day ahead that the page does state holds however old the
 * page is, and a page that does not say when it was put up is not judged.
 */
const ANNOUNCED_DAYS = 60;
/** An exhibition or a season is announced once and lasts. */
const LASTING_DAYS = 120;
const LASTS = /izlo[zž]b|postav|sezon|ciklus|natje[cč]aj/iu;

export function tooOldToAsk(posted: string | undefined, title: string, now = new Date()): boolean {
  if (!posted) return false;
  const days = LASTS.test(title) ? LASTING_DAYS : ANNOUNCED_DAYS;
  return posted < zagrebDateKey(new Date(now.getTime() - days * 86_400_000));
}

/** The day many news sites write into the address of an article: "/2025/05/12/koncert". */
export function addressDay(url: string): string | undefined {
  const day = /\/(20\d\d)\/(\d\d)\/(\d\d)(?=\/)/.exec(url)?.slice(1).join("-");
  const noon = day ? new Date(`${day}T12:00:00Z`) : null;
  return day && Number.isFinite(noon!.getTime()) && noon!.toISOString().startsWith(day) ? day : undefined;
}

/** The year is what is remembered, not when it is held. */
const REMEMBERED = /obljetnic|godi[sš]njic|sje[cć]anj|spomen|kome?moraci|(?<!\p{L})godin[ae] od(?!\p{L})/iu;
/** "2010 – 2020" is what a retrospective covers, "2025./2026." a season that is on. */
const SPAN = /(?<!\d)20\d\d\.?\s*[-–—/]\s*(?:20)?\d\d(?!\d)/g;
/**
 * The title names an edition that has been, and the source has not said in so
 * many words that it is held now: "Doček Nove 2026. godine" was the evening of
 * 31 December 2025, whatever the nearest 31 December is.
 */
export function earlierEdition(candidate: Pick<ParsedEventCandidate, "title"> & Partial<Pick<ParsedEventCandidate, "startsAt" | "warnings" | "category">>, now = new Date()): boolean {
  const { title } = candidate;
  if (candidate.category === "film" || (candidate.startsAt && !candidate.warnings?.includes(NO_YEAR))) return false;
  const eve = /20\d\d/.test(title) ? newYearsEve(title, now) : null;
  if (eve) return eve < zagrebDateKey(now);
  if (REMEMBERED.test(title)) return false;
  // Older years are what an event is about, or a film's name.
  const years = [...title.replace(SPAN, " ").matchAll(/(?<!\d)20[12]\d(?!\d)/g)].map(([year]) => Number(year));
  const [year, month] = zagrebDateKey(now).split("-").map(Number);
  const earliest = month <= 2 || LASTS.test(title) ? year - 1 : year;
  return years.length > 0 && years.every((some) => some < earliest);
}
