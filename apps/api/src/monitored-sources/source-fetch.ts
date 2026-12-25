import { robotsFor } from "./robots";
import { ResponseTooLargeError, safeFetch, safeFetchFollowingRedirects } from "../common/ssrf";

const USER_AGENT = "Manifestacije/1.0 event-ingestion-bot (+https://manifestacije.hr)";
const TIMEOUT_MS = 12_000;
const MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_GAP_MS = 1_000;

/** One site gets one request at a time, a second apart or as far apart as it asks. */
const turns = new Map<string, Promise<void>>();
async function inTurn<T>(host: string, crawlDelayMs: number, request: () => Promise<T>): Promise<T> {
  const gap = Math.max(Number(process.env.POLITE_FETCH_GAP_MS ?? DEFAULT_GAP_MS), crawlDelayMs);
  const result = (turns.get(host) ?? Promise.resolve()).then(request);
  const mine = result.then(() => undefined, () => undefined).then(() => new Promise<void>((resolve) => { setTimeout(resolve, gap).unref?.(); }));
  turns.set(host, mine);
  void mine.then(() => { if (turns.get(host) === mine) turns.delete(host); });
  return result;
}

/** Older Croatian sites still answer in windows-1250; read as UTF-8 they lose every č and ž. */
export function decodeText(bytes: Buffer, contentType: string): string {
  const declared = /charset=["']?([\w-]+)/i.exec(contentType)?.[1]
    ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(bytes.subarray(0, 2048).toString("latin1"))?.[1]
    ?? /^\s*<\?xml[^>]+encoding=["']([\w-]+)/i.exec(bytes.subarray(0, 200).toString("latin1"))?.[1];
  try { return new TextDecoder(declared ?? "utf-8").decode(bytes); } catch { return bytes.toString("utf8"); }
}

export type PoliteFetchResult =
  | { outcome: "not-modified"; httpStatus: 304 }
  | { outcome: "ok"; httpStatus: number; body: string; etag: string | null; lastModified: string | null; finalUrl: string; contentType?: string; bytes?: Buffer }
  | { outcome: "error"; error: string; httpStatus?: number; forbidden?: true };

/** A site that was down or busy is worth asking again; a page that is gone, or not for us, is not. */
export const mayRecover = (result: PoliteFetchResult) => result.outcome === "error" && !result.forbidden && (result.httpStatus === undefined || result.httpStatus === 429 || result.httpStatus >= 500);

// Same fetch shape AdminService.parseUrl/.reparseSource already use (bot UA,
// 12s timeout), extended for unattended polling: conditional GET (skip parse
// entirely on 304), a size cap, and SSRF hardening — a scheduled job fetches
// stored URLs with no human choosing them per-request, and the URLs it finds
// inside fetched pages are chosen by whoever controls those pages.
//
// The transport is safeFetch's, not a plain fetch after a check: plain fetch
// resolved the name a second time when connecting, so a DNS answer that
// changed in between (rebinding) chose the socket. safeFetch connects only to
// the addresses it approved, re-checks every redirect, and its timeout covers
// the whole call — every hop and the body — instead of each hop separately.
export async function politeFetch(
  url: string,
  opts?: { etag?: string | null; lastModified?: string | null },
): Promise<PoliteFetchResult> {
  const headers: Record<string, string> = { "User-Agent": USER_AGENT };
  if (opts?.etag) headers["If-None-Match"] = opts.etag;
  if (opts?.lastModified) headers["If-Modified-Since"] = opts.lastModified;

  let robots: Awaited<ReturnType<typeof robotsFor>>;
  try { robots = await robotsFor(url, USER_AGENT); } catch (err) { return { outcome: "error", error: err instanceof Error ? err.message : String(err) }; }
  if (!robots.allowed) return { outcome: "error", error: robots.reason!, ...(robots.unread ? {} : { forbidden: true as const }) };

  let response: Response;
  let finalUrl: string;
  try {
    ({ response, url: finalUrl } = await inTurn(new URL(url).host, robots.crawlDelayMs, () => safeFetchFollowingRedirects(url, { headers, timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES })));
    // Sent on to another site: its own rules decide whether what came back is used.
    if (new URL(finalUrl).origin !== new URL(url).origin) {
      const there = await robotsFor(finalUrl, USER_AGENT);
      if (!there.allowed) return { outcome: "error", error: there.reason!, ...(there.unread ? {} : { forbidden: true as const }) };
    }
  } catch (err) {
    if (err instanceof ResponseTooLargeError) return { outcome: "error", error: err.message, httpStatus: err.status };
    return { outcome: "error", error: err instanceof Error ? err.message : String(err) };
  }

  if (response.status === 304) return { outcome: "not-modified", httpStatus: 304 };
  if (!response.ok) return { outcome: "error", error: `HTTP ${response.status}`, httpStatus: response.status };

  const bytes = Buffer.from(await response.arrayBuffer());
  const contentType = response.headers.get("content-type") ?? "";
  const binary = /^(?:image\/|application\/pdf)/i.test(contentType) || bytes.subarray(0, 5).toString("latin1") === "%PDF-";
  return {
    outcome: "ok",
    httpStatus: response.status,
    body: binary ? "" : decodeText(bytes, contentType),
    contentType,
    bytes,
    etag: response.headers.get("etag"),
    lastModified: response.headers.get("last-modified"),
    finalUrl,
  };
}

/**
 * Checks that an image URL actually serves an image right now.
 *
 * Listings routinely advertise images their own storage no longer holds — the
 * aggregator's page still looks fine because its image proxy is serving a
 * cached copy, so the dead link is invisible from the outside and would reach
 * the admin as a broken box. Only headers are read, never the body.
 */
export async function imageIsReachable(url: string): Promise<boolean> {
  try {
    // safeFetch, not fetch: this used to pass `redirect: "follow"` after a
    // single check, so a public URL answering 302 to an internal address was
    // followed unchecked. safeFetch re-checks every hop.
    const response = await safeFetch(url, {
      // Some CDNs answer HEAD with 405 while serving GET fine; a one-byte
      // range keeps this as cheap as HEAD without tripping that.
      headers: { "User-Agent": USER_AGENT, Range: "bytes=0-0" },
      timeoutMs: TIMEOUT_MS,
      maxBytes: MAX_BYTES,
    });
    if (!response.ok && response.status !== 206) return false;
    const type = response.headers.get("content-type") ?? "";
    void response.body?.cancel();
    return type.startsWith("image/");
  } catch {
    return false;
  }
}
