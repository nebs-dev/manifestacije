import { explicitlyDatedDays, sourceTimes } from "../ai-parser/date-evidence";
import { plainText } from "../common/rich-text";
import { shiftZagrebCalendarDays, zagrebLocalToUtc } from "../common/weekend";
import { formatZagrebIso, zagrebDateKey } from "../common/zagreb-time";

/**
 * What kind of schedule an event has, and what is wrong with the one it was
 * entered with. An exhibition opened at 18:00 that hangs for sixty days is a
 * range of days with an opening, not one event of 1,440 hours.
 *
 * Pure rules on the existing model (startsAt, endsAt, isAllDay, occurrences).
 * Only what the source leaves no doubt about is changed; the rest is a
 * question for the editor.
 */
export type ScheduleInput = {
  title?: string | null; description?: string | null; category?: string | null;
  startsAt?: string | Date | null; endsAt?: string | Date | null; isAllDay?: boolean | null;
  occurrences?: { startsAt: string | Date; endsAt?: string | Date | null }[] | null;
};
export type ScheduleKind = "permanent" | "exhibition" | "recurring" | "performances" | "festival" | "single";

const DAY = 86_400_000;
/** Longer than this in one timed slot is a run of days, not a night out. */
export const TIMED_RANGE_DAYS = 3;
/** An overnight event ends by this hour. */
const OVERNIGHT_UNTIL = 9;

const fold = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const PERMANENT = /\bstaln[iaoe]\w* (?:muzejsk\w+ )?(?:postav|izlozb|zbirk)/;
const EXHIBITION = /\bizlozb|\bizlozen/;
/** Something held beside an exhibition has hours of its own. */
const BESIDE_EXHIBITION = /\b(?:uz|o|povodom|kroz|po)\s+(?:\w+\s+)?izlozb|radionic|predavanj|vodenj|vodstv|koncert|razgovor/;
const RECURRING = /\bsvak(?:i|e|og|u|oga)\s+(?:tjed|dan|ponedjelj|utor|srijed|cetvrt|pet|subot|nedjelj)|\btjedno\b|\bjednom tjedno|\b(?:ponedjeljkom|utorkom|srijedom|cetvrtkom|petkom|subotom|nedjeljom)\b|\byoga\b|\bjoga\b|\btecaj/;
const FESTIVAL = /\bfestival|\bdani\b|\bsajam|\badvent|\bkarneval|\bturnir|\btjedan\b|\blig[ae]\b/;

const at = (value?: string | Date | null) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
};
const spanDays = (input: ScheduleInput) => {
  const start = at(input.startsAt), end = at(input.endsAt);
  return start && end ? (end.getTime() - start.getTime()) / DAY : 0;
};
const hour = (date: Date) => Number(formatZagrebIso(date).slice(11, 13));
const clock = (date: Date) => formatZagrebIso(date).slice(11);
const hrDay = (date: Date) => { const key = zagrebDateKey(date); return `${key.slice(8)}.${key.slice(5, 7)}.${key.slice(0, 4)}.`; };

export function scheduleKind(input: ScheduleInput): ScheduleKind {
  const title = fold(input.title ?? "");
  const text = `${title} ${fold(plainText(input.description))}`;
  if (PERMANENT.test(title)) return "permanent";
  if (!BESIDE_EXHIBITION.test(title) && (EXHIBITION.test(title) || (input.category === "izlozbe" && EXHIBITION.test(text)))) return "exhibition";
  if ((input.occurrences?.length ?? 0) > 1) return "performances";
  if (spanDays(input) > TIMED_RANGE_DAYS && RECURRING.test(text)) return "recurring";
  if (spanDays(input) >= 1 && FESTIVAL.test(title)) return "festival";
  return "single";
}

/** "Ostaje otvorena do kraja siječnja", "traje do ožujka". */
const GOES_ON = /\b(?:traj\w*|ostaj\w*(?: \w+)?|otvoren\w*|razgledati|pogledati|posjetiti|sastaj\w*|odrzava\w* se) (?:\w+ ){0,3}?do (?:kraja |sredine |pocetka )?(?:\d{1,2}\. ?)?(?:sijecnj|veljac|ozujk|travnj|svibnj|lipnj|srpnj|kolovoz|rujn|listopad|studen|prosinc|\d{1,2}\.|godine|mjeseca|sezone|proljec|ljeta|jeseni|zime)|\btraj\w* cijel\w* (?:mjesec|godin|sezon|zim|ljet|jesen|sijecanj|veljac|ozujak|travanj|svibanj|lipanj|srpanj|kolovoz|rujan|listopad|studeni|prosinac)/;

/** Goes on after the day it is announced by, even when no end is given: an exhibition, a course, a fair, a rink, or what its text says is held every week. */
export function lastsBeyondItsStart(input: ScheduleInput): boolean {
  const title = fold(input.title ?? ""), text = `${title} ${fold(plainText(input.description))}`;
  return ["permanent", "exhibition", "recurring", "festival"].includes(scheduleKind(input)) || RECURRING.test(text) || GOES_ON.test(text) || FESTIVAL.test(title) || /\bkliza(?:li|nj)|\bskol[aeu]\b/.test(title);
}

const dayStart = (date: Date) => { const [y, m, d] = zagrebDateKey(date).split("-").map(Number); return zagrebLocalToUtc(y, m, d); };
const dayEnd = (date: Date) => { const [y, m, d] = zagrebDateKey(date).split("-").map(Number); return zagrebLocalToUtc(y, m, d, 23, 59); };

export type ScheduleRepair = { startsAt: string; endsAt: string; isAllDay: boolean; description?: string; note: string };

/**
 * The schedule an exhibition entered as one long timed slot should have: its
 * days, with the hour of the start kept in the description. Null when there
 * is nothing to repair, or when the event has performances of its own.
 */
export function exhibitionRange(input: ScheduleInput): ScheduleRepair | null {
  const start = at(input.startsAt), end = at(input.endsAt);
  if (!start || !end || input.isAllDay || input.occurrences?.length || spanDays(input) <= TIMED_RANGE_DAYS) return null;
  if (scheduleKind(input) !== "exhibition") return null;
  const text = plainText(input.description);
  const opening = /otvoren|otvara/.test(fold(`${input.title} ${text}`));
  const time = clock(start);
  const stated = time === "00:00" || sourceTimes(text).includes(time);
  const line = `${opening ? "Otvorenje" : "Početak"}: ${hrDay(start)} u ${time}.`;
  return {
    startsAt: dayStart(start).toISOString(), endsAt: dayEnd(end).toISOString(), isAllDay: true,
    ...(stated ? {} : { description: [input.description?.trim(), line].filter(Boolean).join("\n\n") }),
    note: `Izložba je upisana kao raspon dana (${hrDay(start)} – ${hrDay(end)})${time === "00:00" ? "" : `; ${opening ? "otvorenje" : "početak"} u ${time} naveden je u opisu`}.`,
  };
}

/** "22:00 – 04:00" entered on one day ends the next morning. */
export function overnightEnd(input: ScheduleInput): Date | null {
  const start = at(input.startsAt), end = at(input.endsAt);
  if (!start || !end || input.isAllDay || end >= start) return null;
  if (zagrebDateKey(start) !== zagrebDateKey(end) || hour(end) >= OVERNIGHT_UNTIL || hour(start) < 15) return null;
  return shiftZagrebCalendarDays(end, 1);
}

type RepairableCandidate = {
  title: string; description: string; startsAt: string; endsAt: string; isAllDay?: boolean; category?: string;
  occurrences?: { startsAt: string; endsAt?: string | null }[]; warnings: string[]; _status?: string;
};

/** What is certain is set right before anybody reviews the candidate, and said on it. */
export function repairCandidateSchedule<T extends RepairableCandidate>(candidate: T): T {
  if (candidate._status === "created" || candidate._status === "ignored") return candidate;
  const nights = candidate.occurrences?.map((row) => overnightEnd(row));
  if (nights?.some(Boolean)) {
    const occurrences = candidate.occurrences!.map((row, index) => (nights[index] ? { ...row, endsAt: nights[index]!.toISOString() } : row));
    return { ...candidate, occurrences, warnings: [...candidate.warnings, "Neki termini završavaju iza ponoći: upisan je sljedeći dan. Provjerite."] };
  }
  const night = overnightEnd(candidate);
  if (night) return { ...candidate, endsAt: night.toISOString(), warnings: [...candidate.warnings, "Završetak je iza ponoći: upisan je sljedeći dan. Provjerite."] };
  const range = exhibitionRange(candidate);
  if (!range) return candidate;
  const { note, description, ...schedule } = range;
  return { ...candidate, ...schedule, description: description ?? candidate.description, warnings: [...candidate.warnings, note] };
}

/** The text without the sentences about something else than when the event is. */
const withoutLines = (text: string, about: RegExp) => text.split(/\n|(?<=[^\d\s][.!?])\s+/).filter((line) => !about.test(fold(line))).join("\n");

export type ScheduleIssue = { code: "exhibition_timed" | "recurring_range" | "permanent_event" | "date_text_conflict" | "time_text_conflict"; severity: "important" | "suggested"; message: string };

/** What an editor should look at in a stored event's schedule. `createdAt` bounds which dates in the text are announcements. */
export function scheduleIssues(input: ScheduleInput & { createdAt: Date }): ScheduleIssue[] {
  const issues: ScheduleIssue[] = [];
  const start = at(input.startsAt);
  if (!start) return issues;
  const kind = scheduleKind(input);
  const text = `${input.title ?? ""}\n${plainText(input.description)}`;
  if (kind === "permanent") {
    issues.push({ code: "permanent_event", severity: "suggested", message: "Stalni postav nije događaj s terminom. Provjerite treba li ostati u kalendaru." });
  }
  const range = exhibitionRange(input);
  if (range) {
    issues.push({ code: "exhibition_timed", severity: "suggested", message: `Izložba je upisana kao jedan termin od ${Math.round(spanDays(input))} dana. Predlažemo raspon dana, a sat otvorenja u opisu.` });
  } else if (kind === "recurring" && !input.isAllDay && !input.occurrences?.length) {
    issues.push({ code: "recurring_range", severity: "important", message: `Događaj se ponavlja, a upisan je kao jedan termin od ${Math.round(spanDays(input))} dana. Upišite pojedinačne termine.` });
  }
  const end = [at(input.endsAt), ...(input.occurrences ?? []).map((row) => at(row.endsAt) ?? at(row.startsAt)), start]
    .reduce<Date>((latest, date) => (date && date > latest ? date : latest), start);
  const [from, to, written] = [zagrebDateKey(start), zagrebDateKey(end), zagrebDateKey(input.createdAt)];
  // Only days the text dates in full, and only ones still ahead when it was written: "osnovan 12.5.2014." announces nothing.
  // A deadline or an advance sale has a date of its own, which is not the event's.
  const announced = explicitlyDatedDays(withoutLines(text, /prijav|\brok\b|natjecaj|pretprodaj|kotizacij/)).filter((day) => day >= written);
  if (announced.length && !announced.some((day) => day >= from && day <= to)) {
    const names = announced.slice(0, 3).map((day) => `${day.slice(8)}.${day.slice(5, 7)}.${day.slice(0, 4)}.`).join(", ");
    issues.push({ code: "date_text_conflict", severity: "important", message: `Upisan je ${hrDay(start)}, a tekst navodi ${names}. Provjerite koji je datum točan.` });
  } else if (!input.isAllDay && !input.occurrences?.length && spanDays(input) < 1) {
    const times = sourceTimes(withoutLines(plainText(input.description), /vrata|blagajn|prijav|radno vrijeme|okupljanj/));
    if (times.length === 1 && times[0] !== clock(start) && clock(start) !== "00:00") {
      issues.push({ code: "time_text_conflict", severity: "suggested", message: `Početak je upisan u ${clock(start)}, a opis navodi ${times[0]}. Provjerite sat.` });
    }
  }
  return issues;
}
