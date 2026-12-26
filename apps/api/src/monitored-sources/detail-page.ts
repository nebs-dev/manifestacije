import { explicitlyDatedDays, isTimeRange, sourceDates, sourceTimes } from "../ai-parser/date-evidence";
import type { ParsedEventCandidate } from "../ai-parser/ai-event-parser.service";
import { parseZagrebWallTime, zagrebDateKey } from "../common/zagreb-time";
import { readTimeField } from "./date-field";
import { factsIn } from "../enrichment/facts";
import { normalizeDuplicateText } from "../duplicates/duplicate-matching";

/**
 * What an event's own page says without asking a model: its picture, its
 * text, a price stated in so many words, and its day where the text leaves
 * one reading. Anything less certain is left out.
 */
const meta = (html: string, name: string) => {
  const tag = (html.match(/<meta\b[^>]*>/gi) ?? []).find((item) => new RegExp(`(?:property|name)=["']${name}["']`, "i").test(item));
  return /\bcontent="([^"]*)"|\bcontent='([^']*)'/i.exec(tag ?? "")?.slice(1).find(Boolean)?.trim() ?? "";
};

/** The page's own article, without what surrounds it. */
export function articleOf(html: string): string {
  const article = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html)?.[1] ?? /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html)?.[1];
  return article && article.length > 200 ? article : html;
}

const HOUR = /(?<!\d)(?:[01]?\d|2[0-3])(?:[:.][0-5]\d\s*(?:h|sat[ai]?)?|\s*(?:h|sat[ai]?))(?!\p{L}|\d)/iu;
/** Dates that are not the event's: publication, a deadline, the start of sales, when something was founded. */
const OTHER_DATE = /objavljen|a[zž]uriran|rok\b|prijav|natje[cč]aj|pretprodaj|osnovan|ro[đd]en|pre?minu/i;
const RUN_DAYS = 100;
const MONTHS = ["sijec", "veljac", "ozuj", "travnj", "svib", "lip", "srp", "kolovoz", "ruj", "listopad", "studen", "prosin"];
const monthOf = (word: string) => MONTHS.findIndex((stem) => normalizeDuplicateText(word).startsWith(stem)) + 1;
const lastDayOf = (year: string, month: number) => new Date(Date.UTC(Number(year), month, 0)).getUTCDate();
/** "od 15. svibnja do kolovoza 2026.": the year at the end is that of both, and the month lasts to its last day. */
const spelledOut = (text: string) => text.replace(/(\d{1,2}\.\s*\p{L}{3,10})\s*(do|–|-)\s*(\p{L}{3,10})\s+(20\d\d)/gu, (all, from: string, to: string, name: string, year: string) =>
  (monthOf(name) ? `${from} ${year}. ${to} ${lastDayOf(year, monthOf(name))}. ${name} ${year}` : all));
/** "veljača 2026. – travanj 2026.", and no day at all: over once the last of its months is. */
function monthsOver(text: string, today: string): boolean {
  const months = [...text.matchAll(/(\p{L}{3,10})\s+(20\d\d)\b/gu)].filter(([, name]) => monthOf(name)).map(([, name, year]) => `${year}-${String(monthOf(name)).padStart(2, "0")}-${lastDayOf(year, monthOf(name))}`);
  return months.length > 0 && months.every((day) => day < today);
}

export const NO_HOUR = "Izvor ne navodi sat početka. Provjerite vrijeme.";
export const MAYBE_OFF = "Tekst izvora spominje otkazivanje ili odgodu. Provjerite održava li se događaj.";
/** "Koncert je otkazan": this one is off. "Prethodna izvedba je otkazana" speaks of another. */
const saysOff = (text: string) => text.split(/(?<=[.!?])\s+|\n/).some((sentence) => /(?<!\p{L})(?:(?:je|su|bit [cć]e)\s+(?:\p{L}+\s+)?(?:otkazan|odgo[đd]en)[aeio]?|(?:otkazan|odgo[đd]en)[aeio]?\s+(?:je|su)|(?:se\s+)?(?:otkazuj|odga[đd]a)\p{L}*(?:\s+se)?|ne[cć]e se odr[zž]ati|ne odr[zž]ava se)(?!\p{L})/iu.test(sentence) && !/prethodn|pro[sš]l|lani|zamjensk/iu.test(sentence));
export const NO_YEAR = "Izvor ne navodi godinu; upisana je najbliža. Provjerite datum.";

export type EventDay = { startsAt: string; endsAt: string; isAllDay: boolean; hourMissing: boolean; yearAssumed: boolean } | "over";

/**
 * When an announcement says its event is, where its text leaves one reading:
 * one day still to come, or one unbroken run of days. `published` settles the
 * year of a day written without one. "over" when every day it names has gone
 * by, null when a reader is needed.
 */
export function eventDay(written: string, { published, now = new Date() }: { published?: string; now?: Date } = {}): EventDay | null {
  const text = spelledOut(written);
  const today = zagrebDateKey(now);
  const reference = published ? new Date(`${published}T12:00:00Z`) : now;
  const all = text.split("\n").flatMap((line) => line.split(/(?<=\p{L}{3}[.!?])\s+(?=\p{Lu})/u));
  const [lines, aside] = [all.filter((line) => !OTHER_DATE.test(line)), all.filter((line) => OTHER_DATE.test(line))];
  const days = [...new Set(lines.flatMap((line) => sourceDates(line, reference)))].filter((day) => day !== published || lines.some((line) => sourceDates(line, reference).includes(day) && HOUR.test(line))).sort();
  if (!days.length) return null;
  const ahead = days.filter((day) => day >= today);
  // "Radionica 15. siječnja uz obveznu prijavu": the day ahead stands on a line that was set aside.
  if (!ahead.length) return aside.some((line) => sourceDates(line, reference).some((day) => day >= today)) ? null : "over";
  const next = (day: string) => new Date(Date.parse(`${day}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  // A day without a year, on a page that does not say when it was written, may be last year's.
  const yearAssumed = !published && !explicitlyDatedDays(text).some((day) => days.includes(day));
  const run = days.length > 2 && days.length <= RUN_DAYS && days.every((day, index) => !index || day === next(days[index - 1])) && lines.some((line) => sourceDates(line, reference).length === days.length);
  if (run) return { startsAt: parseZagrebWallTime(days[0], "00:00"), endsAt: parseZagrebWallTime(days[days.length - 1], "23:59"), isAllDay: true, hourMissing: false, yearAssumed };
  if (ahead.length > 1 || days.length > 1) return null;
  const [day] = ahead;
  const beside = lines.filter((line) => sourceDates(line, reference).includes(day));
  // The hour beside the day, or the only one there is. Doors and sales have hours of their own.
  const hoursIn = (some: string[]) => { const hours = [...new Set(some.filter((line) => !/vrata|blagajn|radno vrijeme|okupljanj/i.test(line)).flatMap((line) => { const times = sourceTimes(line); return times.length === 2 && isTimeRange(line.replace(/\d{4}-\d{2}-\d{2}/g, " ")) ? times.slice(0, 1) : times; }))]; return hours.length === 1 ? hours[0] : hours.length ? null : undefined; };
  const either = beside.some((line) => /\d\s+ili\s+\d/i.test(line));
  const near = either ? null : hoursIn(beside), hour = near === undefined ? hoursIn(lines) : near;
  const startsAt = parseZagrebWallTime(day, hour ?? "00:00");
  return startsAt ? { startsAt, endsAt: "", isAllDay: !hour, hourMissing: !hour, yearAssumed } : null;
}

const POSTED_AT = ["article:published_time", "og:published_time", "datePublished"];
/** The day a page says it was published. */
export function publishedDay(html: string): string | undefined {
  const stated = POSTED_AT.map((name) => meta(html, name)).find(Boolean) ?? /"datePublished"\s*:\s*"([^"]{10,40})"/.exec(html)?.[1];
  const date = stated ? new Date(stated) : null;
  return date && Number.isFinite(date.getTime()) ? zagrebDateKey(date) : undefined;
}

/** The event's text on its own page: the article alone, a paragraph per line. */
/** What stands in each of these elements, in one pass: a page of unclosed tags must not be searched to its end for every one of them. */
function bodiesOf(html: string, names: string): string[] {
  const tags = [...html.matchAll(new RegExp(`<(/?)(${names})\\b[^<>]*>`, "gi"))].map((match) => ({ closes: Boolean(match[1]), name: match[2].toLowerCase(), from: match.index!, to: match.index! + match[0].length }));
  const lastClosed = new Map(tags.filter((tag) => tag.closes).map((tag) => [tag.name, tag.from]));
  const bodies: string[] = [];
  let open: (typeof tags)[number] | undefined;
  for (const tag of tags) {
    if (open && tag.name === open.name) { bodies.push(html.slice(open.to, tag.from)); open = undefined; }
    if (!open && !tag.closes && tag.from < (lastClosed.get(tag.name) ?? -1)) open = tag;
  }
  return bodies;
}

export function articleText(html: string, textOf: (html: string) => string): string {
  const article = articleOf(html);
  if (article !== html) return textOf(article);
  const title = textOf(/<h1\b[^<>]*>([\s\S]{0,2000}?)<\/h1>/i.exec(html)?.[1] ?? "");
  const paragraphs = bodiesOf(html, "p|li|h[2-4]|td|time").map(textOf).filter((line) => line.length < 2_000 && (line.length >= 12 || explicitlyDatedDays(line).length > 0 || readTimeField(line) !== null));
  const said = [title, textOf(meta(html, "og:description") || meta(html, "description")), ...paragraphs].filter(Boolean).join("\n");
  return paragraphs.length ? said : textOf(html);
}

function detailFacts(html: string, url: string, textOf: (html: string) => string): Partial<ParsedEventCandidate> {
  const article = articleOf(html);
  const paragraphs = bodiesOf(article, "p").map(textOf).filter((text) => text.length >= 40);
  const written = paragraphs.join("\n\n").slice(0, 2500);
  const summary = textOf(meta(html, "og:description") || meta(html, "description"));
  const text = article === html ? `${summary}\n${written}` : textOf(article);
  const facts = factsIn(text);
  let imageUrl = "";
  try { imageUrl = meta(html, "og:image") ? new URL(meta(html, "og:image").replace(/&amp;/g, "&"), url).toString() : ""; } catch { /* not an address */ }
  return {
    description: written.length >= summary.length ? written : summary, imageUrl,
    ...(facts.priceText ? { priceText: facts.priceText.value } : {}), ...(facts.isFree ? { isFree: facts.isFree.value } : {}),
    ...(facts.ticketUrl ? { ticketUrl: facts.ticketUrl.value } : {}), ...(facts.address ? { address: facts.address.value } : {}), ...(facts.venueName ? { venueName: facts.venueName.value } : {}),
  };
}

export const TWO_HOURS = "Izvor navodi dva različita sata početka; upisan je onaj iz teksta. Provjerite vrijeme.";
/**
 * The hour a page's markup states, checked against its text. Some calendars
 * write 20:00 into their markup as 08:00; the text is what visitors read.
 */
export function withHourFromText<T extends Pick<ParsedEventCandidate, "startsAt" | "endsAt" | "warnings"> & { isAllDay?: boolean }>(marked: T, html: string, textOf: (html: string) => string, now = new Date()): T {
  const day = marked.startsAt && !marked.isAllDay ? eventDay(articleText(html, textOf), { published: publishedDay(html), now }) : null;
  if (!day || day === "over" || day.isAllDay) return marked;
  const [said, held] = [new Date(day.startsAt), new Date(marked.startsAt)];
  if (zagrebDateKey(said) !== zagrebDateKey(held) || said.getTime() === held.getTime()) return marked;
  const clock = (date: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zagreb", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date);
  // The page may write both: then nobody knows which is the start.
  if (sourceTimes(articleText(html, textOf)).includes(clock(held))) return marked;
  return { ...marked, startsAt: day.startsAt, endsAt: "", warnings: [...marked.warnings, TWO_HOURS] };
}

/** What can carry a date: a day and month in figures, or a month. */
const DATE_HINT = /(?<!\d)\d{1,2}\s*[./]\s*\d{1,2}(?!\d)|sije[cč]n|velja[cč]|o[zž]uj|travn|svibn|lipn|srpn|kolovoz|ruj(?:an|n)|listopad|studen|prosin/iu;
/** "u subotu", "sutra": a date only where the page says when it was written. */
const RELATIVE = /ponedjelj|utor(?:ak|k)|srijed|[cč]etvrt|petak|petk|subot|nedjelj|danas|sutra|ve[cč]eras/iu;
const FRAGMENT_CHARS = 2_400, OPENING_CHARS = 700;

export type OwnPage = {
  detail: Partial<ParsedEventCandidate>;
  /** Every date the page names has passed. */
  over: boolean;
  /** The day is known and the hour is not. */
  hourMissing: boolean;
  /** What to check about the day. */
  warnings: string[];
  /** What only a reader can settle, cut to what matters; null when the text names no date at all. */
  fragment: { title: string; text: string; published?: string } | null;
};

/** The opening of a long text, and after it only the lines that can say when. */
function focused(text: string): string {
  if (text.length <= FRAGMENT_CHARS) return text;
  const rest = text.slice(OPENING_CHARS).split("\n").filter((line) => DATE_HINT.test(line) || RELATIVE.test(line)).map((line) => line.slice(0, 500));
  return `${text.slice(0, OPENING_CHARS)}\n${rest.join("\n")}`.slice(0, FRAGMENT_CHARS);
}

/** What an event's own page says, as far as it can be read without a model. */
export function readOwnPage(html: string, url: string, textOf: (html: string) => string, { title = "", published, now = new Date() }: { title?: string; published?: string; now?: Date } = {}): OwnPage {
  const facts = detailFacts(html, url, textOf);
  const text = articleText(html, textOf);
  const posted = publishedDay(html) ?? published;
  const off = saysOff(text) ? [MAYBE_OFF] : [];
  // What the opening gives as one run of days holds, whatever else the programme below it names.
  const opening = [title, textOf(meta(html, "og:description") || meta(html, "description")), ...text.split("\n").filter((line) => line.length >= 40).slice(0, 1)].join("\n");
  const whole = eventDay(text, { published: posted, now }), stated = whole ? null : eventDay(opening, { published: posted, now });
  const day = whole ?? (stated && stated !== "over" && stated.endsAt ? stated : !sourceDates(opening).length && monthsOver(text.slice(0, OPENING_CHARS), zagrebDateKey(now)) ? "over" : null);
  if (day === "over") return { detail: facts, over: true, hourMissing: false, warnings: [], fragment: null };
  if (day) return { detail: { ...facts, startsAt: day.startsAt, endsAt: day.endsAt, isAllDay: day.isAllDay }, over: false, hourMissing: day.hourMissing, warnings: [...(day.hourMissing ? [NO_HOUR] : []), ...(day.yearAssumed ? [NO_YEAR] : []), ...off], fragment: null };
  // An answer counts only where it quotes a day still to come: without one in the text there is nothing to ask.
  // "U subotu" is at most a week after the day it was written.
  const today = zagrebDateKey(now), lately = zagrebDateKey(new Date(now.getTime() - 8 * 86_400_000));
  const dated = sourceDates(spelledOut(text), posted ? new Date(`${posted}T12:00:00Z`) : now).some((some) => some >= today) || Boolean(posted && posted >= lately && RELATIVE.test(text));
  const name = title || textOf(/<h1\b[^<>]*>([\s\S]{0,2000}?)<\/h1>/i.exec(html)?.[1] ?? "").trim();
  return { detail: facts, over: false, hourMissing: false, warnings: off, fragment: dated ? { title: name, text: focused(text), ...(posted ? { published: posted } : {}) } : null };
}
