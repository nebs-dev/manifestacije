import { shiftZagrebCalendarDays } from "../common/weekend";
import { zagrebDateKey } from "../common/zagreb-time";
import { normalizeUrl } from "../monitored-sources/url-normalize";

export type DuplicateInput = {
  title?: string; startsAt?: string | Date | null; endsAt?: string | Date | null; isAllDay?: boolean;
  occurrences?: { startsAt: string | Date; endsAt?: string | Date | null; isAllDay?: boolean }[];
  cityId?: number | null; cityName?: string | null; venueName?: string | null; address?: string | null;
  sourceUrl?: string | null; organizerId?: number | null; repeatWeeklyUntil?: string;
  /** A film: one word can be its whole name. */
  isFilm?: boolean;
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
const generic = new Set([..."koncert koncerti vecer festival predstava radionica radionice kviz party live dj jazz rock glazba glazbeni glazbena nastup program sajam izlozba kino film opera opereta balet drama mjuzikl kreativna kreativne kreativni djecu djece djecja djecji dan dani otvorenih vrata ulaz besplatno presents powered by".split(" "), ...stopWords]);
/** A year says which edition, never which event: "Advent u Našicama 2026". */
const YEAR = /^20\d{2}$/;
/** The town in any case: "Đakovo", "u Đakovu", "iz Našica", "u Donjem Miholjcu". */
const isTown = (token: string, city: Set<string>) => [...city].some(name => name === token
  || (/[^aeiou]a[ck]$/.test(name) && name.length >= 6 && token.slice(0, name.length - 1) === name.slice(0, -2) + name.slice(-1) && token.length <= name.length + 2)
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
/** "… ogranak Retfala" and "… ogranak Jug": alike but for one word, and that word tells them apart. */
function twoBranches(a: string, b: string) {
  const [left, right] = [[...tokens(a)], [...tokens(b)]].map(words => words.filter(word => !stopWords.has(word)));
  const apart = (some: string[], other: string[]) => some.some(word => !other.some(held => isHallWord(word, held) || isHallWord(held, word)));
  return apart(left, right) && apart(right, left);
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
/** "Kinematografi Osijek" runs the town's cinemas and is none of them: it says where no more than the town does. */
const OPERATOR = /(?<!\p{L})kinematografi(?!\p{L})/gu;
/** The one that is known to be run by it; any other cinema of the town may as well be somebody else's. */
const OPERATED = /(?<!\p{L})urania(?!\p{L})/u;
/** "Kinematografi Osijek" and "CineStar Osijek": the same film at the same hour may well be on in both. */
function anotherHouse(input: DuplicateInput, event: DuplicateRecord): boolean {
  const names = [input.venueName, event.venue?.name || event.venueName].map(value => normalizeDuplicateText(value)), town = tokens(townOf(input, event));
  const runs = names.map(name => name.search(OPERATOR) >= 0);
  return runs[0] !== runs[1] && names.some((name, index) => !runs[index] && !OPERATED.test(name) && name.split(" ").some(word => word && !isTown(word, town)));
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
  const hall = (value?: string | null) => { const name = normalizeDuplicateText(value).replace(OPERATOR, "").trim(); return name === (cityA || cityB) ? "" : name; };
  const venueA = hall(input.venueName), venueB = hall(event.venue?.name || event.venueName);
  const addressA = hall(input.address), addressB = hall(event.venue?.address || event.address);
  const sameAddress = !!(addressA && addressA === addressB);
  const sameVenue = venueA && venueB
    ? venueA === venueB || (titleSimilarity(venueA, venueB) >= 0.8 && !twoBranches(venueA, venueB)) || sameWithoutTown(venueA, venueB, cityA || cityB) || sameByInitials(venueA, venueB, cityA || cityB) || sameByInitials(venueB, venueA, cityA || cityB)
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
  // One page may announce a town's events in many halls: it settles the place only where neither names one.
  const samePlace = Boolean(sameVenue || sameAddress || (sameSource && Boolean(venueA) === Boolean(venueB)));
  return { score, samePlace, startsAt: temporal.start, endsAt: temporal.end, isAllDay: temporal.allDay,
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

/** What half the towns announce in the same week. Shared, it says which season, not which event. */
const SEASONAL = /^(?:advent\p{L}*|bozic\p{L}*|blagdan\p{L}*|docek\p{L}*|nov[aeiou]\p{L}{0,2}|godin\p{L}*|novogodisnj\p{L}*|silvestar\p{L}*|valentinov\p{L}*|uskrs\p{L}*|zim(?:a|e|i|u|sk\p{L}*)|ljetn\p{L}*|vecernj\p{L}*|djecj\p{L}*|tradicionaln\p{L}*|velik\p{L}*)$/u;
/** Words for who performs or in what form, beside the ones in `generic`. */
const FORMS = new Set("klapa klapu klape klapom grupa grupe grupu ts tamburasi tamburaski sastav bend band uz te s sa iz po pod kod gost gosti gostuje ambijentalna veliki predstave koncerta turneja najava najavljujemo manifestacija manifestacije".split(" "));
/** Who or how big: "Dječji maskenbal" and "Veliki maskenbal" are two. */
const CONTRAST = /^(?:djec|velik|mal[aeio]|odrasl|umirovljen|senior|junior|polumaraton|maraton)/;
/** An activity about something bears its name and is not it: "Radionica: Snježna kraljica". */
const ABOUT = /^(?:radionic|kreativn|izlozb|predavanj|kviz|sajam|promocij|razgovor|tribin)/;
const RACE = /^(?:utrk|trcanj|maraton|polumaraton)/;
/** One word in two cases: "Bralića", "Bralićem"; "Grše", "Gršu". */
const sameWord = (a: string, b: string) => {
  if (a === b || (RACE.test(a) && RACE.test(b))) return true;
  if (/\d/.test(a + b) || Math.abs(a.length - b.length) > 3) return false;
  let same = 0;
  while (same < a.length && a[same] === b[same]) same++;
  if (same === 3 && Math.max(a.length, b.length) > 4) return false;
  return same >= 3 && same >= Math.max(a.length, b.length) - 3 && Math.max(a.length, b.length) - same <= Math.ceil(same / 2);
};
const PLACE_WORDS: Record<string, string> = { club: "klub", hall: "dvorana", centre: "centar", center: "centar" };
const placeWords = (value: string | null | undefined, town: Set<string>) => [...tokens(normalizeDuplicateText(value).replace(OPERATOR, " "))].map(word => PLACE_WORDS[word] ?? word).filter(word => !stopWords.has(word) && !isTown(word, town));
/** One hall written shorter and longer: "Trg Svetog Trojstva", "Trg svetog Trojstva, Tvrđa". */
const oneHall = (a: string[], b: string[]) => { const [small, large] = a.length <= b.length ? [a, b] : [b, a]; return small.length >= 2 && small.every(word => large.some(other => isHallWord(other, word) || isHallWord(word, other))); };
/** The title names the hall, and all of it: "Gradski muzej Osijek" is not the "Gradski muzej Vukovar" for the words they share. */
const inTitle = (hall: string[], title: string[]) => hall.length >= 2 && hall.every(word => title.some(other => isHallWord(other, word) || isHallWord(word, other)));
/** A hall set in front of the title, where the entry has no field for it: "Crkva sv. Jakova: Božićni koncert". */
const HALL_FIRST = /^([^:]{0,50}(?<!\p{L})(?:crkv|katedral|kapel|samostan|dvoran|muzej|galerij|knji[zž]nic|kazali[sš]t|kino|klub|dom|trg|park)\p{L}{0,4}(?!\p{L})[^:]{0,40}):\s/iu;
/** "Gardens industry: Doček Nove godine": whoever stands before the occasion is its host. */
const HOST_FIRST = /^(?!.*(?:advent|prosin|blagdan|silvest|najav)[^:]*:)([^:\d]{3,40}):\s+do[cč]ek(?!\p{L})/iu;
const venueOf = (venue: string | null | undefined, title: string | null | undefined) => venue?.trim() || (HALL_FIRST.exec(title ?? "") ?? HOST_FIRST.exec(title ?? ""))?.[1] || "";
/** "PD sv. Josipa" is written out as "Pjevačko društvo svetog Josipa"; without music about it, a PD may as well climb mountains. */
const writtenOut = (title?: string | null) => (title ?? "").replace(/(?<!\p{L})sv\.\s?(?=\p{Lu})/gu, "svetog ").replace(/(?<!\p{L})PD(?!\p{L})/gu, short => (/koncert|pjesm|glazb/iu.test(title ?? "") ? "pjevačko društvo" : short));
/** "na pozornicu HNK-a Osijek" names the hall by its initials. */
const initialsIn = (title: string | null | undefined, hall: string | null | undefined, city: string) => [...(title ?? "").matchAll(/(?<!\p{L})(\p{Lu}{3,5})(?:-\p{Ll}{1,2})?(?!\p{L})/gu)].some(([, short]) => sameByInitials(normalizeDuplicateText(short), normalizeDuplicateText(hall), city));
const LIKELY_START_MS = 150 * 60_000;

/**
 * One event in two people's words: "Klapa Cambi" and "Grupa Cambi", "Koncert
 * Seke Aleksić" and "Valentinovo uz Seku Aleksić". The names that are left
 * without kinds, seasons, halls and towns have to agree, on the same day in
 * the same town. What the two say differently is spelled out. Settled without
 * a person where nothing in the shorter name is missing from the longer one,
 * and either place and hour agree, or a name of more than one word stands at
 * exactly the same time (or over the same run of days) and no place speaks
 * against it.
 */
function likelySame(input: DuplicateInput, event: DuplicateRecord) {
  const eventTown = event.city?.name || event.cityName || "";
  const cityA = normalizeDuplicateText(input.cityName), cityB = normalizeDuplicateText(eventTown);
  if ((input.cityId && event.cityId && input.cityId !== event.cityId) || (cityA && cityB && cityA !== cityB)) return null;
  const town = tokens(eventTown || input.cityName || "");
  const names = (value?: string | null) => town.size > 0 && [...town].every(part => [...tokens(value ?? "")].some(token => isTown(token, new Set([part]))));
  const inTown = sameTown(input, event) || (!cityA && (names(input.title) || names(input.venueName) || names(input.address)));

  const title = { a: placeWords(writtenOut(input.title), town), b: placeWords(writtenOut(event.title), town) };
  const hall = { a: placeWords(writtenOut(venueOf(input.venueName, input.title)), town), b: placeWords(writtenOut(venueOf(event.venue?.name || event.venueName, event.title)), town) };
  const street = { a: placeWords(input.address, town), b: placeWords(event.venue?.address || event.address, town) };
  const oneRoom = oneHall(hall.a, hall.b) || inTitle(hall.b, title.a) || inTitle(hall.a, title.b)
    || Boolean(input.venueName && (sameByInitials(normalizeDuplicateText(input.venueName), normalizeDuplicateText(event.venue?.name || event.venueName), cityB) || sameByInitials(normalizeDuplicateText(event.venue?.name || event.venueName), normalizeDuplicateText(input.venueName), cityB)));
  const agree = oneRoom || initialsIn(input.title, event.venue?.name || event.venueName, cityB) || initialsIn(event.title, input.venueName, cityA) || oneHall(street.a, street.b);
  // "Dvorana 1" and "Dvorana 2" of one house: the street does not settle it.
  const rooms = (some: string[]) => some.filter(word => /^\d+$/.test(word)).join(" ");
  const twoRooms = !oneRoom && rooms(hall.a) !== rooms(hall.b) && hall.a.length > 0 && hall.b.length > 0;
  const conflict = !agree && ((hall.a.length > 0 && hall.b.length > 0) || (street.a.length > 0 && street.b.length > 0));

  // A hall in front of the title says where, not what: "Club Oxygene: Kandžija".
  // One that both titles are made of is the name itself: "Kućica Djeda Mraza".
  const halls = [hall.a, hall.b].filter(some => ![title.a, title.b].every(own => some.every(word => own.includes(word)))).flat();
  const ordinal = new Set([...(`${input.title} ${event.title}`).matchAll(/(?<!\d)(\d{1,2})\.(?=\s)/g)].map(([, number]) => number));
  const words = (some: string[]) => { const rest = some.filter(word => !generic.has(word) && !FORMS.has(word) && !YEAR.test(word) && !ordinal.has(word)); const named = rest.filter(word => !halls.some(name => isHallWord(word, name))); return named.length ? named : rest; };
  const [a, b] = [words(title.a), words(title.b)];
  const own = { a: a.filter(word => !SEASONAL.test(word)), b: b.filter(word => !SEASONAL.test(word)) };
  const [small, large] = own.a.length <= own.b.length ? [own.a, own.b] : [own.b, own.a];
  const shared = small.filter(word => word.length >= 3 && large.some(other => sameWord(word, other)));
  const season = a.filter(word => SEASONAL.test(word) && b.some(other => SEASONAL.test(other) && sameWord(word, other)));
  const numbers = (some: string[]) => some.filter(word => /^\d+$/.test(word)).join(" ");
  if (numbers(own.a) && numbers(own.b) && numbers(own.a) !== numbers(own.b)) return null;
  const named = shared.length > 0 && shared.length / small.length >= 0.5;
  const seasonal = !named && small.length === 0 && season.length >= (agree ? 1 : 2);
  if (!named && !(seasonal && !conflict)) return null;
  if (!inTown && !agree && shared.length < 2) return null;

  const slots = { a: duplicateSlots(input), b: duplicateSlots(event) };
  const untimed = (slot: { start: Date; allDay: boolean }) => slot.allDay || formatHour(slot.start) === "00:00";
  const pairs = slots.a.flatMap(x => slots.b.map(y => ({ x, y, apart: Math.abs(x.start.getTime() - y.start.getTime()), sameDay: zagrebDateKey(x.start) === zagrebDateKey(y.start), open: untimed(x) || untimed(y) }))).sort((p, q) => p.apart - q.apart);
  const within = (p: (typeof pairs)[number]) => (p.x.end > p.x.start && p.y.end > p.y.start && ((p.x.start >= p.y.start && p.x.end <= p.y.end) || (p.y.start >= p.x.start && p.y.end <= p.x.end)));
  // An entry with a beginning alone, inside the hours the other gives: 11:00 in a welcome from 10 to 14.
  const inside = (p: (typeof pairs)[number]) => [[p.x, p.y], [p.y, p.x]].some(([one, other]) => one.end <= one.start && one.start >= other.start && one.start < other.end && other.end.getTime() - other.start.getTime() <= PERFORMANCE_MS);
  const spanOf = (some: typeof slots.a) => (some.length ? { from: Math.min(...some.map(slot => slot.start.getTime())), to: Math.max(...some.map(slot => slot.end.getTime())) } : null);
  const [spanA, spanB] = [spanOf(slots.a), spanOf(slots.b)];
  const runs = Boolean(spanA && spanB && spanA.to - spanA.from > PERFORMANCE_MS && spanB.to - spanB.from > PERFORMANCE_MS && spanA.from <= spanB.to && spanB.from <= spanA.to);
  const pair = pairs.find(p => p.sameDay && (p.open || p.apart <= SAME_START_MS || within(p) || inside(p) || (named && p.apart <= LIKELY_START_MS))) ?? (runs ? pairs[0] : undefined);
  if (!pair) return null;
  const sameStart = pair.apart <= SAME_START_MS && !pair.open;
  // One shared word in two places is two events: "Igraonica" in two halls.
  if (conflict && shared.length < 2) return null;
  // Numbers are compared apart, and "ne", "s" tell nothing.
  const core = small.filter(word => word.length >= 3 && !/^\d+$/.test(word)), found = shared.filter(word => core.includes(word));
  const whole = named && core.length > 0 && found.length === core.length && (found.length >= 2 || found[0].length >= 5 || Boolean(input.isFilm && event.isFilm));
  // "44. utrka": the same edition of the same thing.
  const editions = (value?: string | null) => [...(value ?? "").matchAll(/(?<!\d)(\d{2})\.(?=\s+\p{L})/gu)].map(([, number]) => number);
  const edition = editions(input.title).some(number => editions(event.title).includes(number));
  // A name of more than one word, or a film's: enough where one side does not say the place.
  const telling = whole && (found.length >= 2 || edition || Boolean(input.isFilm && event.isFilm));
  const long = (span: typeof spanA) => span !== null && span.to - span.from > PERFORMANCE_MS;
  const oneRun = long(spanA) && long(spanB) && zagrebDateKey(new Date(spanA!.from)) === zagrebDateKey(new Date(spanB!.from)) && zagrebDateKey(new Date(spanA!.to)) === zagrebDateKey(new Date(spanB!.to));
  // Without the hour on one side, the day alone is not enough: the place, the edition or a film's name has to say the rest.
  const oneTime = (pair.apart === 0 && !pair.open) || oneRun || (pair.sameDay && pair.open && !long(spanA) && !long(spanB) && (agree || edition || Boolean(input.isFilm && event.isFilm)));
  // "Dvorana 2: Shrek 2" and "Shrek": the hall takes one of the numbers, the other says which film.
  const counted = (value?: string | null) => normalizeDuplicateText((value ?? "").replace(/(?<!\d)\d{1,2}\.(?=\s)/g, " ")).split(" ").filter(word => /^\d+$/.test(word) && !YEAR.test(word));
  const titleNumbers = (value: string | null | undefined, venue: string | null | undefined) => { const rest = counted(value); if (tokens(value ?? "").size > tokens(venue ?? "").size) for (const number of counted(venue)) { const at = rest.indexOf(number); if (at >= 0) rest.splice(at, 1); } return rest.join(" "); };
  const sameNumbers = titleNumbers(input.title, input.venueName) === titleNumbers(event.title, event.venue?.name || event.venueName);
  const certain = sameNumbers && !twoRooms && ((whole && agree && sameStart && (inTown || Boolean(!cityA))) || (telling && !conflict && sameTown(input, event) && oneTime));
  const reasons = [named ? `Isto ime u naslovu: ${shared.join(", ")}` : "Isti povod u naslovu", sameStart ? "Isti ili bliski početak (do 30 minuta)" : pair.sameDay ? "Isti dan" : "Preklapanje datuma",
    ...(agree ? ["Podudaranje mjesta"] : inTown ? ["Isti grad"] : []),
    ...(pair.sameDay && !pair.open && !sameStart ? [`Sat se razlikuje: ${formatHour(pair.x.start)} i ${formatHour(pair.y.start)}`] : []),
    ...(conflict ? ["Mjesto održavanja se razlikuje: provjerite je li isto mjesto"] : [])];
  return { score: certain ? 0.9 : named ? (conflict || !sameStart ? 0.62 : 0.7) : 0.55, certain, startsAt: pair.y.start, endsAt: pair.y.end, isAllDay: pair.y.allDay, reasons };
}
/** "Advent u Našicama" twice, from the same day to the same day: a season's name is a town's one Advent. */
function sameRun(input: DuplicateInput, event: DuplicateRecord) {
  const [a, ...moreA] = duplicateSlots(input), [b, ...moreB] = duplicateSlots(event);
  if (!a || !b || moreA.length || moreB.length || !sameTown(input, event) || !sameName(input.title || "", event.title, townOf(input, event))) return false;
  const key = (slot: typeof a) => `${zagrebDateKey(slot.start)} ${zagrebDateKey(slot.end)}`;
  return a.end.getTime() - a.start.getTime() > PERFORMANCE_MS && key(a) === key(b) && titleMatch(...titlesOf(input, event)).similarity >= 0.9;
}
const formatHour = (date: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zagreb", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date);

/** "Dječji maskenbal" is not the "Veliki maskenbal"; nor surely "Maskenbal", unless both begin at the same hour. */
function forOthers(input: DuplicateInput, event: DuplicateRecord): boolean {
  const said = (value?: string) => [...new Set(normalizeDuplicateText(value).split(" ").flatMap(word => CONTRAST.exec(word)?.[0].slice(0, 3) ?? []))].sort();
  const [a, b] = [said(input.title), said(event.title)];
  const about = (value?: string) => normalizeDuplicateText(value).split(" ").some(word => ABOUT.test(word));
  if (about(input.title) !== about(event.title) && !sharedTime(input, event)) return true;
  if (a.join() === b.join()) return false;
  if (a.length && b.length) return true;
  return [...a, ...b].includes("dje") && !sharedHour(input, event);
}
const sharedHour = (input: DuplicateInput, event: DuplicateRecord) => {
  const hours = (some: DuplicateInput) => duplicateSlots(some).filter(slot => !slot.allDay && formatHour(slot.start) !== "00:00").map(slot => slot.start.getTime());
  return hours(input).some(hour => hours(event).includes(hour));
};
/** One hour, or one run of days from its first to its last. */
const sharedTime = (input: DuplicateInput, event: DuplicateRecord) => {
  const runs = (some: DuplicateInput) => duplicateSlots(some).map(slot => [zagrebDateKey(slot.start), zagrebDateKey(slot.end)]).filter(([from, to]) => to > from).map(String);
  return sharedHour(input, event) || runs(input).some(run => runs(event).includes(run));
};

const CERTAIN_MATCH = 0.8;
export type DuplicateKind = "same" | "place_conflict" | "programme" | "likely";

/** Everything worth showing a person before they create one more event; the strictest reading first. */
export function probableDuplicate(input: DuplicateInput, event: DuplicateRecord) {
  const same = matchDuplicate(input, event);
  // Settled without a person only where the place is known on both sides and
  // agrees: "Doček Nove godine" with no hall may be any of the town's.
  const others = forOthers(input, event) || anotherHouse(input, event);
  const settled = same && !others && ((same.score >= CERTAIN_MATCH && same.samePlace && sameName(input.title || "", event.title, townOf(input, event))) || sameRun(input, event) || likelySame(input, event)?.certain === true);
  if (same) return { ...same, kind: "same" as DuplicateKind, certain: Boolean(settled) };
  if (event.status === "REJECTED" || (event.status === "ARCHIVED" && !event.publishedAt)) return null;
  const alike = likelySame(input, event), likely = alike && { ...alike, certain: alike.certain && !others };
  if (likely?.certain) return { ...likely, kind: "likely" as DuplicateKind };
  const conflict = placeConflict(input, event);
  if (conflict) return { ...conflict, kind: "place_conflict" as DuplicateKind, certain: false };
  const listed = inProgramme(input, event);
  if (listed) return { ...listed, kind: "programme" as DuplicateKind, certain: false };
  return likely && { ...likely, kind: "likely" as DuplicateKind };
}
