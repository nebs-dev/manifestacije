import { explicitlyDatedDays, sourceDates } from "../ai-parser/date-evidence";
import { normalizeDuplicateText, probableDuplicate, type DuplicateRecord } from "../duplicates/duplicate-matching";
import { zagrebDateKey } from "../common/zagreb-time";
import { isPlaceholderSlug } from "../events/event-slugs";
import { scheduleIssues } from "../schedule/schedule-rules";
import type { LocationState } from "../locations/location-messages";
import { farFromTown, validPoint } from "../locations/place";

/**
 * Content quality of upcoming events, for the operators' review list
 * (/admin/content-quality). Advisory only: nothing here changes, hides,
 * merges or blocks an event. Missing optional information is a suggestion,
 * never a reason an event cannot be published.
 *
 * Each finding says what is wrong, why it matters, and, where the event's
 * own text shows it, whether the information exists but was not entered
 * (`evidence: "in_text"`) or the address is known but was not placed on the
 * map (`"address_known"`), as opposed to simply not stated anywhere.
 */

export type QualityEvent = {
  id: number;
  title: string;
  slug: string;
  status: string;
  description: string;
  startsAt: Date;
  endsAt: Date | null;
  isAllDay: boolean;
  isFree: boolean | null;
  priceText: string | null;
  ticketUrl: string | null;
  sourceUrl: string | null;
  imageUrl: string | null;
  address: string | null;
  lat: number | null;
  lng: number | null;
  sourceType: string;
  cityId: number | null;
  cityName: string | null;
  organizerId: number | null;
  publishedAt: Date | null;
  createdAt: Date;
  city: { name: string; slug: string; lat?: number | null; lng?: number | null } | null;
  venue: { name: string; address: string | null; lat: number | null; lng: number | null } | null;
  organizer: { name: string; websiteUrl: string | null } | null;
  category: { slug: string; name: string } | null;
  categories: { category: { slug: string; name: string } }[];
  occurrences: { startsAt: Date; endsAt: Date | null; isAllDay: boolean }[];
};

export type IssueCode =
  | "date_month_mismatch"
  | "date_year"
  | "end_before_start"
  | "long_run"
  | "timed_long_range"
  | "exhibition_timed"
  | "recurring_range"
  | "permanent_event"
  | "date_text_conflict"
  | "time_text_conflict"
  | "midnight_start"
  | "missing_venue"
  | "missing_coordinates"
  | "location_ambiguous"
  | "location_pending"
  | "wrong_town_point"
  | "missing_city"
  | "placeholder_slug"
  | "mixed_script"
  | "missing_price"
  | "missing_link"
  | "missing_organizer"
  | "generic_category"
  | "short_description"
  | "missing_image";

export type QualityIssue = {
  code: IssueCode;
  /** important: a visitor can be misled or cannot find the event; suggested: the listing is weaker. */
  severity: "important" | "suggested";
  group: "date" | "location" | "identity" | "info";
  message: string;
  evidence?: "in_text" | "address_known";
  /** One click sets it right (enrichment.service.ts `fix`). */
  fix?: "exhibition_range" | "slug";
};

/**
 * Whose turn it is. "review": a person decides. "processing": the system is
 * still at it. "unavailable": nothing we hold states it, so there is nothing
 * to do but ask. "failed": the automation could not finish.
 */
export type IssueState = "review" | "processing" | "unavailable" | "failed";

const NOT_STATED = new Set<IssueCode>(["missing_venue", "missing_price", "missing_link", "missing_organizer", "missing_image", "short_description"]);

export function issueState(issue: QualityIssue, location?: LocationState): IssueState {
  if (issue.code === "location_pending") return "processing";
  if (issue.code === "missing_coordinates" && location?.status === "failed") return "failed";
  return NOT_STATED.has(issue.code) && !issue.evidence ? "unavailable" : "review";
}

const DAY = 86_400_000;
/** Findings that already say why one slot runs for days. */
const EXPLAINS_RANGE = new Set<string>(["exhibition_timed", "recurring_range", "permanent_event"]);
const LONG_RUN_DAYS = 120;
const TIMED_RANGE_DAYS = 3;
const SHORT_DESCRIPTION = 120;
const GENERIC_CATEGORIES = new Set(["manifestacije"]);

const ZAGREB_TIME = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zagreb", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

function hrDate(key: string): string {
  return `${key.slice(8, 10)}.${key.slice(5, 7)}.${key.slice(0, 4)}.`;
}

const PRICE_IN_TEXT = /(\d+[.,]?\d*\s?(€|eur|kn)\b)|\bcijen|ulaznic|kotizacij|besplat|slobodan ulaz|ulaz (je )?slobodan|bez naplate/i;
const PLACE_IN_TEXT = /📍|\blokacija\s*:|\badresa\s*:|\bmjesto (održavanja|odrzavanja)\s*:/i;
const LINK_IN_TEXT = /\bhttps?:\/\/|\bwww\./i;
const CYRILLIC = /[\u0400-\u04FF]/;

function textOf(event: QualityEvent): string {
  return `${event.title}\n${event.description}`;
}

function dateIssues(event: QualityEvent): QualityIssue[] {
  const issues: QualityIssue[] = [];
  const start = zagrebDateKey(event.startsAt);
  if (event.endsAt && event.endsAt < event.startsAt) {
    issues.push({ code: "end_before_start", severity: "important", group: "date", message: "Završetak je prije početka." });
  }
  // The text is read with the year it was written in: a "30. siječnja" in a
  // December submission is next January.
  const stated = sourceDates(textOf(event), event.createdAt);
  const ownDays = new Set([start, ...event.occurrences.map((occurrence) => zagrebDateKey(occurrence.startsAt))]);
  if (stated.length && !stated.some((day) => ownDays.has(day))) {
    const sameDay = stated.filter((day) => day.slice(8) === start.slice(8) && day.slice(5, 7) !== start.slice(5, 7));
    if (sameDay.length) {
      issues.push({
        code: "date_month_mismatch",
        severity: "important",
        group: "date",
        message: `Upisan je ${hrDate(start)}, a tekst navodi ${sameDay.slice(0, 3).map(hrDate).join(", ")}. Provjerite mjesec.`,
      });
    }
  }
  // Only a year the text itself gives for this day and month: a date months
  // ahead is normal for a published event, whose description seldom repeats
  // the year (the parser's far-future check is for unread sources).
  const dated = explicitlyDatedDays(textOf(event));
  if (!dated.includes(start)) {
    const otherYears = dated.filter((day) => day.slice(5) === start.slice(5));
    if (otherYears.length) {
      issues.push({ code: "date_year", severity: "important", group: "date", message: `Upisan je ${hrDate(start)}, a tekst navodi ${otherYears.slice(0, 2).map(hrDate).join(", ")}. Provjerite godinu.` });
    }
  }
  const dateDoubted = issues.some((issue) => issue.code === "date_month_mismatch" || issue.code === "date_year");
  const schedule = scheduleIssues({ ...event, category: event.category?.slug });
  for (const issue of schedule) {
    if (issue.code === "date_text_conflict" && dateDoubted) continue;
    issues.push({ ...issue, group: "date", ...(issue.code === "exhibition_timed" ? { fix: "exhibition_range" as const } : {}) });
  }
  const span = event.endsAt ? (event.endsAt.getTime() - event.startsAt.getTime()) / DAY : 0;
  if (span > LONG_RUN_DAYS) {
    issues.push({ code: "long_run", severity: "important", group: "date", message: `Traje ${Math.round(span)} dana (do ${hrDate(zagrebDateKey(event.endsAt as Date))}). Provjerite datum završetka.` });
  } else if (!event.isAllDay && !event.occurrences.length && span > TIMED_RANGE_DAYS && !schedule.some((issue) => EXPLAINS_RANGE.has(issue.code))) {
    issues.push({
      code: "timed_long_range",
      // An exhibition entered with its opening hours is common and harmless; a tournament is not.
      severity: "suggested",
      group: "date",
      message: `Jedan termin od ${Math.round(span)} dana (${hrDate(start)} – ${hrDate(zagrebDateKey(event.endsAt as Date))}). Ako se održava u više termina, upišite raspored.`,
    });
  }
  if (!event.isAllDay && ZAGREB_TIME.format(event.startsAt) === "00:00") {
    issues.push({ code: "midnight_start", severity: "important", group: "date", message: "Početak u 00:00, a događaj nije cjelodnevni: vjerojatno nedostaje sat." });
  }
  return issues;
}

function locationIssues(event: QualityEvent, location?: LocationState): QualityIssue[] {
  const issues: QualityIssue[] = [];
  const cityName = event.city?.name || event.cityName || "";
  if (!cityName) issues.push({ code: "missing_city", severity: "important", group: "location", message: "Nema grada: događaj se ne vidi na stranici grada." });
  const address = (event.venue?.address || event.address || "").trim();
  const onlyTown = !address || normalizeDuplicateText(address) === normalizeDuplicateText(cityName);
  if (!event.venue?.name && onlyTown) {
    const inText = PLACE_IN_TEXT.test(event.description);
    issues.push({
      code: "missing_venue",
      severity: "important",
      group: "location",
      message: inText ? "Nema mjesta ni adrese, a opis ih navodi: prenesite ih u polja lokacije." : "Nema mjesta ni adrese, samo grad.",
      ...(inText ? { evidence: "in_text" as const } : {}),
    });
  }
  const point = validPoint(event.lat, event.lng);
  if (point && farFromTown(point, event.city ? { lat: event.city.lat ?? null, lng: event.city.lng ?? null } : null)) {
    issues.push({ code: "wrong_town_point", severity: "important", group: "location",
      message: `Koordinate su daleko od grada ${cityName}. Provjerite adresu i odaberite točno mjesto.` });
  }
  if (!point && event.venue?.lat == null) {
    const known = !onlyTown || Boolean(event.venue?.name);
    const base = { group: "location" as const, ...(known ? { evidence: "address_known" as const } : {}) };
    // The system is still at it: shown, but nobody's task.
    if (location?.automatic) issues.push({ ...base, code: "location_pending", severity: "suggested", message: location.message });
    else if (location?.status === "ambiguous") issues.push({ ...base, code: "location_ambiguous", severity: "important", message: location.message });
    else issues.push({ ...base, code: "missing_coordinates", severity: "important", message: location?.message ?? "Nema točnog mjesta na karti." });
  }
  return issues;
}

function identityIssues(event: QualityEvent): QualityIssue[] {
  const issues: QualityIssue[] = [];
  if (isPlaceholderSlug(event.slug, event.title)) {
    issues.push({
      code: "placeholder_slug",
      severity: "important",
      group: "identity",
      message: `Adresa stranice /eventi/${event.slug} ne odgovara naslovu. Nova adresa napravit će se od naslova, a stara će trajno voditi na nju.`,
      fix: "slug",
    });
  }
  if (CYRILLIC.test(textOf(event))) {
    issues.push({ code: "mixed_script", severity: "important", group: "identity", message: "U naslovu ili opisu su ćirilična slova među latiničnima (npr. „Utorак”): pretraga ih ne pronalazi." });
  }
  return issues;
}

function infoIssues(event: QualityEvent): QualityIssue[] {
  const issues: QualityIssue[] = [];
  if (event.isFree === null && !event.priceText?.trim() && !event.ticketUrl) {
    const inText = PRICE_IN_TEXT.test(event.description);
    issues.push({
      code: "missing_price",
      severity: "suggested",
      group: "info",
      message: inText ? "Cijena nije upisana, a opis je spominje: prenesite je u polje cijene." : "Nije navedeno je li ulaz slobodan ni koliko košta.",
      ...(inText ? { evidence: "in_text" as const } : {}),
    });
  }
  if (!event.sourceUrl && !event.ticketUrl && !event.organizer?.websiteUrl) {
    const inText = LINK_IN_TEXT.test(event.description);
    issues.push({
      code: "missing_link",
      severity: "suggested",
      group: "info",
      message: inText ? "Nema poveznice (izvor, ulaznice, web organizatora), a opis je sadrži." : "Nema poveznice na izvor, ulaznice ni web organizatora.",
      ...(inText ? { evidence: "in_text" as const } : {}),
    });
  }
  if (!event.organizer?.name) issues.push({ code: "missing_organizer", severity: "suggested", group: "info", message: "Nema organizatora." });
  const categories = event.categories.length ? event.categories.map((row) => row.category.slug) : event.category ? [event.category.slug] : [];
  if (categories.length && categories.every((slug) => GENERIC_CATEGORIES.has(slug))) {
    issues.push({ code: "generic_category", severity: "suggested", group: "info", message: "Samo općenita kategorija „Manifestacije”: događaj se ne vidi na stranicama kategorija." });
  }
  if (event.description.trim().length < SHORT_DESCRIPTION) {
    issues.push({ code: "short_description", severity: "suggested", group: "info", message: `Opis ima ${event.description.trim().length} znakova.` });
  }
  if (!event.imageUrl) issues.push({ code: "missing_image", severity: "suggested", group: "info", message: "Nema slike." });
  return issues;
}

/** `location` is what the resolver has on record for an event without coordinates. */
export function assessEvent(event: QualityEvent, location?: LocationState): QualityIssue[] {
  return [...dateIssues(event), ...locationIssues(event, location), ...identityIssues(event), ...infoIssues(event)];
}

export type DuplicatePair = { a: QualityEvent; b: QualityEvent; score: number; reasons: string[] };

export function pairKey(a: number, b: number): string {
  return `${Math.min(a, b)}:${Math.max(a, b)}`;
}

function asRecord(event: QualityEvent): DuplicateRecord {
  return {
    ...event,
    cityName: event.city?.name || event.cityName,
    venueName: event.venue?.name,
    venue: event.venue,
    city: event.city,
  };
}

/**
 * Probable duplicates among the given events: by the same rules as the
 * duplicate warning shown while an event is entered (duplicate-matching.ts).
 * Events are compared only within their own town, so the work stays small.
 * Pairs already decided in the duplicate queue (merged or dismissed) are left out.
 */
export function findDuplicatePairs(events: QualityEvent[], decided: Set<string> = new Set()): DuplicatePair[] {
  const byTown = new Map<string, QualityEvent[]>();
  for (const event of events) {
    // By the town's name, so an event linked to the town and one that only
    // names it are compared; an event with no town cannot be placed.
    const town = normalizeDuplicateText(event.city?.name || event.cityName || "");
    if (!town) continue;
    const group = byTown.get(town);
    if (group) group.push(event);
    else byTown.set(town, [event]);
  }
  const pairs: DuplicatePair[] = [];
  for (const group of byTown.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const [a, b] = [group[i], group[j]];
        if (decided.has(pairKey(a.id, b.id))) continue;
        const match = probableDuplicate(asRecord(a), asRecord(b)) ?? probableDuplicate(asRecord(b), asRecord(a));
        if (match) pairs.push({ a, b, score: match.score, reasons: match.reasons });
      }
    }
  }
  return pairs.sort((x, y) => y.score - x.score || x.a.startsAt.getTime() - y.a.startsAt.getTime());
}
