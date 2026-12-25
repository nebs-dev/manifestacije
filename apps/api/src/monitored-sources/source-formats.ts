import { parseZagrebWallTime } from "../common/zagreb-time";
import type { PoliteFetchResult } from "./source-fetch";

/**
 * What a source can answer with, brought to the two shapes the pipeline
 * already reads: a page, or schema.org events inside one. A calendar feed and
 * an events API state their facts field by field, so they become structured
 * data and cost no model call; a news feed becomes an ordinary listing.
 */
export type SourceFormat = "html" | "feed" | "calendar" | "events-api" | "pdf" | "image";
type Fetched = Extract<PoliteFetchResult, { outcome: "ok" }>;

export function formatOf({ body, contentType = "", bytes }: Pick<Fetched, "body" | "contentType" | "bytes">): SourceFormat {
  if (bytes?.subarray(0, 5).toString("latin1") === "%PDF-" || /^application\/pdf/i.test(contentType)) return "pdf";
  if (/^image\/(?:jpe?g|png|webp|gif)/i.test(contentType)) return "image";
  const start = body.slice(0, 1000).trimStart();
  if (start.startsWith("BEGIN:VCALENDAR")) return "calendar";
  if (/^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*|<\?[^>]*\?>\s*)*<(?:rss|feed|rdf:RDF)\b/i.test(start)) return "feed";
  if (start.startsWith("{") && /"events"\s*:\s*\[/.test(body)) { try { return tribeEvents(body).length || /"events"\s*:\s*\[\s*\]/.test(body) ? "events-api" : "html"; } catch { return "html"; } }
  return "html";
}

const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const decode = (value: string) => value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, "&");
/** `</script>` inside a description must not end the block it is in. */
const structured = (events: object[]) => `<script type="application/ld+json">${JSON.stringify(events).replace(/</g, "\\u003c")}</script>`;

/** The entries of an RSS or Atom feed as a listing with a link each. */
export function feedAsHtml(xml: string): string {
  const field = (item: string, ...names: string[]) => {
    for (const name of names) {
      const match = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "i").exec(item);
      const value = match?.[1].trim();
      if (value) return value.startsWith("<![CDATA[") ? value.slice(9, value.lastIndexOf("]]>")).trim() : decode(value);
    }
    return "";
  };
  return [...xml.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map(([, , item]) => {
    const link = field(item, "link") || decode(/<link\b[^>]*\bhref=["']([^"']+)["']/i.exec(item)?.[1] ?? "");
    const text = field(item, "content:encoded", "content", "description", "summary").replace(/<script[\s\S]*?<\/script>/gi, "");
    return `<article><h2><a href="${escape(link)}">${escape(field(item, "title"))}</a></h2><p>Objavljeno: ${escape(field(item, "pubDate", "published", "updated"))}</p><div>${text}</div></article>`;
  }).join("\n");
}

/** VEVENTs as structured events. A floating or Europe/Zagreb time stays Zagreb wall time. */
export function calendarAsHtml(ics: string): string {
  const lines = ics.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const events: Record<string, unknown>[] = [];
  let current: Record<string, { value: string; params: string }> | null = null;
  let nested = 0;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") { current = {}; nested = 0; continue; }
    if (!current) continue;
    if (line.startsWith("BEGIN:")) nested += 1;
    else if (line === "END:VEVENT") { const event = calendarEvent(current); if (event) events.push(event); current = null; }
    else if (line.startsWith("END:")) nested -= 1;
    else if (!nested) {
      const match = /^([A-Z-]+)((?:;[^:"]*(?:"[^"]*")?[^:"]*)*):(.*)$/i.exec(line);
      if (match) current[match[1].toUpperCase()] ??= { params: match[2], value: match[3] };
    }
  }
  return structured(events);
}

function calendarEvent(fields: Record<string, { value: string; params: string }>): Record<string, unknown> | null {
  const text = (name: string) => (fields[name]?.value ?? "").replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1").trim();
  if (/^CANCELLED$/i.test(text("STATUS"))) return null;
  const time = (name: string, endOfDay = false) => {
    const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(fields[name]?.value ?? "");
    if (!match) return undefined;
    const day = `${match[1]}-${match[2]}-${match[3]}`;
    if (match[4]) return match[7] ? `${day}T${match[4]}:${match[5]}:00Z` : parseZagrebWallTime(day, `${match[4]}:${match[5]}`) || undefined;
    // An all-day end names the day after the last one.
    if (!endOfDay) return day;
    const last = new Date(`${day}T12:00:00Z`);
    last.setUTCDate(last.getUTCDate() - 1);
    return last.toISOString().slice(0, 10);
  };
  const [name, startDate, endDate, place] = [text("SUMMARY"), time("DTSTART"), time("DTEND", true), text("LOCATION")];
  if (!name || !startDate) return null;
  const [venue, ...rest] = place.split(",").map((part) => part.trim()).filter(Boolean);
  return {
    "@type": "Event", name, startDate, endDate: endDate && endDate !== startDate ? endDate : undefined,
    description: [text("DESCRIPTION"), fields.RRULE ? "Događaj se ponavlja; termini se mogu provjeriti na izvoru." : ""].filter(Boolean).join("\n\n"),
    url: text("URL") || undefined, location: venue ? { name: venue, address: rest.join(", ") || undefined } : undefined,
  };
}

type TribeEvent = { title?: string; description?: string; url?: string; start_date?: string; end_date?: string; all_day?: boolean; cost?: string; website?: string;
  image?: { url?: string } | false; venue?: { venue?: string; address?: string; city?: string } | unknown[]; organizer?: { organizer?: string }[] };
const tribeEvents = (json: string) => ((JSON.parse(json) as { events?: TribeEvent[] }).events ?? []).filter((event) => event && event.title && event.start_date);

/** The public events API of the most common WordPress calendar. */
export function eventsApiAsHtml(json: string): string {
  return structured(tribeEvents(json).map((event) => {
    const venue = event.venue && !Array.isArray(event.venue) ? event.venue : undefined;
    const day = (value?: string) => (event.all_day ? value?.slice(0, 10) : value);
    return {
      "@type": "Event", name: event.title, description: event.description, url: event.url, startDate: day(event.start_date), endDate: day(event.end_date),
      image: event.image ? event.image.url : undefined, organizer: event.organizer?.[0]?.organizer ? { name: event.organizer[0].organizer } : undefined,
      location: venue ? { name: venue.venue, address: { streetAddress: venue.address, addressLocality: venue.city } } : undefined,
      offers: event.cost ? { price: event.cost.replace(/[^\d.,]/g, "") ? event.cost : undefined, url: event.website } : undefined,
    };
  }));
}

/** Where the listing goes on, when the page says so itself: rel="next", or the usual "next" link. */
export function nextPageUrl(format: SourceFormat, body: string, url: string): string | null {
  let next: string | undefined;
  if (format === "events-api") next = (JSON.parse(body) as { next_rest_url?: string }).next_rest_url;
  else if (format === "html") {
    const tags = (body.match(/<(?:a|link)\b[^>]*>/gi) ?? []).filter((tag) => /\bhref=/i.test(tag));
    const tag = tags.find((item) => /\brel=["'][^"']*\bnext\b/i.test(item)) ?? tags.find((item) => /\bclass=["'](?:[^"']*[\s_-])?next(?:[\s_-][^"']*)?["']/i.test(item) && !/slid|swiper|carousel|arrow-next/i.test(item));
    next = tag && decode(/\bhref=["']([^"'#]+)/i.exec(tag)?.[1] ?? "");
  }
  if (!next) return null;
  try {
    const target = new URL(next, url);
    return target.host === new URL(url).host && target.toString() !== url ? target.toString() : null;
  } catch { return null; }
}

const PROGRAMME = /program|raspored|repertoar|kalendar|najav|manifestacij|do[gđ]a[đd]|sije[cč]anj|sije[cč]nj|velja[cč]|2027/i;

/** Programmes a page offers as PDF, the ones about another year left out. */
export function programmePdfs(html: string, url: string, year: number): string[] {
  const found: string[] = [];
  for (const [, href, label] of html.matchAll(/<a\b[^>]*\bhref=["']([^"']+?\.pdf(?:\?[^"']*)?)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let target: URL;
    try { target = new URL(decode(href.trim()), url); } catch { continue; }
    const name = `${decodeURIComponentSafe(target.pathname.split("/").pop() ?? "")} ${label.replace(/<[^>]+>/g, " ")}`;
    if (!PROGRAMME.test(name)) continue;
    const years = [...name.matchAll(/(?<!\d)20[12]\d(?!\d)/g)].map(([value]) => Number(value));
    if (years.length && !years.some((value) => value >= year)) continue;
    if (!found.includes(target.toString())) found.push(target.toString());
  }
  return found;
}
const decodeURIComponentSafe = (value: string) => { try { return decodeURIComponent(value); } catch { return value; } };
