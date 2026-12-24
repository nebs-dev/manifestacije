import { Injectable } from "@nestjs/common";
import { geoFetch, googleBase } from "../common/croatia-geo";
import { validPoint, type Point } from "./place";

/** One place as a provider describes it, in one shape for both providers. */
export type ProviderPlace = {
  id?: string;
  name?: string;
  point: Point;
  types: string[];
  country?: string;
  /** The settlement and its quarters. The municipality only when no settlement is given: "Grad Osijek" covers other places too. */
  towns: string[];
  route?: string;
  streetNumber?: string;
  /** Diagonal of the place's extent, when the provider reports one. */
  extentKm?: number;
};

export type GeocoderErrorKind = "timeout" | "rate_limited" | "denied" | "unavailable" | "daily_cap";

export class GeocoderError extends Error {
  constructor(readonly kind: GeocoderErrorKind) {
    super(`geocoder ${kind}`);
    this.name = "GeocoderError";
  }
}

/** Lookups per process and day. A full batch of posters is far below it; a runaway loop is not. */
const DAILY_CAP = 300;
/** After a refusal (quota, key) nothing is asked for this long: every caller would get the same answer. */
const PAUSE_MS = 10 * 60_000;
const MAX_CONCURRENT = 4;
/** The public OpenStreetMap service allows one request a second. */
const NOMINATIM_INTERVAL_MS = 1000;

type GoogleComponent = { longText?: string; shortText?: string; types?: string[] };
export type GooglePlace = {
  id?: string;
  location?: { latitude?: number; longitude?: number };
  displayName?: { text?: string };
  types?: string[];
  addressComponents?: GoogleComponent[];
  viewport?: { low?: { latitude?: number; longitude?: number }; high?: { latitude?: number; longitude?: number } };
};

const TOWN_TYPES = ["locality", "postal_town", "sublocality", "sublocality_level_1", "neighborhood"];
const MUNICIPALITY_TYPES = ["administrative_area_level_2", "administrative_area_level_3"];

export function fromGoogle(place: GooglePlace): ProviderPlace | null {
  const point = validPoint(place.location?.latitude, place.location?.longitude);
  if (!point) return null;
  const components = place.addressComponents ?? [];
  const component = (type: string) => components.find((c) => c.types?.includes(type));
  const named = (types: string[]) => components.filter((c) => c.types?.some((type) => types.includes(type))).map((c) => c.longText ?? "").filter(Boolean);
  const towns = named(TOWN_TYPES);
  const low = validPoint(place.viewport?.low?.latitude, place.viewport?.low?.longitude);
  const high = validPoint(place.viewport?.high?.latitude, place.viewport?.high?.longitude);
  return {
    id: place.id,
    name: place.displayName?.text,
    point,
    types: place.types ?? [],
    country: component("country")?.shortText,
    towns: component("locality") || component("postal_town") ? towns : [...towns, ...named(MUNICIPALITY_TYPES)],
    route: component("route")?.longText,
    streetNumber: component("street_number")?.longText,
    extentKm: low && high ? Math.hypot((high.lat - low.lat) * 111.2, (high.lng - low.lng) * 111.2 * Math.cos((point.lat * Math.PI) / 180)) : undefined,
  };
}

type NominatimRow = { lat: string; lon: string; name?: string; category?: string; type?: string; boundingbox?: string[]; address?: Record<string, string> };

export function fromNominatim(row: NominatimRow): ProviderPlace | null {
  const point = validPoint(Number.parseFloat(row.lat), Number.parseFloat(row.lon));
  if (!point) return null;
  const a = row.address ?? {};
  const settlement = row.category === "place" || row.category === "boundary";
  const box = row.boundingbox?.map(Number);
  return {
    name: row.name,
    point,
    types: settlement ? ["political"] : row.category === "highway" ? ["route"] : [row.type ?? "establishment"],
    country: a.country_code?.toUpperCase(),
    towns: [a.city, a.town, a.village, a.suburb, a.hamlet, a.city || a.town || a.village ? undefined : a.municipality].filter((town): town is string => Boolean(town)),
    route: a.road ?? a.pedestrian ?? a.square,
    streetNumber: a.house_number,
    extentKm: box?.length === 4 && box.every(Number.isFinite) ? Math.hypot((box[1] - box[0]) * 111.2, (box[3] - box[2]) * 111.2 * Math.cos((point.lat * Math.PI) / 180)) : undefined,
  };
}

/**
 * The one door to the geocoding provider: Google Places when a key is set,
 * OpenStreetMap otherwise. It only asks and translates; whether an answer is
 * the place that was meant is decided in place-match.ts.
 */
@Injectable()
export class Geocoder {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private pausedUntil = 0;
  private nominatimFreeAt = 0;
  private day = "";
  private usedToday = 0;
  /** Requests sent by this process, for reports and the backfill's budget. */
  requests = 0;

  get provider(): "google" | "nominatim" {
    return process.env.GOOGLE_PLACES_API_KEY ? "google" : "nominatim";
  }

  /** Text Search with only the fields the match needs (Text Search Pro). */
  async search(textQuery: string, near?: Point | null): Promise<ProviderPlace[]> {
    if (this.provider === "nominatim") {
      const params = new URLSearchParams({ q: textQuery, format: "jsonv2", addressdetails: "1", limit: "5", countrycodes: "hr", "accept-language": "hr" });
      const rows = (await this.request(`https://nominatim.openstreetmap.org/search?${params}`, { headers: { "User-Agent": "Manifestacije/1.0 (contact@manifestacije.hr)" } })) as NominatimRow[];
      return rows.map(fromNominatim).filter((place): place is ProviderPlace => place !== null);
    }
    const body = (await this.request(`${googleBase()}/v1/places:searchText`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": process.env.GOOGLE_PLACES_API_KEY ?? "",
        "X-Goog-FieldMask": "places.id,places.location,places.addressComponents,places.displayName,places.types,places.viewport",
      },
      body: JSON.stringify({
        textQuery, languageCode: "hr", regionCode: "HR", pageSize: 5,
        ...(near ? { locationBias: { circle: { center: { latitude: near.lat, longitude: near.lng }, radius: 15_000 } } } : {}),
      }),
    })) as { places?: GooglePlace[] };
    return (body.places ?? []).map(fromGoogle).filter((place): place is ProviderPlace => place !== null);
  }

  /** The current point of a known place (Place Details Essentials); null when Google no longer has it or refuses its id. */
  async locate(placeId: string): Promise<Point | null> {
    const body = (await this.request(`${googleBase()}/v1/places/${encodeURIComponent(placeId)}`, {
      headers: { "X-Goog-Api-Key": process.env.GOOGLE_PLACES_API_KEY ?? "", "X-Goog-FieldMask": "id,location" },
    }, true)) as GooglePlace | null;
    return body && validPoint(body.location?.latitude, body.location?.longitude);
  }

  private async request(url: string, init: RequestInit, missingIsNull = false): Promise<unknown> {
    if (Date.now() < this.pausedUntil) throw new GeocoderError("rate_limited");
    const today = new Date().toISOString().slice(0, 10);
    if (this.day !== today) { this.day = today; this.usedToday = 0; }
    if (this.usedToday >= DAILY_CAP) throw new GeocoderError("daily_cap");
    this.usedToday += 1;
    return this.slot(async () => {
      if (this.provider === "nominatim") {
        const wait = this.nominatimFreeAt - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        this.nominatimFreeAt = Date.now() + NOMINATIM_INTERVAL_MS;
      }
      // Refused while this one waited for its turn.
      if (Date.now() < this.pausedUntil) throw new GeocoderError("rate_limited");
      this.requests += 1;
      let response: Response;
      try {
        response = await geoFetch(url, init);
      } catch (error) {
        throw new GeocoderError(error instanceof Error && error.name === "AbortError" ? "timeout" : "unavailable");
      }
      if (response.ok) {
        try { return await response.json(); } catch { throw new GeocoderError("unavailable"); }
      }
      if (missingIsNull && (response.status === 404 || response.status === 400)) return null;
      if (response.status === 429) { this.pausedUntil = Date.now() + PAUSE_MS; throw new GeocoderError("rate_limited"); }
      if (response.status === 401 || response.status === 403) { this.pausedUntil = Date.now() + PAUSE_MS; throw new GeocoderError("denied"); }
      throw new GeocoderError("unavailable");
    });
  }

  /** OpenStreetMap allows one request at a time; Google gets a small bound. */
  private async slot<T>(work: () => Promise<T>): Promise<T> {
    const limit = this.provider === "google" ? MAX_CONCURRENT : 1;
    while (this.active >= limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active += 1;
    try { return await work(); } finally { this.active -= 1; this.waiting.shift()?.(); }
  }
}
