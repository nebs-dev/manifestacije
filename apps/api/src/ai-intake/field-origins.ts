import type { ParsedEventCandidate } from "../ai-parser/ai-event-parser.service";

/** The form fields AI-first review reports on, in the event form's own names. */
export const REVIEW_FIELDS = ["title", "startsAt", "endsAt", "city", "venueName", "address", "category", "price", "ticketUrl", "description", "imageUrl"] as const;
export type ReviewField = (typeof REVIEW_FIELDS)[number];

export type FieldOrigins = {
  /** Filled from the source and not flagged. */
  extracted: ReviewField[];
  /** Filled, but the parser could not confirm it against the source. */
  uncertain: ReviewField[];
  /** Left empty: the source does not state it, or the model could not read it. */
  missing: ReviewField[];
  /** The year was assumed, not read: the date must be confirmed before submitting. */
  yearAssumed: boolean;
  /** Any date or time doubt: the person confirms the date explicitly. */
  confirmDate: boolean;
};

const filled = (value: unknown) => typeof value === "string" ? value.trim().length > 0 : value !== null && value !== undefined;

/** Which warning speaks about which field. The parser's warnings are Croatian, with a few older English ones. */
const WARNING_FIELDS: [RegExp, ReviewField[]][] = [
  [/završ|zavrsn|end date|završetak/i, ["endsAt"]],
  [/datum|vrijeme|godin|termin|raspored|promjen.*sata|date|month/i, ["startsAt"]],
  [/grad|city/i, ["city"]],
  [/kategorij/i, ["category"]],
  [/cijen|ulaz|price/i, ["price"]],
  [/lokacij|mjesto|venue|adres/i, ["venueName"]],
];

const MISSING_ALIASES: Record<string, ReviewField> = { title: "title", startsAt: "startsAt", city: "city", venueName: "venueName", venue: "venueName", address: "address" };

/**
 * What the model filled, what it was unsure of and what it left empty, per
 * field, from the candidate alone. The price is "missing" only when the
 * source says nothing about it: `isFree: null` with no price text is the
 * existing "unknown price" state, kept as it is, never turned into "free".
 */
export function fieldOrigins(candidate: Pick<ParsedEventCandidate, "title" | "startsAt" | "endsAt" | "city" | "venueName" | "address" | "category" | "isFree" | "priceText" | "ticketUrl" | "description" | "imageUrl" | "missingFields" | "warnings">): FieldOrigins {
  const value: Record<ReviewField, unknown> = {
    title: candidate.title,
    startsAt: candidate.startsAt,
    endsAt: candidate.endsAt,
    city: candidate.city,
    venueName: candidate.venueName,
    address: candidate.address,
    category: candidate.category && candidate.category !== "ostalo" ? candidate.category : "",
    price: candidate.isFree === true || candidate.isFree === false || filled(candidate.priceText) ? "known" : "",
    ticketUrl: candidate.ticketUrl,
    description: candidate.description,
    imageUrl: candidate.imageUrl,
  };
  const uncertain = new Set<ReviewField>();
  for (const warning of candidate.warnings ?? []) {
    for (const [pattern, fields] of WARNING_FIELDS) {
      if (pattern.test(warning)) { fields.forEach((field) => uncertain.add(field)); break; }
    }
  }
  const missing = new Set<ReviewField>((candidate.missingFields ?? []).map((field) => MISSING_ALIASES[field]).filter(Boolean));
  for (const field of REVIEW_FIELDS) if (!filled(value[field])) missing.add(field);
  // A field the model left empty is missing, not uncertain.
  for (const field of missing) uncertain.delete(field);
  const yearAssumed = (candidate.warnings ?? []).some((warning) => /godina nije navedena/i.test(warning));
  return {
    extracted: REVIEW_FIELDS.filter((field) => !missing.has(field) && !uncertain.has(field)),
    uncertain: REVIEW_FIELDS.filter((field) => uncertain.has(field)),
    missing: REVIEW_FIELDS.filter((field) => missing.has(field)),
    yearAssumed,
    confirmDate: yearAssumed || uncertain.has("startsAt") || missing.has("startsAt"),
  };
}

type Comparable = {
  title?: string | null; description?: string | null; startsAt?: string | Date | null; endsAt?: string | Date | null;
  city?: string | null; venueName?: string | null; address?: string | null; category?: string | null;
  isFree?: boolean | null; priceText?: string | null; ticketUrl?: string | null; imageUrl?: string | null;
};

const text = (value: unknown) => (typeof value === "string" ? value.trim().replace(/\s+/g, " ").toLowerCase() : "");
const instant = (value: unknown) => {
  if (!value) return "";
  const time = new Date(value as string).getTime();
  return Number.isFinite(time) ? String(time) : "";
};

/** The fields the person changed before submitting: counts only, for telemetry and feedback. */
export function correctedFields(ai: Comparable, final: Comparable): ReviewField[] {
  const changed: ReviewField[] = [];
  if (text(ai.title) !== text(final.title)) changed.push("title");
  if (instant(ai.startsAt) !== instant(final.startsAt)) changed.push("startsAt");
  if (instant(ai.endsAt) !== instant(final.endsAt)) changed.push("endsAt");
  if (text(ai.city) !== text(final.city)) changed.push("city");
  if (text(ai.venueName) !== text(final.venueName)) changed.push("venueName");
  if (text(ai.address) !== text(final.address)) changed.push("address");
  if (text(ai.category) !== text(final.category)) changed.push("category");
  if ((ai.isFree ?? null) !== (final.isFree ?? null) || text(ai.priceText) !== text(final.priceText)) changed.push("price");
  if (text(ai.ticketUrl) !== text(final.ticketUrl)) changed.push("ticketUrl");
  if (text(ai.description) !== text(final.description)) changed.push("description");
  if (text(ai.imageUrl) !== text(final.imageUrl)) changed.push("imageUrl");
  return changed;
}

/**
 * Whether a submitted candidate still carries a date the source did not
 * confirm: the model assumed the year or was unsure of the date, the person
 * did not tick the confirmation, and the date sent is the model's own. A date
 * the person changed is their own decision and needs no tick. Checked on the
 * server, so no client can skip it.
 */
export function unconfirmedDate(stored: Parameters<typeof fieldOrigins>[0], submittedStartsAt: unknown, dateConfirmed: boolean | undefined): boolean {
  if (dateConfirmed === true || !fieldOrigins(stored).confirmDate) return false;
  if (!submittedStartsAt) return true;
  return instant(submittedStartsAt) === instant(stored.startsAt);
}
