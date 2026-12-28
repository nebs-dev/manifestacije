import { parseZagrebWallTime, zagrebDateKey } from "../common/zagreb-time";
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
  const root = afterProlog(body.slice(0, 20_000));
  if (start.startsWith("BEGIN:VCALENDAR")) return "calendar";
  if (/^<(?:rss|feed|rdf:RDF)\b/i.test(root)) return "feed";
  if (start.startsWith("{") && /"events"\s*:\s*\[/.test(body)) { try { return tribeEvents(body).length || /"events"\s*:\s*\[\s*\]/.test(body) ? "events-api" : "html"; } catch { return "html"; } }
  return "html";
}

/** What follows the declarations and comments a document opens with. */
function afterProlog(text: string): string {
  for (let rest = text.trimStart(); ;) {
    const close = rest.startsWith("<!--") ? "-->" : rest.startsWith("<?") ? "?>" : null;
    if (!close) return rest;
    const end = rest.indexOf(close, 2);
    if (end < 0) return "";
    rest = rest.slice(end + close.length).trimStart();
  }
}

/** The contents of `<name …>…</name>`, one after another. An element left open ends the reading: a search for its end from every start would never finish on a hostile page. */
function elements(text: string, names: string[]): { inner: string; before: string }[] {
  const found: { inner: string; before: string }[] = [];
  const opening = new RegExp(`<(${names.join("|")})(?=[\\s>/])`, "gi");
  let from = 0;
  for (let match = opening.exec(text); match; match = opening.exec(text)) {
    const start = text.indexOf(">", match.index);
    const end = start < 0 ? -1 : indexOfClosing(text, match[1], start);
    if (end < 0) break;
    found.push({ inner: text.slice(start + 1, end), before: text.slice(from, match.index) });
    from = text.indexOf(">", end) + 1;
    if (!from) break;
    opening.lastIndex = from;
  }
  found.push({ inner: "", before: text.slice(from) });
  return found;
}
function indexOfClosing(text: string, name: string, from: number): number {
  const closing = new RegExp(`</${name}\\s*>`, "gi");
  closing.lastIndex = from;
  return closing.exec(text)?.index ?? -1;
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
  return elements(xml, ["item", "entry"]).filter(({ inner }) => inner).map(({ inner: item }) => {
    const link = field(item, "link") || decode(/<link\b[^>]*\bhref=["']([^"']+)["']/i.exec(item)?.[1] ?? "");
    const text = field(item, "content:encoded", "content", "description", "summary");
    const posted = new Date(field(item, "pubDate", "published", "updated"));
    return `<article data-feed-item="${Number.isNaN(posted.getTime()) ? "" : zagrebDateKey(posted)}"><h2><a href="${escape(link)}">${escape(field(item, "title"))}</a></h2><p>Objavljeno: ${escape(field(item, "pubDate", "published", "updated"))}</p><div>${elements(text, ["script"]).map(({ before }) => before).join("")}</div></article>`;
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
      const field = calendarField(line);
      if (!field) continue;
      const held = current[field.name];
      if (held && field.name === "EXDATE") held.value += `,${field.value}`;
      else current[field.name] ??= field;
    }
  }
  return structured(events);
}

/** "NAME;PARAM="a:b":value": the first colon outside quotes ends the name. */
function calendarField(line: string): { name: string; params: string; value: string } | null {
  let quoted = false;
  for (let at = 0; at < line.length; at++) {
    if (line[at] === '"') quoted = !quoted;
    else if (line[at] === ":" && !quoted) {
      const [name, ...params] = line.slice(0, at).split(";");
      return /^[A-Z-]+$/i.test(name) ? { name: name.toUpperCase(), params: params.join(";"), value: line.slice(at + 1) } : null;
    }
  }
  return null;
}

const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
const dayNumber = (day: string) => Math.round(Date.parse(`${day}T12:00:00Z`) / 86_400_000 - 0.5);
const dayOf = (number: number) => new Date(number * 86_400_000).toISOString().slice(0, 10);

/**
 * The first day from `today` on that a repeating entry falls on. Reads the
 * rules calendars write in practice; one it does not know leaves the entry at
 * its first day rather than at a guessed one. Null once the series is over.
 */
export function nextRepeat(first: string, rule: string, skipped: string[], today: string): string | null {
  const parts = Object.fromEntries(rule.toUpperCase().split(";").map((part) => part.split("=") as [string, string]));
  if (Object.keys(parts).some((name) => !["FREQ", "INTERVAL", "COUNT", "UNTIL", "BYDAY", "BYMONTHDAY", "BYMONTH", "WKST"].includes(name))) return first;
  const every = Math.max(1, Number(parts.INTERVAL) || 1);
  const until = /^(\d{4})(\d{2})(\d{2})/.exec(parts.UNTIL ?? "")?.slice(1).join("-");
  const byDay = (parts.BYDAY ?? "").split(",").filter(Boolean).map((value) => ({ nth: parseInt(value, 10) || 0, day: WEEKDAYS.indexOf(value.slice(-2)) }));
  const byMonthDay = (parts.BYMONTHDAY ?? "").split(",").filter(Boolean).map(Number), byMonth = (parts.BYMONTH ?? "").split(",").filter(Boolean).map(Number);
  const start = dayNumber(first), [year, month, date] = first.split("-").map(Number), weekday = (start + 3) % 7;
  let left = Number(parts.COUNT) || Infinity;
  for (let number = start; number < start + 366 * 30; number++) {
    const day = dayOf(number);
    if ((until && day > until) || left <= 0) return null;
    const [y, m, d] = day.split("-").map(Number), on = (number + 3) % 7, months = (y - year) * 12 + m - month;
    const lastDate = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const listed = !byDay.length || byDay.some(({ nth, day: wanted }) => wanted === on && (!nth || nth === Math.ceil(d / 7) || nth === -Math.ceil((lastDate - d + 1) / 7)));
    const dated = byMonthDay.length ? byMonthDay.some((value) => value === d || value === d - lastDate - 1) : null;
    if (byMonth.length && !byMonth.includes(m)) continue;
    const falls = parts.FREQ === "DAILY" ? (number - start) % every === 0 && listed && dated !== false
      : parts.FREQ === "WEEKLY" ? Math.floor((number - start + weekday) / 7) % every === 0 && (byDay.length ? listed : on === weekday)
      : parts.FREQ === "MONTHLY" ? months % every === 0 && (dated ?? (byDay.length ? listed : d === date))
      : parts.FREQ === "YEARLY" ? (y - year) % every === 0 && (byMonth.length || m === month) && (dated ?? (byDay.length ? listed : d === date)) : number === start;
    if (!falls) continue;
    left -= 1;
    if (day >= today && !skipped.includes(day)) return day;
  }
  return null;
}

function calendarEvent(fields: Record<string, { value: string; params: string }>): Record<string, unknown> | null {
  const text = (name: string) => (fields[name]?.value ?? "").replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1").trim();
  const firstDay = /^(\d{4})(\d{2})(\d{2})/.exec(fields.DTSTART?.value ?? "")?.slice(1).join("-");
  const skipped = (fields.EXDATE?.value ?? "").split(",").map((value) => value.slice(0, 8).replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3"));
  const repeat = firstDay && fields.RRULE ? nextRepeat(firstDay, fields.RRULE.value, skipped, zagrebDateKey()) : null;
  const shift = repeat ? dayNumber(repeat) - dayNumber(firstDay!) : 0;
  const time = (name: string, endOfDay = false) => {
    const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(fields[name]?.value ?? "");
    if (!match) return undefined;
    const day = dayOf(dayNumber(`${match[1]}-${match[2]}-${match[3]}`) + shift);
    if (match[4]) return match[7] || /TZID="?(?:Etc\/)?(?:UTC|GMT)"?/i.test(fields[name].params) ? `${day}T${match[4]}:${match[5]}:00Z` : parseZagrebWallTime(day, `${match[4]}:${match[5]}`) || undefined;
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
    // Still handed on: an event we have has to hear that it is off.
    "@type": "Event", name: /^CANCELLED$/i.test(text("STATUS")) ? `OTKAZANO: ${name}` : name, startDate, endDate: endDate && endDate !== startDate ? endDate : undefined,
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
    const tags = (body.match(/<(?:a|link)\b[^<>]*>/gi) ?? []).filter((tag) => /\bhref=/i.test(tag));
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
  for (const [, href, label] of html.matchAll(/<a\b[^<>]*?\bhref=["']([^"'<>]{1,2000}?\.pdf(?:\?[^"'<>]*)?)["'][^<>]*>([\s\S]{0,500}?)<\/a>/gi)) {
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
