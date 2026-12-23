import { shiftZagrebCalendarDays } from "../common/weekend";
import { zagrebDateKey } from "../common/zagreb-time";

export type DuplicateInput = {
  title?: string; startsAt?: string | Date | null; endsAt?: string | Date | null; isAllDay?: boolean;
  occurrences?: { startsAt: string | Date; endsAt?: string | Date | null; isAllDay?: boolean }[];
  cityId?: number | null; cityName?: string | null; venueName?: string | null; address?: string | null;
  sourceUrl?: string | null; organizerId?: number | null; repeatWeeklyUntil?: string;
};
export type DuplicateRecord = DuplicateInput & {
  id: number; title: string; slug: string; status: string; publishedAt?: Date | null;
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
const generic = new Set([..."koncert koncerti vecer festival predstava radionica radionice kviz party live dj jazz rock glazba glazbeni glazbena nastup program sajam izlozba kino film ulaz besplatno presents powered by".split(" "), ...stopWords]);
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
export function coreTitleSimilarity(a: string, b: string, cityName = "") {
  const city = tokens(cityName);
  const core = (value: string) => new Set([...tokens(value)].filter(token => !generic.has(token) && !city.has(token)));
  const kinds = (value: string) => new Set([...tokens(value)].filter(token => generic.has(token) && !stopWords.has(token)));
  const kindA = kinds(a), kindB = kinds(b);
  if (!isSubset(kindA, kindB) && !isSubset(kindB, kindA)) return 0;
  const left = core(a), right = core(b);
  if (!left.size || !right.size) return 0;
  return [...left].filter(token => right.has(token)).length / Math.max(left.size, right.size);
}
export const CORE_TITLE_REASON = "Naslov se podudara bez općenitih riječi (npr. „koncert”)";
/** How alike two titles are, on the whole title or on its distinctive part, and how to say why. */
export function titleMatch(a: string, b: string, cityName = "") {
  const whole = titleSimilarity(a, b);
  const core = coreTitleSimilarity(a, b, cityName);
  return { similarity: Math.max(whole, core), reason: whole === 1 ? "Podudaranje naslova" : core > whole ? CORE_TITLE_REASON : "Sličan naslov" };
}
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

/** Explicit location/time conflicts veto a match even when a source URL is shared.
 * Occurrence envelopes are never compared: only actual performances count. */
export function matchDuplicate(input: DuplicateInput, event: DuplicateRecord) {
  if (event.status === "REJECTED" || (event.status === "ARCHIVED" && !event.publishedAt)) return null;
  const cityA = normalizeDuplicateText(input.cityName || ""), cityB = normalizeDuplicateText(event.city?.name || event.cityName || "");
  const title = titleMatch(input.title || "", event.title, cityA || cityB);
  const similarity = title.similarity;
  if (similarity < 0.7) return null;
  if (input.cityId && event.cityId && input.cityId !== event.cityId) return null;
  if (cityA && cityB && cityA !== cityB) return null;
  const sameCity = !!((input.cityId && input.cityId === event.cityId) || (cityA && cityA === cityB));
  const venueA = normalizeDuplicateText(input.venueName || ""), venueB = normalizeDuplicateText(event.venue?.name || event.venueName || "");
  const addressA = normalizeDuplicateText(input.address || ""), addressB = normalizeDuplicateText(event.venue?.address || event.address || "");
  const sameAddress = !!(addressA && addressA === addressB);
  const sameVenue = venueA && venueB
    ? venueA === venueB || titleSimilarity(venueA, venueB) >= 0.8
    : sameAddress;
  if (venueA && venueB && !sameVenue) return null;
  if (!venueA && !venueB && addressA && addressB && !sameAddress) return null;
  const shared = [...tokens(input.title || "")].filter(token => tokens(event.title).has(token) && token.length > 2 && !generic.has(token) && !tokens(cityA).has(token));
  const sameSource = !!(input.sourceUrl && input.sourceUrl === event.sourceUrl);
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
  return { score, startsAt: temporal.start, endsAt: temporal.end, isAllDay: temporal.allDay,
    reasons: [title.reason, temporal.reason, ...(sameVenue ? ["Podudaranje mjesta"] : sameCity ? ["Isti grad"] : []), ...(sameSource ? ["Ista poveznica izvora"] : [])] };
}
