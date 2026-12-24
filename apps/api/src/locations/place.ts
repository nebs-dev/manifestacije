/**
 * What an event says about where it is held, and how two such descriptions
 * are compared. Pure text; nothing here looks anything up.
 */
export type Place = { venueName?: string | null; address?: string | null; cityName?: string | null };
export type Point = { lat: number; lng: number };

export const candidatePlace = (candidate: { venueName?: string | null; address?: string | null; city?: string | null }): Place =>
  ({ venueName: candidate.venueName, address: candidate.address, cityName: candidate.city });

export function normalizeText(value: string | null | undefined): string {
  return (value ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** "Grad Osijek" and "Općina Čepin" are the town itself. */
export function normalizeTown(value: string | null | undefined): string {
  return normalizeText(value).replace(/^(grad|opcina) (?=\S)/, "");
}

/**
 * The address without what only repeats the town: "Županijska 9, 31000
 * Osijek, Hrvatska" and "Županijska 9" are one address. Empty when nothing
 * but the town is left, or when it only repeats the venue's name.
 */
export function cleanAddress(place: Place): string {
  const town = normalizeTown(place.cityName);
  const venue = normalizeText(place.venueName);
  return (place.address ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => {
      const text = normalizeTown(part).replace(/^\d{5} ?/, "");
      return text !== "" && text !== town && text !== "hrvatska" && text !== "croatia" && !(venue && text === venue);
    })
    .join(", ");
}

const STREET_WORD = /(^| )(ulica|ul|trg|cesta|avenija|setaliste|obala|korzo|odvojak|prilaz|naselje|put|bb)( |$)/;
const HOUSE_NUMBER = /(?:^|\s)(\d{1,4})\s*[/-]?\s*([a-z])?\s*$/i;

/** The part of an address that names a street, with its house number when it has one. */
export function streetOf(address: string): { street: string; number?: string } | null {
  const parts = address.split(",").map((part) => part.trim()).filter(Boolean);
  const numbered = parts.find((part) => HOUSE_NUMBER.test(part) && /[a-zčćžšđ]{3}/i.test(part));
  if (numbered) {
    const [, digits, letter = ""] = HOUSE_NUMBER.exec(numbered)!;
    const number = digits + letter.toLowerCase();
    return { street: numbered.replace(HOUSE_NUMBER, "").trim(), number };
  }
  const named = parts.find((part) => STREET_WORD.test(normalizeText(part)));
  return named ? { street: named } : null;
}

/** Enough to look up: a town, and an address or a venue within it. */
export function isLocatable(place: Place): boolean {
  return Boolean(normalizeTown(place.cityName)) && Boolean(cleanAddress(place) || normalizeText(place.venueName));
}

/** Text beyond this is not an address or a name. */
const MAX_TEXT = 200;
export const clipText = (value: string | null | undefined): string | null => value?.trim().slice(0, MAX_TEXT) || null;

/** One key per distinct place. Computed from the clipped text, so a stored place yields its own key again. */
export function placeKey(input: Place): string {
  const place: Place = { venueName: clipText(input.venueName), address: clipText(input.address), cityName: clipText(input.cityName) };
  return [normalizeText(cleanAddress(place)), normalizeText(place.venueName), normalizeTown(place.cityName)].join("|");
}

/**
 * Whether an edit moved the event, so that coordinates of the old place no
 * longer apply. Saying more about the same place is not a move: a venue
 * renamed at an unchanged address, an address removed beside an unchanged
 * venue, or a first venue or address for an event that named only its town.
 */
export function placeMoved(before: Place, after: Place): boolean {
  if (normalizeTown(before.cityName) !== normalizeTown(after.cityName)) return true;
  if (!isLocatable(before)) return false;
  const [from, to] = [normalizeText(cleanAddress(before)), normalizeText(cleanAddress(after))];
  if (to) return from !== to;
  return normalizeText(before.venueName) !== normalizeText(after.venueName);
}

/** The point sent with an edit, unless it is only the old place's point carried along after the place changed. */
export function pointAfterEdit(before: Place, after: Place, old: Point | null, sent: Point | null): Point | null {
  return sent && placeMoved(before, after) && samePoint(old, sent) ? null : sent;
}

/** A usable point: both values, finite, in range, and not the 0,0 of a missing value. */
export function validPoint(lat: unknown, lng: unknown): Point | null {
  if (typeof lat !== "number" || typeof lng !== "number" || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  return { lat, lng };
}

export function samePoint(a: Point | null, b: Point | null): boolean {
  return Boolean(a && b && Math.abs(a.lat - b.lat) < 1e-6 && Math.abs(a.lng - b.lng) < 1e-6);
}

export function distanceKm(a: Point, b: Point): number {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const sinLat = Math.sin(rad(b.lat - a.lat) / 2);
  const sinLng = Math.sin(rad(b.lng - a.lng) / 2);
  const h = sinLat * sinLat + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * sinLng * sinLng;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** The public map drops a point further than this from its town (public-api.ts), so it is never stored as one. */
export const MAX_KM_FROM_TOWN = 80;

export function farFromTown(point: Point, town: { lat: number | null; lng: number | null } | null | undefined): boolean {
  const centre = validPoint(town?.lat, town?.lng);
  return Boolean(centre && distanceKm(point, centre) > MAX_KM_FROM_TOWN);
}
