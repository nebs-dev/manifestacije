import { explicitlyDatedDays, sourceTimes } from "../ai-parser/date-evidence";
import type { ParsedEventCandidate } from "../ai-parser/ai-event-parser.service";
import { parseZagrebWallTime, zagrebDateKey } from "../common/zagreb-time";
import { factsIn } from "../enrichment/facts";

/**
 * What an event's own page says without asking a model: its picture, its
 * text, a price stated in so many words, and a date when the page gives
 * exactly one still to come and one hour. Anything less certain is left out.
 */
const meta = (html: string, name: string) => {
  const tag = (html.match(/<meta\b[^>]*>/gi) ?? []).find((item) => new RegExp(`(?:property|name)=["']${name}["']`, "i").test(item));
  return /\bcontent="([^"]*)"|\bcontent='([^']*)'/i.exec(tag ?? "")?.slice(1).find(Boolean)?.trim() ?? "";
};

/** The page's own article, without what surrounds it. */
export function articleOf(html: string): string {
  const article = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html)?.[1] ?? /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html)?.[1];
  return article && article.length > 200 ? article : html;
}

export function detailFacts(html: string, url: string, textOf: (html: string) => string, now = new Date()): Partial<ParsedEventCandidate> {
  const article = articleOf(html);
  const paragraphs = [...article.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map(([, body]) => textOf(body)).filter((text) => text.length >= 40);
  const written = paragraphs.join("\n\n").slice(0, 2500);
  const summary = textOf(meta(html, "og:description") || meta(html, "description"));
  const text = article === html ? `${summary}\n${written}` : textOf(article);
  const facts = factsIn(text);
  const today = zagrebDateKey(now);
  const [days, times] = [explicitlyDatedDays(text), sourceTimes(text)];
  const startsAt = days.length === 1 && days[0] >= today && times.length === 1 ? parseZagrebWallTime(days[0], times[0]) : "";
  let imageUrl = "";
  try { imageUrl = meta(html, "og:image") ? new URL(meta(html, "og:image").replace(/&amp;/g, "&"), url).toString() : ""; } catch { /* not an address */ }
  return {
    description: written.length >= summary.length ? written : summary, imageUrl, startsAt,
    ...(facts.priceText ? { priceText: facts.priceText.value } : {}), ...(facts.isFree ? { isFree: facts.isFree.value } : {}),
    ...(facts.ticketUrl ? { ticketUrl: facts.ticketUrl.value } : {}), ...(facts.address ? { address: facts.address.value } : {}), ...(facts.venueName ? { venueName: facts.venueName.value } : {}),
  };
}
