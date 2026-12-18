import { ResponseTooLargeError, safeFetch, safeFetchFollowingRedirects } from "../common/ssrf";

const USER_AGENT = "Manifestacije/1.0 event-ingestion-bot (+https://manifestacije.hr)";
const TIMEOUT_MS = 12_000;
const MAX_BYTES = 5 * 1024 * 1024;

export type PoliteFetchResult =
  | { outcome: "not-modified"; httpStatus: 304 }
  | { outcome: "ok"; httpStatus: number; body: string; etag: string | null; lastModified: string | null; finalUrl: string }
  | { outcome: "error"; error: string; httpStatus?: number };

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

  let response: Response;
  let finalUrl: string;
  try {
    ({ response, url: finalUrl } = await safeFetchFollowingRedirects(url, { headers, timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES }));
  } catch (err) {
    if (err instanceof ResponseTooLargeError) return { outcome: "error", error: err.message, httpStatus: err.status };
    return { outcome: "error", error: err instanceof Error ? err.message : String(err) };
  }

  if (response.status === 304) return { outcome: "not-modified", httpStatus: 304 };
  if (!response.ok) return { outcome: "error", error: `HTTP ${response.status}`, httpStatus: response.status };

  return {
    outcome: "ok",
    httpStatus: response.status,
    body: await response.text(),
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
