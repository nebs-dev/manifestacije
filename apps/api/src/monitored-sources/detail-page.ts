import { explicitlyDatedDays, isTimeRange, sourceDates, sourceTimes } from "../ai-parser/date-evidence";
import type { ParsedEventCandidate } from "../ai-parser/ai-event-parser.service";
import { FRAGMENT_CHARS } from "../ai-parser/discovery-reader";
import { parseZagrebWallTime, zagrebDateKey } from "../common/zagreb-time";
import { readDateField, readTimeField, type DateField } from "./date-field";
import { factsIn } from "../enrichment/facts";
import { addressDay, tooOldToAsk } from "./old-announcements";
import { normalizeDuplicateText } from "../duplicates/duplicate-matching";
import { saysHeld } from "./not-an-event";
import { programmeAhead } from "./programme-parts";
import { primaryContent, type ContentDiagnostics, type PrimaryContent } from "./primary-content";

/**
 * What an event's own page says without asking a model: its picture, its
 * text, a price stated in so many words, and its day where the text leaves
 * one reading. Anything less certain is left out.
 */
const meta = (html: string, name: string) => {
  const tag = (html.match(/<meta\b[^>]*>/gi) ?? []).find((item) => new RegExp(`(?:property|name)=["']${name}["']`, "i").test(item));
  return /\bcontent="([^"]*)"|\bcontent='([^']*)'/i.exec(tag ?? "")?.slice(1).find(Boolean)?.trim() ?? "";
};

const HOUR = /(?<!\d)(?:[01]?\d|2[0-3])(?:[:.][0-5]\d\s*(?:h|sat[ai]?)?|\s*(?:h|sat[ai]?))(?!\p{L}|\d)/iu;
/** Dates that are not the event's: publication, a deadline, the start of sales, when something was founded. */
const OTHER_DATE = /objavljen|a[zž]uriran|rok\b|prijav|natje[cč]aj|pretprodaj|early\s?bird|(?:podjel|prodaj|preuzim|preuze)\p{L}{0,8}(?!\p{L}).{0,40}ulaznic|ulaznic\p{L}{0,4}(?!\p{L}).{0,60}(?:preuze|preuzim|dijel)|osnovan|ro[đd]en|pre?minu/iu;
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

export const NO_HOURS = "Izvor navodi raspon datuma bez sata. Provjerite termine.";
export const BY_NAME = "Datum je izveden iz naziva dočeka Nove godine. Provjerite ga.";
export const SEVERAL_TERMS = "Izvor navodi više termina. Provjerite ih.";

type Term = { startsAt: string; endsAt: string | null; isAllDay: boolean };
export type EventDay = {
  startsAt: string; endsAt: string; isAllDay: boolean; hourMissing: boolean; yearAssumed: boolean;
  /** The terms still to come, where the page gives more than one. */
  occurrences?: Term[];
  /** "Doček Nove 2027. godine" names its day without writing it. */
  byName?: true;
} | "over";

const nextDay = (day: string) => new Date(Date.parse(`${day}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const termsOf = (terms: { day: string; time: string; endTime?: string }[], yearAssumed: boolean, today: string): EventDay | null => {
  const ahead = [...new Map(terms.filter((term) => term.day >= today).map((term) => [`${term.day} ${term.time}`, term])).values()].sort((a, b) => `${a.day} ${a.time}`.localeCompare(`${b.day} ${b.time}`));
  if (!ahead.length) return "over";
  // The night the clocks go forward has no half past two: a term given at it is not known.
  const occurrences = ahead.map(({ day, time, endTime }) => ({ startsAt: parseZagrebWallTime(day, time), endsAt: (endTime && parseZagrebWallTime(endTime < time ? nextDay(day) : day, endTime)) || null, isAllDay: false })).filter((term) => term.startsAt);
  if (!occurrences.length) return null;
  return { startsAt: occurrences[0].startsAt, endsAt: occurrences.length > 1 ? "" : occurrences[0].endsAt ?? "", isAllDay: false, hourMissing: false, yearAssumed, ...(occurrences.length > 1 ? { occurrences } : {}) };
};
/** From one day to another, at the hours stated. */
const runOf = (from: { day: string; time?: string }, until: { day: string; time?: string }, yearAssumed: boolean): EventDay | null => {
  const startsAt = parseZagrebWallTime(from.day, from.time ?? "00:00"), endsAt = parseZagrebWallTime(until.day, until.time ?? "23:59") || parseZagrebWallTime(until.day, "23:59");
  return startsAt ? { startsAt, endsAt, isAllDay: !from.time, hourMissing: false, yearAssumed } : null;
};

/** The lines that are nothing but a date, each with the hour beside it or on the next line: how calendars print a term. */
function printedTerms(lines: string[], reference: Date) {
  // From 21:20 to 00:05 is one evening, not a run of two days.
  const evening = <T extends DateField>(term: T): T => (term.until === nextDay(term.day) && term.time && term.endTime && term.endTime <= "08:00" && term.endTime < term.time ? { ...term, until: undefined } : term);
  return lines.flatMap((line, at) => {
    // "31.12.2026. 22:00 –" and "do 01.01.2027. 06:00" under it are one term.
    const runsOn = /[-–—]\s*$/.test(line) && /^do\s/i.test(lines[at + 1] ?? "") ? readDateField(`${line} ${lines[at + 1]}`, reference) : null;
    if (runsOn?.until && !runsOn.posted) return [evening({ at, ...runsOn, last: at + 1 })];
    if (at && /^do\s/i.test(line) && /[-–—]\s*$/.test(lines[at - 1]) && readDateField(`${lines[at - 1]} ${line}`, reference)?.until) return [];
    const field = readDateField(line.replace(/^(?:from|od|kada|datum(?: i vrijeme)?|date|termin|po[cč]etak)\s*:?\s+/i, "").replace(/\buntil\b/i, "do"), reference);
    if (!field || field.posted) return [];
    const under = field.time ? null : readTimeField(lines[at + 1] ?? "");
    return [evening({ at, ...field, ...(under ? { time: under.time, endTime: under.endTime } : {}), last: under ? at + 1 : at })];
  });
}

/** An exhibition or a season is open for weeks and needs no hour; three days of workshops do. */
export const isShortRun = ({ startsAt, endsAt }: { startsAt: string; endsAt: string }) => Date.parse(endsAt) - Date.parse(startsAt) <= 14 * 86_400_000;

/** What a list of terms prints beside the hour that is no name: the hall, the format, the ticket button. */
const TERM_WORDS = /^(?:\d+\p{L}?|dvoran\p{L}*|sal[aeiu]|hall|kin[oau]|[234]dx?|imax|sinkro\p{L}*|sink|titl\p{L}*|(?:pret)?premijer\p{L}*|repriz\p{L}*|kupi\p{L}*|ulaznic\p{L}*|kart[aeu]|rezervir\p{L}*|rezervacij\p{L}*|rasprodan\p{L}*|dostupn\p{L}*|od|do|u|i|h|sat[ai]?|pocetak|vrijeme|termin|eur|ponedjeljak|utorak|srijeda|cetvrtak|petak|subota|nedjelja|pon|uto|sri|cet|pet|sub|ned)$/u;
/** A title that stands for all that a house, a town or a festival has on. "Radionice u knjižnici" is one thing, whatever each day of it is about. */
const PROGRAMME = /(?<!\p{L})(?:filmsk\p{L}*|dani|tjedan|vikend|mjesec|festival\p{L}*|program\p{L}*|raspored\p{L}*|repertoar\p{L}*|kin[oau]|advent\p{L}*|ciklus\p{L}*|sezon\p{L}*|jeseni?|lj?et[oa]|zim[ae]|susreti|smotr\p{L}*|manifestacij\p{L}*|doga[đd]anj\p{L}*|karneval\p{L}*|fa[sš]nik\p{L}*|poklad\p{L}*|predstave|koncerti|u (?:sije[cč]nju|velja[cč]i|o[zž]ujku|travnju|svibnju|lipnju|srpnju|kolovozu|rujnu|listopadu|studenom|prosincu))(?!\p{L})/iu;
const standsForMany = (title: string) => PROGRAMME.test(title) && !/radionic|te[cč]aj/iu.test(title);
/** What a house has on, each evening an event of its own. A festival, a fair or an Advent is one event with a programme. */
const OF_A_HOUSE = /^(?:(?:kino|filmski|kazali[sš]ni|mjese[cč]ni|tjedni)\s+)?(?:program[ai]?|raspored|repertoar)(?=\s*$|\s+(?:za (?:sije[cč]anj|velja[cč]|o[zž]uj|trav|svib|lip|srp|kolovoz|ruj|listopad|studeni|prosin|vikend|tjed|idu[cć]|ov[aeiou]j?|20\d\d)\p{L}*|u(?! (?:povodu|sklopu|okviru|[cč]ast))|na|kin\p{L}*|projekcij\p{L}*|predstava|doga[đd]anja|(?:\p{L}+\s+)?(?:kazali[sš]t|doma|cent[ar]|kultur|dvoran|klub|muzej|knji[zž]nic)\p{L}*)(?!\p{L}))/iu;
const HOUSE = /^kino(?!\p{L})(?!.*:)|(?<!\p{L})(?:doga[đd]anja|filmsk\p{L}*|predstave|koncerti)(?!\p{L})/iu;
const ONE_WHOLE = /(?<!\p{L})(?:dani|tjedan|vikend|festival\p{L}*|advent\p{L}*|bo[zž]i[cć]n\p{L}*|do[cč]ek\p{L}*|smotr\p{L}*|susreti|manifestacij\p{L}*|karneval\p{L}*|fa[sš]nik\p{L}*|poklad\p{L}*|obljetnic\p{L}*|godi[sš]njic\p{L}*|obilje[zž]avanj\p{L}*|proslav\p{L}*|jeseni?|lj?et[oa]|zim[ae])(?!\p{L})/iu;
export const standsForEvents = (title: string) => (OF_A_HOUSE.test(title.trim()) || HOUSE.test(title.trim())) && !ONE_WHOLE.test(title) && !/radionic|te[cč]aj/iu.test(title);
/** Whether the terms of such a page stand beside different names, and are not one thing held several times. */
function nameDifferentThings(title: string, sections: string[][]): boolean {
  if (!standsForMany(title)) return false;
  // Past the last term the page goes on to other things; only as much belongs to it as to the others.
  const least = Math.max(1, ...sections.slice(0, -1).map((section) => section.length));
  const names = sections.map((section, index) => normalizeDuplicateText((index === sections.length - 1 ? section.slice(0, least) : section).join(" ").replace(/\b20\d\d\b/g, " ")).split(" ").filter((word) => word && !monthOf(word) && !TERM_WORDS.test(word)).join(" "));
  return new Set(names.filter(Boolean)).size > 1;
}

/**
 * "27.12.2026. 14:35" alone over a text that speaks of another day or hour:
 * as likely when the page was put up as when the event is. Not where the text
 * says the same hour, or says no other.
 */
function mayBeStamp(term: { at: number; last: number; day: string; time?: string; until?: string }, lines: string[], reference: Date, today: string): boolean {
  if (!term.time || term.until || term.day > today) return false;
  const rest = lines.filter((_line, at) => at < term.at || at > term.last), hours = sourceTimes(rest.join("\n"));
  // More days printed the same way are a programme.
  if (hours.includes(term.time) || printedTerms(rest, reference).length) return false;
  return sourceDates(rest.join("\n"), reference).some((day) => day > today) || (hours.length > 0 && rest.some((line) => RELATIVE.test(line) && !sourceDates(line, reference).length));
}

/** A date printed as the end of the term above it, or as the hour the doors open, is no other performance. */
const NO_START = /(?<!\p{L})(?:do|kraj\p{L}*|zavr[sš]et\p{L}*|vrata|otvaranj\p{L}*|ulaz|prijav\p{L}*)(?!\p{L})/iu;
const isNoStart = ({ at }: { at: number }, lines: string[]) => [/^\P{N}*/u.exec(lines[at])![0], (lines[at - 1] ?? "").length <= 25 ? lines[at - 1] ?? "" : ""].some((said) => NO_START.test(said));

const STATED_RUN = /\d\.?\s*(?:\p{L}{3,10}\s*)?(?:20\d\d\.?\s*)?(?:[-–—]|\bdo\b)\s*\d/iu;
const TOP_LINES = 14;
/**
 * What the page prints over its text as the event's own term: "29. prosinca"
 * and "18:00" under it, "28.11.2026. u 17:00 - 10.01.2027. u 22:00". It holds
 * whatever other dates the text below goes on to tell of.
 */
function termAtTop(text: string, reference: Date, now: Date, published?: string): EventDay | "unclear" | null {
  const today = zagrebDateKey(now), lines = text.split("\n").filter(Boolean);
  const printed = printedTerms(lines, reference);
  // A bare day that is not ahead may be the day the page was put up.
  const top = printed.filter((term) => term.at < TOP_LINES && (term.time || term.until || term.day > today) && !(term.day === published && !term.time));
  if (!top.length) return null;
  // The first day of a run told once more on its own is the same term.
  const runs = top.filter((term) => term.until);
  const days = new Set(top.filter((term) => term.until || !runs.some((run) => run.day === term.day)).map((term) => `${term.day}/${term.until ?? ""}`));
  const yearAssumed = !published && !top.some((term) => term.yearStated);
  if (days.size === 1) {
    if (top.some((term) => mayBeStamp(term, lines, reference, today))) return "unclear";
    const term = runs.find((some) => some.time) ?? runs[0] ?? top.find((some) => some.time) ?? top[0];
    if ((term.until ?? term.day) < today) return "over";
    if (term.until) return runOf(term, { day: term.until, time: term.endTime }, yearAssumed);
    // "Od 15. do 16. siječnja" in the text, and the calendar printed the first day alone.
    const lasts = lines.filter((line) => STATED_RUN.test(line) && !OTHER_DATE.test(line)).map((line) => sourceDates(line, reference)).find((days) => days.length > 1 && days[0] === term.day && days.every((day, index) => !index || day === nextDay(days[index - 1])));
    if (lasts) return runOf(term, { day: lasts[lasts.length - 1], time: term.time ? term.endTime : undefined }, yearAssumed);
    // The day may stand there twice, with an hour of its own each time. Where one hour is told twice, the telling with an end is kept.
    const timed = top.filter((some) => some.time), starts = timed.some((some) => isNoStart(some, lines)) ? [term] : [...timed].sort((a, b) => Number(Boolean(a.endTime)) - Number(Boolean(b.endTime)));
    return term.time ? termsOf(starts.map(({ day, time, endTime }) => ({ day, time: time!, endTime })), yearAssumed, today) : null;
  }
  // Every screening or performance on a line of its own, and nothing told between them.
  const all = printed.filter((term) => term.time && !term.until);
  const listed = all.length === printed.length && all.every((term, index) => !index || lines.slice(all[index - 1].last + 1, term.at).every((line) => line.length <= 25)) && !nameDifferentThings(lines[0], sectionsOf(all, lines));
  return listed ? termsOf(all.map((term) => ({ day: term.day, time: term.time!, endTime: term.endTime })), yearAssumed, today) : null;
}

/** What stands beside each term and under it, up to the next. */
const sectionsOf = (terms: { at: number; last: number }[], lines: string[]) => terms.map((term, index) => [...lines.slice(term.at, term.last + 1), ...lines.slice(term.last + 1, terms[index + 1]?.at ?? term.last + 4)]);

/** One programme on several days, at the same hours on each: "Ponedjeljak, 28. prosinca 2026." and "od 9:00 do 12:00 sati" under it, four times over. */
function sameHoursEachDay(text: string, reference: Date, now: Date, published?: string): EventDay | null {
  const lines = text.split("\n").filter(Boolean), headings = printedTerms(lines, reference).filter((term) => !term.until);
  if (headings.length < 2 || new Set(headings.map((term) => term.day)).size !== headings.length) return null;
  const hours = headings.map((term, index) => { const own = lines.slice(term.at, headings[index + 1]?.at ?? term.at + 4); const said = own.filter((line) => sourceTimes(line.replace(/\d{4}-\d{2}-\d{2}/g, " ")).length); return said.length === 1 ? sourceTimes(said[0]).join("-") : ""; });
  if (!hours[0] || hours.some((some) => some !== hours[0]) || nameDifferentThings(lines[0], sectionsOf(headings, lines))) return null;
  const [time, endTime, more] = hours[0].split("-");
  if (more) return null;
  return termsOf(headings.map((term) => ({ day: term.day, time, endTime })), !published && !headings.some((term) => term.yearStated), zagrebDateKey(now));
}

const CLOCK = /(?<![\d.])\d{1,2}(?::[0-5]\d(?:\s*(?:h|sat[ai]?))?|(?:\.[0-5]\d)?\s*(?:h|sat[ai]?))(?!\p{L}|\d)/iu;
const LIST_WORD = /^(?:i|te|u|ponedjelj\p{L}*|utor\p{L}*|srijed\p{L}*|[cč]etvrt\p{L}*|pet(?:ak|k\p{L}*)|subot\p{L}*|nedjelj\p{L}*)$/iu;
/**
 * "9. siječnja, a otvorenje je u 18 sati", "polazak u 17 sati": the hour is of
 * something that is told between the day and it, or named right before it.
 */
export function hourOfElse(line: string): boolean {
  const before = line.slice(0, CLOCK.exec(line)?.index ?? 0), between = before.slice(Math.max(0, before.search(/\d(?!.*\d)/s)));
  return /(?:[,;–—-]\s*|\s)(?:a|dok|nakon|zatim|potom)\s|otvorenj|otvaranj/iu.test(between)
    || /prijav|(?<!\p{L})rok(?!\p{L})|vrata|blagajn|prodaj|okuplj|polaz|zatvar|zatvoren|dodjel|ru[cč]ak|podjel|dijel|(?<!\p{L})rad[ei](?!\p{L})|radno vrijeme/iu.test(before);
}
/** Nothing between the first day and the last but more days: "8. siječnja, a repriza 15. siječnja" tells of two things. */
function onlyLists(part: string): boolean {
  const from = part.search(/\d/), until = Math.max(...[...part.matchAll(/\d+/g)].map((match) => match.index! + match[0].length));
  return from >= 0 && (part.slice(from, until).match(/\p{L}+/gu) ?? []).every((word) => monthOf(word) > 0 || LIST_WORD.test(word));
}
/** "Koncerti su 27., 28., 29. i 30. prosinca u 20 sati": as many evenings, each at that hour. "Od 27. do 30." does not say so. */
function listedEvenings(lines: string[], days: string[], reference: Date, today: string, yearAssumed: boolean): EventDay | null {
  const line = lines.find((some) => { const own = sourceDates(some, reference); return own.length > 1 && own.length === days.length; });
  if (!line || STATED_RUN.test(line)) return null;
  const times = sourceTimes(line), clock = CLOCK.exec(line);
  // The hour stands before the whole list or after it; one between two days belongs to the first of them.
  const sides = clock ? [line.slice(0, clock.index), line.slice(clock.index + clock[0].length)] : [];
  // "8., 9. i 10. siječnja, a otvorenje je u 18 sati": the hour is of something else.
  const listed = !hourOfElse(line) && sides.some((side) => sourceDates(side, reference).length === days.length && onlyLists(side));
  return times.length === 1 && listed ? termsOf(days.map((day) => ({ day, time: times[0] })), yearAssumed, today) : null;
}

/** The evening "Doček Nove 2027. godine" is held on; without the year, the coming one, seen from the winter it was written in. */
export function newYearsEve(text: string, reference: Date): string | null {
  const named = /(?<!\p{L})do[cč]e(?:k|ka|ku|kom|ci|kaj\p{L}{0,8})(?!\p{L})[^.\n]{0,30}?(?<!\p{L})nov[eu](?!\p{L})\s*,?\s*(?:godin[eu]\s*)?(?:\(\s*)?(20\d\d)?(?:\.?\s*[-–—/]\s*((?:20)?\d\d)(?!\d))?/iu.exec(text);
  if (!named) return null;
  // "2026./2027.": the evening between the two.
  if (named[1]) return `${+named[1] - (named[2] && +named[2] % 100 === (+named[1] + 1) % 100 ? 0 : 1)}-12-31`;
  const [year, month] = zagrebDateKey(reference).split("-").map(Number);
  return month >= 10 ? `${year}-12-31` : month === 1 ? `${year - 1}-12-31` : null;
}

/** "Radovi će biti gotovi prije dočeka Nove godine" is not about the evening. */
const IN_PASSING = /(?<!\p{L})(?:prije|nakon|poslije|uo[cč]i|pred|iza)\s+(?:\p{L}+\s+)?do[cč]ek\p{L}*/giu;

/** What a town or an institution does through a month, and what asks people to come. */
const WORKS = /(?<!\p{L})(?:radov[ia]|ure[đd]enj|(?:iz|do)gradnj|sanacij|obnov|asfaltir|cijeplj|odvoz|postavljen[aeio]?(?!\p{L})|nabav|isplat|naplat|subvencij|zahtjev|upis[ia]?(?!\p{L})|prijav|natje[cč]aj)/iu;
const INVITES = /izlo[zž]en|vidjeti|otvoren|razgled|pogled|kliza|sanjk|besplatn|posje(?:t|ć)|do[đd]it|pozivamo|svratit|zavirit|pridru[zž]it|zabav|program/iu;
/** "Tijekom mjeseca prosinca 2026.": the whole month. */
function duringMonth(lines: string[], reference: Date): { from: string; until: string; yearStated: boolean } | null {
  for (const line of lines) {
    const match = /(?<!\p{L})tijekom\s+(?:cijelog[a]?\s+)?(?:mjeseca\s+)?(\p{L}{4,10})(?:\s+(20\d\d))?/iu.exec(line);
    const month = match ? monthOf(match[1]) : 0;
    // "Tijekom siječnja nastavljaju se radovi": nobody attends that.
    if (!match || !month || !(saysHeld(line) || saysHeld(lines[0]) || (!WORKS.test(`${lines[0]}\n${line}`) && lines.some((some) => INVITES.test(some))))) continue;
    // "Tijekom siječnja", written in December, is the January to come.
    const [thisYear, thisMonth] = zagrebDateKey(reference).split("-").map(Number);
    const year = match[2] ?? String(thisYear + (month - thisMonth < -6 ? 1 : month - thisMonth > 6 ? -1 : 0));
    return { from: `${year}-${String(month).padStart(2, "0")}-01`, until: `${year}-${String(month).padStart(2, "0")}-${lastDayOf(year, month)}`, yearStated: Boolean(match[2]) };
  }
  return null;
}

/**
 * When an announcement says its event is, where its text leaves one reading:
 * one day still to come, or one unbroken run of days. `published` settles the
 * year of a day written without one. "over" when every day it names has gone
 * by, null when a reader is needed.
 */
export function eventDay(written: string, { published, now = new Date() }: { published?: string; now?: Date } = {}): EventDay | null {
  const today = zagrebDateKey(now);
  const reference = published ? new Date(`${published}T12:00:00Z`) : now;
  let text = spelledOut(written);
  // The moment of publication, which the listing gave as well, is no event's.
  if (published) { const lines = text.split("\n").filter(Boolean), stamp = printedTerms(lines, reference).find((term) => term.at < TOP_LINES && term.day === published && mayBeStamp(term, lines, reference, today)); if (stamp) text = lines.filter((_line, at) => at < stamp.at || at > stamp.last).join("\n"); }
  const top = termAtTop(text, reference, now, published);
  if (top === "unclear") return null;
  const printed = top ?? sameHoursEachDay(text, reference, now, published);
  if (printed) return printed;
  const all = text.split("\n").flatMap((line) => line.split(/(?<=\p{L}{3}['"”“’»)]{0,2}[.!?]['"”“’»)]?)\s+(?=\p{Lu})/u));
  const [lines, aside] = [all.filter((line) => !OTHER_DATE.test(line)), all.filter((line) => OTHER_DATE.test(line))];
  const days = [...new Set(lines.flatMap((line) => sourceDates(line, reference)))].filter((day) => day !== published || lines.some((line) => sourceDates(line, reference).includes(day) && HOUR.test(line))).sort();
  const ahead = days.filter((day) => day >= today);
  const eve = newYearsEve(text.replace(IN_PASSING, " "), reference), month = duringMonth(lines, reference);
  // Nothing it dates is ahead, and still it names when it is: a New Year's Eve, a month.
  if (!ahead.length && eve && !days.some((day) => day.slice(0, 7) === eve.slice(0, 7) && day.slice(8) >= "30")) {
    if (eve < today) return "over";
    const hour = hoursIn(lines);
    return { startsAt: parseZagrebWallTime(eve, hour ?? "00:00"), endsAt: "", isAllDay: !hour, hourMissing: !hour, yearAssumed: false, byName: true };
  }
  if (!ahead.length && month && month.until >= today) return { startsAt: parseZagrebWallTime(month.from, "00:00"), endsAt: parseZagrebWallTime(month.until, "23:59"), isAllDay: true, hourMissing: false, yearAssumed: !published && !month.yearStated };
  if (!days.length) return null;
  // "Radionica 15. siječnja uz obveznu prijavu": the day ahead stands on a line that was set aside.
  if (!ahead.length) return aside.some((line) => sourceDates(line, reference).some((day) => day >= today)) ? null : "over";
  // A day without a year, on a page that does not say when it was written, may be last year's.
  const yearAssumed = !published && !explicitlyDatedDays(text).some((day) => days.includes(day));
  const evenings = days.length > 1 ? listedEvenings(lines, days, reference, today, yearAssumed) : null;
  if (evenings) return evenings;
  const run = days.length > 2 && days.length <= RUN_DAYS && days.every((day, index) => !index || day === nextDay(days[index - 1])) && lines.some((line) => sourceDates(line, reference).length === days.length);
  if (run) return { startsAt: parseZagrebWallTime(days[0], "00:00"), endsAt: parseZagrebWallTime(days[days.length - 1], "23:59"), isAllDay: true, hourMissing: false, yearAssumed };
  if (ahead.length > 1 || days.length > 1) return null;
  const [day] = ahead;
  const beside = lines.filter((line) => sourceDates(line, reference).includes(day));
  // The hour beside the day, or the only one there is. Doors and sales have hours of their own.
  function hoursIn(some: string[]) { const hours = [...new Set(some.filter((line) => !/vrata|blagajn|radno vrijeme|okupljanj/i.test(line)).flatMap((line) => { const times = sourceTimes(line); return times.length === 2 && isTimeRange(line.replace(/\d{4}-\d{2}-\d{2}/g, " ")) ? times.slice(0, 1) : times; }))]; 
    // "19:00 21:00" beside "u 19:00": every line begins at the same hour, and the other is when it ends.
    const first = [...new Set(some.map((line) => sourceTimes(line)).filter((times) => times.length).map((times) => times[0]))];
    return hours.length === 1 ? hours[0] : first.length === 1 && some.some((line) => sourceTimes(line).length === 1) ? first[0] : hours.length ? null : undefined;
  }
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

function detailFacts(page: PrimaryContent, html: string, url: string, textOf: (html: string) => string): Partial<ParsedEventCandidate> {
  const written = page.text.split("\n").filter((line) => line.length >= 40 && line !== page.title).join("\n\n").slice(0, 2500);
  const summary = textOf(meta(html, "og:description") || meta(html, "description"));
  const facts = factsIn(page.text);
  let imageUrl = "";
  try { imageUrl = meta(html, "og:image") ? new URL(meta(html, "og:image").replace(/&amp;/g, "&"), url).toString() : ""; } catch { /* not an address */ }
  return {
    description: written.length >= summary.length ? written : summary, imageUrl,
    ...(facts.priceText ? { priceText: facts.priceText.value } : {}), ...(facts.isFree ? { isFree: facts.isFree.value } : {}),
    ...(facts.ticketUrl ? { ticketUrl: facts.ticketUrl.value } : {}), ...(facts.address ? { address: facts.address.value } : {}), ...(facts.venueName ? { venueName: facts.venueName.value } : {}),
  };
}

export const NOT_READ = "Sadržaj stranice izvora nije pouzdano pročitan. Provjerite podatke na izvoru.";
export const TWO_HOURS = "Izvor navodi dva različita sata početka; upisan je onaj iz teksta. Provjerite vrijeme.";
/**
 * The hour a page's markup states, checked against its text. Some calendars
 * write 20:00 into their markup as 08:00; the text is what visitors read.
 */
export function withHourFromText<T extends Pick<ParsedEventCandidate, "startsAt" | "endsAt" | "warnings"> & { isAllDay?: boolean }>(marked: T, html: string, url: string, now = new Date()): T {
  if (!marked.startsAt || marked.isAllDay) return marked;
  const page = primaryContent(html, url);
  const day = page.complete ? eventDay(page.text, { published: publishedDay(html), now }) : null;
  if (!day || day === "over" || day.isAllDay) return marked;
  const [said, held] = [new Date(day.startsAt), new Date(marked.startsAt)];
  if (zagrebDateKey(said) !== zagrebDateKey(held) || said.getTime() === held.getTime()) return marked;
  const clock = (date: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zagreb", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date);
  // The page may write both: then nobody knows which is the start.
  if (sourceTimes(page.text).includes(clock(held))) return marked;
  return { ...marked, startsAt: day.startsAt, endsAt: "", warnings: [...marked.warnings, TWO_HOURS] };
}

/** What can carry a date: a day and month in figures, or a month. */
const DATE_HINT = /(?<!\d)\d{1,2}\s*[./]\s*\d{1,2}(?!\d)|sije[cč]n|velja[cč]|o[zž]uj|travn|svibn|lipn|srpn|kolovoz|ruj(?:an|n)|listopad|studen|prosin/iu;
/** "u subotu", "sutra": a date only where the page says when it was written. */
const RELATIVE = /ponedjelj|utor(?:ak|k)|srijed|[cč]etvrt|petak|petk|subot|nedjelj|danas|sutra|ve[cč]eras/iu;
const OPENING_CHARS = 700;

export type OwnPage = {
  /** The title the page prints over its own text. */
  title: string;
  detail: Partial<ParsedEventCandidate>;
  /** Every date the page names has passed. */
  over: boolean;
  /** The day is known and the hour is not. */
  hourMissing: boolean;
  /** What to check about the day. */
  warnings: string[];
  /** What only a reader can settle, cut to what matters; null when the text names no date at all. */
  fragment: { title: string; text: string; published?: string; another?: boolean } | null;
  /** The day it gives, where a reader is asked only whose day it is: holds if the reader does not say. */
  stated?: Pick<Exclude<EventDay, "over">, "startsAt" | "endsAt" | "isAllDay">;
  /** Tells of last night; without a day still to come in the answer it is over. */
  report?: true;
  /** Put up long ago, and names no day still to come: see old-announcements.ts. */
  stale?: true;
  /** The page's own text could not be told from what surrounds it: read again, not taken as read. */
  incomplete?: true;
  content: ContentDiagnostics;
};

/** The day that stands alone over a text and in its address as well: "28. 12. 2026." at /2026/12/28/objava. */
function printedDay(text: string, url: string, today: string): string | undefined {
  const day = addressDay(url);
  // Nothing is put up on a day that is still to come: that one is the event's.
  return day && day <= today && text.split("\n").slice(0, 6).some((line) => line.length <= 30 && !HOUR.test(line) && sourceDates(line).join() === day) ? day : undefined;
}

const WEEKDAYS = ["ponedjeljak", "utorak", "srijeda", "četvrtak", "petak", "subota", "nedjelja"], WEEKDAY_STEMS = ["ponedjelj", "utor", "srijed", "cetvrt", "pet", "subot", "nedjelj"];
const WEEKDAY_AND_DAY = /(?<!\p{L})(ponedjelj|utor|srijed|[cč]etvrt|pet(?=ak|ka)|subot|nedjelj)\p{L}{1,3}\s*,?\s+(\d{1,2}\.\s*(?:\d{1,2}\.|\p{L}{4,9})(?:\s*20\d{2})?)/giu;
/** "U nedjelju, 31. prosinca 2026.", which is a Thursday: one of the two is a slip of the source, and only a person can tell which. */
function anotherWeekday(text: string, startsAt: string): string[] {
  const day = zagrebDateKey(new Date(startsAt)), real = (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
  const said = [...text.matchAll(WEEKDAY_AND_DAY)].filter(([, , written]) => sourceDates(written, new Date(`${day}T12:00:00Z`)).join() === day).map(([, name]) => WEEKDAY_STEMS.indexOf(name.toLowerCase().replace("č", "c")));
  return said.length && said.every((some) => some !== real) ? [`Izvor uz datum piše „${WEEKDAYS[said[0]]}”, a to je ${WEEKDAYS[real]}. Provjerite datum.`] : [];
}

/** What a story about last night says when there is more to come. */
const GOES_ON = /ve[cč]eras|(?<!\p{L})(?:(?<!do )danas|sutra|prekosutra|no[cć]as)(?!\p{L})|ostaj[eu]|(?<!\p{L})traj(?:e|u|at)|do kraja (?!ve[cč]eri|no[cć]i|koncerta|programa|predstave)|mo[zž][eu] se (?:raz|po)gledati|prodaj|(?<!\p{L})u (?:ponedjeljak|utorak|srijedu|[cč]etvrtak|petak|subotu|nedjelju)(?!\p{L})/iu;
/** What is still to come, said without a date. "Sinoć je na Tri kralja održan" is not. */
const TO_COME = /(?<!\p{L})(?:(?:idu[cć]|sljede[cć]|naredn)\p{L}* (?:vikend|tjed|ponedjelj|utor|srijed|[cč]etvrt|petak|petk|subot|nedjelj|mjesec)|na (?:valentinovo|tri kralja|bogojavljenje|silvestrovo|staru godinu)(?!\p{L})|ostaj[eu] (?:\p{L}+ )?otvoren|mo[zž][eu] se (?:raz|po)gledati|do kraja (?:sije[cč]nj|velja[cč]|o[zž]ujk|travnj|svibnj|lipnj|srpnj|kolovoz|rujn|listopad|studen|prosinc|mjesec))/iu;
const promises = (text: string) => text.split(/\n|(?<=[.!?])\s+(?=\p{Lu})/u).some((sentence) => { const ahead = TO_COME.exec(sentence); return ahead !== null && !(/^na /iu.test(ahead[0]) && LAST_NIGHT.test(sentence) && !/najav/iu.test(sentence)); });
const LAST_NIGHT = /(?<!\p{L})(?:sino[cć](?:nj\p{L}*)?|ju[cč]er)(?!\p{L})/iu, REPORT_CHARS = 900;
/**
 * "Valpovo – najčišći grad u Hrvatskoj" ends with "Buvljak bez novca, 9.
 * siječnja": the day belongs to a name that is not the title's. Only for a
 * story whose title names nothing that is held, that comes to the day far into
 * its text, and where the sentence with the day shares no word with the title;
 * a reader then says what is on. A report of last night is about last night
 * whatever its title names, and says early on what comes next.
 */
function datesAnother(title: string, text: string, url: string, startsAt: string, reference: Date): boolean {
  const lastNight = LAST_NIGHT.test(text.slice(0, REPORT_CHARS));
  if (!lastNight && (text.length < REPORT_CHARS || saysHeld(title))) return false;
  const day = zagrebDateKey(new Date(startsAt)), words = (some: string) => new Set(normalizeDuplicateText(some).split(" ").filter((word) => word.length >= 4 && !/^(?:grad(?:a|u|om)?|godin\p{L}*|nov\p{L}{1,3})$/u.test(word)).map((word) => word.slice(0, 5)));
  // On valpovo.hr every sentence names Valpovo.
  const site = new URL(url).hostname;
  const said = text.split("\n").filter((line) => sourceDates(line, reference).includes(day)), own = words(title);
  return said.length > 0 && (lastNight || text.indexOf(said[0]) >= REPORT_CHARS) && said.every((line) => line.length >= 40 && /\p{L}{4,}.*\p{L}{4,}.*\p{L}{4,}/u.test(line)) && ![...words(said.join(" "))].some((word) => own.has(word) && !site.includes(word));
}

/** The opening of a long text, and after it only the lines that can say when. */
function focused(text: string, published: string | undefined, now: Date): string {
  if (text.length <= FRAGMENT_CHARS) return text;
  // A programme's hours stand under its days, so it is handed on whole; whoever asks takes it in parts.
  const programme = programmeAhead(text, { published, now });
  if (programme) return programme;
  const dated = text.slice(OPENING_CHARS).split("\n").filter((line) => DATE_HINT.test(line) || RELATIVE.test(line)).map((line) => line.slice(0, 500)), all = [text.slice(0, OPENING_CHARS), ...dated].join("\n");
  if (all.length <= FRAGMENT_CHARS) return all;
  // What has been is the first to give way.
  const today = zagrebDateKey(now), over = (line: string) => { const days = sourceDates(line, published ? new Date(`${published}T12:00:00Z`) : now); return days.length > 0 && days.every((day) => day < today); };
  const rest = dated.filter((line) => !over(line));
  return `${text.slice(0, OPENING_CHARS)}\n${rest.join("\n")}`.slice(0, FRAGMENT_CHARS);
}

/** What an event's own page says, as far as it can be read without a model. */
export function readOwnPage(html: string, url: string, textOf: (html: string) => string, { title = "", published, now = new Date() }: { title?: string; published?: string; now?: Date } = {}): OwnPage {
  const page = primaryContent(html, url, { title });
  // Another story's text, or a menu, says nothing about this event: no date, no price, no "over".
  // What it states about itself in its markup still holds, unless it is another page altogether.
  const { imageUrl, description } = detailFacts({ ...page, text: "" }, html, url, textOf);
  if (!page.complete) return { title: page.title, detail: page.why.problem === "other-address" ? {} : { imageUrl, description }, over: false, hourMissing: false, warnings: [NOT_READ], fragment: null, incomplete: true, content: page.why };
  const facts = detailFacts(page, html, url, textOf);
  const text = page.text;
  const known = publishedDay(html) ?? published, printed = known ? undefined : printedDay(text, url, zagrebDateKey(now));
  // A site that says when it published only over the text: that day is no event's, unless a line gives it an hour.
  const first = eventDay(text, { published: known, now }), isPrinted = first !== null && first !== "over" && printed !== undefined && zagrebDateKey(new Date(first.startsAt)) === printed;
  const posted = known ?? (isPrinted ? printed : undefined);
  const off = saysOff(text) ? [MAYBE_OFF] : [];
  // What the opening gives as one run of days holds, whatever else the programme below it names.
  const opening = [title, textOf(meta(html, "og:description") || meta(html, "description")), ...text.split("\n").filter((line) => line.length >= 40).slice(0, 1)].join("\n");
  const ahead = sourceDates(spelledOut(text), posted ? new Date(`${posted}T12:00:00Z`) : now).filter((some) => some >= zagrebDateKey(now));
  // Months alone say it is over only where the text names no day still to come.
  const dayAhead = ahead.length > 0;
  // "Tijekom siječnja" over a programme with days of its own says less than they do.
  const whole = isPrinted ? eventDay(text, { published: posted, now }) : first, stated = whole || (ahead.length > 1 && !sourceDates(opening, posted ? new Date(`${posted}T12:00:00Z`) : now).length) ? null : eventDay(opening, { published: posted, now });
  const read = whole ?? (stated && stated !== "over" && stated.endsAt ? stated : !dayAhead && !sourceDates(opening).length && monthsOver(text.slice(0, OPENING_CHARS), zagrebDateKey(now)) ? "over" : null);
  // "I sinoć je trg bio pun": a report, whatever it says of the evenings that remain of the season it is about.
  const today = zagrebDateKey(now), later = sourceDates(spelledOut(text), posted ? new Date(`${posted}T12:00:00Z`) : now).some((some) => some >= today && some !== posted);
  const lastNight = LAST_NIGHT.test(text.slice(0, REPORT_CHARS)), report = lastNight && !later;
  // Of a report that has more to tell, only a day and an hour said in one line hold: "večeras, 28. prosinca u 20 sati".
  const said = (some: string) => text.split("\n").some((line) => sourceTimes(line).length > 0 && sourceDates(line, posted ? new Date(`${posted}T12:00:00Z`) : now).includes(some));
  const day = report && read && read !== "over" && !said(zagrebDateKey(new Date(read.startsAt))) ? null : read;
  const promised = lastNight && promises(text);
  if (report && !GOES_ON.test(text) && !promised) return { title: page.title, detail: facts, over: true, hourMissing: false, warnings: [], fragment: null, content: page.why };
  // The days of a festival may stand only in its entries, each with a page of its own. Whether they are its programme is for a reader to say.
  const entries = page.programme && (!day || day === "over") && !dayAhead && standsForMany(title || page.title) ? page.programme : "";
  if (entries && new Set(sourceDates(entries, posted ? new Date(`${posted}T12:00:00Z`) : now).filter((some) => some >= today)).size > 1) {
    const whole = `${text}\n${entries}`;
    return { title: page.title, detail: facts, over: false, hourMissing: false, warnings: off, fragment: { title: title || page.title, text: focused(whole, posted, now), ...(posted ? { published: posted } : {}) }, content: page.why };
  }
  if (day === "over") return { title: page.title, detail: facts, over: true, hourMissing: false, warnings: [], fragment: null, content: page.why };
  // "Program kina, 9. siječnja" with a film at five and another at eight: whose day that is, a reader says.
  const several = day !== null && !day.occurrences && standsForEvents(title || page.title) && !/predstave|koncerti/iu.test(title || page.title) && (OF_A_HOUSE.test((title || page.title).trim()) || new Set(sourceTimes(text)).size > 1);
  const another = several || day !== null && datesAnother(title || page.title, text, url, day.startsAt, posted ? new Date(`${posted}T12:00:00Z`) : now);
  if (day && !another) return { title: page.title, detail: { ...facts, startsAt: day.startsAt, endsAt: day.endsAt, isAllDay: day.isAllDay, ...(day.occurrences ? { occurrences: day.occurrences } : {}) }, over: false, hourMissing: day.hourMissing, warnings: [...anotherWeekday(text, day.startsAt), ...(day.hourMissing ? [NO_HOUR] : []), ...(day.isAllDay && day.endsAt && isShortRun(day) ? [NO_HOURS] : []), ...(day.occurrences ? [SEVERAL_TERMS] : []), ...(day.byName ? [BY_NAME] : []), ...(day.yearAssumed ? [NO_YEAR] : []), ...off], fragment: null, content: page.why };
  // An answer counts only where it quotes a day still to come: without one in the text there is nothing to ask.
  // "U subotu" is at most a week after the day it was written.
  const lately = zagrebDateKey(new Date(now.getTime() - 8 * 86_400_000));
  const dated = dayAhead || Boolean(posted && posted >= lately && RELATIVE.test(text));
  const name = title || page.title;
  // It goes on, but nothing says when: "prodaja kolača", "do kraja godine".
  if (report && !dated && !promised) return { title: page.title, detail: facts, over: true, hourMissing: false, warnings: [], fragment: null, content: page.why };
  if (!dayAhead && tooOldToAsk(posted ?? addressDay(url), name, now)) return { title: page.title, detail: facts, over: false, stale: true, hourMissing: false, warnings: off, fragment: null, content: page.why };
  return { title: page.title, detail: facts, over: false, hourMissing: false, warnings: off, fragment: dated ? { title: name, text: focused(text, posted, now), ...(posted ? { published: posted } : {}), ...(another || lastNight ? { another: true } : {}) } : null, ...(several ? { stated: { startsAt: day.startsAt, endsAt: day.endsAt, isAllDay: day.isAllDay } } : {}), ...(lastNight ? { report: true as const } : {}), content: page.why };
}
