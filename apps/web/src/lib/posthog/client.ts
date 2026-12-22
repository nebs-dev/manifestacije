import type { PostHog } from "posthog-js"
import { getConsent, type ConsentRecord } from "@/lib/consent"
import { isSensitivePath, posthogConfig } from "./privacy"

/**
 * The browser's only door to PostHog. posthog-js is downloaded and started
 * after the visitor consents to analytics, never before; every call here is
 * a no-op until then, and never throws.
 */

const POSTHOG_KEY = process.env.NEXT_PUBLIC_POSTHOG_KEY?.trim() || ""
const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:3001"

export const posthogConfigured = POSTHOG_KEY.startsWith("phc_")

type AnalyticsUser = { id: number; role: string }

let instance: PostHog | undefined
let download: Promise<PostHog | undefined> | undefined
let active = false
let replayAllowed = false
let recording = false
let user: AnalyticsUser | null = null
let identifiedAs: string | null = null
/** Counts decisions; one that is no longer the latest must not act once its download finishes. */
let decision = 0

type Properties = Record<string, string | number | boolean | undefined>
/**
 * Events tracked on a page that loaded with consent already given, in the
 * moment before PostHog has downloaded and started: a page's own tracking
 * runs as it mounts, before the SDK is ready. Held in memory, only while the
 * stored decision is yes, sent once PostHog starts and dropped on a refusal.
 * Each keeps the path it was tracked on: PostHog reads the address when it
 * sends, so an event from a page the visitor has left is dropped rather than
 * sent with the next page's address.
 */
const held: [string, Properties, string][] = []
const MAX_HELD = 20

/** Downloads posthog-js once; starting it is applyConsent's job. */
function downloadSdk(): Promise<PostHog | undefined> {
  download ??= import("posthog-js")
    .then(({ default: posthog }) => posthog)
    .catch(() => {
      download = undefined
      return undefined
    })
  return download
}

function start(posthog: PostHog, replay: boolean) {
  // With replay enabled the SDK starts recording on its own at init, so a
  // first page that is a password or claim page starts without it;
  // applyRoute turns it on once the visitor leaves.
  const startReplay = replay && !isSensitivePath(window.location.pathname)
  posthog.init(POSTHOG_KEY, posthogConfig({ apiUrl: API_URL, replay: startReplay }))
  // start() runs only with consent to analytics. An opt-out saved by an
  // earlier withdrawal would otherwise outlive the visitor's new consent.
  if (posthog.has_opted_out_capturing()) posthog.opt_in_capturing({ captureEventName: false })
  recording = startReplay
  instance = posthog
}

/** PostHog's own storage, apart from its record of the opt-out itself. */
function clearPosthogStorage() {
  for (const store of [window.localStorage, window.sessionStorage]) {
    try {
      for (const key of Object.keys(store)) if (/^ph_/.test(key)) store.removeItem(key)
    } catch { /* storage blocked */ }
  }
  for (const cookie of document.cookie.split(";")) {
    const name = cookie.split("=")[0]?.trim()
    if (name && /^ph_/.test(name)) document.cookie = `${name}=; Max-Age=0; path=/`
  }
}

function applyIdentity(posthog: PostHog) {
  const distinctId = user ? `user:${user.id}` : null
  if (distinctId === identifiedAs) return
  if (distinctId && user) posthog.identify(distinctId, { role: user.role })
  else if (identifiedAs) posthog.reset()
  identifiedAs = distinctId
}

/** Starts, adjusts or stops PostHog to match the visitor's decision. */
export async function applyConsent(consent: ConsentRecord | null): Promise<void> {
  if (!posthogConfigured || typeof window === "undefined") return
  const current = ++decision
  try {
    if (!consent?.analytics) {
      // Only a stored refusal drops what was held: null is also how the page
      // reads the decision while it hydrates, before it reads the real one.
      if (consent) held.length = 0
      if (instance && active) {
        instance.stopSessionRecording()
        recording = false
        instance.reset()
        instance.opt_out_capturing()
        clearPosthogStorage()
        identifiedAs = null
      }
      active = false
      replayAllowed = false
      return
    }
    const posthog = instance ?? (await downloadSdk())
    // A later decision (a withdrawal while the SDK was downloading, or a
    // changed choice) has replaced this one, and acts for itself.
    if (!posthog || current !== decision) return
    if (!instance) start(posthog, consent.replay)
    else if (!active) {
      // Consent given again after a withdrawal on this page.
      posthog.reset()
      posthog.opt_in_capturing({ captureEventName: false })
    }
    active = true
    replayAllowed = consent.replay
    applyRoute(window.location.pathname)
    applyIdentity(posthog)
    for (const [event, properties, path] of held.splice(0)) {
      if (path === window.location.pathname) posthog.capture(event, properties)
    }
  } catch { /* analytics never breaks the page */ }
}

/** Replay stops on password and claim pages and resumes when the editor leaves them. */
export function applyRoute(pathname: string): void {
  if (!instance || !active) return
  try {
    const record = replayAllowed && !isSensitivePath(pathname)
    if (record && !recording) instance.startSessionRecording()
    else if (!record && recording) instance.stopSessionRecording()
    recording = record
  } catch { /* never breaks navigation */ }
}

/** The signed-in editor, by internal ID and role only; null on sign-out. */
export function setAnalyticsUser(next: AnalyticsUser | null): void {
  user = next && Number.isInteger(next.id) && /^[A-Z_]{2,20}$/.test(next.role) ? { id: next.id, role: next.role } : null
  if (instance && active) {
    try { applyIdentity(instance) } catch { /* never breaks sign-in */ }
  }
}

export function captureAnalytics(event: string, properties: Properties): void {
  if (!instance || !active) {
    if (posthogConfigured && held.length < MAX_HELD && getConsent()?.analytics === true) held.push([event, properties, window.location.pathname])
    return
  }
  try {
    instance.capture(event, properties)
  } catch { /* never blocks the action being tracked */ }
}
