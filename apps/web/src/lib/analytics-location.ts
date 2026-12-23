/**
 * The page address Google Analytics may receive.
 *
 * Google's tag reports `page_location` on every hit, and by default that is
 * the browser's full address, so `/eventi?q=<what a visitor typed>` reached
 * GA4 even though no event parameter carried the search text. Only parameters
 * that are known, low-cardinality and free of personal data are kept: the
 * listing filters a visitor picks from fixed lists, the page number, and the
 * campaign tags GA needs for attribution. Everything else is dropped — the
 * search text (`q`, `search`, the map's `city` box), preview and reset tokens,
 * return addresses, and any parameter added later that nobody reviewed.
 *
 * The fragment always goes.
 */
const KEPT_PARAMS = new Set([
  // Listing filters chosen from fixed options (eventi, kalendar, mapa, gradovi…).
  "grad",
  "kategorija",
  "regija",
  "kada",
  "besplatno",
  "djeca",
  "vani",
  "pogled",
  "datum",
  "page",
  // Campaign attribution (lib/attribution.ts sets the same values explicitly).
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "utm_id",
  // Google Ads click identifiers.
  "gclid",
  "gbraid",
  "wbraid",
])

/** A filter value longer than this is not a choice from a list; it is dropped. */
const MAX_VALUE_LENGTH = 64

/**
 * The address as analytics may carry it: same origin and path, only the
 * allowlisted parameters, no fragment. Returns the input without its query
 * when it cannot be parsed.
 */
export function analyticsPageLocation(href: string): string {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return href.split(/[?#]/, 1)[0]
  }
  const kept = new URLSearchParams()
  for (const [key, value] of url.searchParams) {
    if (KEPT_PARAMS.has(key) && value.length <= MAX_VALUE_LENGTH) kept.append(key, value)
  }
  const query = kept.toString()
  return `${url.origin}${url.pathname}${query ? `?${query}` : ""}`
}

/**
 * The referring address as analytics may carry it. Another site's address can
 * hold anything in its query (a search engine's own `q`, a webmail link), so
 * only its origin and path are kept; our own pages go through the allowlist.
 */
export function analyticsReferrer(referrer: string, ownOrigin: string): string {
  if (!referrer) return ""
  try {
    const url = new URL(referrer)
    if (url.origin === ownOrigin) return analyticsPageLocation(referrer)
    return `${url.origin}${url.pathname}`
  } catch {
    return ""
  }
}
