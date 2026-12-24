/**
 * Shared values for several candidates of one source (a programme at one
 * venue, one price for all, one organizer's link): the admin's equivalent of
 * the organizer batch's "Zajednički podaci".
 *
 * A value goes only where the candidate has none, or already has the same
 * one. A candidate with a different value of its own keeps it and is reported
 * as a conflict; it is overwritten only when the editor explicitly asks for
 * that, so a value the model read from the source, or an editor's edit, is
 * never replaced silently.
 */
export const SHARED_TEXT_FIELDS = ["city", "venueName", "address", "category", "priceText", "ticketUrl", "sourceUrl"] as const;
export type SharedTextField = (typeof SHARED_TEXT_FIELDS)[number];
export type SharedField = SharedTextField | "isFree";
export type SharedValues = Partial<Record<SharedTextField, string>> & { isFree?: boolean };

/** Changing where an event is drops the coordinates read for the old place. */
const LOCATION_FIELDS: SharedField[] = ["city", "venueName", "address"];

const same = (a: unknown, b: unknown) =>
  String(a ?? "").trim().replace(/\s+/g, " ").toLowerCase() === String(b ?? "").trim().replace(/\s+/g, " ").toLowerCase();
const empty = (value: unknown) => value === null || value === undefined || (typeof value === "string" && value.trim() === "");

/** The values the editor actually filled in; blanks change nothing. */
export function filledShared(values: SharedValues): SharedValues {
  const out: SharedValues = {};
  for (const field of SHARED_TEXT_FIELDS) {
    const value = values[field];
    if (typeof value === "string" && value.trim()) out[field] = value.trim();
  }
  if (typeof values.isFree === "boolean") out.isFree = values.isFree;
  return out;
}

export function applyShared<T extends Record<string, unknown>>(candidate: T, values: SharedValues, overwrite: boolean): { next: T; applied: SharedField[]; conflicts: SharedField[] } {
  const next: Record<string, unknown> = { ...candidate };
  const applied: SharedField[] = [];
  const conflicts: SharedField[] = [];
  for (const [field, value] of Object.entries(filledShared(values)) as [SharedField, string | boolean][]) {
    const current = candidate[field];
    if (same(current, value)) continue;
    if (!empty(current) && !overwrite) { conflicts.push(field); continue; }
    next[field] = value;
    applied.push(field);
  }
  if (applied.some((field) => LOCATION_FIELDS.includes(field))) { delete next.lat; delete next.lng; }
  return { next: next as T, applied, conflicts };
}
