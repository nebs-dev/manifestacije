import type { DefaultTreeAdapterMap } from "parse5";
import { normalizeDuplicateText } from "../duplicates/duplicate-matching";
import { sourceDates, sourceTimes } from "../ai-parser/date-evidence";
import { readDateField, readTimeField } from "./date-field";
import { parsePage } from "./page-markup";

/**
 * The part of a page that is about the page's own subject.
 *
 * The first `<article>` of a page is often another story: a portal wraps
 * every card of its "related" and "latest" lists in one and leaves its own
 * text in plain `<div>`s. So the subject is found first, by the title the page
 * states about itself, and the text is what stands around that title once
 * menus, other stories, comments and notices are taken away.
 *
 * No selector of any site is written here. Where the evidence does not hold,
 * the reading says so (`complete: false`); it never passes for a read page.
 */
export type PrimaryContent = {
  /** The page's own title, as printed. */
  title: string;
  /** A line per block; the cells of a table row on one line. */
  text: string;
  complete: boolean;
  /** Entries with a day and a page of their own that stand under the title: another event's, or this one's programme. Not part of the text. */
  programme?: string;
  /** What was chosen and why: names and counts, never the text itself. */
  why: ContentDiagnostics;
};
export type ContentDiagnostics = {
  /** How the title was recognised: by what the page says of itself, as its first heading, or not at all. */
  title: "stated" | "heading" | "none";
  /** Where the text came from. */
  from: "around-title" | "densest-block" | "article-body" | "whole-page";
  /** The chosen element, by tag and first class. */
  container: string;
  chars: number;
  /** Share of the text that is links. */
  links: number;
  /** Other stories, menus and notices taken away. */
  removed: { stories: number; chrome: number };
  /** The page's own summary or article body stands in the text. */
  confirmed: boolean;
  problem?: "no-text" | "other-address" | "links-only" | "no-title";
};

/**
 * Which reader a remembered page was read by. A page that an earlier one found
 * nothing on is read again; one it did find a date on stays as it was.
 * 2: the subject of the page instead of its first `<article>`.
 */
export const EXTRACTION_VERSION = 2;

/** A remembered page on which an earlier reader found no date: its "over" and "nothing here" are not to be believed. */
export function emptyByEarlierReader(kept: unknown): boolean {
  const detail = kept as { events?: unknown[]; extraction?: number; startsAt?: string; _readAt?: string; _extraction?: number } | null | undefined;
  if (!detail) return false;
  if (Array.isArray(detail.events)) return !detail.events.length && detail.extraction !== EXTRACTION_VERSION;
  return Boolean(detail._readAt) && !detail.startsAt && detail._extraction !== EXTRACTION_VERSION;
}

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];
const isElement = (node: Node | null | undefined): node is Element => Boolean(node && "tagName" in node);
const attribute = (element: Element, name: string) => element.attrs.find((item) => item.name === name)?.value ?? "";
const clean = (text: string) => text.replace(/[\u00ad\u200b-\u200d\ufeff]/g, "").replace(/\s+/g, " ").trim();
const parentOf = (node: Node): Element | null => { const parent = "parentNode" in node ? node.parentNode : null; return isElement(parent) ? parent : null; };

const NEVER = new Set(["script", "style", "noscript", "svg", "template", "iframe", "select", "option", "input", "textarea", "button", "head", "object", "audio", "video", "dialog"]);
const BLOCKS = new Set(["p", "div", "li", "ul", "ol", "dl", "tr", "table", "thead", "tbody", "section", "article", "main", "header", "footer", "aside", "h1", "h2", "h3", "h4", "h5", "h6", "br", "hr", "dt", "dd", "figure", "figcaption", "blockquote", "pre", "summary", "details", "address", "form", "fieldset", "caption"]);
const INLINE = new Set(["b", "strong", "i", "em", "u", "sup", "sub", "font", "mark", "small"]);
const HEADING = /^h[1-6]$/;
const TITLE_CLASS = /(?:^|[-_ ])(?:title|naslov|headline|contentheading|heading)(?:$|[-_ ])/i;
/** Whatever these hold, it is not the event. */
const NOTICE = /(?:^|[-_\s])(?:cookies?|consent|gdpr|comments?|komentar\p{L}*|respond|newsletter|breadcrumbs?|pagination|pager|offcanvas|mobile-menu|main-menu|navbar|menu|submenu|megamenu|skip-link|screen-reader-text|sr-only)(?:$|[-_\s])/iu;
/** Usually beside the event, unless most of the page stands in them. */
const BESIDE = /(?:^|[-_\s])(?:related|similar|povezan\p{L}*|vezan\p{L}*|slicn\p{L}*|sidebar|widget-area|widget_\p{L}+|share|sharing|social|socials|advert\p{L}*|ads?|adsense|banners?|popups?|modals?|latest|najnovij\p{L}*|najcitan\p{L}*|recommended|popular|trending|login|subscribe|tagcloud|post-tags|entry-tags|author-box|footer|search-form|searchform)(?:$|[-_\s])/iu;
const HAS_BESIDE = /(?:^|\s)(?:has|with|no|without|left|right|full)[-_]?(?:right|left)?[-_]?sidebar(?:$|\s)/i;
/** The heading of a list of other stories. */
const OTHERS = /^(?:povezan\p{L}*|vezan[aeio] (?:vijest|[cč]lan|sadr[zž]aj)\p{L}*|pro[cč]itaj(?:te)?(?: jo[sš]| i| tako[đd]er)?|(?:mo[zž]da )?(?:[cć]e )?(?:vas|te) (?:mo[zž]e |bi |[cć]e )*(?:zanima|zanimati|zanimalo)|sli[cč]n\p{L}* (?:vijest|[cč]lan|doga|objav|sadr)\p{L}*|najnovij\p{L}*(?: \p{L}+)?|naj[cč]itanij\p{L}*|izdvojeno|ostal[aeio] (?:vijest|novost|najav|doga|objav|[cč]lan)\p{L}*|(?:jo[sš] )?iz rubrike|komentari|podijeli(?:te)?|related \p{L}+|leave a (?:reply|comment)|prija[sš]nj\p{L}* \p{L}+|sljede[cć]\p{L}* (?:objava|[cč]lanak|vijest)|arhiva(?: \p{L}+)?|pratite nas|tagovi|oznake)[\s:.!?…]*$/iu;
const BOILERPLATE = /za[sš]ti[cć]ena od spambota|sva prava (?:pridr[zž]ana|zadr[zž]ana)|^©|\b(?:IBAN|OIB|MB):|^(?:prethodn|sljede[cć]|slijede[cć]|idu[cć])\p{L}* ?(?:doga[đd]a|[cč]lan|objav|vijest)|^(?:autor|foto)(?:\s*:(?!.*\d{1,2}\s*(?:sat|h(?!\p{L}))).*|\s+[^\d.!?:]{2,40})$|^(?:hits|posted by|kategorij[ae]|event categor\p{L}*|doga[đd]aj (?:categor|tag)\p{L}*):?\s|^\d+ (?:prikaza|komentara)$|^\/ \d+$|omogu[cć]iti javascript|zakona o elektroni[cč]kim medijima|dodaj\p{L}* .{0,30}omiljen\p{L}* izvor|^(?:facebook|twitter|x|instagram|whatsapp|viber|messenger|e-?mail|print|ispis|ispi[sš]i|kopiraj link|share|podijeli(?:te)?|natrag|povratak|op[sš]irnije|vi[sš]e|prethodn\p{L}*|sljede[cć]\p{L}*)[\s:.»«<>←→]*$/iu;
const EVENT_LABEL = /datum|vrijeme|lokacij|mjesto|ulaz|cijena|po[cč]et|kada|gdje|termin/i;
const DEEPEST = 300;
/** A line of text and a date are the least an announcement can be. */
const LEAST_TEXT = 40;

/** What the page's own markup says about its subject. */
function statements(html: string, document: Node) {
  const names: string[] = [], summaries: string[] = [], bodies: { text: string; headline: string }[] = [], addresses: string[] = [], posted: string[] = [];
  const visit = (node: Node, depth: number) => {
    if (isElement(node)) {
      const property = attribute(node, "property") || attribute(node, "name") || attribute(node, "itemprop");
      if (node.tagName === "meta") {
        const content = clean(attribute(node, "content"));
        if (/^(?:og:title|twitter:title|headline)$/i.test(property)) names.push(content);
        if (/^(?:og:description|description|twitter:description)$/i.test(property)) summaries.push(content);
        if (/^og:url$/i.test(property)) addresses.push(content);
        if (/published_time$|^date(?:Published|Modified)$|modified_time$/i.test(property)) posted.push(content);
      }
      if (node.tagName === "link" && /\bcanonical\b/i.test(attribute(node, "rel"))) addresses.unshift(attribute(node, "href"));
      if (node.tagName === "title" && parentOf(node)?.tagName === "head") names.push(clean(node.childNodes.map((child) => ("value" in child ? child.value : "")).join("")));
      if (node.tagName === "script" && /ld\+json/i.test(attribute(node, "type"))) {
        try { gather(JSON.parse(node.childNodes.map((child) => ("value" in child ? child.value : "")).join(""))); } catch { /* the markup is broken; the page may still read */ }
      }
    }
    if ("childNodes" in node && depth < DEEPEST) for (const child of node.childNodes) visit(child, depth + 1);
  };
  const gather = (value: unknown, depth = 0): void => {
    if (depth > 6 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) { value.slice(0, 50).forEach((item) => gather(item, depth + 1)); return; }
    const item = value as Record<string, unknown>;
    if (/Article|BlogPosting|WebPage/.test([item["@type"]].flat().join(" "))) {
      for (const day of [item.datePublished, item.dateModified]) if (typeof day === "string") posted.push(day);
      if (typeof item.headline === "string") names.push(clean(item.headline));
      if (typeof item.articleBody === "string") bodies.push({ text: item.articleBody, headline: typeof item.headline === "string" ? clean(item.headline) : "" });
    }
    if (item["@graph"]) gather(item["@graph"], depth + 1);
  };
  visit(document, 0);
  return { names: names.filter(Boolean), summaries: summaries.filter((text) => text.length >= 30), bodies: bodies.filter(({ text }) => text.length >= 120), addresses: addresses.filter(Boolean), posted };
}

class Content {
  private readonly dropped = new Set<Node>();
  private readonly texts = new Map<Node, string>();
  private readonly linked = new Map<Node, number>();
  private readonly lengths = new Map<Node, number>();
  readonly elements: Element[] = [];
  readonly body: Element | undefined;
  readonly removed = { stories: 0, chrome: 0 };

  constructor(document: Node) {
    const walk = (node: Node, depth: number) => {
      if (depth > DEEPEST && "childNodes" in node) node.childNodes = [];
      if (isElement(node)) {
        if (NEVER.has(node.tagName) || /^(?:navigation|search|banner|contentinfo|dialog|alertdialog)$/.test(attribute(node, "role")) && node.tagName !== "main") { this.dropped.add(node); return; }
        this.elements.push(node);
      }
      if ("childNodes" in node) for (const child of node.childNodes) walk(child, depth + 1);
    };
    walk(document, 0);
    this.body = this.elements.find((element) => element.tagName === "body");
  }

  drop(node: Node, kind: "stories" | "chrome") {
    if (this.dropped.has(node)) return;
    this.dropped.add(node);
    this.removed[kind]++;
    for (let at: Node | null = node; at; at = parentOf(at)) { this.texts.delete(at); this.linked.delete(at); this.lengths.delete(at); }
  }
  kept(node: Node): boolean { for (let at: Node | null = node; at; at = parentOf(at)) if (this.dropped.has(at)) return false; return true; }

  /** The text with a line per block, the cells of a row on one. */
  raw(node: Node): string {
    if (this.dropped.has(node)) return "";
    const held = this.texts.get(node);
    if (held !== undefined) return held;
    let text = "";
    if (node.nodeName === "#text") text = (node as DefaultTreeAdapterMap["textNode"]).value.replace(/\s+/g, " ");
    else if ("childNodes" in node) {
      const parts = node.childNodes.map((child) => this.raw(child));
      if (isElement(node) && node.tagName === "tr") text = `\n${parts.map((part) => part.replace(/\s*\n\s*/g, " ").trim()).filter(Boolean).join(" ")}\n`;
      else {
        // "<span>28</span><span>pro</span>" are two words; "<b>k</b>oncert" is one.
        const apart = (at: number) => at > 0 && [at - 1, at].every((some) => { const child = node.childNodes[some]; return isElement(child) && !INLINE.has(child.tagName); });
        text = parts.map((part, at) => (apart(at) ? ` ${part}` : part)).join(isElement(node) && ["ul", "ol", "dl"].includes(node.tagName) ? "\n" : ""); if (isElement(node) && BLOCKS.has(node.tagName)) text = `\n${text}\n`;
      }
    }
    this.texts.set(node, text);
    return text;
  }
  text(node: Node) { return clean(this.raw(node)); }
  lines(node: Node) { return this.raw(node).split("\n").map(clean).filter((line) => line && !BOILERPLATE.test(line)); }
  chars(node: Node) { const held = this.lengths.get(node); if (held !== undefined) return held; const length = this.lines(node).reduce((sum, line) => sum + line.length, 0); this.lengths.set(node, length); return length; }
  /** How much of the text is inside links. */
  linkChars(node: Node): number {
    if (this.dropped.has(node)) return 0;
    const held = this.linked.get(node);
    if (held !== undefined) return held;
    const count = isElement(node) && node.tagName === "a" && attribute(node, "href") ? this.text(node).length : "childNodes" in node ? node.childNodes.reduce((sum, child) => sum + this.linkChars(child), 0) : 0;
    this.linked.set(node, count);
    return count;
  }
  prose(node: Node) { return Math.max(0, this.chars(node) - this.linkChars(node)); }
  inside(block: Element): Element[] { const found: Element[] = []; const walk = (node: Node) => { if (this.dropped.has(node)) return; if (isElement(node)) found.push(node); if ("childNodes" in node) node.childNodes.forEach(walk); }; walk(block); return found; }
}

const named = (element: Element) => `${attribute(element, "class")} ${attribute(element, "id")}`;
const holds = (outer: Node, node: Node | null) => { for (let at: Node | null = node; at; at = parentOf(at)) if (at === outer) return true; return false; };
const describe = (element: Element) => { const name = attribute(element, "class").split(/\s+/)[0]; return name ? `${element.tagName}.${name}`.slice(0, 60) : element.tagName; };
const pathOf = (address: string, base: string) => { try { const url = new URL(address, base); return `${url.hostname.replace(/^www\./, "")}${decodeURIComponent(url.pathname).replace(/\/+$/, "")}`.toLowerCase(); } catch { return null; } };

/** The element that prints the page's title: the one that agrees best with what the page says of itself. */
function titleOf(content: Content, names: string[], expected: string): { node: Element; how: "stated" | "heading" } | null {
  const stated = names.map(normalizeDuplicateText).filter((name) => name.length >= 4), wanted = normalizeDuplicateText(expected);
  const inFoot = (element: Element) => { for (let at: Element | null = element; at && !["html", "body"].includes(at.tagName); at = parentOf(at)) if (at.tagName === "footer" || /(?:^|[-_\s])(?:footer|copyright|logo|brand|site-title|site-branding)(?:$|[-_\s])/i.test(named(at))) return true; return false; };
  let best: { node: Element; score: number } | null = null;
  for (const element of content.elements) {
    if (!content.kept(element) || ["html", "body"].includes(element.tagName)) continue;
    const heading = HEADING.test(element.tagName), entitled = TITLE_CLASS.test(attribute(element, "class"));
    if (element.childNodes.length > 40 || content.raw(element).length > 1_200) continue;
    const text = normalizeDuplicateText(content.text(element));
    if (text.length < 4 || text.length > 300) continue;
    const agrees = Math.max(0, ...stated.map((name) => (name === text ? 1 : name.includes(text) ? Math.min(1, text.length / name.length + 0.15) : text.includes(name) ? name.length / text.length : 0)));
    if (agrees < 0.3) continue;
    const elsewhere = !heading && content.linkChars(element) > 0;
    // The markup calls it the headline, or the listing led here under this very name. The site's own name stands in its logo and at its foot.
    const headline = [element, parentOf(element)].some((some) => some && /^(?:headline|name)$/i.test(attribute(some, "itemprop"))) ? 0.5 : 0;
    const same = wanted.length >= 4 && (wanted === text || (text.length >= 10 && (wanted.includes(text) || text.includes(wanted)))) ? 0.5 : 0;
    const score = agrees + headline + same - (inFoot(element) ? 0.6 : 0) + (element.tagName === "h1" ? 0.5 : heading ? 0.25 : entitled ? 0.2 : 0) - (elsewhere ? 0.3 : 0);
    if (!best || score > best.score + 0.001) best = { node: element, score };
  }
  if (best && best.score >= 0.45) return { node: best.node, how: "stated" };
  const first = content.elements.find((element) => element.tagName === "h1" && content.kept(element) && content.text(element).length >= 4);
  return first ? { node: first, how: "heading" } : null;
}

/** Menus, notices and what stands beside the subject. What holds the title, or most of the page, stays. */
function dropChrome(content: Content, title: Element | null) {
  const whole = content.body ? content.prose(content.body) : 0;
  for (const element of content.elements) {
    if (["html", "body", "main"].includes(element.tagName) || holds(element, title)) continue;
    const name = named(element), tag = element.tagName;
    const most = () => whole > 0 && content.prose(element) > whole / 2;
    if (tag === "nav" || NOTICE.test(name) && !most()) { content.drop(element, "chrome"); continue; }
    // The site's own header and footer; those of the article belong to it.
    const own = () => { for (let at = parentOf(element); at; at = parentOf(at)) if (["article", "main"].includes(at.tagName)) return true; return false; };
    if ((tag === "header" || tag === "footer") && !own() && !most()) { content.drop(element, "chrome"); continue; }
    if (tag !== "aside" && (!BESIDE.test(name) || HAS_BESIDE.test(name))) continue;
    // The box beside an event that gives its day, place and price is part of it.
    const facts = content.chars(element) < 600 && content.lines(element).some((line) => EVENT_LABEL.test(line) && line.length < 80) && !content.inside(element).some((child) => HEADING.test(child.tagName) && content.linkChars(child) > 0);
    if (!facts && !most()) content.drop(element, "chrome");
  }
}

/** Cards of other pages: a heading that leads elsewhere. Gives the lines of those that stand under the title and name a day. */
function dropStories(content: Content, title: Element | null, url: string): string[] {
  const programme: string[] = [];
  const frame = title ? frameOf(title) : null;
  const drop = (card: Element) => {
    if (frame && programme.length < PROGRAMME_LINES && holds(frame, card) && !underOthers(content, card, frame) && sourceDates(content.text(card).slice(0, 2_000)).length) programme.push(...content.lines(card));
    content.drop(card, "stories");
  };
  const here = pathOf(url, url);
  const leadsAway = (element: Element) => {
    const links = [...content.inside(element).filter((child) => child.tagName === "a"), ...(element.tagName === "a" ? [element] : [])];
    for (let at: Element | null = parentOf(element), up = 0; at && up < 4; at = parentOf(at), up++) if (at.tagName === "a") links.push(at);
    return links.some((link) => { const href = attribute(link, "href"); return href && !/^(?:#|mailto:|tel:|javascript:)/i.test(href) && pathOf(href, url) !== here; });
  };
  for (const element of content.elements) {
    if (element.tagName !== "article" || !title || holds(element, title) || !content.kept(element)) continue;
    const inside = content.inside(element);
    const heading = inside.find((child) => HEADING.test(child.tagName) || TITLE_CLASS.test(attribute(child, "class")));
    if (heading ? leadsAway(heading) : content.linkChars(element) > content.chars(element) / 2) drop(element);
  }
  // Blocks side by side, each with a linked heading of its own.
  for (const parent of content.elements) {
    if (!content.kept(parent)) continue;
    const cards = parent.childNodes.filter(isElement).filter((child) => !holds(child, title) && content.kept(child) && content.raw(child).length < 6_000);
    if (cards.length < 2) continue;
    // A short name counts beside longer ones: "Hamlet" in a list of plays.
    const names = new Map(cards.map((card) => [card, content.inside(card).find((child) => HEADING.test(child.tagName) && content.text(child).length >= 3 && leadsAway(child))]));
    const other = cards.filter((card) => names.get(card));
    if (other.length >= 2 && other.some((card) => content.text(names.get(card)!).length >= 8)) for (const card of other) drop(card);
    // A list of nothing but links is a menu; a programme says when.
    const bare = cards.filter((card) => ["li", "a", "dd"].includes(card.tagName) && content.linkChars(card) >= content.chars(card) * 0.8 && !sourceTimes(content.text(card)).length && !sourceDates(content.text(card)).length);
    if (bare.length >= 3 && bare.length >= cards.length * 0.8) for (const card of bare) content.drop(card, "chrome");
  }
  // "Povezani članci", and what follows it. All such headings are found before anything is taken away, and
  // each row of siblings is gone through once, from its first: a page of nothing but such headings stays quick to read.
  const first = new Map<Node, Element>(), headings: Element[] = [];
  for (const element of content.elements) {
    if (content.raw(element).length > OTHERS_CHARS || !content.kept(element) || holds(element, title) || !OTHERS.test(content.text(element))) continue;
    let at: Element = element;
    for (let up = parentOf(at); up && !holds(up, title) && content.raw(up).length <= OTHERS_CHARS && content.text(up) === content.text(element); up = parentOf(up)) at = up;
    headings.push(at);
    const row = parentOf(at);
    if (row && !first.has(row)) first.set(row, at);
  }
  for (const [row, from] of first) {
    const siblings = (row as Element).childNodes.filter(isElement);
    for (const next of siblings.slice(siblings.indexOf(from) + 1)) if (!holds(next, title) && content.linkChars(next) > content.chars(next) * 0.4) content.drop(next, "stories");
  }
  for (const heading of headings) content.drop(heading, "chrome");
  return programme;
}
const OTHERS_CHARS = 400;
const PROGRAMME_LINES = 400;
/** The article or the main part of the page that an element stands in. */
const frameOf = (element: Element): Element | null => { for (let at: Element | null = element; at; at = parentOf(at)) if (["article", "main"].includes(at.tagName)) return at; return null; };
/** Whether a card stands in a list with a heading such as "Povezana događanja". */
function underOthers(content: Content, card: Element, frame: Element): boolean {
  for (let at: Element = card, up = 0; at !== frame && up < 4; up++) {
    const row = parentOf(at);
    if (!row) return false;
    const heading = row.childNodes.find((child): child is Element => isElement(child) && content.raw(child).trim() !== "");
    if (heading && heading !== at && content.raw(heading).length <= OTHERS_CHARS && OTHERS.test(content.text(heading))) return true;
    at = row;
  }
  return false;
}

/** "23.12.2026. u 07:37", "by Ana | Sep 28, 2026": when the page was put up, which its markup states too. */
function postedLine(posted: string[]): (line: string, before?: string, after?: string) => boolean {
  const stamps = posted.map((value) => new Date(value)).filter((date) => Number.isFinite(date.getTime())).map((date) => {
    const local = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Zagreb", dateStyle: "short", timeStyle: "short" }).format(date).split(" ");
    return { day: local[0], time: local[1] };
  });
  const at = (day: string | undefined, time: string | undefined) => { const [days, times] = [sourceDates(day ?? ""), sourceTimes(time ?? "")]; return (day ?? "").length <= 40 && (time ?? "").length <= 12 && days.length === 1 && times.length === 1 && stamps.some((stamp) => stamp.day === days[0] && stamp.time === times[0]); };
  return (line, before, after) => {
    if (line.length > 80) return false;
    // The day on one line and its hour on the next.
    if (at(before, line) || at(line, after)) return true;
    if (/^(?:(?:\p{L}+ )?objavljeno|a[zž]urirano|zadnja izmjena|posted|published|updated|by|autor(?=\s*:))(?!\p{L})/iu.test(line)) return true;
    const days = sourceDates(line), times = sourceTimes(line);
    // The hour of publication beside its day; without it the day alone may well be the event's.
    return days.length === 1 && times.length === 1 && stamps.some((stamp) => stamp.day === days[0] && stamp.time === times[0]);
  };
}

const opening = (text: string) => normalizeDuplicateText(text).slice(0, 60);

export function primaryContent(html: string, url: string, { title: expected = "" }: { title?: string } = {}): PrimaryContent {
  const document = parsePage(html);
  const said = statements(html, document);
  const content = new Content(document);
  const nothing = (problem: ContentDiagnostics["problem"]): PrimaryContent => ({ title: expected, text: "", complete: false, why: { title: "none", from: "whole-page", container: "", chars: 0, links: 0, removed: content.removed, confirmed: false, problem } });
  if (!content.body) return nothing("no-text");

  // Notices first: a consent dialog may carry a heading of its own.
  for (const element of content.elements) if (!["html", "body", "main"].includes(element.tagName) && /(?:^|[-_\s])(?:cookies?|consent|gdpr)(?:$|[-_\s])/i.test(named(element)) && !content.inside(element).some((child) => child.tagName === "article")) content.drop(element, "chrome");
  const found = titleOf(content, [...said.names, ...(expected ? [expected] : [])], expected);
  const title = found?.node ?? null;
  dropChrome(content, title);
  const programme = dropStories(content, title, url);

  const name = title ? content.text(title) : "";
  const beyond = (node: Element) => content.prose(node) - (title && holds(node, title) ? name.length : 0);
  const summaries = said.summaries.map(opening).filter((text) => text.length >= 30 && text !== opening(name)), written = said.bodies.map(({ text }) => opening(text));
  const states = (node: Node) => { const text = normalizeDuplicateText(content.text(node)); return [...summaries, ...written].some((some) => text.includes(some)); };

  let from: ContentDiagnostics["from"] = "whole-page";
  let chosen: Element = content.body;
  const framed = (node: Element) => { for (let at: Element | null = node; at; at = parentOf(at)) if (["article", "main"].includes(at.tagName)) return true; return false; };
  const addedDates = (inner: Element, outer: Element) => { const held = new Set(content.lines(inner)); return content.lines(outer).some((line) => !held.has(line) && sourceDates(line).length > 0); };
  if (title) {
    let at: Element | null = title;
    const enough = (node: Element) => { const more = beyond(node); return more >= 200 || (more >= LEAST_TEXT && content.lines(node).some((line) => line !== name && (sourceDates(line).length > 0 || line.length >= 80))); };
    while (at && at !== content.body && !enough(at)) at = parentOf(at);
    if (at && at !== content.body) {
      // The rest of a text split into containers: what a wider block adds is prose, not links.
      for (let up = parentOf(at); up && !["body", "html"].includes(up.tagName); up = parentOf(up)) {
        const [more, linked] = [content.chars(up) - content.chars(at), content.linkChars(up) - content.linkChars(at)];
        if (more > 0 && linked > more * 0.5) break;
        // Past a full text, outside the page's own article, only what says when still belongs to it: the rest is the foot of the site.
        if (more > 0 && beyond(at) >= 400 && !framed(up) && !addedDates(at, up)) break;
        at = up;
      }
      chosen = at; from = "around-title";
    }
  }
  if (from === "whole-page") {
    // The title stands apart from the text: the block that holds nearly all of it.
    for (;;) {
      const total = content.prose(chosen);
      const next: Element | undefined = chosen.childNodes.filter(isElement).find((child) => total > 0 && content.prose(child) >= total * 0.75);
      if (!next || !BLOCKS.has(next.tagName) || ["p", "li", "td"].includes(next.tagName)) break;
      chosen = next;
    }
    if (chosen !== content.body) from = "densest-block";
  }

  // What stands above the title is the site's, unless it is the title's own block: "28. prosinca" over the name of the concert.
  let lines = content.lines(chosen);
  if (title && holds(chosen, title)) {
    let own = title;
    for (let up = parentOf(own); up && holds(chosen, up) && content.chars(up) - name.length <= 200; up = parentOf(up)) own = up;
    const above = new Set<Node>();
    for (let at: Element | null = own; at && at !== chosen; at = parentOf(at)) for (const child of parentOf(at)?.childNodes ?? []) { if (child === at) break; above.add(child); }
    const skipped = new Map<string, number>();
    for (const node of above) for (const line of content.lines(node)) if (line.length < 80) skipped.set(line, (skipped.get(line) ?? 0) + 1);
    lines = lines.filter((line) => { const left = skipped.get(line); if (!left) return true; skipped.set(line, left - 1); return false; });
    // Of the title's own block, what stands above it counts where it says when, or that the event is off.
    const at = lines.indexOf(name);
    lines = lines.filter((line, index) => index >= at || line.length <= 12 || line.length >= 80 || readDateField(line) !== null || readTimeField(line) !== null || sourceDates(line).length > 0 || /otkazan|odgo[đd]en/i.test(line));
  }
  const stamped = postedLine(said.posted);
  lines = lines.filter((line, index) => !stamped(line, lines[index - 1], lines[index + 1]));
  let confirmed = states(chosen);
  // The page gives its article in its markup and the text found is not it.
  // Of several, it is the one under the page's own name: the others are of the stories beside it.
  const own = normalizeDuplicateText(name || expected), isOwn = (headline: string) => Boolean(own) && `${normalizeDuplicateText(headline)} `.startsWith(`${own} `);
  const markup = (said.bodies.length > 1 ? said.bodies.find(({ headline }) => isOwn(headline)) : said.bodies[0])?.text;
  if (markup && !normalizeDuplicateText(lines.join(" ")).includes(opening(markup))) {
    lines = markup.replace(/<br\s*\/?>|<\/p>/gi, "\n").replace(/<[^<>]+>/g, " ").split("\n").map(clean).filter(Boolean);
    from = "article-body"; confirmed = true;
  }
  if (name && !lines.includes(name)) lines = [name, ...lines];
  const text = lines.filter((line, index) => line !== lines[index - 1]).join("\n");
  const chars = text.length, rest = lines.filter((line) => line !== name).join("\n");
  const links = from === "article-body" ? 0 : Math.round((content.linkChars(chosen) / Math.max(1, content.chars(chosen))) * 100) / 100;

  // A page that calls itself the front page is not the one that was asked for.
  const here = pathOf(url, url), canonical = said.addresses.length ? pathOf(said.addresses[0], url) : null;
  const astray = Boolean(here && canonical && here.includes("/") && !canonical.includes("/") && !/[?&]/.test(url));
  const thin = rest.length < LEAST_TEXT && !sourceDates(rest).length;
  const problem: ContentDiagnostics["problem"] = astray ? "other-address" : thin ? "no-text" : links > 0.7 && !confirmed ? "links-only" : !title && !confirmed ? "no-title" : undefined;
  return { title: name || expected, text, complete: !problem, ...(programme.length ? { programme: programme.join("\n") } : {}), why: { title: found?.how ?? "none", from, container: describe(chosen), chars, links, removed: { ...content.removed }, confirmed, ...(problem ? { problem } : {}) } };
}
