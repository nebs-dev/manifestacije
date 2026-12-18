/**
 * The visitor's privacy choices for non-essential tools, by purpose:
 *
 * - analytics: PostHog product analytics, autocapture and error capture,
 *   and Google Analytics
 * - replay: PostHog session replay (masked); needs analytics
 *
 * Nothing non-essential loads until a choice is stored here, and only what
 * the choice allows. The record itself is strictly necessary storage: it is
 * how the site remembers a refusal. Bump CONSENT_VERSION when the cookie
 * notice changes what a "yes" covers, and everyone is asked again.
 */

export const CONSENT_STORAGE_KEY = "mf_privacy_consent"
export const CONSENT_VERSION = 1

export type ConsentChoices = { analytics: boolean; replay: boolean }
export type ConsentRecord = ConsentChoices & { decidedAt: string; version: number }

const CHANGED = "mf-privacy-consent-changed"
const OPEN_PREFERENCES = "mf-privacy-consent-open"

let cachedRaw: string | null | undefined
let cachedRecord: ConsentRecord | null = null

function storage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage
  } catch {
    // Storage blocked by the browser: no decision can be remembered, so
    // nothing non-essential ever loads.
    return undefined
  }
}

function parse(raw: string | null): ConsentRecord | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<ConsentRecord>
    if (value.version !== CONSENT_VERSION) return null
    if (typeof value.analytics !== "boolean" || typeof value.replay !== "boolean" || typeof value.decidedAt !== "string") return null
    return { analytics: value.analytics, replay: value.analytics && value.replay, decidedAt: value.decidedAt, version: value.version }
  } catch {
    return null
  }
}

/** The stored decision, or null when the visitor has not decided (or must decide again). */
export function getConsent(): ConsentRecord | null {
  const raw = storage()?.getItem(CONSENT_STORAGE_KEY) ?? null
  if (raw !== cachedRaw) {
    cachedRaw = raw
    cachedRecord = parse(raw)
  }
  return cachedRecord
}

export function saveConsent(choices: ConsentChoices, now = new Date()): ConsentRecord {
  const record: ConsentRecord = {
    analytics: choices.analytics,
    replay: choices.analytics && choices.replay,
    decidedAt: now.toISOString(),
    version: CONSENT_VERSION,
  }
  try {
    storage()?.setItem(CONSENT_STORAGE_KEY, JSON.stringify(record))
  } catch { /* storage full or blocked: the choice still applies to this page */ }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGED))
  return record
}

/** Calls back when the decision changes in this tab or another. */
export function subscribeConsent(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined
  const onStorage = (event: StorageEvent) => {
    if (event.key === CONSENT_STORAGE_KEY || event.key === null) onChange()
  }
  window.addEventListener(CHANGED, onChange)
  window.addEventListener("storage", onStorage)
  return () => {
    window.removeEventListener(CHANGED, onChange)
    window.removeEventListener("storage", onStorage)
  }
}

/** Opens the preferences dialog from anywhere: the footer, the cookie page, the admin menu. */
export function openConsentPreferences(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(OPEN_PREFERENCES))
}

export function subscribePreferencesRequests(onOpen: () => void): () => void {
  if (typeof window === "undefined") return () => undefined
  window.addEventListener(OPEN_PREFERENCES, onOpen)
  return () => window.removeEventListener(OPEN_PREFERENCES, onOpen)
}
