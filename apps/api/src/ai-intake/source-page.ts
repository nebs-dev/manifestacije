import type { Logger } from "@nestjs/common";
import type { AiEventParserService } from "../ai-parser/ai-event-parser.service";
import { safeFetch, SsrfBlockedError, SSRF_PUBLIC_MESSAGE } from "../common/ssrf";

export type SourcePage = {
  rawHtml?: string;
  /** Set when the address was a listing and its event pages were read instead. */
  rawText?: string;
  warnings: string[];
};

export function isFacebookUrl(value?: string): boolean {
  if (!value) return false;
  try {
    const host = new URL(value).hostname.toLowerCase().replace(/^www\./, "");
    return host === "fb.me" || host === "facebook.com" || host.endsWith(".facebook.com");
  } catch {
    return false;
  }
}

/**
 * Reads a submitted address the way every submission path does: through
 * `safeFetch` (SSRF protection, its own timeout and size limits), and, for a
 * listing page without images to read, through the listing's own event pages.
 * A refused address is reported with the generic message: the submitter may
 * be any self-registered organizer, and naming which addresses resolve
 * privately would turn the endpoint into a network probe.
 */
export async function fetchSourcePage(
  parser: Pick<AiEventParserService, "crawlListingSubPages">,
  sourceUrl: string,
  opts: { crawlListing: boolean; logger: Logger; logLabel: string },
): Promise<SourcePage> {
  const warnings: string[] = [];
  let rawHtml: string | undefined;
  try {
    const response = await safeFetch(sourceUrl, {
      headers: { "User-Agent": "Manifestacije/1.0 event-ingestion-bot (+https://manifestacije.hr)" },
      timeoutMs: 12_000,
    });
    if (response.ok) rawHtml = await response.text();
    else warnings.push(`HTTP ${response.status} when fetching URL`);
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      opts.logger.warn(`${opts.logLabel} refused: ${err.reason}`);
      warnings.push(SSRF_PUBLIC_MESSAGE);
    } else {
      warnings.push(`Failed to fetch URL: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (rawHtml && opts.crawlListing) {
    const crawl = await parser.crawlListingSubPages(rawHtml, sourceUrl);
    if (crawl.subTexts.length > 0) {
      if (crawl.totalFound > crawl.fetched) warnings.push(`Stranica sadrži ${crawl.totalFound} događaja; obrađeno prvih ${crawl.fetched}.`);
      return { rawText: crawl.subTexts.join("\n\n---\n\n"), warnings };
    }
  }
  return { rawHtml, warnings };
}
