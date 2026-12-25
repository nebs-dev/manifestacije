import { shiftZagrebCalendarDays } from "../common/weekend";
import { zagrebDateKey } from "../common/zagreb-time";
import { normalizeUrl } from "../monitored-sources/url-normalize";

export type DuplicateInput = {
  title?: string; startsAt?: string | Date | null; endsAt?: string | Date | null; isAllDay?: boolean;
  occurrences?: { startsAt: string | Date; endsAt?: string | Date | null; isAllDay?: boolean }[];
  cityId?: number | null; cityName?: string | null; venueName?: string | null; address?: string | null;
  sourceUrl?: string | null; organizerId?: number | null; repeatWeeklyUntil?: string;
};
export type DuplicateRecord = DuplicateInput & {
  id: number; title: string; slug: string; status: string; publishedAt?: Date | null; description?: string | null;
  venue?: { name: string; address?: string | null } | null; city?: { name: string } | null;
};
export function normalizeDuplicateText(value?: string | null) {
  return (value || "").toLocaleLowerCase("hr-HR").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
const tokens = (value: string) => new Set(normalizeDuplicateText(value).split(/\s+/).filter(Boolean));
export function titleSimilarity(a: string, b: string) {
  const left = tokens(a), right = tokens(b);
  return [...left].filter(token => right.has(token)).length / Math.max(left.size, right.size, 1);
}
const stopWords = new Set("u i na za od do the a an".split(" "));
const generic = new Set([..."koncert koncerti vecer festival predstava radionica radionice kviz party live dj jazz rock glazba glazbeni glazbena nastup program sajam izlozba kino film opera opereta balet drama mjuzikl ulaz besplatno presents powered by".split(" "), ...stopWords]);
/** A year says which edition, never which event: "Advent u Našicama 2026". */
const YEAR = /^20\d{2}$/;
/** The town in any case: "Đakovo", "u Đakovu", "iz Našica". */
const isTown = (token: string, city: Set<string>) => [...city].some(name => name === token
  || (name.length >= 5 && token.length >= 4 && token.length <= name.length + 3 && token.slice(0, name.length - 1) === name.slice(0, -1)));
/** A word of a hall's name in any case: "vrt", "vrtu". */
const isHallWord = (token: string, name: string) => token === name || isTown(token, new Set([name])) || (name.length >= 3 && token.startsWith(name) && token.length <= name.length + 2);
/** The words of a title that tell which event it is: not its kind, its year, its town, nor the hall it names ("Dvorana Gradski vrt: Koncert …"). One word of a longer name ("Gradski park", "Jurski park") is no mention of it. */
function distinctive(title: string, city: Set<string>, venues: Venues = []) {
  const all = [...tokens(title)], words = all.filter(token => !generic.has(token) && !YEAR.test(token) && !isTown(token, city));
  const halls = venues.map(venue => [...tokens(venue ?? "")].filter(token => !stopWords.has(token) && !isTown(token, city))).filter(hall => {
    const named = hall.filter(name => all.some(token => isHallWord(token, name))).length;
    return named > 0 && (named === hall.length || named >= 2);
  });
  const rest = words.filter(token => !halls.some(hall => hall.some(name => isHallWord(token, name))));
  return new Set(rest.length ? rest : words);
}
type Venues = readonly (string | null | undefined)[];
const isSubset = (small: Set<string>, large: Set<string>) => [...small].every(token => large.has(token));
/**
 * Similarity of the distinctive part of two titles: without generic words
 * ("Koncert", "u", "i") and the town's name. "Koncert – Kune" and "Kune"
 * are the same act; on the whole title, the one word "Koncert" halves the
 * score of a two-word title. Zero when either title has nothing distinctive
 * left ("Koncert" alone): a generic label says nothing about identity. Zero
 * too when the titles name different kinds of event ("Festival vina",
 * "Sajam vina"): one title's kind words must all appear in the other's.
 */
export function coreTitleSimilarity(a: string, b: string, cityName = "", venues: Venues = []) {
  const city = tokens(cityName);
  const kinds = (value: string) => new Set([...tokens(value)].filter(token => generic.has(token) && !stopWords.has(token)));
  const kindA = kinds(a), kindB = kinds(b);
  if (!isSubset(kindA, kindB) && !isSubset(kindB, kindA)) return 0;
  const left = distinctive(a, city, venues), right = distinctive(b, city, venues);
  if (!left.size || !right.size) return 0;
  return [...left].filter(token => right.has(token)).length / Math.max(left.size, right.size);
}
/**
 * Whether two titles can be one name, one of them only saying more. A word
 * that matters on each side ("Snježna kraljica", "Snježna družina") or one
 * more number ("Shrek 2", "2. grupa") makes them two, however alike the
 * rest is.
 */
export function sameName(a: string, b: string, cityName = "") {
  const city = tokens(cityName);
  const left = distinctive(a, city), right = distinctive(b, city);
  if (!left.size || !right.size) return titleSimilarity(a, b) === 1;
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  return isSubset(small, large) && ![...large].some(token => !small.has(token) && /\d/.test(token));
}
export const CORE_TITLE_REASON = "Naslov se podudara bez općenitih riječi (npr. „koncert”)";
/** How alike two titles are, on the whole title or on its distinctive part, and how to say why. */
export function titleMatch(a: string, b: string, cityName = "", venues: Venues = []) {
  const whole = titleSimilarity(a, b);
  const core = coreTitleSimilarity(a, b, cityName, venues);
  return { similarity: Math.max(whole, core), reason: whole === 1 ? "Podudaranje naslova" : core > whole ? CORE_TITLE_REASON : "Sličan naslov" };
}
/** "HNK Osijek" and "Hrvatsko narodno kazalište u Osijeku": initials on one side, the words on the other, and nothing else but the town. A vowel makes it a word ("Klub"). */
function sameByInitials(short: string, long: string, city: string) {
  const town = tokens(city), words = (value: string) => value.split(" ").filter(token => !stopWords.has(token) && !isTown(token, town));
  const [initials, ...rest] = words(short), full = words(long);
  return !rest.length && !!initials && /^[^aeiou]{3,}$/.test(initials) && full.length === initials.length && full.map(word => word[0]).join("") === initials;
}
/** "Kino Urania" and "Kino Urania – Osijek". */
function sameWithoutTown(a: string, b: string, city: string) {
  const bare = (value: string) => value.split(" ").filter(token => token !== "u" && !isTown(token, tokens(city))).join(" ");
  return bare(a) !== "" && bare(a) === bare(b);
}
/** One page behind two addresses: tracking parameters, "www.", a trailing slash. */
const samePage = (a?: string | null, b?: string | null) => {
  const key = (value?: string | null) => value ? normalizeUrl(value, value)?.replace(/^https?:\/\/(www\.)?/, "") : undefined;
  return Boolean(a && key(a) !== undefined && key(a) === key(b));
};
const instant = (value?: string | Date | null) => {
  if (!value || (typeof value === "string" && !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value))) return null;
  const date = new Date(value); return Number.isFinite(date.getTime()) ? date : null;
};
export function duplicateSlots(input: DuplicateInput) {
  const slots = (input.occurrences?.length ? input.occurrences : [input]).flatMap(row => {
    const start = instant(row.startsAt), end = instant(row.endsAt);
    if (!start || (end && end < start)) return [];
    return [{ start, end: end ?? start, allDay: !!row.isAllDay }];
  });
  // Mirrors the existing admin weekly creation rule (up to 52 real Events).
  if (!input.occurrences?.length && slots.length === 1 && input.repeatWeeklyUntil) {
    // Same days as the creation: the last Zagreb day included, wall-clock time kept.
    const untilDay = /^\d{4}-\d{2}-\d{2}/.exec(input.repeatWeeklyUntil)?.[0] ?? "", first = slots[0];
    // Each week from the first slot, start and end separately, so a DST change cannot carry over.
    for (let week = 1; week < 52; week++) {
      const start = shiftZagrebCalendarDays(first.start, 7 * week), end = shiftZagrebCalendarDays(first.end, 7 * week);
      if (zagrebDateKey(start) > untilDay) break;
      slots.push({ ...first, start, end });
    }
  }
  return slots;
}
export function publicDuplicate(event: Pick<DuplicateRecord, "status" | "publishedAt">) {
  return event.status === "PUBLISHED" || (event.status === "ARCHIVED" && !!event.publishedAt);
}

const townOf = (input: DuplicateInput, event: DuplicateRecord) => input.cityName || event.city?.name || event.cityName || "";
/** Both titles, with the town and the halls they may repeat. */
const titlesOf = (input: DuplicateInput, event: DuplicateRecord) => [input.title || "", event.title, townOf(input, event), [input.venueName, event.venue?.name || event.venueName]] as const;

/** Explicit location/time conflicts veto a match even when a source URL is shared.
 * Occurrence envelopes are never compared: only actual performances count. */
export function matchDuplicate(input: DuplicateInput, event: DuplicateRecord) {
  if (event.status === "REJECTED" || (event.status === "ARCHIVED" && !event.publishedAt)) return null;
  const cityA = normalizeDuplicateText(input.cityName || ""), cityB = normalizeDuplicateText(event.city?.name || event.cityName || "");
  const title = titleMatch(...titlesOf(input, event));
  const similarity = title.similarity;
  if (similarity < 0.7) return null;
  if (input.cityId && event.cityId && input.cityId !== event.cityId) return null;
  if (cityA && cityB && cityA !== cityB) return null;
  const sameCity = !!((input.cityId && input.cityId === event.cityId) || (cityA && cityA === cityB));
  // "Osijek" as the hall says no more than the town does.
  const hall = (value?: string | null) => { const name = normalizeDuplicateText(value); return name === (cityA || cityB) ? "" : name; };
  const venueA = hall(input.venueName), venueB = hall(event.venue?.name || event.venueName);
  const addressA = hall(input.address), addressB = hall(event.venue?.address || event.address);
  const sameAddress = !!(addressA && addressA === addressB);
  const sameVenue = venueA && venueB
    ? venueA === venueB || titleSimilarity(venueA, venueB) >= 0.8 || sameWithoutTown(venueA, venueB, cityA || cityB) || sameByInitials(venueA, venueB, cityA || cityB) || sameByInitials(venueB, venueA, cityA || cityB)
    : sameAddress;
  if (venueA && venueB && !sameVenue) return null;
  if (!venueA && !venueB && addressA && addressB && !sameAddress) return null;
  const shared = [...tokens(input.title || "")].filter(token => tokens(event.title).has(token) && token.length > 2 && !generic.has(token) && !tokens(cityA).has(token));
  const sameSource = samePage(input.sourceUrl, event.sourceUrl);
  let temporal: { reason: string; exact: boolean; start: Date; end: Date; allDay: boolean } | null = null;
  for (const a of duplicateSlots(input)) for (const b of duplicateSlots(event)) {
    const close = Math.abs(a.start.getTime() - b.start.getTime()) <= 30 * 60000;
    const overlap = a.start <= b.end && b.start <= a.end;
    const datesOverlap = zagrebDateKey(a.start) <= zagrebDateKey(b.end) && zagrebDateKey(b.start) <= zagrebDateKey(a.end);
    const multiDay = a.end.getTime() - a.start.getTime() >= 86400000 || b.end.getTime() - b.start.getTime() >= 86400000;
    const sameDay = zagrebDateKey(a.start) === zagrebDateKey(b.start);
    if ((a.allDay || b.allDay) ? datesOverlap : ((close && (sameDay || overlap)) || (multiDay && overlap && similarity >= 0.9))) {
      temporal = { reason: a.allDay || b.allDay ? "Preklapanje datuma (cjelodnevni ili nepotpun sat)" : close ? "Isti ili bliski početak (do 30 minuta)" : "Preklapanje višednevnog rasporeda", exact: close && !a.allDay && !b.allDay, start: b.start, end: b.end, allDay: b.allDay };
      break;
    }
  }
  if (!temporal) return null;
  // Generic labels need a precise venue and time, not merely the same city/day.
  if (!shared.length && !(similarity === 1 && sameVenue && temporal.exact)) return null;
  if (!sameCity && !sameVenue && !sameSource && (similarity < 0.9 || shared.length < 2)) return null;
  const score = Math.min(1, similarity * 0.6 + (temporal.exact ? 0.2 : 0.15) + (sameVenue ? 0.15 : sameCity ? 0.05 : 0) + (sameSource ? 0.05 : 0));
  return { score, samePlace: Boolean(sameVenue || sameAddress || sameSource), startsAt: temporal.start, endsAt: temporal.end, isAllDay: temporal.allDay,
    reasons: [title.reason, temporal.reason, ...(sameVenue ? ["Podudaranje mjesta"] : sameCity ? ["Isti grad"] : []), ...(sameSource ? ["Ista poveznica izvora"] : [])] };
}

const SAME_START_MS = 30 * 60_000;
const PLACE_CONFLICT_SIMILARITY = 0.85;
/** Days a slot may span and still be one performance rather than a run. */
const PERFORMANCE_MS = 86_400_000;

const recordCity = (event: DuplicateRecord) => normalizeDuplicateText(event.city?.name || event.cityName || "");
function sameTown(input: DuplicateInput, event: DuplicateRecord) {
  const a = normalizeDuplicateText(input.cityName || ""), b = recordCity(event);
  return Boolean((input.cityId && input.cityId === event.cityId) || (a && a === b));
}

/**
 * The same act at the same start in the same town, with two spellings of the
 * place ("Korzo", "Ulica pape Ivana Pavla II."), is far likelier one event
 * entered twice than two events. Only for a near-identical title, and the
 * conflict is spelled out for the person deciding.
 */
function placeConflict(input: DuplicateInput, event: DuplicateRecord) {
  if (!sameTown(input, event)) return null;
  // Two places: a hall in the title is then what tells the two apart, and stays.
  const [a, b, town] = titlesOf(input, event);
  const title = titleMatch(a, b, town);
  if (title.similarity < PLACE_CONFLICT_SIMILARITY) return null;
  // Two halls can each hold a "Koncert" at eight.
  if (!coreTitleSimilarity(a, b, town)) return null;
  for (const own of duplicateSlots(input)) for (const held of duplicateSlots(event)) {
    if (Math.abs(own.start.getTime() - held.start.getTime()) > SAME_START_MS) continue;
    const venues = Boolean(input.venueName?.trim() && (event.venue?.name || event.venueName));
    return { score: Math.round(title.similarity * 80) / 100, startsAt: held.start, endsAt: held.end, isAllDay: held.allDay,
      reasons: [title.reason, "Isti grad i početak", venues ? "Mjesto održavanja se razlikuje: provjerite je li isto mjesto" : "Adresa se razlikuje: provjerite je li isto mjesto"] };
  }
  return null;
}

/**
 * A performance that a longer event already lists: "Kune" on the 30th while
 * "Advent u Đakovu" runs and its description names Kune. The whole
 * distinctive part of the title has to stand in the description, as written.
 */
function inProgramme(input: DuplicateInput, event: DuplicateRecord) {
  if (!event.description || !sameTown(input, event)) return null;
  const slots = duplicateSlots(event);
  const runs = slots.length > 1 || slots.some(slot => slot.end.getTime() - slot.start.getTime() > PERFORMANCE_MS);
  if (!runs) return null;
  const town = tokens(input.cityName || event.city?.name || event.cityName || "");
  const core = normalizeDuplicateText(input.title).split(" ").filter(token => !generic.has(token) && !YEAR.test(token) && !isTown(token, town));
  if (core.join("").length < 4) return null;
  const words = normalizeDuplicateText(event.description).split(" ").filter(token => !stopWords.has(token));
  if (!` ${words.join(" ")} `.includes(` ${core.join(" ")} `)) return null;
  const [a] = duplicateSlots(input);
  if (!a || a.end.getTime() - a.start.getTime() > PERFORMANCE_MS) return null;
  const day = zagrebDateKey(a.start);
  const within = slots.find(slot => zagrebDateKey(slot.start) <= day && day <= zagrebDateKey(slot.end));
  return within ? { score: 0.72, startsAt: within.start, endsAt: within.end, isAllDay: within.allDay, reasons: ["Već je naveden u programu tog događaja"] } : null;
}

const CERTAIN_MATCH = 0.8;
export type DuplicateKind = "same" | "place_conflict" | "programme";

/** Everything worth showing a person before they create one more event; the strictest reading first. */
export function probableDuplicate(input: DuplicateInput, event: DuplicateRecord) {
  const same = matchDuplicate(input, event);
  // Settled without a person only where the place is known on both sides and
  // agrees: "Doček Nove godine" with no hall may be any of the town's.
  if (same) return { ...same, kind: "same" as DuplicateKind, certain: same.score >= CERTAIN_MATCH && same.samePlace && sameName(input.title || "", event.title, townOf(input, event)) };
  if (event.status === "REJECTED" || (event.status === "ARCHIVED" && !event.publishedAt)) return null;
  const conflict = placeConflict(input, event);
  if (conflict) return { ...conflict, kind: "place_conflict" as DuplicateKind, certain: false };
  const listed = inProgramme(input, event);
  return listed && { ...listed, kind: "programme" as DuplicateKind, certain: false };
}
