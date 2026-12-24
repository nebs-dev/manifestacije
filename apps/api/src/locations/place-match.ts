import type { ProviderPlace } from "./geocoder";
import { cleanAddress, distanceKm, normalizeText, normalizeTown, streetOf, type Place, type Point } from "./place";

/**
 * Decides whether a provider's answer is the place an event names. The rule
 * is that a wrong pin is worse than none: only an answer in the event's own
 * town, for the same street and house number or the same venue name, is taken
 * without asking anybody.
 */
export type Reason = "other_town" | "name_differs" | "several_places" | "address_differs" | "no_house_number" | "long_street" | "not_found";
export type Match =
  | { status: "RESOLVED"; point: Point; placeId?: string; street?: string }
  | { status: "AMBIGUOUS" | "NO_RESULT"; reason: Reason };

/** `onStreet`: the street stated for a venue, which its answer must not contradict. */
export type LookupQuery = { kind: "street" | "venue"; text: string; query: string; onStreet?: string };

/**
 * What to ask, best first: a house number pins a place exactly; without one
 * the venue says more than its street does.
 */
export function lookupQueries(place: Place): LookupQuery[] {
  const town = place.cityName?.trim() ?? "";
  const address = cleanAddress(place);
  const street = streetOf(address);
  // "Dvorana X | KCO": separators mean nothing to a search.
  const venue = (place.venueName ?? "").replace(/[|/]+/g, " ").replace(/\s+/g, " ").trim();
  const ask = (kind: LookupQuery["kind"], text: string): LookupQuery => ({ kind, text, query: `${text}, ${town}, Hrvatska` });
  const byAddress = address ? [ask(street ? "street" : "venue", address)] : [];
  const byVenue = normalizeText(venue) && normalizeText(venue) !== normalizeTown(town) ? [{ ...ask("venue", venue), onStreet: street?.street }] : [];
  return street?.number ? [...byAddress, ...byVenue] : [...byVenue, ...byAddress];
}

/** What a place is. Two names that differ in this are two places: "Osnovna škola X" and "Srednja škola X". */
const KINDS = "crkva crkve kapela samostan dvorana dvorane sala kino kazaliste dom doma hotel restoran caffe cafe bar pub klub club osnovna srednja glazbena skola skole knjiznica muzej galerija stadion igraliste klizaliste bazen park".split(" ");
const KIND = new Set(KINDS);
/** Words that say what kind of place it is, not which one. */
const GENERIC = new Set([...KINDS, ...("zupna zupne zupni ured sveti sveta svetog svete sv sportska sportski skolska koncertna gradska gradski gradsko gradske opcinska " +
  "centar centra kulture kulturni trg ulica parka setnica setaliste zona citaonica " +
  "zgrada prostor prostorije prostorija ispred iza kod kraj pokraj pored blizini ispod uz u na bivsa bivsi stara stari nova novi vatrogasni drustveni hrvatski hrvatska hrvatske").split(" ")]);

function words(value: string, town: string): string[] {
  const ofTown = new Set(town.split(" "));
  return normalizeText(value).split(" ").filter((word) => (word.length > 1 || /\d/.test(word)) && !ofTown.has(word));
}

/** Equal up to a Croatian case ending: "gradske" and "gradska", "uprave" and "uprava". */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  let common = 0;
  while (common < a.length && a[common] === b[common]) common++;
  return common >= 4 && common >= Math.max(a.length, b.length) - 2;
}

type Overlap = { shared: string[]; ofAsked: number; ofFound: number; onlyAsked: string[]; onlyFound: string[] };
function overlap(asked: string[], found: string[]): Overlap {
  const left = [...found];
  const onlyAsked: string[] = [];
  const shared = asked.filter((word) => {
    const at = left.findIndex((other) => sameWord(word, other));
    if (at >= 0) left.splice(at, 1);
    else onlyAsked.push(word);
    return at >= 0;
  });
  return { shared, ofAsked: asked.length ? shared.length / asked.length : 0, ofFound: found.length ? shared.length / found.length : 0, onlyAsked, onlyFound: left };
}

function sameVenue(asked: string, found: string | undefined, town: string): boolean {
  if (!found) return false;
  const { shared, ofAsked, ofFound, onlyAsked, onlyFound } = overlap(words(asked, town), words(found, town));
  if (!shared.length) return false;
  // "Dvorana 1" and "Dvorana 2", "Osnovna škola X" and "Srednja škola X".
  for (const tells of [(word: string) => /^\d+$/.test(word), (word: string) => KIND.has(word)]) if (onlyAsked.some(tells) && onlyFound.some(tells)) return false;
  if (ofAsked === 1 && ofFound === 1) return true;
  // Kind words alone ("Župna crkva", "Klizalište") never identify a place.
  if (!shared.some((word) => !GENERIC.has(word))) return false;
  return (ofAsked >= 0.75 && ofFound >= 0.5) || (ofFound === 1 && ofAsked >= 0.5);
}

const isSquare = (value: string) => /(^| )trg( |$)/.test(normalizeText(value));

/** "Drinska" and "Drinska odvojak" are two streets, as are "Zagrebačka ulica" and "Zagrebačka cesta". */
const STREET_KINDS = ["cesta", "avenija", "setaliste", "obala", "odvojak", "prilaz", "put", "korzo", "naselje", "aleja", "prolaz"];

/** "Gajeva" for "Ljudevita Gaja": the surname as a possessive. */
function possessiveOf(short: string[], full: string[]): boolean {
  const stem = short.length === 1 && /^(.{3,})(?:ov|ev|in)a$/.exec(short[0])?.[1];
  const surname = full.at(-1) ?? "";
  return Boolean(stem) && surname.startsWith(stem as string) && surname.length <= (stem as string).length + 1;
}

function sameStreet(asked: string, found: string | undefined): boolean {
  if (!found || isSquare(asked) !== isSquare(found)) return false;
  const parts = (value: string) => normalizeText(value).split(" ").filter((word) => (word.length > 1 || /\d/.test(word)) && !["ulica", "ul", "trg"].includes(word));
  const kinds = (value: string) => parts(value).filter((word) => STREET_KINDS.includes(word)).sort().join(" ");
  if (kinds(asked) !== kinds(found)) return false;
  const [a, b] = [parts(asked), parts(found)];
  const { ofAsked, ofFound, onlyAsked, onlyFound } = overlap(a, b);
  if ([...onlyAsked, ...onlyFound].some((word) => /^\d+$/.test(word))) return false;
  return (ofAsked === 1 && ofFound >= 0.5) || (ofFound === 1 && ofAsked >= 0.6) || possessiveOf(a, b) || possessiveOf(b, a);
}

const houseNumber = (value: string | undefined): [string, string] => {
  const [, digits = "", letter = ""] = /^(\d+)\s*[/-]?\s*([a-z]?)\b/i.exec(value ?? "") ?? [];
  return [digits, letter.toLowerCase()];
};
/** 9 and 9A may be one entrance; 9A and 9B are two. */
function sameHouse(asked: string | undefined, found: string | undefined): boolean {
  const [[number, letter], [otherNumber, otherLetter]] = [houseNumber(asked), houseNumber(found)];
  return number !== "" && number === otherNumber && (!letter || !otherLetter || letter === otherLetter);
}

const inTown = (place: ProviderPlace, town: string) =>
  (!place.country || place.country === "HR") && place.towns.some((name) => normalizeTown(name) === town);

/** A town, county or country is not a venue; a small named quarter (Tvrđa) is. */
function isPrecise(place: ProviderPlace): boolean {
  if (place.types.some((type) => /^(locality|country|postal_code|administrative_area)/.test(type))) return false;
  return !place.types.includes("political") || (place.extentKm ?? Infinity) <= MAX_EXTENT_KM;
}

const MAX_EXTENT_KM = 1.5;
/** Two answers closer than this are the same spot under two names (a church and its office). */
const SAME_SPOT_KM = 0.25;
/** Answers along one street: within this, any of them shows where the street is. */
const SAME_STREET_KM = 0.4;

const spread = (places: ProviderPlace[]) => Math.max(0, ...places.flatMap((a) => places.map((b) => distanceKm(a.point, b.point))));
/** Fewer addresses than this say nothing about how long their street is. */
const ENOUGH_ON_STREET = 3;
/** The answer closest to all the others. */
const central = (places: ProviderPlace[]) =>
  [...places].sort((a, b) => sum(places.map((p) => distanceKm(a.point, p.point))) - sum(places.map((p) => distanceKm(b.point, p.point))))[0];
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

export function matchPlaces(query: LookupQuery, cityName: string, answers: ProviderPlace[]): Match {
  const town = normalizeTown(cityName);
  const street = query.kind === "street" ? streetOf(query.text) : null;
  const matches = answers.filter(isPrecise).filter((place) => street ? sameStreet(street.street, place.route ?? place.name) : sameVenue(query.text, place.name, town));
  const here = matches.filter((place) => inTown(place, town));
  if (!here.length) {
    if (matches.length) return { status: "NO_RESULT", reason: "other_town" };
    const similar = !street && answers.some((place) => isPrecise(place) && inTown(place, town) && overlap(words(query.text, town), words(place.name ?? "", town)).shared.length > 0);
    return similar ? { status: "AMBIGUOUS", reason: "name_differs" } : { status: "NO_RESULT", reason: "not_found" };
  }
  const found = (place: ProviderPlace): Match => ({
    status: "RESOLVED", point: place.point, placeId: place.id,
    street: place.route ? [place.route, place.streetNumber].filter(Boolean).join(" ") : undefined,
  });
  if (street?.number) {
    const same = here.filter((place) => houseNumber(place.streetNumber).join("") === street.number);
    const exact = same.length ? same : here.filter((place) => sameHouse(street.number, place.streetNumber));
    if (!exact.length) return { status: "AMBIGUOUS", reason: "no_house_number" };
    return spread(exact) <= SAME_SPOT_KM ? found(exact[0]) : { status: "AMBIGUOUS", reason: "several_places" };
  }
  const tooLong = (place: ProviderPlace) => place.types.includes("route") && (place.extentKm ?? 0) > MAX_EXTENT_KM;
  if (street) {
    const whole = here.find((place) => place.types.includes("route"));
    if (here.some(tooLong) || spread(here) > SAME_STREET_KM || (!whole && here.length < ENOUGH_ON_STREET)) return { status: "AMBIGUOUS", reason: "long_street" };
    return found(whole ?? central(here));
  }
  if (tooLong(here[0])) return { status: "AMBIGUOUS", reason: "long_street" };
  const asked = words(query.text, town);
  // "Sportska dvorana" is a name only where there is no other hall.
  if (asked.every((word) => GENERIC.has(word)) && answers.some((place) => isPrecise(place) && inTown(place, town) && !here.includes(place) && overlap(asked, words(place.name ?? "", town)).shared.length > 0)) {
    return { status: "AMBIGUOUS", reason: "several_places" };
  }
  const venue = (place: ProviderPlace): Match =>
    query.onStreet && place.route && !sameStreet(query.onStreet, place.route) ? { status: "AMBIGUOUS", reason: "address_differs" } : found(place);
  if (spread(here) <= SAME_SPOT_KM) return venue(here[0]);
  const exact = here.filter((place) => { const o = overlap(asked, words(place.name ?? "", town)); return o.ofAsked === 1 && o.ofFound === 1; });
  return exact.length && spread(exact) <= SAME_SPOT_KM ? venue(exact[0]) : { status: "AMBIGUOUS", reason: "several_places" };
}
