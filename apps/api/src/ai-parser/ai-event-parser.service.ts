import { BadGatewayException, BadRequestException, Injectable, Logger, ServiceUnavailableException, UnprocessableEntityException } from "@nestjs/common";
import Anthropic from "@anthropic-ai/sdk";
import { parseZagrebWallTime, zagrebDateKey } from "../common/zagreb-time";
import { isTimeRange, quoteDates, quoteStatedBySource, sourceDates, sourceTimes } from "./date-evidence";
import { datePlausibilityWarnings } from "./date-plausibility";
import { isOver } from "./candidate-filters";
import { safeFetch } from "../common/ssrf";
import { setPipelinePhase } from "../observability/request-context";
import { startExtractionTrace, type AiTelemetry } from "../observability/ai-trace";
import { createHash } from "node:crypto";
import { MAX_WINDOWS, selectListingWindows, type WindowSelection } from "./listing-windows";
// Pure identity helpers, no Nest provider behind them: the window merge has to
// agree with the deduplication downstream, and the only way to guarantee that
// is to use the same function.
import { discoveryIdentityKey, discoveryTitleKey } from "../monitored-sources/discovery-identity";
import type { DocumentBlockParam, ImageBlockParam, TextBlockParam } from "@anthropic-ai/sdk/resources/messages/messages";

const UNREADABLE_AI_OUTPUT = "AI nije vratio čitljiv rezultat. Pokušajte ponovno ili unesite događaj ručno.";

/** On every candidate of a reply that was cut short: what is missing cannot be seen from any one of them. */
export const CUT_OFF_REPLY = "AI odgovor je prekinut prije kraja (predug izvor); neki događaji ili polja možda nedostaju. Provjerite izvor.";

/** What one listing read cost and recovered. */
export type ListingParseStats = {
  windowsTotal: number;
  windowsParsed: number;
  /** Windows that announce something and were not even chosen. */
  beyond: number;
  charsRead: number;
  charsRecovered: number;
  reason: WindowSelection["reason"];
  mergedDuplicates: number;
};

export type ParsedEventCandidate = {
  title: string;
  description: string;
  startsAt: string;
  endsAt: string;
  isAllDay?: boolean;
  occurrences?: ParsedEventOccurrence[];
  venueName: string;
  address: string;
  lat?: number;
  lng?: number;
  /** Why the place could not be found without a person (locations/location-messages.ts). */
  locationNote?: string;
  city: string;
  county: string;
  region: string;
  countyName?: string;
  regionSlug?: string;
  category: string;
  isFree: boolean | null;
  /** Editorial, never parsed: set only by an admin ticking "Izdvojeno" in the
   *  review card, and kept on the candidate so a re-import keeps the choice. */
  isFeatured?: boolean;
  priceText: string;
  ticketUrl: string;
  sourceUrl: string;
  organizerName: string;
  imageUrl: string;
  imageCredit?: string;
  imageSourceUrl?: string;
  confidence: number;
  missingFields: string[];
  warnings: string[];
};

export type ParsedEventOccurrence = {
  startsAt: string;
  endsAt?: string | null;
  isAllDay?: boolean;
};

export type ParsedSourceResult = {
  sourceUrl: string;
  sourceType: "batch" | "single";
  /**
   * `_existingEventId` is advisory only: it says "an event that looks like
   * this one is already published", and nothing in the pipeline branches on
   * it. It deliberately does not touch `_status`, because a "created" status
   * makes a candidate un-importable — mislabelling one event would then hide
   * a genuinely new event instead of merely warning about it.
   *
   * `_discoveryKey` is the per-event identity from discovery-identity.ts,
   * carried on the candidate so that importing or ignoring it can record the
   * decision against the event rather than against this one review row. A
   * candidate too thin to be identified (no date, no title) carries none.
   */
  candidates: (ParsedEventCandidate & {
    _status?: "pending" | "created" | "ignored";
    _eventId?: number;
    /** The Langfuse trace of the model call that produced this candidate (when tracing is on). */
    _ai?: { traceId: string; observationId?: string; model: string; contentCaptured?: boolean; contentTraceId?: string; candidateIndex?: number };
    /** What the editor did with the model's values; see observability/extraction-feedback.ts. */
    _feedback?: import("../observability/extraction-feedback").ExtractionFeedback;
    /** Fields a monitored source's detail-page call filled in, and that call's trace. */
    _enrichedFields?: string[];
    _aiEnrich?: { traceId: string; observationId?: string; model: string; contentCaptured?: boolean; contentTraceId?: string; candidateIndex?: number };
    _existingEventId?: number;
    /** Why it looks like that event, in the words shown to the editor. */
    _existingMatch?: { kind: import("../duplicates/duplicate-matching").DuplicateKind; score: number; certain?: boolean; reasons: string[] };
    /** The event it was used to complete, instead of creating another one. */
    _enriched?: boolean;
    _discoveryKey?: string;
    /** Further pages that announce the same event, found by other sources. */
    _alsoAt?: string[];
    /** Fields taken from the source's own settings, not from the page. */
    _fromSource?: string[];
    /** Identities under which other sources announce it (see `_discoveryKey`). */
    _alsoKeys?: string[];
    /**
     * The content hash taken at extraction time, alongside `_discoveryKey`.
     * Both are stamped before enrichment so that the network-dependent stages
     * cannot change an event's identity or make it look changed.
     */
    _discoveryHash?: string;
  })[];
};

// Backward-compatible alias
export type ParsedEvent = ParsedEventCandidate;

type Candidate = ParsedEventCandidate & { _status: "pending" };

/** One event line of the month-heading listing format, dated but not yet read for title, city or category. */
/** Events a source held beyond the rule parser's ceiling, by whether their date has passed. */
type SkippedEvents = { upcoming: number; past: number };

type VisitSlavoniaLine = { rest: string; startDay: string; endDay: string; isMonthOnly: boolean; warnings: string[] };

/** Images sent to the provider in a single extraction request. */
export const MAX_PARSE_IMAGES = 6;
/** PDF documents sent to the provider in a single extraction request. */
export const MAX_PARSE_DOCUMENTS = 1;

/**
 * Most events the rule-based text parser (`parseBatch`) reads from one source.
 * Without a ceiling the size of a pasted or submitted text decided how many
 * candidates followed, and each one is matched against existing events,
 * stored in parsedJson and shown as a review card. The AI path is bounded by
 * its own output budget and asks for at most 50; this sits above that so
 * ordinary listings are untouched. A longer source keeps its first events in
 * order, upcoming and past each up to the ceiling (see `splitIntoEventBlocks`
 * and `parseVisitSlavoniaLines`), and every kept candidate says how many
 * upcoming and past events were left out, so nothing is dropped unseen.
 *
 * JSON-LD extraction is deliberately not capped: its HTML only ever comes from
 * a fetch (5 MB cap), never from a request body, and monitored sources read it
 * unattended before past events are filtered, where a cut would silently drop
 * upcoming ones.
 */
export const MAX_RULE_CANDIDATES = 100;

/** Without these elements and what is in them. Looks no further than the last end tag: a search for one that never comes, from every start, does not finish. */
function withoutElements(html: string, ...tags: string[]): string {
  return tags.reduce((text, tag) => {
    const last = [...text.matchAll(new RegExp(`</${tag}>`, "gi"))].pop();
    if (!last) return text;
    const end = last.index + last[0].length;
    return text.slice(0, end).replace(new RegExp(`<${tag}\\b[\\s\\S]*?</${tag}>`, "gi"), "") + text.slice(end);
  }, html);
}

@Injectable()
export class AiEventParserService {
  private readonly logger = new Logger(AiEventParserService.name);
  private readonly KNOWN_CITIES = [
    "Osijek", "Zagreb", "Đakovo", "Vukovar", "Vinkovci", "Našice", "Valpovo", "Beli Manastir",
    "Slavonski Brod", "Požega", "Virovitica", "Koprivnica", "Čakovec", "Kneževi Vinogradi",
    "Donji Miholjac", "Erdut", "Čepin", "Cepin", "Belišće", "Belisce", "Darda", "Bilje",
    "Bizovac", "Kneževi Vinogradi", "Knezevi Vinogradi", "Batina", "Aljmaš", "Aljmas",
    "Petrijevci", "Sarvaš", "Sarvas", "Tenja", "Antunovac", "Višnjevac", "Visnjevac",
    "Josipovac", "Semeljci", "Satnica Đakovačka", "Satnica Dakovacka", "Đurđenovac",
    "Durdjenovac", "Feričanci", "Fericanci", "Podgorač", "Podgorac", "Koška", "Koska",
    "Punitovci", "Gorjani", "Levanjska Varoš", "Levanjska Varos", "Trnava", "Draž",
    "Draz", "Jagodnjak", "Popovac", "Karanac", "Zmajevac", "Suza", "Lug", "Topolje",
    "Sombor", "Ilok", "Županja", "Zupanja", "Otok", "Nijemci", "Tovarnik", "Lovas",
    "Nuštar", "Nustar", "Borovo", "Jarmina", "Vođinci", "Vodinci", "Stari Mikanovci",
    "Slavonski Šamac", "Slavonski Samac", "Vrpolje", "Garčin", "Garcin", "Oriovac",
    "Nova Gradiška", "Nova Gradiska", "Pakrac", "Lipik", "Pleternica", "Kutjevo",
    "Velika", "Orahovica", "Slatina", "Pitomača", "Pitomaca",
    "Split", "Rijeka", "Zadar", "Šibenik", "Dubrovnik", "Pula", "Varaždin", "Karlovac",
    "Sisak", "Bjelovar", "Gospić", "Krapina", "Pazin",
  ];

  private readonly MONTH_NUMBERS: Record<string, number> = {
    "siječanj": 1, "sijecanj": 1,
    "veljača": 2, "veljaca": 2,
    "ožujak": 3, "ozujak": 3,
    "travanj": 4,
    "svibanj": 5,
    "lipanj": 6,
    "srpanj": 7,
    "kolovoz": 8,
    "rujan": 9,
    "listopad": 10,
    "studeni": 11,
    "prosinac": 12,
  };

  // Values are backend slugs. More specific categories listed before catch-alls.
  // Stems, not full words: matching is anchored at a word start and open at
  // the tail, so "izlozb" covers izložba/izložbe/izložbi while a full form
  // would only ever match one case.
  private readonly CATEGORY_KEYWORDS: Record<string, string[]> = {
    "tradicija-i-folklor": ["folklor", "tradicij", "etno", "narodni", "advent", "dani grada", "dani op"],
    "festivali":           ["festival", "fest"],
    "manifestacije":       ["manifestacij", "priredb", "doček", "svečanost"],
    "glazba":              ["koncert", "glazb", "music", "zbor", "orkestar", "pjevanje", "nastup", "tambur", "klap", "dj set"],
    // Taxonomy slug is "gastro" — "hrana-i-vino" was never a real category,
    // so anything guessed under it silently fell through to "ostalo".
    "gastro":              ["hrana", "vino", "wine", "kulinarstvo", "gastronomij", "pivnic", "kuhanje", "gastro", "degustacij", "specijalitet", "fišijad", "kulen", "craft beer"],
    "knjizevni-susret":    ["čitateljski klub", "čitateljskog kluba", "književn", "predstavljanje knjige", "promocija knjige"],
    "izlozbe":             ["izložb", "galerij", "muzej", "kazališt", "predstav", "film", "kulturni", "kino"],
    "djeca-i-obitelj":     ["djeca", "obitelj", "kids", "family", "dječji", "za djecu"],
    "sport":               ["sport", "trčanje", "maraton", "natjecanje", "turnir", "liga", "utrk", "bike", "bicikl", "trail", "plivanje"],
    "na-otvorenom":        ["outdoor", "hiking", "planin", "šetnj", "rafting", "priroda", "na otvorenom"],
    "radionice":           ["radionic", "workshop", "tečaj"],
    "edukacija":           ["seminar", "predavanje", "edukacij"],
    "sajmovi":             ["sajam", "market", "tržnic", "vašar"],
    "humanitarno":         ["humanitarn", "dobrotvorn", "donacij"],
    "nocni-zivot":         ["party", "klub", "noćni život", "night"],
    "ostalo":              [],
  };

  /** The towns the rule readers recognise by name. */
  get towns(): readonly string[] { return this.KNOWN_CITIES; }

  // ── Public API ────────────────────────────────────────────────────────────────

  extractEventSubLinks(html: string, baseUrl: string): string[] {
    const allLinks = this.extractAllPageLinks(html, baseUrl);

    // Only return links that share a parent path with 3+ siblings (structured listing).
    // Flat sites publish articles directly under root (/event-slug-1234, one path
    // segment) rather than nested (/dogadaji/event-slug) — those still belong in
    // the same "root" bucket, or they'd never group with anything and the whole
    // page would silently fall back to homepage-teaser text instead of visiting
    // each article for its real date/image/description.
    const byParent = new Map<string, string[]>();
    for (const link of allLinks) {
      try {
        const parts = new URL(link).pathname.split("/").filter(Boolean);
        const parent = parts.length >= 2 ? parts.slice(0, -1).join("/") : "";
        const arr = byParent.get(parent) ?? [];
        arr.push(link);
        byParent.set(parent, arr);
      } catch { /* skip */ }
    }

    const result: string[] = [];
    for (const [, siblings] of byParent) {
      if (siblings.length >= 3) result.push(...siblings);
    }
    return [...new Set(result)];
  }

  /** Every same-hostname content link on the page, filtered but NOT grouped
   *  by "3+ siblings" — that grouping is a *discovery* heuristic (is this
   *  page a structured listing worth crawling wholesale) and wrongly
   *  excludes the common case of matching one specific already-known
   *  candidate to its one detail-page link on a page that otherwise has no
   *  repeated listing structure (e.g. a calendar page where only one entry
   *  happens to be a clickable card and the rest are plain text). */
  extractAllPageLinks(html: string, baseUrl: string): string[] {
    let base: URL;
    try { base = new URL(baseUrl); } catch { return []; }

    // Site-wide header/nav/footer menus repeat identically on every page and
    // are usually the largest same-parent-path link cluster on the page —
    // without stripping them first they crowd out real content links (a
    // listing page's actual entries) within the later crawl-count cap.
    const bodyHtml = this.stripChrome(html);

    const seen = new Set<string>();
    const allLinks: string[] = [];
    // Anchored to <a> tags only — a plain `href=` scan also matches
    // <link rel="stylesheet" href="..."> and similar, which on some sites
    // (many stylesheet files under one /css/ path) outnumber real event
    // links and pass the "3+ siblings" listing heuristic as false positives.
    const hrefRe = /<a\b[^>]*\bhref=["']([^"'#][^"']*?)["']/gi;
    let m: RegExpExecArray | null;
    while ((m = hrefRe.exec(bodyHtml)) !== null) {
      try {
        const url = new URL(m[1].trim(), baseUrl);
        if (url.hostname !== base.hostname) continue;
        const path = url.pathname;
        if (path === "/" || path === base.pathname || path.length < 5) continue;
        if (/\/(kontakt|o-nama|naslovnica|pocetna|home|about|contact|admin|login|prijava|registracija|search|tag|kategorija|rss|sitemap)\/?$/i.test(path)) continue;
        if (/\.(pdf|doc|docx|xls|jpg|jpeg|png|gif|zip|mp3|mp4|css|js|svg|ico|woff|woff2|ttf)\b/i.test(path)) continue;
        const full = url.origin + path;
        if (!seen.has(full)) { seen.add(full); allLinks.push(full); }
      } catch { /* skip */ }
    }
    return allLinks;
  }

  /** Some Next.js sites (e.g. kuda.hr) stream all page data as JSON inside
   *  `self.__next_f.push(...)` React Server Components chunks and render
   *  nothing but nav chrome into the actual HTML — a plain-text/link scrape
   *  or an LLM read of the rendered page finds little or nothing (or gets it
   *  inconsistently, event by event, whenever the raw escaped JSON happens to
   *  fall inside the LLM's attention). When one of those chunks holds a
   *  recognisable event-array, decode it directly instead of guessing. */
  extractEmbeddedEvents(html: string, sourceUrl: string): ParsedSourceResult | null {
    const decoded = this.decodeNextFlightChunks(html);
    if (!decoded) return null;

    for (const key of ["initialEvents", "events", "listings", "items"]) {
      const arr = this.extractJsonArrayAfterKey(decoded, key);
      if (!arr) continue;
      const candidates = arr
        .filter((raw): raw is Record<string, unknown> => !!raw && typeof raw === "object")
        .map((raw) => this.embeddedEventToCandidate(raw, sourceUrl))
        .filter((c): c is ParsedEventCandidate => c !== null);
      if (candidates.length > 0) {
        return { sourceUrl, sourceType: "batch", candidates: candidates.map((c) => ({ ...c, _status: "pending" as const })) };
      }
    }
    return null;
  }

  /** Many WordPress event plugins (and other CMSes) embed a schema.org
   *  `Event` block in a `<script type="application/ld+json">` tag, with
   *  structured startDate/endDate/location fields straight from the site's
   *  own event-editing form. That beats asking an LLM to re-derive the same
   *  facts from rendered text — a page whose visible copy read "13. do 16.
   *  kolovoza" (13–16 August) was once misread as October despite carrying
   *  `"startDate":"2026-08-13 17:00:00"` in its own markup the whole time. */
  extractJsonLdEvents(html: string, sourceUrl: string): ParsedSourceResult | null {
    const events: Record<string, unknown>[] = [];
    const scriptRe = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let m: RegExpExecArray | null;
    while ((m = scriptRe.exec(html)) !== null) {
      let parsed: unknown;
      try { parsed = JSON.parse(m[1].trim()); } catch { continue; }
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
        if (!item || typeof item !== "object") continue;
        const graph = (item as Record<string, unknown>)["@graph"];
        for (const entry of Array.isArray(graph) ? graph : [item]) {
          if (entry && typeof entry === "object" && this.isJsonLdEventType((entry as Record<string, unknown>)["@type"])) {
            events.push(entry as Record<string, unknown>);
          }
        }
      }
    }
    if (events.length === 0) return null;

    const candidates = events
      .map((raw) => this.jsonLdEventToCandidate(raw, sourceUrl))
      .filter((c): c is ParsedEventCandidate => c !== null);
    if (candidates.length === 0) return null;

    return {
      sourceUrl,
      sourceType: candidates.length > 1 ? "batch" : "single",
      candidates: candidates.map((c) => ({ ...c, _status: "pending" as const })),
    };
  }

  private isJsonLdEventType(type: unknown): boolean {
    return (Array.isArray(type) ? type : [type]).some((t) => typeof t === "string" && t.toLowerCase().includes("event"));
  }

  private jsonLdEventToCandidate(raw: Record<string, unknown>, sourceUrl: string): ParsedEventCandidate | null {
    const str = (v: unknown): string => (typeof v === "string" ? this.htmlToText(v).trim() : "");
    const name = str(raw.name);
    if (!name) return null;
    // schema.org says it beside the title, an editor has to see it in the title.
    const status = /Event(Cancelled|Postponed)$/.exec(str(raw.eventStatus))?.[1];
    const title = status && !/otkazan|odgo[đd]en/i.test(name) ? `${status === "Cancelled" ? "OTKAZANO" : "ODGOĐENO"}: ${name}` : name;

    const startsAt = this.normalizeJsonLdDateTime(str(raw.startDate));
    const statedEnd = this.normalizeJsonLdDateTime(str(raw.endDate));
    // Calendars that require an end repeat the start when nobody entered one.
    const endsAt = statedEnd === startsAt ? "" : statedEnd;
    const isAllDay = Boolean(str(raw.startDate) && !/[T ]\d{1,2}:\d{2}/.test(str(raw.startDate)));
    const description = this.normalizeDescription(str(raw.description));
    const subEvents = Array.isArray(raw.subEvent) ? raw.subEvent : raw.subEvent ? [raw.subEvent] : [];
    const occurrences = subEvents
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map((item) => {
        const rawStart = str(item.startDate);
        const rawEnd = str(item.endDate);
        return {
          startsAt: this.normalizeJsonLdDateTime(rawStart),
          endsAt: this.normalizeJsonLdDateTime(rawEnd) || undefined,
          isAllDay: Boolean(rawStart && !/[T ]\d{1,2}:\d{2}/.test(rawStart)),
        };
      })
      .filter((item) => item.startsAt);

    const locationRaw = raw.location;
    const location = (Array.isArray(locationRaw) ? locationRaw[0] : locationRaw) as Record<string, unknown> | undefined;
    const addressRaw = location?.address;
    const addressObj = addressRaw && typeof addressRaw === "object" ? addressRaw as Record<string, unknown> : undefined;
    const venueName = str(location?.name);
    const city = str(addressObj?.addressLocality);
    const address = str(addressObj?.streetAddress) || (typeof addressRaw === "string" ? this.htmlToText(addressRaw).trim() : "");

    const image = raw.image;
    const imageUrl = typeof image === "string" ? image
      : Array.isArray(image) ? str(image[0])
      : str((image as Record<string, unknown> | undefined)?.url);

    const offersRaw = raw.offers;
    const offers = (Array.isArray(offersRaw) ? offersRaw[0] : offersRaw) as Record<string, unknown> | undefined;
    const price = offers?.price;
    const priceNumber = typeof price === "number" ? price : typeof price === "string" && price.trim() ? Number(price) : NaN;
    const priceText = str(offers?.price) ? `${str(offers?.price)}${str(offers?.priceCurrency) ? ` ${str(offers?.priceCurrency)}` : ""}` : "";

    const missingFields: string[] = [];
    if (!title) missingFields.push("title");
    if (!startsAt) missingFields.push("startsAt");
    if (!city) missingFields.push("city");

    return {
      title,
      description,
      startsAt,
      endsAt,
      isAllDay,
      occurrences: occurrences.length ? occurrences : undefined,
      venueName,
      address,
      city: city ? city.charAt(0).toUpperCase() + city.slice(1) : "",
      county: "",
      region: "",
      category: this.guessCategory(`${title} ${description}`) || "ostalo",
      isFree: Number.isFinite(priceNumber) ? priceNumber === 0 : null,
      priceText,
      ticketUrl: str(offers?.url),
      sourceUrl: str(raw.url) || sourceUrl,
      organizerName: str((raw.organizer as Record<string, unknown> | undefined)?.name),
      imageUrl,
      confidence: 0.9,
      missingFields,
      warnings: [],
    };
  }

  /** schema.org datetimes are usually naive local wall-clock strings like
   *  "2026-08-13 17:00:00" with no offset — treat those as Zagreb time
   *  rather than letting `new Date()` read them in the server's own zone.
   *  A value that already carries an offset or "Z" is left as-is. */
  private normalizeJsonLdDateTime(stated: string): string {
    if (!stated) return "";
    // EventON writes "2027-1-18T20:00+1:00", which no reader of dates accepts.
    const raw = stated.replace(/^(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/, (_all, year: string, month: string, day: string) => `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`)
      .replace(/([T ])(\d):(?=\d{2})/, "$10$2:").replace(/([+-])(\d):(\d{2})$/, "$10$2:$3");
    if (raw !== stated && Number.isNaN(Date.parse(raw.replace(" ", "T")))) return "";
    // "2027-02-30": Date would make it the second of March.
    const day = /^\d{4}-\d{2}-\d{2}/.exec(raw)?.[0], real = day ? new Date(`${day}T00:00:00Z`) : null;
    if (real && (Number.isNaN(real.getTime()) || real.toISOString().slice(0, 10) !== day)) return "";
    if (/([+-]\d{2}:\d{2}|Z)$/.test(raw)) return raw.includes("T") ? raw : raw.replace(" ", "T");
    const [datePart, timePart] = raw.split(/[T ]/);
    if (!datePart) return "";
    return this.withZagrebOffset(datePart, timePart || "00:00:00");
  }

  /** Croatia is CET/CEST, so the offset depends on the date itself — derive
   *  it from the zone rather than hardcoding +01:00 or +02:00. */
  private withZagrebOffset(date: string, time: string): string {
    return parseZagrebWallTime(date, time);
  }

  /** Site taxonomies are small and stable; anything unmapped falls through
   *  to the keyword guess rather than being forced into a wrong bucket. */
  private mapSourceCategory(raw: string): string {
    const map: Record<string, string> = {
      workshop: "radionice",
      radionica: "radionice",
      concert: "glazba",
      koncert: "glazba",
      music: "glazba",
      glazba: "glazba",
      culture: "izlozbe",
      kultura: "izlozbe",
      exhibition: "izlozbe",
      izlozba: "izlozbe",
      theatre: "izlozbe",
      sport: "sport",
      fair: "sajmovi",
      sajam: "sajmovi",
      festival: "festivali",
      family: "djeca-i-obitelj",
      kids: "djeca-i-obitelj",
      nightlife: "nocni-zivot",
      party: "nocni-zivot",
      food: "gastro",
      gastro: "gastro",
      education: "edukacija",
      // "na-otvorenom" — the taxonomy also has a separate "outdoor" row
      // (an existing duplicate, not something to resolve here).
      outdoor: "na-otvorenom",
    };
    return map[raw.trim().toLowerCase()] ?? "";
  }

  private decodeNextFlightChunks(html: string): string | null {
    const re = /self\.__next_f\.push\(\[\d+,\s*"((?:\\.|[^"\\])*)"\]\)/g;
    let out = "";
    let found = false;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      found = true;
      try {
        // The chunk is a JS string literal; JSON string-escaping is a
        // compatible subset of it, so re-quoting and JSON.parse-ing decodes
        // it to the underlying flight text in one step.
        out += JSON.parse(`"${m[1]}"`);
      } catch {
        // malformed/binary chunk — skip it, keep the rest
      }
    }
    return found ? out : null;
  }

  private extractJsonArrayAfterKey(text: string, key: string): unknown[] | null {
    const marker = `"${key}":[`;
    const start = text.indexOf(marker);
    if (start === -1) return null;
    const arrStart = start + marker.length - 1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = arrStart; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(text.slice(arrStart, i + 1));
            return Array.isArray(parsed) ? parsed : null;
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  }

  private embeddedEventToCandidate(raw: Record<string, unknown>, sourceUrl: string): ParsedEventCandidate | null {
    const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
    const title = str(raw.name) || str(raw.title);
    if (!title) return null;

    const date = str(raw.date);
    const time = str(raw.time);
    const endDate = str(raw.end_date);
    const endTime = str(raw.end_time);
    // These are wall-clock times at a Croatian venue. Emitted without an
    // offset, `new Date()` downstream would read them in the server's own
    // zone — correct on a local machine, two hours off on a UTC host.
    const startsAt = date ? this.withZagrebOffset(date, time || "00:00:00") : "";
    const endsAt = endDate || endTime ? this.withZagrebOffset(endDate || date, endTime || "23:59:59") : "";

    const description = this.normalizeDescription(str(raw.description));
    const city = str(raw.city);
    const isFreeRaw = raw.is_free ?? raw.isFree;
    const priceText = str(raw.price_info) || str(raw.priceText);

    const missingFields: string[] = [];
    if (!title) missingFields.push("title");
    if (!startsAt) missingFields.push("startsAt");
    if (!city) missingFields.push("city");

    return {
      title,
      description,
      startsAt,
      endsAt,
      isAllDay: !time,
      venueName: str(raw.venue_name) || str(raw.venueName),
      address: str(raw.venue_address) || str(raw.address),
      city: city ? city.charAt(0).toUpperCase() + city.slice(1) : "",
      county: "",
      region: "",
      // The site's own category is a stated fact; the keyword guess is a
      // guess that trips over substrings (a "radionica vezenja" matching
      // "vez" → folklore). Prefer the fact when the site states one.
      category: this.mapSourceCategory(str(raw.category))
        || this.guessCategory(`${title} ${description}`)
        || "ostalo",
      // "Not free" without a price is what an untouched form stores.
      isFree: isFreeRaw === true ? true : isFreeRaw === false && priceText ? false : null,
      priceText,
      ticketUrl: str(raw.ticket_url) || str(raw.ticketUrl),
      sourceUrl: str(raw.original_url) || str(raw.source_url) || sourceUrl,
      organizerName: "",
      imageUrl: str(raw.image_url) || str(raw.imageUrl),
      confidence: 0.9,
      missingFields,
      warnings: [],
    };
  }

  async crawlListingSubPages(html: string, baseUrl: string): Promise<{
    subTexts: string[];
    totalFound: number;
    fetched: number;
  }> {
    const MAX = 10;
    const links = this.extractEventSubLinks(html, baseUrl);
    if (links.length < 3) return { subTexts: [], totalFound: 0, fetched: 0 };

    const toFetch = links.slice(0, MAX);
    const results = await Promise.allSettled(
      toFetch.map(async (url) => {
        // The sub-links come out of a page the submitter controls, so each of
        // them is as untrusted as the URL they sent. Their text is stored in
        // rawText, which GET /api/organizer/sources returns to them verbatim.
        const res = await safeFetch(url, {
          headers: { "User-Agent": "Manifestacije/1.0 event-ingestion-bot (+https://manifestacije.hr)" },
          timeoutMs: 8_000,
        });
        if (!res.ok) return "";
        return this.htmlToText(await res.text()).slice(0, 2000);
      })
    );

    const subTexts = results
      .map((r, i) => r.status === "fulfilled" && r.value ? `[${toFetch[i]}]\n${r.value}` : "")
      .filter(Boolean);

    return { subTexts, totalFound: links.length, fetched: subTexts.length };
  }

  async parseBatch(input: {
    rawText?: string;
    rawHtml?: string;
    sourceUrl?: string;
    organizerName?: string;
  }): Promise<ParsedSourceResult> {
    const htmlImageUrl = input.rawHtml ? this.extractHtmlImage(input.rawHtml, input.sourceUrl) : "";
    const raw = input.rawHtml ? this.htmlToText(input.rawHtml) : (input.rawText ?? "");
    const text = this.normalizeTextPreservingParagraphs(raw);
    const sourceUrl = input.sourceUrl ?? "";

    if (this.isVisitSlavoniaStyle(text)) {
      const { result, skipped } = this.parseVisitSlavoniaLines(text, sourceUrl, MAX_RULE_CANDIDATES);
      const kept = result.candidates.map((c) => this.withFallbackImage(c, htmlImageUrl, sourceUrl));
      return { ...result, candidates: this.noteLeftOut(kept, skipped) };
    }

    const { blocks, skipped } = this.splitIntoEventBlocks(text, MAX_RULE_CANDIDATES);
    const candidates = blocks.map((b) => this.withFallbackImage(this.parseBlock(b, sourceUrl, input.organizerName), htmlImageUrl, sourceUrl));
    return { sourceUrl, sourceType: candidates.length > 1 ? "batch" : "single", candidates: this.noteLeftOut(candidates, skipped) };
  }

  /**
   * Tells the editor how many events of a source were left unread, upcoming
   * and past apart: past events are dropped after parsing on most paths, so
   * "N read" would count cards the editor never sees. On every card, as fetch
   * and sub-page warnings are, so the filtering cannot take the note with it.
   */
  private noteLeftOut<T extends ParsedEventCandidate>(kept: T[], skipped: SkippedEvents): T[] {
    if (!skipped.upcoming && !skipped.past) return kept;
    const parts = [skipped.upcoming && `${skipped.upcoming} nadolazećih`, skipped.past && `${skipped.past} prošlih`].filter(Boolean);
    const note = `Izvor ima više događaja nego što se automatski čita: nije pročitano ${parts.join(" i ")} događaja. Unesite ih zasebno.`;
    return kept.map((candidate) => ({ ...candidate, warnings: [...candidate.warnings, note] }));
  }

  async parse(input: { rawText?: string; rawHtml?: string; sourceUrl?: string; organizerName?: string }): Promise<ParsedEvent> {
    const result = await this.parseBatch(input);
    return result.candidates[0] ?? this.emptyCandidate(input.sourceUrl ?? "");
  }

  async parseBatchWithLlm(input: {
    rawText?: string;
    rawHtml?: string;
    sourceUrl?: string;
    screenshotBase64?: string;
    screenshotMediaType?: string;
    /** Several posters/screenshots of the same source, read in one request (EVT-07). */
    screenshots?: { base64: string; mediaType: string }[];
    /** Editor-supplied corrections and additions (EVT-08); take precedence over the source. */
    supplementText?: string;
    contextHint?: string;
    /** Page text already extracted and chosen by the caller — one window of a
     *  long listing (see `parseListingWithLlm`). It replaces the html→text
     *  step and the blind prefix cut, and `rawHtml` may still be passed
     *  alongside it purely for the page's fallback image. */
    preparedText?: string;
    /** PDF programmes read by the model page by page (a scan, or a PDF whose
     *  text layer is too thin to rely on). Like an image, its wording cannot
     *  be checked against `text` here, so its date quotes stand. */
    documents?: { base64: string }[];
    /** Names the calling operation in the Langfuse trace; no effect on parsing. */
    telemetry?: AiTelemetry;
    /** Live eval only: a smaller output budget for short synthetic cases.
     *  Production callers never pass it, and it can only lower the limit. */
    outputTokenBudget?: number;
  }): Promise<ParsedSourceResult> {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      this.logger.error("AI provider credential is missing");
      throw new ServiceUnavailableException("AI parsiranje nije konfigurirano. Obratite se administratoru.");
    }

    const sourceUrl = input.sourceUrl ?? "";
    const images = [
      ...(input.screenshotBase64 ? [{ base64: input.screenshotBase64, mediaType: input.screenshotMediaType ?? "image/jpeg" }] : []),
      ...(input.screenshots ?? []),
    ].filter((image, index, all) => image.base64 && all.findIndex((other) => other.base64 === image.base64) === index).slice(0, MAX_PARSE_IMAGES);

    // Facebook URL without screenshot — return helpful warning
    if (this.isFacebookUrl(sourceUrl) && !images.length && !input.rawText?.trim() && !input.rawHtml?.trim() && !input.supplementText?.trim()) {
      const candidate = this.emptyCandidate(sourceUrl);
      candidate.warnings.push(
        "Facebook blokira automatsko dohvaćanje. Kopiraj tekst događanja s Facebook stranice i zalijepi ga u 'Ručni unos' s uključenim AI parserom, ili uploadaj screenshot."
      );
      candidate.confidence = 0;
      return { sourceUrl, sourceType: "single", candidates: [{ ...candidate, _status: "pending" }] };
    }

    const htmlImageUrl = input.rawHtml ? this.extractHtmlImage(input.rawHtml, sourceUrl) : "";
    const htmlText = input.preparedText || !input.rawHtml ? "" : this.htmlToText(this.stripNavAndFooter(input.rawHtml));
    const combined = [input.preparedText ?? "", htmlText, input.rawText ?? ""].filter(Boolean).join("\n\n---\n\n");
    const text = this.normalizeTextPreservingParagraphs(combined);
    const documents = (input.documents ?? []).filter((doc) => doc.base64).slice(0, MAX_PARSE_DOCUMENTS);
    const isScreenshot = images.length > 0 || documents.length > 0;
    // A window the caller chose is already within budget; cutting it again here
    // would reintroduce the blind truncation it exists to avoid.
    const charLimit = isScreenshot ? 12000 : input.preparedText ? text.length : 24000;
    const truncated = text.length > charLimit ? text.slice(0, charLimit) + "\n[sadržaj skraćen]" : text;

    const eventSchema = `{
  "title": "string",
  "description": "string",
  "startsAt": "YYYY-MM-DDTHH:mm:ss (lokalno vrijeme Europe/Zagreb) ili prazan string",
  "dateText": "doslovni datum iz izvora",
  "timeText": "doslovno vrijeme iz izvora ili prazan string",
  "endsAt": "YYYY-MM-DDTHH:mm:ss (lokalno vrijeme) ili null",
  "endDateText": "doslovni završni datum ili prazan string",
  "endTimeText": "doslovno završno vrijeme ili prazan string",
  "isAllDay": false,
  "occurrences": [{ "startsAt": "YYYY-MM-DDTHH:mm:ss", "endsAt": null, "dateText": "doslovni datum", "timeText": "doslovno vrijeme", "endDateText": "", "endTimeText": "", "isAllDay": false }] ili prazna lista [],
  "venueName": "string",
  "address": "string (ulica i kućni broj) ili ''",
  "city": "string (ime grada na hrvatskom)",
  "category": "jedna od dozvoljenih kategorija (vidi popis niže)",
  "isFree": true/false/null,
  "priceText": "string ili ''",
  "ticketUrl": "string ili ''",
  "organizerName": "string ili ''",
  "imageUrl": "string ili ''",
  "confidence": 0.85,
  "missingFields": ["title","startsAt","city","category — samo ova 4 ako nedostaju"],
  "warnings": ["samo stvarni problemi"]
}`;

    const systemPrompt = `Ti si ekstraktor podataka o događanjima za hrvatsku platformu Manifestacije.hr.
Vrati ISKLJUČIVO validan JSON bez markdown formatiranja.

Kategorija mora biti TOČNO jedna od: glazba, festivali, izlozbe, radionice, djeca-i-obitelj, gastro, sajmovi, sport, tradicija-i-folklor, manifestacije, nocni-zivot, edukacija, humanitarno, udruge, na-otvorenom, outdoor, kultura, predstava, film, kviz, buvljak, projekcija-filma, knjizevni-susret, predavanje, ostalo

Mapiranje Facebook kategorija u naše:
- "Music & audio", "Concerts & Live Music" → glazba
- "Nightlife" → nocni-zivot
- "Festivals" → festivali
- "Arts", "Visual Arts", "Exhibition" → izlozbe
- "Film" → film
- "Theater" → predstava
- "Workshops", "Classes" → radionice
- "Food & Drink", "Food" → gastro
- "Sports & Fitness" → sport
- "Family", "Children" → djeca-i-obitelj
- "Education", "Science" → edukacija
- "Community", "Causes", "Fundraiser" → humanitarno
- "Outdoor" → outdoor

Datumi i vremena: lokalni ISO 8601 bez UTC pomaka, zona Europe/Zagreb. Server određuje CET/CEST prema datumu.
Danas je ${zagrebDateKey()}. Ako nema godine, koristi tekuću godinu ${zagrebDateKey().slice(0, 4)} i dodaj upozorenje za provjeru godine. Jedina iznimka: ako bi takav datum pao više od pola godine u prošlost (npr. plakat u prosincu koji najavljuje 5. siječnja), koristi sljedeću godinu i upozori.
Hrvatski mjeseci: siječanj/siječnja=01, veljača/veljače=02, ožujak/ožujka=03, travanj/travnja=04, svibanj/svibnja=05, lipanj/lipnja=06, srpanj/srpnja=07, kolovoz/kolovoza=08, rujan/rujna=09 (rujan je rujan, September), listopad/listopada=10 (October), studeni/studenoga=11, prosinac/prosinca=12.
Vrijeme: 20:00, 20.00, 20 h, 20 sati znače 20:00. Datum 12.10. NIKADA nije vrijeme 12:10. Ako je zapis dvosmislen, upozori i ostavi startsAt prazan.
Ne izmišljaj vrijeme (ni 18:00 ni ponoć). Ako vrijeme nije navedeno, startsAt ostavi prazan i dodaj startsAt u missingFields te upozorenje s poznatim datumom. isAllDay=true samo ako izvor izričito kaže cijeli dan.
Za svaki događaj i svaki occurrence obavezno prepiši dateText i timeText DOSLOVNO iz izvora, bez prijevoda mjeseci ili pretvaranja brojeva. Za screenshot prepiši vidljivi zapis; nečitljiv zapis ostavi prazan i upozori. Ti zapisi služe provjeri datuma i sata.
Ako screenshot i dodatni sadržaj (dopuna urednika) navode PROTURJEČNE datume ili sate za isti termin, ostavi startsAt prazan i dodaj upozorenje za admin pregled; ne biraj proizvoljno između izvora. Ovo se NE odnosi na izvor koji uredno nabraja više termina (npr. popis prijava: "Subota, 14. studenoga", "Subota, 21. studenoga"…) — tada svaki termin ide kao zaseban candidate s ispunjenim startsAt.
Ako je datum vidljiv u izvoru, startsAt MORA biti ispunjen. Nedostatak godine, popis više termina ili neodlučnost nisu razlog da startsAt ostane prazan — koristi tekuću godinu i dodaj upozorenje.
Ako je izvor cjelodnevni, timeText mora sadržavati doslovni izraz "cijeli dan".
Za završetak obavezno prepiši endDateText i endTimeText (za noćni završetak bez datuma endDateText ostavi prazan, server zaključuje sljedeći dan iz sata). Za vrijeme završetka koristi endsAt samo ako je izvor jasan; ne pretpostavljaj trajanje. Preko ponoći sačuvaj sljedeći datum.

Ako grad nije eksplicitno napisan uz svaki događaj, zaključi iz konteksta: naziva festivala, organizatora ili poznatih lokacija (npr. "Dvorana Franjo Krežma", "Trg Vatroslava Lisinskog", "Galerija KCO", "Dvorište PTFOS" → Osijek). Ako je na screenshotu naveden grad ili festival koji se održava u jednom gradu, primijeni taj grad na sve događaje.

Ako nešto ne možeš pronaći, koristi prazan string ili null.
OBAVEZNA polja (jedino ova idu u missingFields): title, startsAt, city, category.
OPCIONALNA polja — nikad ne stavljaj u missingFields: endsAt, priceText, imageUrl, ticketUrl, venueName, address, organizerName.

occurrences koristi SAMO kada izvor eksplicitno navodi odvojene dnevne termine ili više termina istog dana. Svaki navedeni termin prenesi zasebno. Nikad ne stvaraj dnevne termine iz samog raspona datuma i nikad ne pretpostavljaj da su sati isti svaki dan. Ako izvor kaže samo "14.–16. kolovoza" bez dnevnog rasporeda, ostavi occurrences praznim ([]) i sačuvaj samo poznati ukupni raspon.

address je ULICA I KUĆNI BROJ, ne naziv prostora i ne grad. "Dvorac Prandau - Mailath" je venueName, "Vukovarska 1" je address, "Donji Miholjac" je city.
Adresu često nađeš izvan glavnog opisa — u bloku "Informacije"/"Lokacija"/"Kontakt", uz vrijeme održavanja, ili ispod naslova. Pretraži cijeli sadržaj, ne samo opis događaja.
Ne izmišljaj adresu i ne prepisuj adresu organizatora ili izdavača stranice (npr. adresa turističke zajednice u podnožju) ako nije adresa održavanja — u tom slučaju vrati ''.
venueName prepiši cijeli. Ako stoji samo u naslovu programa ("DOM KULTURE BELI MANASTIR — PROGRAM"), upiši ga svakom događaju; trg ili park bez kućnog broja također je venueName.
isFree: false samo ako izvor spominje naplatu; ako ništa ne piše, null.
ticketUrl je samo poveznica za kupnju ulaznica, ne opća stranica ("Pratite nas").
Warnings koristi samo za stvarne probleme (datum u prošlosti, nevažeći URL i sl.).
Description mora zadržati format originala koliko je moguće: odlomke odvoji s "\\n\\n", stavke programa/lista ostavi u zasebnim linijama. Ne vraćaj cijeli opis kao jedan dugi red ako original ima odlomke ili listu.

Uvijek vrati JSON s poljem "candidates". Za jedan događaj lista ima jedan element; za listing više događaja svaki događaj je zaseban element:
{
  "candidates": [
    ${eventSchema},
    ${eventSchema}
  ]
}
Iz listinga izvuci SVE događaje koje možeš identificirati (do 50). Ne preskači događaje zbog nedostatka opisa — kratki unosi su OK.`;

    const userContent: (DocumentBlockParam | ImageBlockParam | TextBlockParam)[] = documents.map((doc) => ({
      type: "document" as const,
      source: { type: "base64" as const, media_type: "application/pdf" as const, data: doc.base64 },
    }));
    userContent.push(...images.map((image) => ({
      type: "image" as const,
      source: {
        type: "base64" as const,
        media_type: image.mediaType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
        data: image.base64,
      },
    })));
    const multiImage = images.length > 1
      ? `\nPriloženo je ${images.length} slika istog izvora (npr. plakat i dodatni screenshot). Spoji informacije koje se odnose na isti događaj u JEDAN kandidat i ne ponavljaj isti događaj više puta; zasebne kandidate vrati samo za stvarno različite događaje.`
      : "";
    const supplement = input.supplementText?.trim()
      ? `\n\nDOPUNA UREDNIKA (provjerene dodatne informacije; ako se razlikuju od izvora, koristi dopunu):\n${input.supplementText.trim().slice(0, 8000)}`
      : "";
    const visualSource = documents.length ? "ovog PDF programa (pročitaj sve stranice)" : images.length > 1 ? "ovih slika" : "ovog screenshota";
    const textPrompt = isScreenshot
      ? `Izvuci sve događaje s ${visualSource}. Može biti jedan događaj ili lista više događaja — vrati sve što vidiš (do 50).${multiImage}${sourceUrl ? ` URL: ${sourceUrl}` : ""}${input.contextHint ? `\nKontekst: ${input.contextHint}` : ""}${truncated ? `\n\nDodatni tekst:\n${truncated}` : ""}${supplement}`
      : `URL stranice: ${sourceUrl}${input.contextHint ? `\nKontekst: ${input.contextHint}` : ""}\n\nSadržaj stranice:\n${truncated}${supplement}`;
    userContent.push({ type: "text", text: textPrompt });

    // Bounded so a stalled provider surfaces as a handled failure (callers keep
    // the source for review) instead of a request hanging for the SDK default
    // of 10 minutes per attempt. Large listings stay well within this limit.
    setPipelinePhase("ai_extraction");
    const model = EXTRACTION_MODEL;
    const maxTokens = input.outputTokenBudget && input.outputTokenBudget > 0
      ? Math.min(Math.floor(input.outputTokenBudget), EXTRACTION_MAX_TOKENS) : EXTRACTION_MAX_TOKENS;
    const trace = startExtractionTrace({
      telemetry: input.telemetry,
      inputKind: documents.length ? "document" : isScreenshot ? "screenshot" : input.rawHtml || input.preparedText ? "html" : "text",
      model,
      promptVersion: extractionPromptVersion(systemPrompt),
      modelParameters: { max_tokens: maxTokens, sdk_max_retries: 1, timeout_ms: 180_000 },
      promptText: textPrompt,
      images,
      sourceUrl,
    });
    let structuredOutputFallback = false;
    const client = new Anthropic({ apiKey, timeout: 180_000, maxRetries: 1 });
    const statusOf = (error: unknown) => error && typeof error === "object" && "status" in error
      && typeof error.status === "number" ? error.status : undefined;
    const request = (structured: boolean) => client.messages.create({
      model,
      max_tokens: maxTokens,
      // The provider constrains the reply to this schema, so it is valid JSON
      // by construction; the repair and salvage below remain for the replies
      // that can still break it (max_tokens, refusal).
      ...(structured ? { output_config: { format: { type: "json_schema" as const, schema: EXTRACTION_OUTPUT_SCHEMA } } } : {}),
      system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
      messages: [{
        role: "user",
        content: userContent,
      }],
    });
    const response = await request(true).catch((error: unknown) => {
      // A 400 about the schema itself (unbilled) must not stop extraction for
      // everyone: ask once more without it, the way every call went before
      // structured outputs. Other errors keep their handling below.
      if (isStructuredOutputRejection(error)) {
        this.logger.warn("AI provider rejected the output schema; retrying without structured outputs");
        structuredOutputFallback = true;
        return request(false);
      }
      throw error;
    }).catch((error: unknown) => {
      // Never log SDK errors, request headers or provider bodies: these may
      // contain credentials or submitted content. Keep only a numeric status.
      const status = statusOf(error);
      this.logger.error(`AI provider request failed (HTTP ${status ?? "unavailable"})`);
      trace.failed(`AI provider request failed (HTTP ${status ?? "unavailable"})`, { providerStatus: status });
      if (status === 400 || status === 413) {
        throw new BadRequestException("AI nije mogao obraditi sadržaj. Provjerite format i veličinu slike ili teksta.");
      }
      if (status === 401 || status === 403) {
        throw new ServiceUnavailableException("AI parsiranje nije dostupno zbog postavki pristupa. Obratite se administratoru.");
      }
      throw new ServiceUnavailableException("AI parsiranje trenutačno nije dostupno. Pokušajte ponovno kasnije.");
    });

    // A refusal's text need not follow the schema, and even when it parses it
    // is not an extraction; stop before reading it as one.
    if (response.stop_reason === "refusal") {
      this.logger.warn("AI provider refused the extraction request");
      trace.failed("refusal", { usage: response.usage });
      throw new UnprocessableEntityException("AI je odbio obraditi ovaj sadržaj. Unesite događaj ručno ili pokušajte s drugim izvorom.");
    }
    // The reply stopped at max_tokens, so events or fields after the cut are
    // missing even where what arrived still parses.
    const cutOff = response.stop_reason === "max_tokens";
    let salvagedBrokenReply = false;
    const content = response.content[0];
    if (content?.type !== "text") {
      this.logger.error(`Claude API returned no text block (${content?.type ?? "empty"})`);
      trace.failed(`no text block (${content?.type ?? "empty"})`, { usage: response.usage });
      throw new BadGatewayException(UNREADABLE_AI_OUTPUT);
    }

    setPipelinePhase("ai_output_parse");
    let rawParsed: unknown;
    let parseMode: "strict" | "repaired" | "salvaged" = "strict";
    // Claude sometimes appends prose after the closing fence (e.g. explaining
    // why it found nothing) despite the "ISKLJUČIVO JSON" instruction — anchor
    // on the fenced block itself rather than assuming it's the whole response.
    // An unterminated fence means the response hit max_tokens mid-JSON, so
    // fall back to everything after the opening fence and let the salvage
    // path below recover the candidates that did come through intact.
    const closed = content.text.match(/```(?:json)?\s*([\s\S]*?)```/);
    const open = content.text.match(/```(?:json)?\s*([\s\S]*)$/);
    const jsonText = (closed?.[1] ?? open?.[1] ?? content.text).trim();
    try {
      rawParsed = JSON.parse(jsonText);
    } catch {
      // The model writes Croatian quotation marks and sometimes closes „ with
      // a bare ASCII quote it does not escape, which ends the JSON string
      // early (seen in the 2026-12-13 production log; assumed for the
      // 2026-12-15 HTTP 500s, whose logged prefix ends before the fault).
      // Salvage alone either gave up or kept a candidate whose description
      // stopped at the stray quote.
      const repaired = repairUnescapedQuotes(jsonText);
      try {
        rawParsed = JSON.parse(repaired);
        parseMode = "repaired";
      } catch {
        // The repair can misjudge a string; salvage the original as well
        // rather than lose candidates main used to keep.
        const salvaged = this.salvageTruncatedCandidates(repaired) ?? this.salvageTruncatedCandidates(jsonText);
        if (!salvaged) {
          // Lengths only: the reply is derived from the submitted content.
          this.logger.error(`Claude nije vratio validan JSON (${content.text.length} znakova, fenced: ${Boolean(closed ?? open)}, stop: ${response.stop_reason ?? "unknown"})`);
          trace.failed("unreadable model JSON", { rawOutput: content.text, usage: response.usage });
          throw new BadGatewayException(UNREADABLE_AI_OUTPUT);
        }
        rawParsed = salvaged;
        parseMode = "salvaged";
        salvagedBrokenReply = !cutOff;
      }
    }

    type Evidence = { dateText?: string; timeText?: string; endDateText?: string; endTimeText?: string };
    const normalize = (p: Partial<ParsedEventCandidate> & Evidence): ParsedEventCandidate => {
      const warnings = [...(p.warnings ?? [])];
      // A quote is evidence when it is the source's own wording, or names
      // only dates (or times) the source states. A screenshot's pixels cannot
      // be checked here, so its quotes stand.
      const statedBySource = (value: string | undefined, kind: "date" | "time") => isScreenshot || !value || text.includes(value) || quoteStatedBySource(value, text, kind);
      const normalizeStart = (raw: string, evidence: Evidence, allDay: boolean): string => {
        // A yearless quote takes the year the source gives that day.
        const dates = quoteDates(evidence.dateText || "", isScreenshot ? "" : text);
        const times = sourceTimes(evidence.timeText || "");
        // The wall-clock portion is authoritative for Croatian sources. Do not
        // trust model-generated offsets; validate source evidence independently.
        const wall = raw.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
        const allDayTime = /cijeli dan|cjelodnev|all.day/i.test(evidence.timeText || "") ? "00:00" : "";
        // The quote is the source's own wording; the ISO value beside it is
        // the model's arithmetic, and that is what goes wrong — "Subota, 5.
        // prosinca" came back as 2027-01-05, the same month confusion
        // reported for rujan/listopad. So where the quote is unambiguous it
        // decides, and the model only gets to pick among values the quote
        // actually states (a range leaves several: "13.–15. studenoga").
        const quotedDate = dates.length === 1 ? dates[0] : "";
        const quotedTime = allDay ? allDayTime : times.length === 1 || isTimeRange(evidence.timeText || "") ? times[0] : "";
        const date = wall && dates.includes(wall[1]) ? wall[1] : quotedDate;
        const time = allDay ? allDayTime : wall && times.includes(wall[2]) ? wall[2] : quotedTime;
        const overruled = date && time && (!wall || wall[1] !== date || wall[2] !== time);
        if (!date || !time || !statedBySource(evidence.dateText, "date") || !statedBySource(evidence.timeText, "time")) {
          // Name the rejected value too: without it neither an editor nor a
          // later investigation can tell a misread date from a missing one.
          const proposed = raw ? ` Parser je predložio ${raw}, što izvor ne potvrđuje.` : "";
          warnings.push(`Datum ili vrijeme nije potvrđeno izvorom (${evidence.dateText || "datum nedostaje"}; ${evidence.timeText || "vrijeme nedostaje"}); potreban je pregled.${proposed}`);
          return "";
        }
        if (overruled) {
          warnings.push(raw
            ? `Termin je uzet iz zapisa u izvoru (${evidence.dateText}${evidence.timeText ? `; ${evidence.timeText}` : ""}); parser je predložio ${raw}. Provjerite.`
            : `Termin je izveden iz zapisa u izvoru (${evidence.dateText}${evidence.timeText ? `; ${evidence.timeText}` : ""}) jer ga parser nije vratio; provjerite.`);
        }
        if (dates.length > 1 || (!allDay && times.length > 1)) {
          // A stated range lists every day; past a few, name its ends.
          const listed = dates.length > 4 ? `${dates[0]} – ${dates[dates.length - 1]} (${dates.length} dana)` : dates.join(", ");
          warnings.push(`Izvor navodi više termina (${listed}${times.length > 1 ? `; ${times.join(", ")}` : ""}); provjerite odabrani.`);
        }
        const normalized = parseZagrebWallTime(date, time);
        if (!normalized) warnings.push("Nevažeće ili dvosmisleno vrijeme pri promjeni sata; potreban je pregled.");
        if (!/20\d{2}/.test(evidence.dateText || "")) warnings.push(`Godina nije navedena; provjerite pretpostavljenu godinu ${date.slice(0, 4)}.`);
        // Advisory, per occurrence: the year the parser settled on against the
        // years the source itself writes next to this day. Never changes the date.
        // Text typed or pasted next to a poster is evidence too; the pixels are not.
        warnings.push(...datePlausibilityWarnings({ date, dateText: evidence.dateText || "", sourceText: text, now: new Date() }));
        return normalized;
      };
      const normalizeEnd = (raw: string | null | undefined, evidence: Evidence, start: string): string => {
        const span = sourceTimes(evidence.timeText || "");
        // "17:30 – 19:00" states both ends in one string, so the closing
        // time is the source's own even when the model quotes no end of its
        // own — and even when it returns an end it cannot back up.
        const fromSpan = (): string => {
          const startTime = start.slice(11, 16);
          if (!start || span.length !== 2 || span[0] !== startTime || span[1] <= startTime) return "";
          const closing = parseZagrebWallTime(start.slice(0, 10), span[1]);
          if (!closing) return "";
          warnings.push(`Završetak je izveden iz raspona u izvoru (${evidence.timeText}); provjerite.`);
          return closing;
        };
        if (!raw) return fromSpan();
        const dates = quoteDates(evidence.endDateText || "", isScreenshot ? "" : text);
        const times = sourceTimes(evidence.endTimeText || "");
        const wall = raw.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
        // Same rule as the start: the model picks, the source has to state it.
        let date = wall && dates.includes(wall[1]) ? wall[1] : start.slice(0, 10);
        const time = wall && times.includes(wall[2]) ? wall[2] : "";
        if (!evidence.endDateText && time && time < start.slice(11, 16)) {
          const next = new Date(`${date}T12:00:00Z`);
          if (Number.isFinite(next.getTime())) {
            next.setUTCDate(next.getUTCDate() + 1);
            date = next.toISOString().slice(0, 10);
          }
        }
        const normalized = date && time ? parseZagrebWallTime(date, time) : "";
        if (!start || !normalized || Date.parse(normalized) <= Date.parse(start)
            || !statedBySource(evidence.endDateText, "date") || !statedBySource(evidence.endTimeText, "time")) {
          const span2 = fromSpan();
          if (span2) return span2;
          warnings.push("Završno vrijeme nije potvrđeno ili je dvosmisleno; provjerite izvor.");
          return "";
        }
        return normalized;
      };
      const occurrences = Array.isArray(p.occurrences)
        ? p.occurrences
            .map((item) => {
              const evidence = item as ParsedEventOccurrence & Evidence;
              const startsAt = normalizeStart(item?.startsAt || "", evidence, item?.isAllDay === true);
              return { startsAt, endsAt: normalizeEnd(item?.endsAt, evidence, startsAt) || undefined, isAllDay: item?.isAllDay === true };
            })
            .filter((item) => item.startsAt && !Number.isNaN(new Date(item.startsAt).getTime()))
            .sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime())
        : [];
      const invalidSchedule = Array.isArray(p.occurrences) && occurrences.length !== p.occurrences.length;
      if (invalidSchedule) warnings.push("Neki termini nisu potvrđeni; provjerite cijeli raspored prije uvoza.");
      // One unconfirmed term among several used to blank the whole event —
      // a four-date sign-up poster lost all four because the last one did
      // not check out. Keep the confirmed terms and let the warning above
      // send the source to review.
      const firstStart = occurrences[0]?.startsAt;
      const start = firstStart || normalizeStart(p.startsAt || "", p, p.isAllDay === true);
      const lastEnd = occurrences.reduce<string | undefined>((latest, item) => {
        const endpoint = item.endsAt || item.startsAt;
        return !latest || new Date(endpoint) > new Date(latest) ? endpoint : latest;
      }, undefined);
      const place = venueOrAddress(p.venueName ?? "", p.address ?? "", p.city ?? "");
      const ticketUrl = printedLink(p.ticketUrl ?? "");
      if (p.ticketUrl?.trim() && !ticketUrl) warnings.push(`Podatak o ulaznicama nije poveznica: ${p.ticketUrl.trim().slice(0, 200)}`);
      // "Paid" needs a reason in the source; without one the price is unknown.
      const paidStated = Boolean(p.priceText?.trim() || ticketUrl)
        || PAID_ENTRY.test([p.title, p.description, isScreenshot ? "" : text].join(" "));
      return {
        title: p.title ?? "",
        description: this.normalizeDescription(p.description ?? ""),
        startsAt: start,
        endsAt: lastEnd ?? normalizeEnd(p.endsAt, p, start),
        isAllDay: occurrences.length ? occurrences.every((item) => item.isAllDay) : p.isAllDay ?? false,
        occurrences: occurrences.length ? occurrences : undefined,
        ...place,
        city: p.city ?? "",
        county: p.county ?? "",
        region: p.region ?? "",
        category: p.category ?? "ostalo",
        isFree: p.isFree === false && !paidStated ? null : p.isFree ?? null,
        priceText: p.priceText ?? "",
        ticketUrl,
        sourceUrl,
        organizerName: p.organizerName ?? "",
        imageUrl: p.imageUrl || htmlImageUrl,
        imageCredit: p.imageCredit,
        imageSourceUrl: p.imageSourceUrl,
        confidence: warnings.length ? Math.min(p.confidence ?? 0.7, 0.6) : p.confidence ?? 0.7,
        // A model that declared startsAt missing can be overruled by the
        // evidence: once a term is resolved, the field is not missing.
        missingFields: [...new Set([...(p.missingFields ?? []).filter((field) => field !== "startsAt" || !start), ...(!start ? ["startsAt"] : [])])],
        warnings,
      };
    };

    const asBatch = rawParsed && typeof rawParsed === "object" && "candidates" in (rawParsed as object)
      && Array.isArray((rawParsed as { candidates: unknown }).candidates);
    const raw = asBatch
      ? (rawParsed as { candidates: Partial<ParsedEventCandidate>[] }).candidates
      : [rawParsed as Partial<ParsedEventCandidate>];
    if (!raw.length && cutOff) {
      this.logger.error("Claude reply stopped at max_tokens before the first event");
      trace.failed("max_tokens before the first event", { rawOutput: content.text, usage: response.usage });
      throw new BadGatewayException(UNREADABLE_AI_OUTPUT);
    }
    // Said on every candidate, because the editor reviews them one by one and
    // a missing event is invisible from any single one of them.
    const replyWarning = cutOff
      ? CUT_OFF_REPLY
      : salvagedBrokenReply
        ? "Dio AI odgovora nije bio čitljiv; provjerite jesu li preuzeti svi događaji iz izvora."
        : "";
    const withReplyWarning = (c: Partial<ParsedEventCandidate>) => {
      const added = [replyWarning, unclosedQuoteWarning(c)].filter(Boolean);
      return added.length ? { ...c, warnings: [...(Array.isArray(c?.warnings) ? c.warnings : []), ...added] } : c;
    };

    // Whatever fails after this point is not the AI call's fault.
    setPipelinePhase("after_ai_extraction");
    // `_ai` ties each candidate to its trace, so an editor's later decision
    // can be scored against what the model actually returned.
    const contentTraceId = await trace.capturedContentTraceId();
    const ai = trace.traceId ? { traceId: trace.traceId, observationId: trace.observationId, model, contentCaptured: contentTraceId !== undefined, ...(contentTraceId ? { contentTraceId } : {}) } : undefined;
    // Each candidate keeps its place in the reply: feedback is keyed by it,
    // and past candidates are dropped from the stored list later.
    const candidates = raw.map((c, index) => ({ ...normalize(withReplyWarning(c)), _status: "pending" as const, ...(ai ? { _ai: { ...ai, candidateIndex: index } } : {}) }));
    trace.succeeded({ rawOutput: content.text, stopReason: response.stop_reason, structuredOutputFallback, usage: response.usage, parseMode, candidates: candidates as unknown as Record<string, unknown>[], modelCandidates: raw as unknown as Record<string, unknown>[] });
    // The schema always wraps the reply in a list; a list of one is a single
    // event, as in every other parse path.
    return { sourceUrl, sourceType: candidates.length > 1 ? "batch" : "single", candidates };
  }

  /**
   * Read a listing page, including the parts that do not fit in one model call.
   *
   * The page text is cut into windows on its own paragraph boundaries and only
   * the windows that still state upcoming dates are parsed — at most
   * `MAX_WINDOWS` of them. A page that fits in one window takes exactly one
   * call and behaves as it always did, so nothing short gets more expensive.
   *
   * Candidates from several windows are merged on the same identity rule the
   * deduplication uses later, so an event that appears in two windows (a
   * boundary, or a long-running exhibition repeated under every day of a month
   * calendar) arrives once.
   */
  async parseListingWithLlm(input: {
    rawHtml: string;
    sourceUrl: string;
    maxWindows?: number;
    now?: Date;
    telemetry?: AiTelemetry;
  }): Promise<{ result: ParsedSourceResult; stats: ListingParseStats }> {
    const text = this.textForFingerprint(input.rawHtml);
    const selection = selectListingWindows({
      text,
      maxWindows: input.maxWindows ?? MAX_WINDOWS,
      now: input.now,
    });

    const groups: ParsedEventCandidate[][] = [];
    for (const window of selection.windows) {
      groups.push((await this.parseBatchWithLlm({
        preparedText: window.text,
        rawHtml: input.rawHtml,
        sourceUrl: input.sourceUrl,
        telemetry: input.telemetry,
      })).candidates);
    }

    const { candidates, merged } = this.mergeWindowCandidates(groups, input.sourceUrl);
    return {
      result: {
        sourceUrl: input.sourceUrl,
        sourceType: candidates.length > 1 ? "batch" : "single",
        candidates,
      },
      stats: {
        windowsTotal: selection.total,
        windowsParsed: selection.windows.length,
        beyond: selection.beyond,
        charsRead: selection.windows.reduce((sum, w) => sum + w.text.length, 0),
        charsRecovered: selection.recovered,
        reason: selection.reason,
        mergedDuplicates: merged,
      },
    };
  }

  /**
   * One candidate per event across all windows.
   *
   * Keyed on `discoveryIdentityKey` — the same rule that decides what reaches
   * the review queue — so this step can never disagree with the deduplication
   * downstream of it. A candidate the identity rule declines to key (no date,
   * or no title) falls back to title plus venue, which within a single page
   * read is the repeated-listing case and not two different events.
   *
   * Where two windows describe one event, the fuller reading wins outright
   * rather than being spliced field by field: a merged candidate could pair one
   * window's date with another's time and state a term neither window does.
   */
  /**
   * A document's text read in windows (a PDF programme longer than one call):
   * each window is one model call, and the results are merged the way a long
   * listing's are, so an event cut across two windows is kept once. The caller
   * bounds the number of windows and refuses what does not fit; nothing here
   * shortens the text.
   */
  async parseTextWindowsWithLlm(input: { windows: string[]; supplementText?: string; contextHint?: string; telemetry?: AiTelemetry }): Promise<ParsedSourceResult> {
    if (input.windows.length === 1) {
      return this.parseBatchWithLlm({ preparedText: input.windows[0], supplementText: input.supplementText, contextHint: input.contextHint, telemetry: input.telemetry });
    }
    const groups: ParsedEventCandidate[][] = [];
    for (const window of input.windows) {
      groups.push((await this.parseBatchWithLlm({ preparedText: window, supplementText: input.supplementText, contextHint: input.contextHint, telemetry: input.telemetry })).candidates);
    }
    const { candidates } = this.mergeWindowCandidates(groups, "");
    return { sourceUrl: "", sourceType: candidates.length > 1 ? "batch" : "single", candidates };
  }

  private mergeWindowCandidates(
    groups: ParsedEventCandidate[][],
    sourceUrl: string,
  ): { candidates: ParsedEventCandidate[]; merged: number } {
    const filled = (candidate: ParsedEventCandidate) =>
      [candidate.startsAt, candidate.venueName, candidate.address, candidate.city,
        candidate.priceText, candidate.ticketUrl, candidate.imageUrl, candidate.description]
        .filter((value) => typeof value === "string" && value.trim().length > 0).length;

    const order: string[] = [];
    const byKey = new Map<string, ParsedEventCandidate>();
    let merged = 0;

    for (const group of groups) {
      for (const candidate of group) {
        const key = discoveryIdentityKey(candidate, sourceUrl)
          ?? `fallback|${discoveryTitleKey(candidate.title)}|${discoveryTitleKey(candidate.venueName)}`;
        // Nothing to key on at all: keep it, because an unidentifiable
        // candidate is still an event an editor may want, and collapsing them
        // together would merge every untitled row on the page into one.
        if (key === "fallback||") {
          order.push(`unkeyed|${order.length}`);
          byKey.set(order[order.length - 1], candidate);
          continue;
        }
        const existing = byKey.get(key);
        if (!existing) {
          order.push(key);
          byKey.set(key, candidate);
          continue;
        }
        merged++;
        if (filled(candidate) > filled(existing)) byKey.set(key, candidate);
      }
    }

    return { candidates: order.map((key) => byKey.get(key)!), merged };
  }

  /** A listing with many events can run the model out of output tokens
   *  mid-array, and throwing away a whole page of good candidates because the
   *  last one was cut in half loses far more than it protects. Walk the
   *  candidates array and keep every object that closed cleanly. */
  private salvageTruncatedCandidates(text: string): { candidates: unknown[] } | null {
    const marker = text.indexOf('"candidates"');
    if (marker === -1) {
      const single = this.salvageTruncatedObject(text);
      return single ? { candidates: [single] } : null;
    }
    const arrStart = text.indexOf("[", marker);
    if (arrStart === -1) return null;

    const candidates: unknown[] = [];
    let depth = 0;
    let objStart = -1;
    let inString = false;
    let escaped = false;
    for (let i = arrStart + 1; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === "{") { if (depth === 0) objStart = i; depth++; }
      else if (ch === "}") {
        depth--;
        if (depth === 0 && objStart !== -1) {
          try { candidates.push(JSON.parse(text.slice(objStart, i + 1))); } catch { /* skip */ }
          objStart = -1;
        }
      } else if (ch === "]" && depth === 0) break;
    }
    return candidates.length > 0 ? { candidates } : null;
  }

  /** Single-event pages come back as a bare object rather than a candidates
   *  array, so the array walk above has nothing to anchor on. Rewind to the
   *  last top-level key/value pair that completed and close the object there
   *  — a candidate missing its trailing fields still beats no candidate. */
  private salvageTruncatedObject(text: string): unknown | null {
    const objStart = text.indexOf("{");
    if (objStart === -1) return null;

    let depth = 0;
    let inString = false;
    let escaped = false;
    let lastComplete = -1;
    for (let i = objStart; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") depth--;
      else if (ch === "," && depth === 1) lastComplete = i;
    }
    if (lastComplete === -1) return null;
    try {
      return JSON.parse(text.slice(objStart, lastComplete) + "}");
    } catch {
      return null;
    }
  }

  private isFacebookUrl(url: string): boolean {
    try {
      const hostname = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
      return hostname === "fb.me" || hostname === "facebook.com" || hostname.endsWith(".facebook.com");
    }
    catch { return false; }
  }

  // ── HTML normalisation ────────────────────────────────────────────────────────

  /** Site-wide menus repeat on every page and hold no event data, so they are
   *  pure cost on each model call. Unlike stripChrome this leaves <header>
   *  alone: article markup often puts the event's own title inside one, and
   *  losing the title costs far more than the tokens it saves. */
  /**
   * Exactly the text `parseBatchWithLlm` would send for this page.
   *
   * The monitored-source checker fingerprints this rather than the raw bytes,
   * so the gate and the parse agree by construction: if this string has not
   * moved, the model would be asked the same question and would answer it the
   * same way, and there is nothing to re-queue.
   */
  textForFingerprint(html: string): string {
    return this.normalizeTextPreservingParagraphs(this.htmlToText(this.stripNavAndFooter(html)));
  }

  private stripNavAndFooter(html: string): string {
    return withoutElements(html, "nav", "footer");
  }

  private stripChrome(html: string): string {
    return withoutElements(html, "header", "nav", "footer");
  }

  private htmlToText(html: string): string {
    // A "<" after the last ">" opens nothing, and looking for its end from each of them does not finish.
    const tagsOff = (text: string) => { const end = text.lastIndexOf(">") + 1; return text.slice(0, end).replace(/<[^>]+>/g, " ") + text.slice(end); };
    return tagsOff(withoutElements(html, "script", "style", "svg")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>/gi, "\n\n")
      .replace(/<\/div>/gi, "\n")
      .replace(/<\/li>/gi, "\n")
      .replace(/<\/h[1-6]>/gi, "\n"))
      // Named entities. The ampersand comes first on purpose: feeds encode a title
      // twice ("&amp;#8211;"), and what comes out is text, never markup again.
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&nbsp;/g, " ")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&apos;/g, "'")
      // Numeric entities (covers &#8211; → –, &#8212; → —, etc.)
      .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(parseInt(n, 10)))
      .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCharCode(parseInt(n, 16)))
      .replace(/[^\S\n]{2,}/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  private normalizeTextPreservingParagraphs(text: string): string {
    return text
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.trim())
      .join("\n")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  private normalizeDescription(description: string): string {
    return this.normalizeTextPreservingParagraphs(description)
      .replace(/\n{3,}/g, "\n\n")
      .slice(0, 2500);
  }

  private extractHtmlImage(html: string, sourceUrl?: string): string {
    const match = html.match(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']/i)
      || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image)["']/i);
    const image = match?.[1]?.trim();
    if (!image) return "";
    try {
      return sourceUrl ? new URL(image, sourceUrl).toString() : image;
    } catch {
      return image;
    }
  }

  private withFallbackImage(candidate: ParsedEventCandidate & { _status?: "pending" | "created" | "ignored"; _eventId?: number }, imageUrl: string, sourceUrl: string) {
    if (!imageUrl || candidate.imageUrl) return candidate;
    return { ...candidate, imageUrl, imageSourceUrl: sourceUrl };
  }

  // ── Visit Slavonija inline-list parser ────────────────────────────────────────
  //
  // Format:
  //   LIPANJ 2026.
  //   6./2026., Event – City
  //   Do 5.7., Event – City
  //   SRPANJ 2026.
  //   3.-4.7., Reunited Festival – Beli Manastir
  //   3.7.-28.8., Plaža Copacabana – Erdut
  //   4.7., Event – City

  private isVisitSlavoniaStyle(text: string): boolean {
    const hasMonthHeading =
      /^(siječanj|veljača|ožujak|travanj|svibanj|lipanj|srpanj|kolovoz|rujan|listopad|studeni|prosinac)\s+20\d{2}/im.test(text);
    const hasInlineDate =
      /^\d{1,2}\.\d{1,2}\.,/m.test(text) ||
      /^\d{1,2}\.-\d{1,2}\.\d{1,2}\.,/m.test(text) ||
      /^\d{1,2}\.\d{1,2}\.-\d{1,2}\.\d{1,2}\.,/m.test(text) ||
      /^[Dd]o\s+\d{1,2}\.\d{1,2}\.,/m.test(text) ||
      /^\d{1,2}\.\/\d{4}\./m.test(text);
    return hasMonthHeading && hasInlineDate;
  }

  /**
   * Every line is dated by `matchVisitSlavoniaLine`, the one rule that also
   * decides what a candidate is, so `skipped` counts exactly the lines that
   * would have been parsed. Only the dating is done for every line; the candidate
   * itself (title, city, category) is built for at most `limit` lines whose
   * date is today or later and at most `limit` whose date has passed, in
   * source order — separate allowances, as in `splitIntoEventBlocks`, so a
   * listing that starts with past months cannot fill the ceiling with events
   * that `dropPastCandidates` removes afterwards. A line with no full date
   * (month only) counts as upcoming, since that filter keeps it.
   */
  private parseVisitSlavoniaLines(text: string, sourceUrl: string, limit: number): { result: ParsedSourceResult; skipped: SkippedEvents } {
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    const candidates: Candidate[] = [];
    const today = zagrebDateKey();
    const kept: SkippedEvents = { upcoming: 0, past: 0 };
    const skipped: SkippedEvents = { upcoming: 0, past: 0 };
    let currentYear = Number(today.slice(0, 4));
    let currentMonth = 0;

    for (const line of lines) {
      const heading = this.parseMonthHeading(line);
      if (heading) {
        currentMonth = heading.month;
        currentYear = heading.year;
        continue;
      }
      const match = this.matchVisitSlavoniaLine(line, currentYear, currentMonth);
      if (!match) continue;
      const lastDay = match.endDay || match.startDay;
      const allowance = lastDay && lastDay < today ? "past" : "upcoming";
      if (kept[allowance] >= limit) {
        skipped[allowance] += 1;
        continue;
      }
      kept[allowance] += 1;
      candidates.push(this.buildVisitSlavoniaCandidate(match, sourceUrl));
    }

    return { result: { sourceUrl, sourceType: candidates.length > 1 ? "batch" : "single", candidates }, skipped };
  }

  private parseMonthHeading(line: string): { month: number; year: number } | null {
    const m = line.match(
      /^(siječanj|veljača|ožujak|travanj|svibanj|lipanj|srpanj|kolovoz|rujan|listopad|studeni|prosinac)\.?\s+(20\d{2})/i,
    );
    if (!m) return null;
    const month = this.MONTH_NUMBERS[m[1].toLowerCase()] ?? 0;
    return month > 0 ? { month, year: parseInt(m[2], 10) } : null;
  }

  /** Recognises one event line of the month-heading format and dates it; null when the line is not an event. */
  private matchVisitSlavoniaLine(line: string, year: number, month: number): VisitSlavoniaLine | null {
    let rest = "";
    let startDay = "";
    let endDay = "";
    let isMonthOnly = false;
    const warnings: string[] = [];
    let m: RegExpMatchArray | null;

    // 1. Month/year only: "6./2026., Title"
    m = line.match(/^(\d{1,2})\.\/(\d{4})\.?,\s+(.+)$/);
    if (m) {
      isMonthOnly = true;
      warnings.push("Only month/year provided; exact date missing.");
      rest = m[3];
    }

    // 2. Cross-month range: "3.7.-28.8., Title"
    if (!rest) {
      m = line.match(/^(\d{1,2})\.(\d{1,2})\.-(\d{1,2})\.(\d{1,2})\.?,\s+(.+)$/);
      if (m) {
        startDay = this.dayKey(year, parseInt(m[2], 10), parseInt(m[1], 10));
        endDay = this.dayKey(year, parseInt(m[4], 10), parseInt(m[3], 10));
        rest = m[5];
      }
    }

    // 3. "Do D.M., Title" (only end date known)
    if (!rest) {
      m = line.match(/^[Dd]o\s+(\d{1,2})\.(\d{1,2})\.?,\s+(.+)$/);
      if (m) {
        endDay = this.dayKey(year, parseInt(m[2], 10), parseInt(m[1], 10));
        warnings.push("Only end date ('Do') provided; exact start date unknown.");
        rest = m[3];
      }
    }

    // 4. Same-month range: "3.-4.7., Title"
    if (!rest) {
      m = line.match(/^(\d{1,2})\.-(\d{1,2})\.(\d{1,2})\.?,\s+(.+)$/);
      if (m) {
        const mo = parseInt(m[3], 10);
        startDay = this.dayKey(year, mo, parseInt(m[1], 10));
        endDay = this.dayKey(year, mo, parseInt(m[2], 10));
        rest = m[4];
      }
    }

    // 5. Single date: "4.7., Title"
    if (!rest) {
      m = line.match(/^(\d{1,2})\.(\d{1,2})\.?,\s+(.+)$/);
      if (m) {
        startDay = this.dayKey(year, parseInt(m[2], 10), parseInt(m[1], 10));
        rest = m[3];
      }
    }

    if (!rest) return null;
    return { rest, startDay, endDay, isMonthOnly, warnings };
  }

  private buildVisitSlavoniaCandidate(match: VisitSlavoniaLine, sourceUrl: string): Candidate {
    const { rest, isMonthOnly } = match;
    const startsAt = match.startDay ? parseZagrebWallTime(match.startDay, "00:00") : "";
    const endsAt = match.endDay ? parseZagrebWallTime(match.endDay, "00:00") : "";
    const warnings = [...match.warnings];
    const { title, city, description } = this.parseTitleAndLocation(rest);

    const categoryGuess = this.guessCategory(`${title} ${description}`);
    const category = categoryGuess || "ostalo";
    if (!categoryGuess) warnings.push("Kategorija nepoznata; pretpostavljeno ostalo.");

    const isFree = /besplatno|free|ulaz slobodan/i.test(rest)
      ? true
      : /\d+(?:[.,]\d+)?\s*(?:€|eur\b|hrk\b|kn\b)|naplata|plaća se/i.test(rest)
      ? false
      : null;

    const missingFields: string[] = [];
    if (!title) missingFields.push("title");
    if (!startsAt) missingFields.push("startsAt");
    warnings.push("Izvor navodi samo datume; provjerite vrijeme ili potvrdite cjelodnevno događanje.");
    if (!city) missingFields.push("city");

    if (!city) warnings.push("Grad nije prepoznat – needs manual city");
    if (city && !this.KNOWN_CITIES.some((c) => c.toLowerCase() === city.toLowerCase())) {
      warnings.push(`Grad '${city}' nije u bazi – may need to be added to taxonomy`);
    }

    return {
      title,
      description,
      startsAt,
      endsAt,
      isAllDay: true,
      venueName: "",
      address: "",
      city,
      county: "",
      region: "",
      category,
      isFree,
      priceText: "",
      ticketUrl: "",
      sourceUrl,
      organizerName: "",
      imageUrl: "",
      confidence: this.calcConfidence(missingFields, warnings, isMonthOnly),
      missingFields,
      warnings,
      _status: "pending",
    };
  }

  private parseTitleAndLocation(text: string): { title: string; city: string; description: string } {
    // Split on en/em dash: – (U+2013) or — (U+2014)
    const dashIdx = text.search(/\s+[–—]\s+/);
    if (dashIdx >= 0) {
      const title = text.slice(0, dashIdx).trim();
      const afterDash = text.slice(dashIdx).replace(/^\s*[–—]\s*/, "").trim();
      const knownCity = this.findKnownCityNearEnd(afterDash);
      if (knownCity) return { title, city: knownCity, description: afterDash };
      return { title, city: "", description: afterDash };
    }
    return { title: text.trim(), city: this.findKnownCityNearEnd(text), description: "" };
  }

  /**
   * "2026-07-04" when the day exists in the calendar, else "". Every line is
   * dated, so this stays off the time-zone formatter; midnight in Zagreb is
   * never inside a DST change, so a calendar day always resolves to exactly
   * one instant in `buildVisitSlavoniaCandidate`, and its Zagreb date key is
   * this string, which is what `dropPastCandidates` compares.
   */
  private dayKey(year: number, month: number, day: number): string {
    const key = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const time = Date.parse(`${key}T00:00:00Z`);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === key ? key : "";
  }

  private calcConfidence(missingFields: string[], warnings: string[], monthOnly = false): number {
    let score = 0.9;
    score -= missingFields.length * 0.15;
    // Month-only date is a softer penalty than fully missing
    if (monthOnly) score -= 0.1;
    // Deduct for each significant warning (skip cosmetic ones)
    const significantWarnings = warnings.filter(
      (w) => !w.includes("nije u bazi") && !w.includes("Kategorija"),
    );
    score -= significantWarnings.length * 0.05;
    // Never reach 1.0 — always some review risk for parsed candidates
    return Math.max(0.1, Math.min(0.88, score));
  }

  // ── Block-based parser (fallback for other formats) ───────────────────────────

  /**
   * Cuts the text at each full date into blocks of more than 20 characters.
   * Keeps at most `limit` blocks that are still to come and at most `limit`
   * that are over, in source order, and only counts the rest (`skipped`,
   * upcoming and past apart). Separate allowances so a programme that lists
   * past events first cannot fill the ceiling with events that the organizer
   * and parse-URL paths then drop. A block's date is the full date it starts
   * at; for "12.6.2027. – 15.6.2027." that is usually the end date, because
   * the short piece before it is not kept as a block of its own. A block
   * dated after today is upcoming, and one dated before today is past. A
   * block dated today counts as past exactly when `dropPastCandidates` would
   * drop the card `parseBlock` makes of it: the same date and time are read
   * (`blockTiming`) and the same rule (`isOver`) judges them, so an event
   * earlier today cannot fill the upcoming allowance and leave later events
   * unread. Reading a block's dates and times costs about ten times a date
   * comparison, so at most `4 × limit` of today's blocks are read that
   * closely; later ones count as upcoming, as every block dated today did
   * before. Those reads are spent only on blocks dated today, so the
   * fallback can fill the upcoming allowance with an event that is over only
   * after hundreds of today's events, most of them already over.
   *
   * A block dated before today with no time to judge survives that filter
   * but still counts as past. It can use up only the past allowance, never
   * hide an upcoming event.
   *
   * One pass over the matches, with no array of positions: the text decides
   * how many dates there are, so it must not also decide how much is held or
   * looped over afterwards.
   */
  private splitIntoEventBlocks(text: string, limit: number): { blocks: string[]; skipped: SkippedEvents } {
    const datePattern = /\b(\d{1,2})\.(\d{1,2})\.(20\d{2})\.?\b/g;
    const blocks: string[] = [];
    const kept: SkippedEvents = { upcoming: 0, past: 0 };
    const skipped: SkippedEvents = { upcoming: 0, past: 0 };
    const now = Date.now();
    const today = zagrebDateKey(new Date(now));
    // Wall time to instant, by "date time": the formatter is the costly step,
    // and a block dated today has at most one entry per minute of the day.
    const instants = new Map<string, string>();
    let closeReadsLeft = 4 * limit;
    let firstDateAt = -1;
    let blockStart = -1;
    let blockDate = "";
    const isPast = (block: string) => {
      if (blockDate !== today) return blockDate < today;
      if (closeReadsLeft <= 0) return false;
      closeReadsLeft -= 1;
      const { startsAt, isAllDay } = this.blockTiming(block, instants);
      return isOver({ startsAt, endsAt: "", isAllDay, occurrences: undefined }, now);
    };
    const closeBlock = (end: number) => {
      const block = text.slice(blockStart, end).trim();
      if (block.length <= 20) return;
      const allowance = isPast(block) ? "past" : "upcoming";
      if (kept[allowance] >= limit) {
        skipped[allowance] += 1;
        return;
      }
      kept[allowance] += 1;
      blocks.push(block);
    };
    let match: RegExpExecArray | null;
    while ((match = datePattern.exec(text)) !== null) {
      if (blockStart < 0) firstDateAt = match.index;
      else closeBlock(match.index);
      blockStart = match.index;
      const [, day, month, year] = match;
      blockDate = `${year}-${month!.padStart(2, "0")}-${day!.padStart(2, "0")}`;
    }
    // Fewer than two dates, or all within 30 characters: one event.
    if (blockStart - firstDateAt < 30) return { blocks: [text], skipped: { upcoming: 0, past: 0 } };
    closeBlock(text.length);
    return blocks.length >= 2 ? { blocks, skipped } : { blocks: [text], skipped: { upcoming: 0, past: 0 } };
  }

  /** The date, time and all-day flag of a block, as its candidate carries them. */
  private blockTiming(block: string, instants?: Map<string, string>): { date: string; time: string; isAllDay: boolean; startsAt: string } {
    const date = this.matchDate(block);
    const time = this.matchTime(block);
    const isAllDay = /cijeli dan|cjelodnev|all.day/i.test(block);
    let startsAt = "";
    if (date && (time || isAllDay)) {
      const key = `${date} ${time || "00:00"}`;
      startsAt = instants?.get(key) ?? this.buildDateTime(date, time || "00:00");
      instants?.set(key, startsAt);
    }
    return { date, time, isAllDay, startsAt };
  }

  private parseBlock(block: string, sourceUrl: string, organizerName?: string): Candidate {
    const { date, time, isAllDay: explicitAllDay, startsAt } = this.blockTiming(block);

    const rawLines = block.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim());
    const lines = rawLines.filter(Boolean);
    let title = "";
    let titleIdx = -1;
    let titleRawIdx = -1;

    const labeledTitle = this.matchLine(block, /(?:naslov|title)\s*:\s*(.+)/i);
    if (labeledTitle) {
      title = labeledTitle;
      titleIdx = lines.findIndex((l) => /(?:naslov|title)\s*:/i.test(l));
      titleRawIdx = rawLines.findIndex((l) => /(?:naslov|title)\s*:/i.test(l));
    } else {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!this.isDateLine(line) && !this.isLabelLine(line) && line.length >= 4 && line.length <= 150) {
          title = line;
          titleIdx = i;
          titleRawIdx = rawLines.findIndex((l) => l === line);
          break;
        }
      }
    }

    const city =
      this.matchLine(block, /(?:grad|city|mjesto)\s*:\s*(.+)/i) ||
      this.findKnownCity(block);

    const categoryGuess = this.matchLine(block, /(?:kategorija|category)\s*:\s*(.+)/i) || this.guessCategory(block);
    const category = categoryGuess || "ostalo";

    const venueName = this.matchLine(block, /(?:lokacija|venue|dvorana|prostor)\s*:\s*(.+)/i) || "";

    const isFree = /besplatno|free|ulaz slobodan|ulaz je slobodan/i.test(block)
      ? true
      : /\d+(?:[.,]\d+)?\s*(?:€|eur\b|hrk\b|kn\b)|naplata|plaća se/i.test(block)
      ? false
      : null;

    const ticketUrlMatch = block.match(/https?:\/\/(?:entrio|eventim|croticket|tickets)\S*/i);
    const ticketUrl = ticketUrlMatch?.[0] ?? "";

    const description =
      titleIdx >= 0
        ? this.normalizeDescription(rawLines.slice(titleRawIdx + 1).join("\n"))
        : this.normalizeDescription(block);

    const missingFields = [
      !title && "title",
      !startsAt && "startsAt",
      !city && "city",
    ].filter(Boolean) as string[];

    const warnings: string[] = [];
    if (!date) warnings.push("Datum nije pronađen – needs manual date");
    if (!city) warnings.push("Grad nije prepoznat – needs manual city");
    if (!time && !explicitAllDay) warnings.push(`Vrijeme nedostaje ili je dvosmisleno${date ? ` (datum: ${date})` : ""}; provjerite izvor i unesite vrijeme.`);
    if (date && time && !startsAt) warnings.push("Nevažeće ili dvosmisleno lokalno vrijeme pri promjeni sata; potreban je pregled.");
    if (date && !/20\d{2}/.test(block)) warnings.push(`Godina nije navedena; pretpostavljena je tekuća godina ${zagrebDateKey().slice(0, 4)}. Provjerite datum.`);
    if (city && !this.KNOWN_CITIES.some((c) => c.toLowerCase() === city.toLowerCase())) {
      warnings.push(`Grad '${city}' nije u bazi – may need to be added to taxonomy`);
    }

    return {
      title,
      description,
      startsAt,
      endsAt: "",
      isAllDay: explicitAllDay,
      venueName,
      address: this.matchLine(block, /(?:adresa|address)\s*:\s*(.+)/i) || "",
      city: city || "",
      county: "",
      region: "",
      category,
      isFree,
      priceText: this.matchLine(block, /(?:cijena|price|ulaznica)\s*:\s*(.+)/i) || "",
      ticketUrl,
      sourceUrl,
      organizerName: organizerName || this.matchLine(block, /(?:organizator|organizer)\s*:\s*(.+)/i) || "",
      imageUrl: this.matchLine(block, /(?:slika|image|imageUrl)\s*:\s*(https?:\/\/\S+)/i) || "",
      // Cap at 0.88 — parsed candidates always need review
      confidence: Math.max(0.1, Math.min(0.88, 1.0 - missingFields.length * 0.15 - warnings.length * 0.04)),
      missingFields,
      warnings,
      _status: "pending",
    };
  }

  // ── Shared helpers ────────────────────────────────────────────────────────────

  private matchTime(text: string): string {
    const times = sourceTimes(text);
    return times.length === 1 ? times[0] : "";
  }

  private buildDateTime(date: string, time: string): string {
    return parseZagrebWallTime(date, time);
  }

  private isDateLine(line: string): boolean {
    return (
      /^\d{1,2}\.\d{1,2}\.(20\d{2})/.test(line.trim()) ||
      /^(siječanj|veljača|ožujak|travanj|svibanj|lipanj|srpanj|kolovoz|rujan|listopad|studeni|prosinac)/i.test(line.trim())
    );
  }

  private isLabelLine(line: string): boolean {
    return /^(?:datum|date|vrijeme|time|grad|city|mjesto|kategorija|category|lokacija|venue|adresa|address|cijena|price|organizator|organizer|besplatno|free)\s*:/i.test(
      line.trim(),
    );
  }

  private matchLine(text: string, regex: RegExp): string {
    return text.match(regex)?.[1]?.trim() ?? "";
  }

  private matchDate(text: string): string {
    const dates = sourceDates(text);
    return dates.length === 1 ? dates[0] : "";
  }

  private findKnownCity(text: string): string {
    return this.KNOWN_CITIES.find((city) => this.containsCity(text, city)) ?? "";
  }

  private findKnownCityNearEnd(text: string): string {
    const parts = text.split(/[,;|]/).map((p) => p.trim()).filter(Boolean);
    for (const part of parts.slice().reverse()) {
      const city = this.findKnownCity(part);
      if (city) return city;
    }
    return this.findKnownCity(text);
  }

  private containsCity(text: string, city: string): boolean {
    const escaped = city.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}([^\\p{L}\\p{N}]|$)`, "iu").test(text);
  }

  guessCategory(text: string): string {
    const lower = text.toLowerCase();
    for (const [category, keywords] of Object.entries(this.CATEGORY_KEYWORDS)) {
      if (category === "Ostalo") continue;
      if (keywords.some((k) => this.containsKeyword(lower, k))) return category;
    }
    return "";
  }

  /** Anchored at a word start but open-ended at the tail, so Croatian
   *  inflections still match ("izložba" → "izložbe/izložbi") while a keyword
   *  buried inside an unrelated word does not ("Passport" is not sport,
   *  "vezenja" is not folklore). */
  private containsKeyword(lowerText: string, keyword: string): boolean {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}`, "u").test(lowerText);
  }

  private emptyCandidate(sourceUrl: string): ParsedEventCandidate {
    return {
      title: "", description: "", startsAt: "", endsAt: "",
      venueName: "", address: "", city: "", county: "", region: "",
      category: "ostalo", isFree: null, priceText: "", ticketUrl: "",
      sourceUrl, organizerName: "", imageUrl: "",
      confidence: 0.1,
      missingFields: ["title", "startsAt", "city"],
      warnings: ["Empty input"],
    };
  }
}

/**
 * Escapes ASCII quotes that cannot be the end of a JSON string.
 *
 * Inside a string, a `"` is taken as the closing quote only when what follows
 * is something JSON allows after a string: `}` `]` `:` or the end, or a `,`
 * followed by the start of a JSON value. Anything else is text the model
 * forgot to escape (typically the end of a Croatian „…" quotation). Only ever
 * applied after a strict parse failed, and it leaves valid JSON unchanged.
 *
 * Known limit: `"Queen", "ABBA"` inside a string is indistinguishable from
 * the end of one value and the start of the next, and is not repaired.
 */
const nullable = (type: "string" | "boolean") => ({ type: [type, "null"] });
const str = { type: "string" } as const;
const strings = { type: "array", items: str } as const;
const occurrenceSchema = {
  type: "object",
  properties: {
    startsAt: str, endsAt: nullable("string"), dateText: str, timeText: str,
    endDateText: str, endTimeText: str, isAllDay: { type: "boolean" },
  },
  required: ["startsAt", "endsAt", "dateText", "timeText", "endDateText", "endTimeText", "isAllDay"],
  additionalProperties: false,
} as const;
const eventProperties = {
  title: str, description: str, startsAt: str, dateText: str, timeText: str,
  endsAt: nullable("string"), endDateText: str, endTimeText: str, isAllDay: { type: "boolean" },
  occurrences: { type: "array", items: occurrenceSchema },
  venueName: str, address: str, city: str, category: str, isFree: nullable("boolean"),
  priceText: str, ticketUrl: str, organizerName: str, imageUrl: str,
  confidence: { type: "number" }, missingFields: strings, warnings: strings,
} as const;

/**
 * The reply shape the prompt describes, enforced by the provider through
 * structured outputs (`output_config.format`), so the reply is always valid
 * JSON. Every field is required and plain-typed: the API rejects optional
 * fields past 24, unions past 16, and constraints such as `minLength` or
 * `format`, so values stay as loose as the prompt and are checked by the
 * normalizer below, as before. Always a `candidates` list, even for one event.
 * https://platform.claude.com/docs/en/build-with-claude/structured-outputs
 */
/**
 * A 400 that the API gave because of structured outputs themselves, read from
 * the response body the SDK keeps. Only the documented compile message and
 * errors that name the output format count; any other 400 (an image too
 * large, a malformed message) is handled as before, never retried.
 */
export function isStructuredOutputRejection(error: unknown): boolean {
  if (!error || typeof error !== "object" || (error as { status?: unknown }).status !== 400) return false;
  const body = (error as { error?: { error?: { message?: unknown } } }).error;
  const message = typeof body?.error?.message === "string" ? body.error.message : "";
  return /\boutput_config\b|\boutput_format\b|\bjson_schema\b|Schema is too complex for compilation/i.test(message);
}

const PAID_ENTRY = /ulaznic|kotizacij|upisnin|startnin|članarin|cijen|€|\b(?:kart[aeu]|eur[ao]?|\d+\s*kn)\b/i;

/** A street with a house number and nothing else: an address, never the name of a venue. */
const STREET_ADDRESS = /^(?:ulica|ul\.|trg|šetalište|cesta|obala|avenija|prilaz)\s[^,]*\s\d+\s?[a-z]?\.?$/i;

function venueOrAddress(venueName: string, address: string, city: string) {
  // "Šetalište kardinala Franje Šepera 6, Osijek": the city has its own field.
  const [street, place, ...rest] = venueName.split(",").map((part) => part.trim());
  const venue = place !== undefined && !rest.length && place.toLowerCase() === city.trim().toLowerCase() ? street : venueName.trim();
  if (!STREET_ADDRESS.test(venue)) return { venueName, address };
  if (!address.trim()) return { venueName: "", address: venue };
  return venue.toLowerCase() === address.trim().toLowerCase() ? { venueName: "", address } : { venueName, address };
}

/** Posters print links without https://, and the forms accept only complete http(s) links. */
function printedLink(value: string) {
  const link = value.trim();
  if (/^https?:\/\/\S+$/i.test(link)) return link;
  return /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/?#]\S*)?$/i.test(link) ? `https://${link}` : "";
}

/**
 * A bare ASCII quote meant to close „ ends a JSON string. Under structured
 * outputs that reply still parses, with the title or description cut at the
 * quote, so the only trace left is an opening mark that nothing closes.
 */
export function unclosedQuoteWarning(c: Partial<ParsedEventCandidate>): string {
  const unclosed = (text: unknown) => {
    if (typeof text !== "string") return false;
    const count = (re: RegExp) => (text.match(re) ?? []).length;
    return count(/„/g) > count(/[“”"]/g) || count(/»/g) > count(/«/g);
  };
  const cut = [c?.title && unclosed(c.title) ? "naslov" : "", c?.description && unclosed(c.description) ? "opis" : ""].filter(Boolean);
  return cut.length
    ? `Navodnik u polju ${cut.join(" i ")} nije zatvoren; tekst je možda odrezan. Provjerite prema izvoru.`
    : "";
}

export const EXTRACTION_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    candidates: {
      type: "array",
      items: { type: "object", properties: eventProperties, required: Object.keys(eventProperties), additionalProperties: false },
    },
  },
  required: ["candidates"],
  additionalProperties: false,
};

export function repairUnescapedQuotes(text: string): string {
  const nextNonBlank = (from: number) => {
    let j = from;
    while (j < text.length && /\s/.test(text[j])) j++;
    return j;
  };
  const endsString = (quoteAt: number) => {
    const j = nextNonBlank(quoteAt + 1);
    const next = text[j];
    if (next === undefined || next === "}" || next === "]" || next === ":") return true;
    if (next !== ",") return false;
    const after = text[nextNonBlank(j + 1)];
    return after === undefined || /["{[\-0-9tfn]/.test(after);
  };

  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      continue;
    }
    if (ch === "\\") {
      out += ch + (text[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch !== '"') { out += ch; continue; }
    if (endsString(i)) {
      inString = false;
      out += ch;
    } else {
      out += '\\"';
    }
  }
  return out;
}

/**
 * A short, stable identifier of the extraction prompt, so traces and
 * evaluations can be compared across prompt changes without a manual version
 * bump. Today's date is part of the prompt; it is masked out first.
 */
/** The extractor's model and output budget; the live eval's cost guard reads them too. */
export const EXTRACTION_MODEL = "claude-haiku-4-5";
export const EXTRACTION_MAX_TOKENS = 16384;

export function extractionPromptVersion(systemPrompt: string): string {
  const today = zagrebDateKey();
  const template = systemPrompt.split(today).join("{today}").split(today.slice(0, 4)).join("{year}");
  // The output schema is part of what the model is asked for: a schema change
  // is a new version too.
  return `extract-${createHash("sha256").update(template).update(JSON.stringify(EXTRACTION_OUTPUT_SCHEMA)).digest("hex").slice(0, 10)}`;
}
