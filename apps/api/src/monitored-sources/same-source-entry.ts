import type { ParsedEventCandidate } from "../ai-parser/ai-event-parser.service";
import { zagrebDateKey } from "../common/zagreb-time";
import { normalizeDuplicateText, sameName } from "../duplicates/duplicate-matching";
import { NO_HOUR } from "./detail-page";
import { discoveryTitleKey } from "./discovery-identity";
import { sameTerms } from "./source-differences";
import { normalizeUrl } from "./url-normalize";

export const NO_DATE = "Izvor ne objavljuje datum. Provjerite kod organizatora.";
type Entry = Pick<ParsedEventCandidate, "title" | "startsAt" | "endsAt" | "isAllDay" | "occurrences" | "venueName" | "city" | "sourceUrl">;

const words = (value?: string) => normalizeDuplicateText(value);
/** Both are named, and neither name is the other said at more length: "Dom kulture Osijek" is that house, "Dvorana 10" is not hall 1. */
export function namesAnotherPlace(own?: string | null, theirs?: string | null): boolean {
  const [x, y] = [words(own ?? ""), words(theirs ?? "")];
  // A name that ends in a number or a letter has to end there in the longer one too; another word may be inflected.
  const within = (short: string, long: string) => ` ${long} `.includes(` ${short}${/(?:^| )(?:\S{1,2}|\S*\d)$/.test(short) ? " " : ""}`);
  return Boolean(x && y) && !within(x, y) && !within(y, x);
}
const day = (value: string) => zagrebDateKey(new Date(value));
/** The day is known and the hour is not, and it does not last. */
const lacksHour = (entry: Entry) => Boolean(entry.startsAt) && Boolean(entry.isAllDay) && !entry.occurrences?.length && (!entry.endsAt || day(entry.endsAt) === day(entry.startsAt));
/** `held` has no day, or no hour, and `stated` gives it. */
const tellsWhen = (held: Entry, stated: Entry) => Boolean(stated.startsAt) && (!held.startsAt || (lacksHour(held) && !stated.isAllDay && day(held.startsAt) === day(stated.startsAt)));

/**
 * Whether a card waiting from a site and an entry that site gives now are one
 * entry in two forms. Asked only of a card whose own key the page no longer
 * gives, so two showings listed side by side never meet here. Every word has
 * to be accounted for: the same name; or the one name and the hall the other
 * keeps in its own field ("Koncert, gradski šator"); or the same page of its
 * own and a name that only says more ("18. Božićni sajam"). Another wording,
 * another hour or another hall is another entry.
 */
export function sameSourceEntry(held: Entry, stated: Entry, listingUrl: string): boolean {
  const [a, b] = [discoveryTitleKey(held.title), discoveryTitleKey(stated.title)];
  if (!a || !b) return false;
  const withHall = (long: string, short: string, hall?: string) => Boolean(words(hall)) && long === `${short} ${words(hall)}`;
  const page = (entry: Entry) => { const own = entry.sourceUrl && normalizeUrl(entry.sourceUrl, listingUrl); return own && own !== normalizeUrl(listingUrl, listingUrl) ? own : ""; };
  const onePage = page(held) !== "" && page(held) === page(stated);
  if (a !== b && !withHall(b, a, held.venueName) && !withHall(a, b, stated.venueName) && !(onePage && sameName(ordinalOff(held.title), ordinalOff(stated.title), held.city || stated.city))) return false;

  // "Radionica za djecu" with a page of its own, and another with another: without the day nothing says that they are one.
  const path = (address: string) => address.replace(/^https?:\/\/(?:www\.)?/, "");
  if ((!held.startsAt || !stated.startsAt) && page(held) && page(stated) && path(page(held)) !== path(page(stated))) return false;

  if (namesAnotherPlace(held.city, stated.city)) return false;
  // Many calendars gave the town where the hall belongs: that names no hall.
  const hall = (entry: Entry) => (words(entry.venueName) === words(held.city || stated.city) ? "" : entry.venueName);
  if (namesAnotherPlace(hall(held), hall(stated))) return false;
  if (!stated.startsAt) return !held.startsAt || Date.parse(held.startsAt) > Date.now();
  return tellsWhen(held, stated) || (sameTerms(held, stated) && sameTerms(stated, held));
}
/** "18. Božićni sajam": which one in a row, on one and the same page. */
const ordinalOff = (title: string) => title.replace(/^\s*\d{1,3}\.\s+/, "");

/** The card with the day, or the hour, it waited without. */
export function datedFrom<T extends ParsedEventCandidate>(held: T, stated: ParsedEventCandidate): T {
  if (!tellsWhen(held, stated)) return held;
  const { startsAt, endsAt, isAllDay, occurrences } = stated;
  return { ...held, startsAt, endsAt, isAllDay, occurrences, missingFields: held.missingFields.filter((field) => field !== "startsAt"), warnings: [...new Set([...held.warnings.filter((warning) => warning !== NO_DATE && warning !== NO_HOUR), ...stated.warnings])] };
}
