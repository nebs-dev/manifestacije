import { zagrebDateKey, parseZagrebWallTime } from "../common/zagreb-time";
import { factsIn } from "../enrichment/facts";
import type { ParsedEventCandidate } from "../ai-parser/ai-event-parser.service";
import type { Fragment, FragmentEvent } from "../ai-parser/discovery-reader";
import { explicitlyDatedDays, isTimeRange, quoteDates, quoteStatedBySource, sourceDates, sourceTimes } from "../ai-parser/date-evidence";
import type { DateField } from "./date-field";
import { hourOfElse, NO_HOUR, NO_HOURS, NO_YEAR, eventDay, isShortRun, readOwnPage } from "./detail-page";
import { notAnEvent } from "./not-an-event";
import { earlierEdition } from "./old-announcements";
import { RECENT_DAYS, readEntries, type PageEntry } from "./page-entries";
import { besideSchedule, filmTitle, isCinemaProgramme, readSchedule, tellsOfFilm, type Screening } from "./programme-schedule";
import { normalizeUrl } from "./url-normalize";

/** What a candidate carries only while its listing is being read. */
export type Discovered = ParsedEventCandidate & {
  /** The listing says no day of its own for it; `_published` is when it was put up. */
  _open?: boolean; _published?: string;
  /** One screening out of a cinema's programme, or one of the evenings a page of its own is listed under. */
  _screening?: boolean;
  /** The day is the source's, the hour is on nobody's page yet. */
  _hourMissing?: boolean;
  /** A day the list prints beside it without saying what it is of; used when its own page names none. */
  _fallback?: Term;
};
type Term = Pick<ParsedEventCandidate, "startsAt" | "endsAt" | "isAllDay" | "warnings"> & { _hourMissing?: boolean };
/** Without what it carried only while it was being read. */
export function asCard<T extends Discovered>(candidate: T): T {
  const { _open, _published, _screening, _hourMissing, _fallback, ...card } = candidate;
  return { ...card, title: withoutItsDay(card.title, card.startsAt) } as T;
}
/** "1.1. 2027. Novogodišnji koncert" on 1 January: the card has the day already. */
function withoutItsDay(title: string, startsAt: string): string {
  const [stated, day, month, year] = /^(\d{1,2})\.\s*(\d{1,2})\.\s*(20\d{2})\.?\s*[-–—:|]?\s+(?=\p{L}{3})/u.exec(title) ?? [];
  return stated && startsAt && zagrebDateKey(new Date(startsAt)) === `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}` ? title.slice(stated.length) : title;
}
export type LeftOut = { title: string; url: string; reason: string };
export type ListingReading = {
  candidates: Discovered[];
  /** What is no event, and why, so that it can be checked. */
  leftOut: LeftOut[];
  /** Blocks of a page without entries, or beside them, that name a day still to come. */
  unresolved: string[];
  /** There are more such blocks than one check reads. */
  more: boolean;
  entries: number;
};

/** The parser's own knowledge of towns and kinds of event, so both read a page alike. */
export type Knowledge = { guessCategory(text: string): string; readonly towns: readonly string[] };

const fold = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D");
/** Towns whose name is also an ordinary word or a person's: only "u Lugu" means the town. */
const ALSO_A_WORD = new Set(["velika", "lug", "suza", "otok", "trnava", "topolje", "lovas", "borovo", "draz", "sombor", "slatina"]);
const patterns = new Map<string, RegExp>();
function patternFor(town: string): RegExp {
  const held = patterns.get(town);
  if (held) return held;
  // Every word in any case: "Slavonskom Brodu", "Našicama", "Belom Manastiru".
  const words = fold(town).split(" ").map((word) => `${word.length > 4 ? word.replace(/[aeiou]$/, "").replace(/(?<=[bcdfghjklmnprstvz])a(?=[c]$)/, "a?") : word}\\p{Ll}{0,3}`);
  const pattern = new RegExp(`(?<!\\p{L})${ALSO_A_WORD.has(fold(town).toLowerCase()) ? "u " : ""}${words.join(" ")}(?!\\p{L})`, "u");
  patterns.set(town, pattern);
  return pattern;
}
/** "Kazalište – gostovanje HNK Rijeka": the town a guest comes from. Where it is held is said with "u". */
const GUEST = /gostovanj|gostuj|gosti(?!\p{L})/iu;
export function townInTitle(title: string, towns: readonly string[]): string {
  const town = townIn(title, towns);
  if (!town || !GUEST.test(title)) return town;
  const at = patternFor(town).exec(fold(title));
  return at && /(?<!\p{L})u\s+(?:\p{L}+\s+)?$/iu.test(fold(title).slice(0, at.index)) ? town : "";
}
/** The one town a text names, in whatever case; none when it names two. */
export function townIn(text: string, towns: readonly string[]): string {
  const plain = fold(text);
  const found = new Map<string, string>();
  for (const town of towns) if (patternFor(town).test(plain) && !found.has(fold(town))) found.set(fold(town), town);
  // "Satnica Đakovačka" is not Đakovo, and "Slavonski Brod" names one town.
  const names = [...found.values()].filter((town) => ![...found.values()].some((other) => other !== town && fold(other).includes(fold(town))));
  return names.length === 1 ? names[0] : "";
}

/** "Gradska knjižnica i čitaonica Virovitica": the town a hall's name ends with. Not the one a street is named after. */
export function townOfVenue(venue: string | undefined, towns: readonly string[]): string {
  const name = fold(venue ?? "").trim(), ending = towns.filter((town) => new RegExp(`[\\s,(]${fold(town)}\\)?$`, "u").test(name));
  return ending.sort((a, b) => b.length - a.length)[0] ?? "";
}

export function blankCandidate(sourceUrl: string): Discovered {
  return { title: "", description: "", startsAt: "", endsAt: "", venueName: "", address: "", city: "", county: "", region: "", category: "ostalo", isFree: null, priceText: "", ticketUrl: "", sourceUrl, organizerName: "", imageUrl: "", confidence: 0.9, missingFields: [], warnings: [] };
}

const required = (candidate: Discovered): Discovered => ({ ...candidate, missingFields: (["title", "startsAt", "city"] as const).filter((field) => !candidate[field]) });

function termOf(when: DateField): Term {
  const allDay = !when.time;
  // A closing hour of 23:59 is what a calendar prints when nobody entered one.
  const closing = when.endTime && when.endTime !== "23:59" ? when.endTime : undefined;
  const endDay = when.until ?? (closing ? when.day : undefined);
  const missing = allDay && !when.until;
  const shortRun = allDay && when.until !== undefined && isShortRun({ startsAt: parseZagrebWallTime(when.day, "00:00"), endsAt: parseZagrebWallTime(when.until, "23:59") });
  return {
    startsAt: parseZagrebWallTime(when.day, when.time ?? "00:00"), isAllDay: allDay,
    endsAt: endDay && !allDay ? parseZagrebWallTime(endDay, closing ?? "23:59") : when.until ? parseZagrebWallTime(when.until, "23:59") : "",
    warnings: [...(missing ? [NO_HOUR] : []), ...(shortRun ? [NO_HOURS] : []), ...(when.yearStated ? [] : [NO_YEAR])], ...(missing ? { _hourMissing: true } : {}),
  };
}

/** Sentences, not the labels and buttons around them. */
const prose = (text: string) => text.split("\n").filter((line) => line.length >= 40).join("\n\n").slice(0, 2_500);

/** The hour an entry's own text gives: beside its day, or the one hour something in it begins. */
function hourIn(text: string, day: string): string | undefined {
  const said = eventDay(text, { published: day, now: new Date(`${day}T00:00:00Z`) });
  if (said && said !== "over" && !said.isAllDay && zagrebDateKey(new Date(said.startsAt)) === day) return said.startsAt.slice(11, 16);
  const begins = [...new Set(text.split(/\n|(?<=[.!?])\s/).filter((line) => /po[cč](?:inje|etak|etkom|etka)/i.test(line) && !sourceDates(line).length).flatMap((line) => sourceTimes(line)))];
  return begins.length === 1 && sourceTimes(text).length === 1 ? begins[0] : undefined;
}

export function candidateOf(entry: PageEntry, listingUrl: string, knowledge: Knowledge): Discovered {
  const facts = factsIn(entry.text);
  const place = entry.place?.split(",").map((part) => part.trim()) ?? [];
  const city = townIn(place.slice(1).join(", "), knowledge.towns) || townInTitle(entry.title, knowledge.towns) || townIn(entry.text.split("\n").filter((line) => line.length < 60).join("\n"), knowledge.towns);
  const dated = entry.kind === "dated" && entry.when ? termOf({ ...entry.when, time: entry.when.time ?? (entry.when.until ? undefined : hourIn(entry.text, entry.when.day)) }) : {};
  return required({
    ...blankCandidate(entry.url || listingUrl), title: entry.title, description: isCinemaProgramme(entry.title) ? entry.text : prose(entry.text), imageUrl: entry.imageUrl, category: knowledge.guessCategory(entry.title) || knowledge.guessCategory(entry.text) || "ostalo", city,
    venueName: place[0] && place[0] !== city ? place[0] : facts.venueName?.value ?? "", address: facts.address?.value ?? "", isFree: facts.isFree?.value ?? null, priceText: facts.priceText?.value ?? "", ticketUrl: facts.ticketUrl?.value ?? "",
    ...dated, ...(entry.kind === "open" ? { _open: true, ...(entry.when?.posted === false ? { _fallback: termOf(entry.when) } : {}), ...(entry.when ? { _published: entry.when.day } : {}) } : {}),
  });
}

export function screeningCandidate(screening: Screening, base: Partial<Discovered> & { sourceUrl: string }): Discovered {
  return required({ ...blankCandidate(base.sourceUrl), ...base, title: screening.title, description: "", startsAt: screening.startsAt, endsAt: "", isAllDay: false, category: "film", imageUrl: "", priceText: "", isFree: null, warnings: [], venueName: screening.hall ?? base.venueName ?? "", _screening: true });
}

/**
 * Takes the candidates apart that are a cinema's whole day or week, and leaves
 * out what is no event. A programme whose screenings the source does not list
 * is left out too: it says that a cinema is open, not what is on. With the
 * address of the list, an undated entry that leads to a page of its own is not
 * taken for last year's by its name: that page says.
 */
export function sortOut(candidates: Discovered[], now = new Date(), listing?: string): { candidates: Discovered[]; leftOut: LeftOut[] } {
  const leftOut: LeftOut[] = [];
  const toBeRead = (candidate: Discovered) => Boolean(listing && !candidate.startsAt && candidate.sourceUrl && normalizeUrl(candidate.sourceUrl, listing) !== normalizeUrl(listing, listing));
  const kept = candidates.flatMap((candidate) => {
    const drop = (reason: string) => { leftOut.push({ title: candidate.title.slice(0, 160), url: candidate.sourceUrl, reason }); return []; };
    if (isCinemaProgramme(candidate.title)) {
      const day = candidate.startsAt ? zagrebDateKey(new Date(candidate.startsAt)) : undefined;
      const screenings = readSchedule(candidate.description, { day, now });
      return screenings.length ? screenings.map((screening) => screeningCandidate(screening, candidate)) : drop("program kina bez popisa projekcija");
    }
    if (/^(?:filmovi|filmski program|kino program)(?: u \p{L}+)?$/iu.test(candidate.title.trim()) && !candidate.occurrences?.length) return drop("program kina bez popisa projekcija");
    // "Kino Vinkovci" for nine days: that the cinema is open.
    if (/^kino \p{L}+$/iu.test(candidate.title.trim()) && candidate.endsAt && !candidate.occurrences?.length && Date.parse(candidate.endsAt) - Date.parse(candidate.startsAt) > 86_400_000) return drop("program kina bez popisa projekcija");
    const reason = candidate.title ? notAnEvent(candidate.title, Boolean(candidate.startsAt && !candidate.isAllDay && !candidate._hourMissing)) ?? (!toBeRead(candidate) && earlierEdition(candidate, now) ? EARLIER : null) : null;
    return reason ? drop(reason) : [candidate];
  });
  return { candidates: kept, leftOut };
}

export const OVER = "svi navedeni datumi su prošli";
export const STALE = "stara objava bez budućeg datuma događaja";
export const EARLIER = "ranije izdanje: naslov navodi godinu koja je prošla";
const BLOCK_CHARS = 1_600;
const MAX_BLOCKS = 60;
/** No title is longer than this. */
const TITLE_CHARS = 200;
const CHROME = /neradni dan|\d+ doga[đd]a(?:nj)?[aei]$|cookie|(?:koristi|prihva[cć]|postavk|politik|pravil|upotreb|uporab|obavijest)\p{L}*\s+(?:o\s+)?(?:web\s+)?kola[cč]i[cć]|kola[cč]i[cć]\p{L}*\s+(?:za\s+(?:anali|statis|pra[cć]enj)|stranic|web|preglednik)/iu;
const WEEKDAY = /(nedjelj|ponedjelj|utor|srijed|[cč]etvrt|pet[ak]k|subot)\p{L}*,?\s{1,3}(\d{1,2}\.\s?(?:\d{1,2}\.|\p{L}{3,10}))/iu;
const WEEKDAYS = ["nedjelj", "ponedjelj", "utor", "srijed", "cetvrt", "pet", "subot"];
/** "Četvrtak, 12. veljače" is no day of a year in which the 12th is a Friday. */
function otherWeekday(line: string, reference: Date): boolean {
  const said = WEEKDAY.exec(line), [day] = said ? sourceDates(said[2], reference) : [];
  return Boolean(day) && !fold(said![1]).toLowerCase().startsWith(WEEKDAYS[new Date(`${day}T12:00:00Z`).getUTCDay()]);
}
/** A long line in sentences put together again, each part short enough to be sent whole. */
const inParts = (line: string): string[] => {
  if (line.length <= PART_CHARS || line.length > LINE_CHARS) return [line];
  const parts: string[] = [];
  for (const sentence of line.split(/(?<=\p{L}{3}[.!?])\s+|(?<=[.!?])\s+(?=\p{Lu})/u).flatMap((some) => some.match(/[\s\S]{1,1200}(?=\s|$)|\S{1200}/g) ?? [])) {
    if (parts.length && parts[parts.length - 1].length + sentence.length < PART_CHARS) parts[parts.length - 1] += ` ${sentence}`; else parts.push(sentence);
  }
  return parts;
};
const PART_CHARS = 1_200;
/** A line longer than this is no announcement a reader is given. */
const LINE_CHARS = 4_000;
const wordsOf = (text: string) => new Set(fold(text).toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 5).map((word) => word.slice(0, 5)));
/**
 * The parts of a text that name a day still to come, each with the lines
 * around it. What only repeats an entry already read is left out, and so is
 * what carries an old year: "27. siječnja" beside "2023" is not next month.
 */
/** What the page's own entries already say; without a day where only their own page tells it. */
export type KnownEntry = { title: string; day?: string; until?: string };
export function upcomingBlocks(written: string[], now = new Date(), known: KnownEntry[] = []): { blocks: string[]; more: boolean } {
  const today = zagrebDateKey(now), year = Number(today.slice(0, 4));
  // An address says nothing, and "/uploads/2026/01/" is no date. The weather changes daily, and would make an old text a new one.
  const lines = written.flatMap(inParts).filter((line) => !/^https?:\/\/\S+$/.test(line) && !(line.length < 160 && /\d\s?°/.test(line) && /°.*°|oborin/i.test(line)) && !/^\d{1,2}\.?$/.test(line));
  const upcoming = (line: string) => sourceDates(line, now).some((day) => day >= today);
  const read = known.map((entry) => ({ ...entry, words: wordsOf(entry.title), days: new Set(known.filter(({ title }) => title === entry.title).map(({ day }) => day)) })).filter(({ words }) => words.size >= 2);
  const DATE_WORDS = /(?<!\p{L})(?:sije[cč]|velja[cč]|o[zž]uj|travnj|svibnj|lipnj|srpnj|kolovoz|rujn|listopad|studen|prosin|ponedjelj|utor|srijed|[cč]etvrt|pet[ak]k|subot|nedjelj|datum|vrijeme|po[cč]et)\p{L}*/giu;
  const says = (text: string) => wordsOf(text.replace(DATE_WORDS, " "));
  // Read already only where every line that names a day ahead belongs to an
  // entry of that day. The name stands on the line itself, or above it, or
  // else below. A run answers for itself, not for the evenings within it.
  const names = (entry: (typeof read)[number], words: Set<string>) => [...entry.words].filter((word) => words.has(word)).length >= Math.min(3, entry.words.size);
  const repeats = (some: string[]) => {
    const dated = some.flatMap((line, index) => (upcoming(line) ? [index] : []));
    // "29.12.2026." over that day's own list: every line down to the next such day is an entry read, of that day where it gives none itself. A day with nothing under it says nothing.
    const isDay = (index: number) => sourceDates(some[index], now).length > 0 && says(some[index]).size < 2;
    const listed = (index: number) => {
      const [day, ...others] = sourceDates(some[index], now), next = some.findIndex((_line, at) => at > index && isDay(at)), below = some.slice(index + 1, next < 0 ? some.length : next);
      return others.length === 0 && (below.length > 0 || next > 0) && below.every((line) => read.some((entry) => names(entry, says(line)) && (sourceDates(line, now).length > 0 || entry.days.has(day) || Boolean(entry.day && entry.until && entry.day <= day && day <= entry.until))));
    };
    return dated.length > 0 && dated.every((index, nth) => {
      if (isDay(index) && listed(index)) return true;
      const above = some.slice((dated[nth - 1] ?? -1) + 1, index).join("\n"), below = some.slice(index + 1, dated[nth + 1] ?? some.length).join("\n");
      const words = [says(some[index]), says(`${above}\n${some[index]}`), says(`${some[index]}\n${below}`)].find((said) => said.size >= 2) ?? says(some.join("\n"));
      const days = [...new Set(sourceDates(some[index], now).filter((day) => day >= today))];
      return read.some((entry) => names(entry, words)
        && (!entry.day ? days.length === 1 : entry.until && entry.until > entry.day ? days.includes(entry.until) : days.every((day) => entry.days.has(day))));
    });
  };
  // In the first months the season's heading still names last year; "2010 – 2020" is what a retrospective covers.
  const lately = Number(today.slice(5, 7)) <= 2 ? year - 1 : year;
  // "Prethodni je održan 20. prosinca 2026. Sljedeći je 28. prosinca": a day without a year goes by the last one that has it.
  const next = (block: string, stated: string[]) => { const last = new Date(`${[...stated].sort().pop()}T12:00:00Z`); return block.split("\n").some((line) => !explicitlyDatedDays(line).length && !otherWeekday(line, last) && sourceDates(line, last).some((day) => day >= today)); };
  const old = (block: string) => { const years = [...block.replace(/(?<!\d)20[0-3]\d\.?\s*[-–—/]\s*20[0-3]\d(?!\d)/g, " ").matchAll(/(?<!\d)20[0-3]\d(?!\d)/g)].map(([value]) => Number(value)); const stated = explicitlyDatedDays(block); return (years.length > 0 && years.every((value) => value < lately)) || (stated.length > 0 && stated.every((day) => day < today) && !next(block, stated)); };
  const wanted = new Set<number>(), told = new Map<string, number>();
  let tooLong = false;
  lines.forEach((line, index) => {
    // A calendar's own clock and page navigation carry dates and say nothing.
    if (line.length > LINE_CHARS) { tooLong ||= upcoming(line.slice(0, 5 * LINE_CHARS)); return; }
    if (CHROME.test(line) || /^neradni dan$/i.test(lines[index + 1] ?? "") || !upcoming(line)) return;
    // An exhibition repeated under every day of a calendar is read once. A long
    // text above it is the day before's: it does not make the exhibition another
    // one, but only after five tellings is it sure to be a repeat.
    const above = lines[index - 2] ?? "", prose = above.length > TITLE_CHARS;
    const said = [...(prose ? [] : [above]), ...lines.slice(Math.max(0, index - 1), index + 2)].join("\n"), times = told.get(said) ?? 0;
    if (times >= (prose ? 5 : 1)) return;
    told.set(said, times + 1);
    for (let near = Math.max(0, index - 2); near <= Math.min(lines.length - 1, index + 3); near++) wanted.add(near);
  });
  const blocks: string[] = [];
  let current: string[] = [], last = -2;
  // "2. i 3. siječnja u 18 sati / XXX / ŽANR": a form its cinema has yet to fill in.
  const blankForm = (some: string[]) => some.length <= 10 && some.some((line) => /^x{3,}$/i.test(line));
  const close = () => { const block = current.join("\n"); if (block.length >= 25 && !blankForm(current) && current.some(upcoming) && !old(block) && !repeats(current)) blocks.push(block); current = []; };
  for (const index of [...wanted].sort((a, b) => a - b)) {
    if (index !== last + 1 || current.join("\n").length + lines[index].length > BLOCK_CHARS) close();
    current.push(lines[index]);
    last = index;
  }
  close();
  return { blocks: blocks.slice(0, MAX_BLOCKS), more: tooLong || blocks.length > MAX_BLOCKS };
}

const FEED_ITEM = /<article data-feed-item="([\d-]*)"><h2><a href="([^"]*)">([\s\S]*?)<\/a><\/h2>/;
/** A summary the feed cut off: what it does not name may stand further on. */
const CUT_OFF = /\[\s*(?:…|\.{3})\s*\]\s*$/;

/**
 * The items of a feed (see `feedAsHtml`). Each says itself what its title,
 * its address and its day of publication are, so its text is read the way an
 * event's own page is, and nothing inside it is taken for another entry.
 */
function readFeed(html: string, url: string, textOf: (html: string) => string, knowledge: Knowledge, now: Date): ListingReading | null {
  const items = html.split(/(?=<article data-feed-item=")/).flatMap((item) => { const head = FEED_ITEM.exec(item); return head ? [{ posted: head[1], link: textOf(head[2]).trim(), title: textOf(head[3]).trim(), body: item.slice(head[0].length) }] : []; });
  if (!items.length) return null;
  const recent = zagrebDateKey(new Date(now.getTime() - RECENT_DAYS * 86_400_000)), leftOut: LeftOut[] = [];
  const candidates = items.flatMap(({ posted, link, title, body }) => {
    if (!title) return [];
    const content = body.replace(/^<p>Objavljeno:[^<]*<\/p>/, ""), text = textOf(content), own = link || url;
    const page = readOwnPage(`<html><body><main><h1>${escapeText(title)}</h1>${content}</main></body></html>`, own, textOf, { title, published: posted || undefined, now });
    const cut = CUT_OFF.test(text), { startsAt = "", endsAt = "", isAllDay = false, occurrences } = page.detail;
    const drop = (reason: string) => { leftOut.push({ title: title.slice(0, 160), url: own, reason }); return []; };
    if (page.over && !(cut && posted >= recent)) return drop(OVER);
    // A season's programme put up in October still names what is on in January.
    if (!startsAt && !page.fragment && (page.stale || (posted && posted < recent))) return drop(STALE);
    const film = tellsOfFilm(text), when = { startsAt, endsAt, isAllDay, ...(occurrences ? { occurrences } : {}) };
    return [required({
      ...blankCandidate(own), ...page.detail, imageUrl: "", title: film ? filmTitle(title) : title,
      category: film ? "film" : knowledge.guessCategory(title) || knowledge.guessCategory(text) || "ostalo", city: townInTitle(title, knowledge.towns) || townIn(text, knowledge.towns),
      ...(startsAt ? { ...when, warnings: page.warnings, ...(page.hourMissing ? { _hourMissing: true } : {}), ...(film && !isAllDay ? { _screening: true } : {}) } : { startsAt: "", _open: true }), ...(posted ? { _published: posted } : {}),
    })];
  });
  const sorted = sortOut(candidates, now, url);
  return { candidates: sorted.candidates, leftOut: [...leftOut, ...sorted.leftOut], unresolved: [], more: false, entries: items.length };
}
const escapeText = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;");

export function readListing(html: string, url: string, textOf: (html: string) => string, knowledge: Knowledge, now = new Date()): ListingReading {
  const feed = readFeed(html, url, textOf, knowledge, now);
  if (feed) return feed;
  const text = textOf(html);
  const schedule = readSchedule(text, { now });
  if (schedule.length >= 2) {
    const city = townIn(text, knowledge.towns);
    const { blocks, more } = upcomingBlocks(besideSchedule(text.split("\n").map((line) => line.trim()).filter(Boolean), now), now);
    return { candidates: schedule.map((screening) => screeningCandidate(screening, { sourceUrl: url, city })), leftOut: [], unresolved: blocks, more, entries: schedule.length };
  }
  const { entries, rest } = readEntries(html, url, now);
  const sorted = sortOut(entries.map((entry) => candidateOf(entry, url, knowledge)), now, url);
  const lines = entries.length ? rest : text.split("\n").map((line) => line.trim()).filter(Boolean);
  const { blocks, more } = upcomingBlocks(lines, now, entries.map(({ title, when, kind }) => ({ title, ...(when && kind === "dated" ? { day: when.day, until: when.until } : {}) })));
  return { ...sorted, unresolved: blocks, more, entries: entries.length };
}

/**
 * A model's answer as a candidate. Only what the fragment itself says counts:
 * a quote that is not in it, or names no day, leaves the field empty. A day or
 * an hour written another way ("9. siječnja" for "9.1.2027.", "19" for "19
 * sati") counts when the fragment states that very day or hour.
 */
export function candidateFromQuotes(event: FragmentEvent, fragment: Fragment, base: Discovered, knowledge: Knowledge, now = new Date()): Discovered | null {
  const squash = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();
  const whole = squash(`${fragment.title ?? ""}\n${fragment.text}`);
  const stated = (quote: string) => (quote.trim() && whole.includes(squash(quote)) ? quote.trim() : "");
  const reference = fragment.published ? new Date(`${fragment.published}T12:00:00Z`) : now;
  const [place, price, free] = [event.place, event.price, event.free].map(stated);
  const text = `${fragment.title ?? ""}\n${fragment.text}`;
  const [date, until] = [event.date, event.until].map((quote) => stated(quote) || (quoteStatedBySource(quote, text, "date", reference) ? quote.trim() : ""));
  // "17:00 – 20:00" for "17:00 i 20:00" would make one event of two performances.
  const sameKind = (quote: string, source: string) => { const own = sourceTimes(quote); return own.length < 2 || source.split("\n").some((line) => { const bare = line.replace(/\d{4}-\d{2}-\d{2}/g, " "); return own.every((hour) => sourceTimes(bare).includes(hour)) && isTimeRange(bare) === isTimeRange(quote); }); };
  const spoken = /^\s*(?:u\s+)?\d{1,2}\s*$/i.test(event.time) ? `${event.time.replace(/\D/g, "")}:00` : event.time;
  const time = (spoken === event.time && stated(event.time)) || (quoteStatedBySource(spoken, text, "time") && sameKind(spoken, text) ? spoken.trim() : "");
  const ends = until ? quoteDates(until, fragment.text, reference) : [], end = [...ends].sort().pop();
  // "15. siječnja … do 12. veljače 2026.": the year at the end is the year of the run, whatever the nearest January is.
  const before = (day: string) => { const year = Number(end!.slice(0, 4)), same = `${year}${day.slice(4)}`; return same <= end! ? same : `${year - 1}${day.slice(4)}`; };
  const byEnd = end !== undefined && explicitlyDatedDays(until).length > 0 && !explicitlyDatedDays(date).length;
  const days = (date ? quoteDates(date, fragment.text, reference) : []).map((day) => (byEnd ? before(day) : day));
  const hours = event.time.trim() || days.length !== 1 ? sourceTimes(time) : hourBeside(days[0], text, reference);
  const day = days[0], last = [...days, ...ends].sort().pop();
  // "Valpovo – najčišći grad" tells of a "Buvljak bez novca" on 9 January.
  const byText = (fragment.another || fragment.several) && base.title ? stated(event.title) : "";
  const title = byText || (fragment.title && !base.title ? fragment.title : base.title || event.title.trim());
  if (!title) return null;
  // A name the text does not hold was made up.
  const named = [...wordsOf(event.title)], words = wordsOf(whole), headline = wordsOf(base.title);
  if (!base.title && named.length && named.filter((word) => [...words].some((other) => other.slice(0, 4) === word.slice(0, 4))).length * 2 < named.length) return null;
  // "27. i 28. prosinca" is two terms, "27. do 28. prosinca" one that lasts.
  const several = days.length > 1 && !until && !/[-–—]|\bdo\b/.test(date) ? [...new Set(days)].sort() : [];
  // "17:00 i 20:00" is two performances, "17:00 – 20:00" one that lasts.
  const showings = day && days.length === 1 && !until && hours.length > 1 && !isTimeRange(time) ? hours : [];
  // "Ulaznice na blagajni" gives no price, and says neither that it is paid nor that it is free.
  const priced = /\d\s*(?:€|eur|kn(?!\p{L})|kun)|€\s*\d/iu.test(price);
  const facts = factsIn([priced && `Ulaznica: ${price}`, !priced && price, free].filter(Boolean).join("\n"));
  const term = day ? termOf({ day, ...(!several.length && last && last > day ? { until: last } : {}), ...(hours[0] ? { time: hours[0] } : {}), ...(hours.length === 2 && !several.length && isTimeRange(time) ? { endTime: hours[1] } : {}), yearStated: Boolean(fragment.published) || whole.includes(day.slice(0, 4)), posted: false }) : { startsAt: "", endsAt: "", isAllDay: false, warnings: [] };
  const occurrences = [...several.map((some) => ({ day: some, time: hours[0] })), ...showings.map((hour) => ({ day, time: hour }))].map((some) => { const { startsAt, endsAt, isAllDay } = termOf({ day: some.day, ...(some.time ? { time: some.time } : {}), yearStated: true, posted: false }); return { startsAt, endsAt: endsAt || null, isAllDay }; });
  return required({
    ...base, ...term, ...(occurrences.length ? { startsAt: occurrences[0].startsAt, occurrences } : {}), title, confidence: 0.7,
    warnings: [...base.warnings, ...term.warnings, ...(byText && fragment.several ? [] : byText ? [`Naslov objave je „${base.title.slice(0, 120)}”. Provjerite naziv.`] : base.title && named.filter((word) => headline.has(word)).length * 2 < named.length ? [`Tekst objave najavljuje „${event.title.trim().slice(0, 120)}”. Provjerite naziv.`] : []), ...(occurrences.length ? ["Izvor navodi više termina. Provjerite ih."] : [])],
    venueName: base.venueName || place, city: base.city || townIn(place, knowledge.towns) || townInTitle(title, knowledge.towns) || townIn(fragment.text, knowledge.towns),
    priceText: base.priceText || (facts.isFree?.value ? "" : facts.priceText?.value ?? (priced ? price : "")), isFree: base.isFree ?? facts.isFree?.value ?? (priced ? false : null),
    category: base.category !== "ostalo" ? base.category : knowledge.guessCategory(title) || "ostalo",
  });
}

/** "27. prosinca u 19 sati", of which the answer gave the day alone: the hour in the one line that names the day. */
function hourBeside(day: string, text: string, reference: Date): string[] {
  const lines = text.split("\n").filter((line) => sourceDates(line, reference).includes(day));
  if (lines.length !== 1 || lines[0].length > 200 || sourceDates(lines[0], reference).length !== 1 || hourOfElse(lines[0])) return [];
  const hours = sourceTimes(lines[0]);
  return hours.length === 1 && !/(?<!\p{L})do\s+\d{1,2}(?:[:.]\d\d)?\s*(?:h|sat)/iu.test(lines[0]) ? hours : [];
}

/**
 * What a source's own markup says, put the way people mean it: midnight is a
 * day without an hour, and what a cinema shows is a film.
 */
export function asMeant<T extends Discovered>(candidate: T): T {
  const clock = (value?: string) => (value ? new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zagreb", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(value)) : "");
  const untimed = Boolean(candidate.startsAt) && !candidate.isAllDay && !candidate.occurrences?.length && clock(candidate.startsAt) === "00:00" && (!candidate.endsAt || /^(?:00:00|23:59)$/.test(clock(candidate.endsAt)));
  const film = /^kino\s+(?!klub)\p{L}/iu.test(candidate.venueName ?? "") && /^(?:izlozbe|ostalo|)$/.test(candidate.category);
  const run = Boolean(candidate.endsAt) && Date.parse(candidate.endsAt!) - Date.parse(candidate.startsAt) > 86_400_000;
  return { ...candidate, ...(film ? { category: "film" } : {}), ...(untimed ? { isAllDay: true, ...(run ? {} : { _hourMissing: true, warnings: [...candidate.warnings, NO_HOUR] }) } : {}) };
}

/** One card for one film in one cinema, with all its screenings, the way it is published. Each screening keeps its own identity. */
export function gatherScreenings<T extends Discovered & { _discoveryKey?: string; _alsoKeys?: string[]; _alsoAt?: string[]; _existingEventId?: number }>(candidates: T[]): T[] {
  const films = new Map<string, T[]>();
  const cards: (T | T[])[] = [];
  for (const candidate of candidates) {
    if (!candidate._screening) { cards.push(candidate); continue; }
    const key = eveningKey(candidate);
    const held = films.get(key);
    if (held) { held.push(candidate); continue; }
    const film = [candidate];
    films.set(key, film);
    cards.push(film);
  }
  return cards.map((card) => (Array.isArray(card) ? card.reduce((film, next) => withScreening(film, next)) : card));
}
export const filmKey = (candidate: Pick<ParsedEventCandidate, "title" | "venueName" | "city">) => [candidate.title, candidate.venueName, candidate.city].map((part) => fold(part ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()).join("|");
/** Films are told apart by name and hall; the evenings of anything else belong together only on one page. */
export const eveningKey = (candidate: Pick<ParsedEventCandidate, "title" | "venueName" | "city" | "category" | "sourceUrl">) => (candidate.category === "film" ? filmKey(candidate) : `${filmKey(candidate)}|${candidate.sourceUrl}`);

const FOR_DAYS = /(?<!\p{L})(?:dvo|tro|[cč]etvero|peto|vi[sš]e)dnevn/iu;
/**
 * A calendar that lists one event under each of its days ("ALFA 91", 28 and
 * 29 December, one page). Its name has to say that it lasts for days, or its
 * own text name them all: a play given on four nights says of each only its
 * own, and stays four entries.
 */
export function markEvenings<T extends Discovered>(candidates: T[], listingUrl: string): T[] {
  const lists = (some: T) => Boolean(some.startsAt) && !some.occurrences?.length && some.sourceUrl !== listingUrl && (!some.endsAt || Date.parse(some.endsAt) - Date.parse(some.startsAt) <= 86_400_000);
  const terms = new Map<string, Set<string>>();
  for (const some of candidates) if (lists(some)) terms.set(eveningKey(some), (terms.get(eveningKey(some)) ?? new Set()).add(some.startsAt));
  const namesAll = (some: T) => { const days = [...new Set([...terms.get(eveningKey(some))!].map((start) => zagrebDateKey(new Date(start))))], told = sourceDates(some.description, new Date(some.startsAt)); return days.length > 1 && (FOR_DAYS.test(some.title) || days.every((day) => told.includes(day))); };
  return candidates.map((some) => (lists(some) && !some._screening && namesAll(some) ? { ...some, _screening: true } : some));
}

/** The same film with one more screening. */
export function withScreening<T extends Discovered & { _discoveryKey?: string; _alsoKeys?: string[]; _alsoAt?: string[]; _existingEventId?: number }>(film: T, next: T): T {
  const terms = (some: T) => (some.occurrences?.length ? some.occurrences : [{ startsAt: some.startsAt, endsAt: some.endsAt || null, isAllDay: Boolean(some.isAllDay) }]);
  const occurrences = [...new Map([...terms(film), ...terms(next)].map((term) => [new Date(term.startsAt).getTime(), term])).values()].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  const _alsoKeys = [...new Set([...(film._alsoKeys ?? []), next._discoveryKey, ...(next._alsoKeys ?? [])])].filter((key): key is string => Boolean(key) && key !== film._discoveryKey);
  // Each evening may have a page of its own; the card opens the one of the first, and keeps the others.
  const [first, second] = Date.parse(next.startsAt) < Date.parse(film.startsAt) ? [next, film] : [film, next];
  const _alsoAt = [...new Set([...(film._alsoAt ?? []), ...(next._alsoAt ?? []), second.sourceUrl])].filter((url) => url && url !== first.sourceUrl).slice(0, 10);
  return { ...film, sourceUrl: first.sourceUrl, ...(_alsoAt.length ? { _alsoAt } : {}), startsAt: occurrences[0].startsAt, isAllDay: Boolean(occurrences[0].isAllDay), endsAt: "", ...(occurrences.length > 1 ? { occurrences } : {}), description: film.description || next.description, imageUrl: film.imageUrl || next.imageUrl,
    ...(film._existingEventId ?? next._existingEventId ? { _existingEventId: film._existingEventId ?? next._existingEventId } : {}), warnings: [...new Set([...film.warnings, ...next.warnings])], _alsoKeys };
}
