/**
 * The page address Google Analytics may receive.
 *
 * Google's tag reports `page_location` on every hit, and by default that is
 * the browser's full address, so `/eventi?q=<what a visitor typed>` reached
 * GA4 even though no event parameter carried the search text. Only parameters
 * that are known, low-cardinality and free of personal data are kept: the
 * listing filters a visitor picks from fixed lists, the page number, and the
 * campaign tags GA needs for attribution. Everything else is dropped — the
 * search text (`q`, `search`), anything typed into a place box (`grad` is
 * the home page's free-text "Gdje?" field, `city` the map's), preview and
 * reset tokens, return addresses, and any parameter added later that nobody
 * reviewed. The event's own city reaches GA as `event_city`, from the event.
 *
 * The fragment always goes.
 */
/** A category or region slug, as the lists link them: lowercase words joined by hyphens. */
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const oneOf = (...values: string[]) => (value: string) => values.includes(value)

/**
 * Listing filters a visitor picks from fixed options (eventi, kalendar,
 * mapa…), each with the values those options produce. A value in any other
 * shape was typed into the address, not chosen, and is dropped: the privacy
 * and cookie pages promise that only chosen filters reach analytics.
 */
const FILTER_PARAMS: Record<string, (value: string) => boolean> = {
  // Category and region slugs come from the database; their shape is checked,
  // which no e-mail address, phone number or typed sentence passes.
  kategorija: (value) => SLUG.test(value),
  regija: (value) => SLUG.test(value),
  kada: oneOf("danas", "ovaj-vikend", "ovaj-mjesec"),
  besplatno: oneOf("1"),
  djeca: oneOf("1"),
  vani: oneOf("1"),
  pogled: oneOf("mjesec", "tjedan"),
  datum: (value) => /^\d{4}-\d{2}-\d{2}$/.test(value),
  page: (value) => /^[1-9]\d{0,3}$/.test(value),
}

const CAMPAIGN_PARAMS = new Set([
  // Campaign attribution (lib/attribution.ts reads the same values, with the same limit).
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
const MAX_FILTER_LENGTH = 64
/** lib/attribution.ts's own limit, so a campaign kept there is never dropped here. */
const MAX_CAMPAIGN_LENGTH = 100
/** Google's click identifiers are opaque tokens longer than a campaign name. */
const MAX_CLICK_ID_LENGTH = 256

function kept(key: string, value: string): boolean {
  if (Object.hasOwn(FILTER_PARAMS, key)) return value.length <= MAX_FILTER_LENGTH && FILTER_PARAMS[key]!(value)
  if (key.startsWith("utm_")) return CAMPAIGN_PARAMS.has(key) && value.length <= MAX_CAMPAIGN_LENGTH
  return CAMPAIGN_PARAMS.has(key) && value.length <= MAX_CLICK_ID_LENGTH
}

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
  const params = new URLSearchParams()
  for (const [key, value] of url.searchParams) {
    if (kept(key, value)) params.append(key, value)
  }
  const query = params.toString()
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
