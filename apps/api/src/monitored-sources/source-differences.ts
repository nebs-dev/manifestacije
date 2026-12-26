import { coreTitleSimilarity, normalizeDuplicateText } from "../duplicates/duplicate-matching";
import { zagrebDateKey } from "../common/zagreb-time";

/**
 * Where a source and an event we have disagree. A gap is not a disagreement
 * (a source without an hour, an event without a price), and neither is
 * another wording. Whatever is found here goes in front of an editor: a match
 * alone never swallows a changed date, a new term or a cancellation.
 */
export type Held = {
  title: string; startsAt?: string | Date | null; endsAt?: string | Date | null; isAllDay?: boolean | null;
  occurrences?: { startsAt: string | Date; endsAt?: string | Date | null; isAllDay?: boolean | null }[];
  cityName?: string | null; venueName?: string | null; address?: string | null; priceText?: string | null; isFree?: boolean | null;
};
type Term = { start: Date; end: Date | null; hour: boolean };

const instant = (value?: string | Date | null) => { const date = value ? new Date(value) : null; return date && Number.isFinite(date.getTime()) ? date : null; };
const midnight = (date: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zagreb", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date) === "00:00";

function termsOf(event: Pick<Held, "startsAt" | "endsAt" | "isAllDay" | "occurrences">): Term[] {
  return (event.occurrences?.length ? event.occurrences : [event]).flatMap((row) => {
    const start = instant(row.startsAt);
    return start ? [{ start, end: instant(row.endsAt), hour: !row.isAllDay && !midnight(start) }] : [];
  });
}
const firstDay = (term: Term) => zagrebDateKey(term.start);
/** An end at midnight closes the day before it. */
const lastDay = (term: Term) => (term.end && term.end > term.start ? zagrebDateKey(new Date(term.end.getTime() - 1)) : firstDay(term));

/** Every term the source states is one the event has. An hour the event does not have is something new; one the source leaves out is not. */
export function sameTerms(stated: Pick<Held, "startsAt" | "endsAt" | "isAllDay" | "occurrences">, held: Pick<Held, "startsAt" | "endsAt" | "isAllDay" | "occurrences">): boolean {
  const own = termsOf(held);
  // Opening hours say nothing against a run of whole days.
  const run = (term: Term) => lastDay(term) > firstDay(term);
  return termsOf(stated).every((term) => own.some((other) => (term.hour && !(run(term) && run(other) && !other.hour)
    ? other.hour && term.start.getTime() === other.start.getTime()
    : firstDay(other) <= firstDay(term) && firstDay(term) <= lastDay(other))));
}

const CANCELLED = /(?<!\p{L})(?:otkazan[aeio]?|otkazuj[eu]|ne odr[zž]ava(?:ju)? se|ne[cć]e se odr[zž]ati)(?!\p{L})/iu;
const POSTPONED = /(?<!\p{L})(?:odgo[đd]en[aeio]?|odga[đd]a(?:ju)?|odgod[aeiu])(?!\p{L})/iu;
/** "Otkazano vjenčanje" is the name of a play; "Otkazan koncert" and "OTKAZANO Kandžija" are notices. */
const NAMED_SO = /^\s*[„"]?(?:Otkazan|otkazan)[aeio]?\s+(?!(?:je|su)\s|koncert|predstav|projekcij|utrk|festival|program|nastup|izvedb|radionic|turnir|do[cč]ek|sve[cč]an|doga[đd]|manifestacij|gostovanj|susret|izlo[zž]b|sajam|otvorenj|utakmic|kviz)\p{Ll}/u;
export const isCancelled = (title?: string | null) => CANCELLED.test(title ?? "") && !NAMED_SO.test(title ?? "");
export const isPostponed = (title?: string | null) => POSTPONED.test(title ?? "");

/** `place` is left out when two sources merely word one place in two ways, which the match has already weighed. */
export function differencesFrom(held: Held, stated: Held, { place = true } = {}): string[] {
  const other = (own: string | null | undefined, theirs: string | null | undefined) => {
    const [a, b] = [normalizeDuplicateText(own), normalizeDuplicateText(theirs)];
    return Boolean(a && b && !a.includes(b) && !b.includes(a));
  };
  const found: string[] = [];
  if (isCancelled(stated.title) && !isCancelled(held.title)) found.push("prema izvoru je otkazano");
  else if (isPostponed(stated.title) && !isPostponed(held.title)) found.push("prema izvoru je odgođeno");
  else if (place && other(held.title, stated.title) && coreTitleSimilarity(held.title, stated.title, held.cityName ?? "") < 0.5) found.push(`naslov „${stated.title}”`);
  if (termsOf(held).length && !sameTerms(stated, held)) found.push("termin");
  else {
    const [own, theirs] = [termsOf(held), termsOf(stated)];
    if (own.length === 1 && theirs.length === 1 && theirs[0].end && firstDay(own[0]) === firstDay(theirs[0]) && lastDay(own[0]) !== lastDay(theirs[0])) found.push(`traje do ${lastDay(theirs[0]).split("-").reverse().join(".")}.`);
  }
  if (place && other(held.cityName, stated.cityName)) found.push(`grad „${stated.cityName}”`);
  if (place && other(held.venueName, stated.venueName)) found.push(`mjesto „${stated.venueName}”`);
  if (place && other(held.address, stated.address)) found.push(`adresa „${stated.address}”`);
  // "15 € (do 10. siječnja)" names one price.
  const amounts = (value?: string | null) => (value?.match(/\d+(?:[.,]\d+)?(?=\s*(?:€|eur))/gi) ?? value?.match(/\d+(?:[.,]\d+)?/g) ?? []).map((amount) => Number(amount.replace(",", ".")));
  const [asked, said] = [amounts(held.priceText), amounts(stated.priceText)];
  // "5 €" is in "15 €" as a text, and not as a price. Of "10 €, djeca 5 €" each has to be known.
  if (asked.length && said.length ? !said.every((amount) => asked.includes(amount)) : other(held.priceText, stated.priceText)) found.push(`cijena „${stated.priceText}”`);
  if (typeof stated.isFree === "boolean" && typeof held.isFree === "boolean" && stated.isFree !== held.isFree) found.push(stated.isFree ? "ulaz slobodan" : "ulaz se plaća");
  return found;
}
