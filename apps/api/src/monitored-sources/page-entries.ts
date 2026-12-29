import type { DefaultTreeAdapterMap } from "parse5";
import { zagrebDateKey } from "../common/zagreb-time";
import { coreTitleSimilarity } from "../duplicates/duplicate-matching";
import { addressDay } from "./old-announcements";
import { parsePage } from "./page-markup";
import { readDateField, readTimeField, type DateField } from "./date-field";

/**
 * The entries of a listing, read from how the page is built instead of being
 * bought from a model: nearly every calendar and news list repeats one block
 * per event, with a title, a link and a date in a place of its own.
 *
 * No selector of any site is written here. A date that stands alone marks an
 * entry; the block around it that holds one title is the entry; blocks built
 * alike are one list. What a list cannot settle, its date being the day of
 * publication or missing, is said (`open`), not guessed.
 */
export type PageEntry = {
  title: string; url: string; imageUrl: string;
  /** The text of the entry without its title and date. */
  text: string;
  when?: DateField;
  /** `dated`: the page gives the day of the event. `open`: only the day it was published, or none. */
  kind: "dated" | "open";
  place?: string;
};
export type PageReading = {
  entries: PageEntry[];
  /** Lines outside every entry that name a day still to come, with what stands around them. */
  rest: string[];
};

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

const SKIPPED = new Set(["script", "style", "noscript", "svg", "template", "iframe", "select", "input", "textarea", "nav", "button", "head"]);
const BLOCKS = new Set(["p", "div", "li", "ul", "ol", "tr", "table", "section", "article", "h1", "h2", "h3", "h4", "h5", "h6", "br", "dt", "dd", "figcaption", "header", "footer", "aside", "td", "th", "summary", "details"]);
const HEADING = /^h[1-6]$/;
const TITLE_CLASS = /(?:^|[-_ ])(?:title|naslov|headline|summary|name)(?:$|[-_ ])/i;
/** What a card says besides its event. */
const GENERIC_LINK = /^(?:vi[sš]e|detalj\p{L}*|op[sš]irnije|saznaj\p{L}*(?: vi[sš]e)?|pro[cč]itaj\p{L}*(?: vi[sš]e)?|kupi\p{L}*(?: \p{L}+)?|ulaznic\p{L}*|karte|read more|more|najave?|share|facebook|google.*|ical.*|dodaj.*|\+|»|→|\d+)[\s.…»→>]*$/iu;
/** A label of the calendar itself, or of the site: a weekday, "Prosinac 2026.", "25. prosinca – 1 događanje". */
const NOT_A_TITLE = /^(?:danas|sutra|ve[cč]eras|ponedjeljak|utorak|srijeda|[cč]etvrtak|petak|subota|nedjelja)[\s,.]*$|^\p{L}+[.,]?\s+20\d{2}\.?$|\b\d+\s+doga[đd]a(?:nj)?[aei]\b|^(?:ponedjeljak|utorak|srijeda|[cč]etvrtak|petak|subota|nedjelja),?\s+\d{1,2}\.|^(?:prijava|registracija|izbornik|kontakt|naslovna|po[cč]etna)$|^[\d\s()+/.,-]+$|:$/iu;
const ICON_CLASS = /material-(?:symbols|icons)|(?:^|\s)(?:fa|fas|far|icon|bi)(?:$|[\s-])/i;
const POSTED_CLASS = /(?:^|[\s_-])(?:published|posted|updated|modified|post[-_]?info|entry-meta|post-meta|datepublished|datemodified)(?:$|[\s_-])/i;
const LONGEST_ENTRY = 6_000;
/** No calendar is nested deeper, or holds more dates and headings; without a bound one page could keep the process busy. */
const DEEPEST = 300;
const MOST = 4_000;

const isElement = (node: Node | null | undefined): node is Element => Boolean(node && "tagName" in node);
const attribute = (element: Element, name: string) => element.attrs.find((item) => item.name === name)?.value ?? "";
const clean = (text: string) => text.replace(/[\u00ad\u200b-\u200d\ufeff]/g, "").replace(/\s+/g, " ").trim();
/** "post-12075 events" and "post-12084 events" are built alike. */
const builtLike = (element: Element) => `${element.tagName}.${attribute(element, "class").split(/\s+/).find((name) => name && !/\d/.test(name) && !/^(?:odd|even|first|last|active|show|sticky)$/i.test(name)) ?? ""}`;

class Page {
  private readonly texts = new Map<Node, string>();
  readonly order = new Map<Node, number>();
  /** The order of the last node inside each node: what lies within is a range. */
  private readonly ends = new Map<Node, number>();
  private readonly starts: number[] = [];
  private readonly titles = new Map<Element, Title[]>();
  readonly elements: Element[] = [];
  readonly body: Element | undefined;

  constructor(html: string) {
    const walk = (node: Node, depth: number) => {
      if (depth > DEEPEST && "childNodes" in node) node.childNodes = [];
      this.order.set(node, this.order.size);
      if (isElement(node)) {
        // The site's own header is no entry; an article's is.
        const chrome = SKIPPED.has(node.tagName) || ICON_CLASS.test(attribute(node, "class")) || (["header", "footer"].includes(node.tagName) && !insideContent(node));
        if (chrome) { this.texts.set(node, ""); this.ends.set(node, this.order.size - 1); return; }
        this.elements.push(node);
        this.starts.push(this.order.get(node)!);
      }
      if ("childNodes" in node) for (const child of node.childNodes) walk(child, depth + 1);
      this.ends.set(node, this.order.size - 1);
    };
    const document = parsePage(html);
    walk(document, 0);
    this.body = this.elements.find((element) => element.tagName === "body");
  }

  /** The text with a line per block. */
  raw(node: Node): string {
    const held = this.texts.get(node);
    if (held !== undefined) return held;
    let text = "";
    if (node.nodeName === "#text") text = (node as DefaultTreeAdapterMap["textNode"]).value.replace(/\s+/g, " ");
    else if ("childNodes" in node && !(isElement(node) && SKIPPED.has(node.tagName))) {
      text = node.childNodes.map((child) => this.raw(child)).join(isElement(node) && node.childNodes.length > 1 && !["p", "a"].includes(node.tagName) ? " " : "");
      if (isElement(node) && BLOCKS.has(node.tagName)) text = `\n${text}\n`;
    }
    this.texts.set(node, text);
    return text;
  }
  text(node: Node) { return clean(this.raw(node)); }
  /** The text, or nothing when it is clearly longer than asked: a container of the whole page is not worth cleaning. */
  brief(node: Node, most: number): string | null { if (this.raw(node).length > most * 4 + 1_000) return null; const text = this.text(node); return text.length > most ? null : text; }
  lines(node: Node) { return this.raw(node).split("\n").map(clean).filter(Boolean); }
  within(node: Node, outer: Node): boolean {
    const at = this.order.get(node), from = this.order.get(outer);
    return at !== undefined && from !== undefined && at >= from && at <= this.ends.get(outer)!;
  }
  /** The elements of a block, itself first. */
  inside(block: Node): Element[] {
    const from = this.order.get(block)!, to = this.ends.get(block)!;
    const at = (order: number) => { let low = 0, high = this.starts.length; while (low < high) { const middle = (low + high) >> 1; if (this.starts[middle] < order) low = middle + 1; else high = middle; } return low; };
    return this.elements.slice(at(from), at(to + 1));
  }
  titlesOf(block: Element, find: () => Title[]): Title[] {
    if (!this.titles.has(block)) this.titles.set(block, find());
    return this.titles.get(block)!;
  }
}

const CONTENT = new Set(["article", "main", "li", "td", "section", "details"]);
function insideContent(element: Element): boolean { for (let at = parentOf(element); at; at = parentOf(at)) if (CONTENT.has(at.tagName)) return true; return false; }
const parentOf = (node: Node): Element | null => { const parent = "parentNode" in node ? node.parentNode : null; return isElement(parent) ? parent : null; };
/** How `node` hangs under `outer`: the same for every entry of one list. */
function chain(node: Node, outer: Node): string {
  const names: string[] = [];
  for (let at: Node | null = node; at && at !== outer; at = parentOf(at)) names.push(isElement(at) ? builtLike(at) : "#text");
  return names.join(">");
}

type Stamp = { node: Node; when: DateField };

/** The day and hour a `<time datetime>` states. A stamp down to the second was set by the publishing system: its day may be the event's, its hour is not. */
function timeElement(element: Element, page: Page, now: Date): DateField | null {
  const match = /^(20\d{2}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?/.exec(attribute(element, "datetime").trim());
  if (!match) return null;
  const [, date, hour, minute, second = "00", zone] = match;
  // "25:61", "2027-02-31": the markup is wrong, and the page may still say it right.
  const noon = new Date(`${date}T12:00:00Z`);
  if (+(hour ?? 0) > 23 || +(minute ?? 0) > 59 || !Number.isFinite(noon.getTime()) || noon.toISOString().slice(0, 10) !== date) return readDateField(page.text(element), now);
  const instant = hour && zone ? new Date(attribute(element, "datetime")) : null;
  if (instant && !Number.isFinite(instant.getTime())) return null;
  const local = instant ? new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Zagreb", dateStyle: "short", timeStyle: "short" }).format(instant) : hour ? `${date} ${hour}:${minute}` : date;
  const [day, time] = local.split(" ");
  const shown = readDateField(page.text(element), now);
  // The page shows another day than its markup says: neither is certain.
  if (shown && shown.day !== day && !shown.until) return shown;
  return { day, ...(shown?.until ? { until: shown.until } : {}), ...(time && second === "00" && time !== "00:00" ? { time } : shown?.time ? { time: shown.time } : {}), yearStated: true, posted: shown?.posted ?? false };
}

function stampsOf(page: Page, now: Date): Stamp[] {
  const found: Stamp[] = [];
  const covered = new Set<Node>();
  const cover = (node: Node) => { covered.add(node); if ("childNodes" in node) for (const child of node.childNodes) cover(child); };
  const inside = (node: Node) => covered.has(node);
  const posted = (node: Node) => { for (let at: Element | null = isElement(node) ? node : parentOf(node), up = 0; at && up < 3; at = parentOf(at), up++) if (POSTED_CLASS.test(attribute(at, "class")) || /datePublished|dateModified/.test(attribute(at, "itemprop"))) return true; return false; };
  // Outermost first: "30" and "Siječanj" are a date only together.
  for (const element of page.elements) {
    if (["html", "body", "head"].includes(element.tagName) || inside(element)) continue;
    const text = page.brief(element, 120);
    if (text === null) continue;
    const when = element.tagName === "time" ? timeElement(element, page, now) : readDateField(text, now);
    if (when) { found.push({ node: element, when: { ...when, posted: when.posted || posted(element) } }); cover(element); }
  }
  for (const element of page.elements) for (const child of element.childNodes) {
    if (child.nodeName !== "#text" || inside(child)) continue;
    const when = readDateField(page.text(child), now);
    if (when) found.push({ node: child, when: { ...when, posted: when.posted || posted(child) } });
  }
  return found.sort((a, b) => page.order.get(a.node)! - page.order.get(b.node)!).slice(0, MOST);
}

type Title = { node: Element; text: string; link?: Element };

const linkAround = (node: Element): Element | undefined => { for (let at: Element | null = node, up = 0; at && up < 6; at = parentOf(at), up++) if (at.tagName === "a" && attribute(at, "href")) return at; return undefined; };
const linkInside = (page: Page, node: Element) => page.inside(node).find((element) => element.tagName === "a" && attribute(element, "href"));

/** What may name an entry inside this block, the most telling kind only: headings, then what the page calls a title, then links. */
function titlesIn(page: Page, block: Element, now: Date): Title[] {
  return page.titlesOf(block, () => findTitles(page, block, now));
}
/** A card that is one link: the part of it set in bold, or its first line, is the name. */
function nameOf(page: Page, element: Element): string {
  if (element.tagName !== "a") return page.text(element);
  const bold = page.inside(element).find((child) => child !== element && (["strong", "b"].includes(child.tagName) || /bold/.test(attribute(child, "class"))) && page.text(child).length > 2 && !/^[\d\s.]+$/.test(page.text(child)));
  return bold ? page.text(bold) : page.text(element);
}
function findTitles(page: Page, block: Element, now: Date): Title[] {
  const inside = page.inside(block);
  const usable = (element: Element) => { const text = page.brief(element, 300); return text !== null && text.length >= 3 && !GENERIC_LINK.test(text) && !NOT_A_TITLE.test(text) && !readDateField(text, now) && !readTimeField(text); };
  const pick = (matches: (element: Element) => boolean) => {
    const all = inside.filter((element) => matches(element) && usable(element));
    // In the order of the page, what lies in an element comes right after it.
    return all.filter((element, index) => !all[index + 1] || !page.within(all[index + 1], element)).slice(0, MOST);
  };
  const nodes = [() => pick((element) => HEADING.test(element.tagName)), () => pick((element) => TITLE_CLASS.test(attribute(element, "class"))),
    () => pick((element) => element.tagName === "a" && !/categor|kategorij|tag/i.test(attribute(element, "href"))), () => pick((element) => ["strong", "b"].includes(element.tagName) || /bold/.test(attribute(element, "class")))]
    .map((find) => find()).find((found) => found.length) ?? [];
  const seen = new Set<string>();
  return nodes.flatMap((node) => {
    // An icon typed into the title is not part of the name.
    const text = nameOf(page, node).replace(/^[^\p{L}\p{N}"'„“”»«(\[*#]+/u, "");
    if (!text || seen.has(text)) return [];
    seen.add(text);
    return [{ node, text, link: linkAround(node) ?? linkInside(page, node) }];
  });
}

function imageIn(page: Page, block: Element, url: string): string {
  for (const element of page.inside(block)) {
    if (element.tagName !== "img") continue;
    const source = [attribute(element, "data-src"), attribute(element, "data-lazy-src"), attribute(element, "src")].find((value) => value && !value.startsWith("data:"));
    try { if (source) return new URL(source, url).toString(); } catch { /* not an address */ }
  }
  return "";
}

const PLACE_CLASS = /(?:^|[-_ ])(?:venue|location|lokacija|mjesto|place)(?:$|[-_ ])/i;

function entryOf(page: Page, block: Element, title: Title, when: DateField | undefined, url: string, now: Date): Omit<PageEntry, "kind"> {
  const own = block.tagName === "a" && attribute(block, "href") ? block : undefined;
  const usable = (element: Element) => !/^(?:#|mailto:|tel:|javascript:)|categor|kategorij|ulaznice|entrio|facebook|filter|\.(?:jpe?g|png|webp|gif|pdf)(?:$|\?)|youtu\.?be/i.test(attribute(element, "href"));
  const link = title.link && usable(title.link) ? title.link : own ?? page.inside(block).find((element) => element.tagName === "a" && attribute(element, "href") && usable(element));
  let address = "";
  try { const target = link && new URL(attribute(link, "href"), url); if (target && /^https?:$/.test(target.protocol) && target.toString().split("#")[0] !== url.split("#")[0]) address = target.toString(); } catch { /* not an address */ }
  const lines = page.lines(block);
  // An hour that stands alone belongs to the entry's day.
  const hour = when && !when.time ? lines.map(readTimeField).find(Boolean) : undefined;
  const venue = page.inside(block).find((element) => PLACE_CLASS.test(attribute(element, "class")));
  const place = venue && page.text(venue).replace(/^(?:lokacija|mjesto)\s*:\s*/i, "");
  const buttons = page.inside(block).filter((element) => element.tagName === "a" && GENERIC_LINK.test(page.text(element))).map((element) => page.text(element));
  const text = lines.map((line) => buttons.reduce((rest, button) => (line.length < 80 ? rest.replace(button, "") : rest), line).trim())
    .filter((line) => line.length > 3 && line !== title.text && line !== place && !readDateField(line, now) && !readDateField(`1. ${line}`, now) && !readTimeField(line) && !GENERIC_LINK.test(line)).map((line) => line.replace(title.text, "").trim()).filter((line) => line && !readDateField(line, now)).join("\n");
  return { title: title.text, url: address, imageUrl: imageIn(page, block, url), text, ...(when ? { when: { ...when, ...hour } } : {}), ...(place && place.length <= 120 ? { place } : {}) };
}

/** The block one date belongs to: as far up as it stays alone with it. */
function blockAround(page: Page, stamp: Stamp, stamps: Stamp[], now: Date): Element | null {
  let block = isElement(stamp.node) ? stamp.node : parentOf(stamp.node);
  for (let up = block && parentOf(block); block && up; up = parentOf(up)) {
    if (["body", "html", "main"].includes(up.tagName) || page.raw(up).length > LONGEST_ENTRY) break;
    const own = chain(stamp.node, up);
    // In the order of the page, so the nearest others are the ones beside this one.
    const at = stamps.indexOf(stamp);
    const alike = (step: number) => { for (let index = at + step; stamps[index] && page.within(stamps[index].node, up!); index += step) if (!page.within(stamps[index].node, block!) && chain(stamps[index].node, up!) === own) return true; return false; };
    if (alike(1) || alike(-1)) break;
    // The next heading belongs to the next entry.
    if (titlesIn(page, block, now).length && titlesIn(page, up, now).length > titlesIn(page, block, now).length) break;
    block = up;
  }
  return block;
}

export const RECENT_DAYS = 60;
/** Dates inside a title say what the entry's own date field may not: "ADVENT U VALPOVU 2026. (28.11.2026. – 01.01.2027.)", "[24.12.2026.-06.01.2027.]". */
function datedByTitle(title: string, now: Date): { title: string; when: DateField } | null {
  const match = /^(.*?)\s*[([]([^()[\]]*\d[^()[\]]*)[)\]]\s*$/.exec(title);
  const when = match && readDateField(match[2], now);
  return match && when?.yearStated && match[1].trim().length > 2 ? { title: match[1].trim(), when } : null;
}

/**
 * A printed month: cells that start with the day, under a month and a year
 * the page names. An event of several days stands in each of them, and one
 * that reaches the edge of the month may go on past it.
 */
function monthCalendar(page: Page, url: string, now: Date): { table: Element; entries: PageEntry[] }[] {
  const months: { table: Element; entries: PageEntry[] }[] = [];
  for (const table of page.elements.filter((element) => element.tagName === "table")) {
    const cells = page.inside(table).filter((element) => element.tagName === "td");
    const days = cells.map((cell) => /^(\d{1,2})\.?(?=\s|$)/.exec(page.text(cell))?.[1]).map(Number);
    if (days.filter((day, index) => day === days[index - 1] + 1).length < 24) continue;
    // The markup often carries the day itself; otherwise the nearest "Prosinac 2026." above the table names the month.
    const marked = page.inside(table).map((element) => /^(20\d{2})-?(\d{2})-?\d{2}$/.exec(attribute(element, "data-day") || attribute(element, "data-date"))).filter((match) => match);
    const label = page.elements.filter((element) => page.order.get(element)! < page.order.get(cells[0])! && page.text(element).length <= 40).reverse()
      .map((element) => /^\p{L}+\.?,?\s+20\d{2}\.?$/u.test(page.text(element)) && readDateField(`1. ${page.text(element)}`, now)).find(Boolean);
    const month = marked.length ? `${marked[marked.length >> 1]![1]}-${marked[marked.length >> 1]![2]}-` : label ? label.day.slice(0, 8) : "";
    if (!month) continue;
    const last = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).getUTCDate();
    const held = new Map<string, { entry: Omit<PageEntry, "kind">; days: number[] }>();
    let started = false;
    cells.forEach((cell, index) => {
      if (days[index] === 1) started = !started;
      if (!started || !days[index]) return;
      for (const title of titlesIn(page, cell, now)) {
        const block = eventBlock(page, title, cell, now);
        const entry = entryOf(page, block, title, { day: `${month}${String(days[index]).padStart(2, "0")}`, yearStated: true, posted: false }, url, now);
        // Two events of one programme may share its address.
        const key = `${entry.url}\n${entry.title.toLowerCase()}`, own = held.get(key);
        if (own) own.days.push(days[index]); else held.set(key, { entry, days: [days[index]] });
      }
    });
    if (!held.size) continue;
    months.push({ table, entries: [...held.values()].map(({ entry, days: on }) => {
      const until = on[on.length - 1], together = until - on[0] === on.length - 1;
      const edge = on.length > 1 && (on[0] === 1 || until === last) && `${month}${String(until).padStart(2, "0")}` >= zagrebDateKey(now);
      const time = page.lines(table).length && /vrijeme[^\d]{0,20}(\d{2}:\d{2})/i.exec(entry.text)?.[1];
      const hour = time ?? entry.when!.time;
      // An hour in every cell of a run says when each day begins, not when the run does.
      const when: DateField = { day: entry.when!.day, ...(on.length > 1 && together ? { until: `${month}${String(until).padStart(2, "0")}` } : hour ? { time: hour } : {}), yearStated: true, posted: false };
      // Where it starts, or ends, is not on this page.
      return { ...entry, when, kind: edge || !together ? "open" : "dated" } as PageEntry;
    }) });
  }
  return months;
}

/** The largest block that holds one title and no other. */
function eventBlock(page: Page, title: Title, outer: Element, now: Date): Element {
  let block = title.node;
  for (let up = parentOf(block); up && up !== outer && page.within(up, outer); up = parentOf(up)) {
    if (titlesIn(page, up, now).some((other) => other.text !== title.text)) break;
    block = up;
  }
  return block;
}

export function readEntries(html: string, url: string, now = new Date()): PageReading {
  const page = new Page(html);
  if (!page.body) return { entries: [], rest: [] };
  const today = zagrebDateKey(now);
  const recent = zagrebDateKey(new Date(now.getTime() - RECENT_DAYS * 86_400_000));
  const calendars = monthCalendar(page, url, now);
  const claimed: Element[] = calendars.map((calendar) => calendar.table);
  const stamps = stampsOf(page, now).filter((stamp) => !claimed.some((table) => page.within(stamp.node, table)));

  const found: { block: Element; title: Title; when: DateField }[] = [];
  for (const stamp of stamps) {
    const block = blockAround(page, stamp, stamps, now);
    if (!block) continue;
    const titles = titlesIn(page, block, now);
    // A day with several events under it dates each of them.
    for (const title of titles) {
      const own = titles.length > 1 ? eventBlock(page, title, block, now) : block;
      if (titles.length > 1 && stamps.some((other) => other !== stamp && page.within(other.node, own))) continue;
      found.push({ block: own, title, when: stamp.when });
    }
  }
  // A block inside another, or named by two dates: the inner and fuller reading holds.
  const says = (when: DateField) => Number(!when.posted) * 4 + Number(Boolean(when.time)) + Number(Boolean(when.until)) + Number(when.yearStated) / 2;
  const best = new Map<Element, (typeof found)[number]>();
  for (const item of found) { const held = best.get(item.block); if (!held || says(item.when) > says(held.when)) best.set(item.block, item); }
  const outer = new Set<Element>();
  for (const { block } of best.values()) for (let up = parentOf(block); up; up = parentOf(up)) outer.add(up);
  // Read only now: a text with a thousand dates in it is one entry, not a thousand.
  const body = page.body;
  const kept = [...best.values()].filter((item) => !outer.has(item.block)).map(({ block, title, when }) => ({ block, when, like: chain(block, body), entry: entryOf(page, block, title, when, url, now) }))
    // The site's own clock: today, no hour, no link and nothing like it beside it.
    .filter((item, _index, all) => !(item.when.day === today && !item.when.time && !item.when.until && !item.entry.when?.time && !item.entry.url && all.filter((other) => other.like === item.like).length === 1));

  const entries: PageEntry[] = [];
  for (const like of new Set(kept.map((item) => item.like))) {
    const list = kept.filter((item) => item.like === like);
    const ahead = list.some((item) => (item.when.until ?? item.when.day) >= today && !item.when.posted) || list.some((item) => item.when.day > today);
    // Hours and ranges are how events are dated; news carries the bare day it was published on.
    const scheduled = list.some((item) => !item.when.posted && (item.when.time || item.when.until));
    for (const { entry, when: read } of list) {
      // "/2026/12/28/objava" beside "28. 12. 2026.": the day a news site put it up, though it is today or tomorrow by the clock.
      const byAddress = !read.time && !read.until && addressDay(entry.url) === read.day && read.day <= today, when = byAddress ? { ...read, posted: true } : read;
      // An hour alone does not tell, since news is posted at one too: a recent entry is settled by its own page.
      const unsure = !ahead && !when.until && when.day >= recent && Boolean(entry.url);
      // The day it was put on the page, whatever its neighbours say.
      const stamped = byAddress || (when.posted && when.day <= today && !when.until && Boolean(entry.url));
      if ((ahead || scheduled) && !unsure && !stamped) entries.push({ ...entry, kind: "dated" });
      else if (when.day >= recent && entry.url) entries.push({ ...entry, when, kind: "open" });
    }
  }
  entries.push(...calendars.flatMap((calendar) => calendar.entries));
  claimed.push(...kept.map((item) => item.block));
  // Beside dated entries, a list without dates is a repertoire or an archive.
  const undated = entries.length ? [] : undatedList(page, claimed, url, now);
  entries.push(...undated.map((item) => item.entry));
  claimed.push(...undated.map((item) => item.block));

  const settled = entries.map((entry) => { const byTitle = datedByTitle(entry.title, now); return byTitle ? { ...entry, title: byTitle.title, when: { ...byTitle.when, time: byTitle.when.time ?? undefined }, kind: "dated" as const } : entry; });
  return { entries: once(settled), rest: restOf(page, claimed) };
}

const FEWEST_ALIKE = 3;
/** A list of links that gives no date at all: headings built alike, each leading to a page of its own. */
function undatedList(page: Page, claimed: Element[], url: string, now: Date): { block: Element; entry: PageEntry }[] {
  const outside = titlesIn(page, page.body!, now).filter((title) => title.link && HEADING.test(title.node.tagName) && !claimed.some((block) => page.within(title.node, block)));
  const like = outside.map((title) => chain(title.node, page.body!));
  const alike = new Map<string, number>();
  for (const one of like) alike.set(one, (alike.get(one) ?? 0) + 1);
  return outside.flatMap((title, index) => {
    if (alike.get(like[index])! < FEWEST_ALIKE) return [];
    const block = eventBlock(page, title, page.body!, now);
    const entry = entryOf(page, block, title, undefined, url, now);
    return entry.url ? [{ block, entry: { ...entry, kind: "open" as const } }] : [];
  });
}

/** One entry a page shows twice, in a slider and in the list, is one. */
function once(entries: PageEntry[]): PageEntry[] {
  const held = new Map<string, PageEntry>();
  for (const entry of entries) {
    const key = `${entry.url || ""}|${entry.title.toLowerCase()}|${entry.kind === "dated" ? `${entry.when?.day} ${entry.when?.time ?? ""}` : ""}`;
    const other = held.get(key);
    if (!other) held.set(key, entry);
    else held.set(key, { ...other, text: other.text.length >= entry.text.length ? other.text : entry.text, imageUrl: other.imageUrl || entry.imageUrl, when: other.when?.time ? other.when : entry.when ?? other.when });
  }
  // The same entry once dated and once not: the date answers.
  // Once with the hour and once without: the hour answers. Two hours are two performances.
  for (const [key, entry] of held) if (entry.kind === "dated" && !entry.when?.time && [...held.keys()].some((other) => other !== key && other.startsWith(key))) held.delete(key);
  return [...held.values()].filter((entry) => entry.kind === "dated" || ![...held.values()].some((other) => other.kind === "dated" && other.url && other.url === entry.url && coreTitleSimilarity(other.title, entry.title, "") >= 0.5));
}

/** The page's lines outside its entries. */
function restOf(page: Page, claimed: Element[]): string[] {
  const lines: string[] = [];
  const [taken, around] = [new Set<Node>(claimed), new Set<Node>()];
  for (const block of claimed) for (let up = parentOf(block); up && !around.has(up); up = parentOf(up)) around.add(up);
  const walk = (node: Node) => {
    if (taken.has(node)) return;
    if (isElement(node) && !around.has(node)) { lines.push(...page.lines(node)); return; }
    if ("childNodes" in node) for (const child of node.childNodes) walk(child);
    else if (node.nodeName === "#text") lines.push(...page.lines(node));
  };
  walk(page.body!);
  return lines;
}
