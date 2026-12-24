"use client"

import Script from "next/script"
import { usePathname, useSearchParams } from "next/navigation"
import { Suspense, useEffect } from "react"
import { markGoogleAnalyticsAbsent, markGoogleAnalyticsReady } from "@/lib/analytics"
import { queueGoogleCampaign } from "@/lib/attribution"
import { configureGoogleTag, forgetGooglePageView, sendGooglePageView } from "@/lib/google-tag"

let configured = false

/**
 * Once per page load, before the tag's first page view: the landing campaign
 * (lib/attribution.ts), then the configuration with the cleaned address and
 * no automatic page view (lib/google-tag.ts).
 */
function configureOnce(gaId: string) {
  if (configured || typeof window === "undefined") return
  configured = true
  queueGoogleCampaign(window as unknown as { dataLayer?: unknown[] }, window.location.href)
  configureGoogleTag(gaId, window.location.href, document.referrer, window.location.origin)
}

/**
 * One page view per page shown, sent before the events the page held while
 * the tag mounted, so those are reported on the page they belong to. A page is
 * its path and its kept filters: changing a listing filter is a new page view,
 * typing another search is not (sendGooglePageView compares cleaned addresses).
 * Reads the query string, so it sits in its own Suspense boundary and never
 * pulls the page into client rendering.
 */
function PageViews() {
  const path = usePathname() || ""
  const query = useSearchParams()?.toString() ?? ""
  useEffect(() => {
    sendGooglePageView(window.location.href, window.location.origin, document.referrer)
    markGoogleAnalyticsReady()
  }, [path, query])
  // Unmounted when consent is withdrawn or on an excluded route: a later
  // mount on the same page reports that page again.
  useEffect(() => forgetGooglePageView, [])
  return null
}

// Authentication URLs may contain legacy reset/claim secrets. Never mount
// analytics on these routes, including navigation within the app.
export function PublicAnalytics({ gaId }: { gaId: string }) {
  const path = usePathname() || ""
  const excluded = /^\/(reset-password|forgot-password|preuzmi-profil|admin|organizer)(\/|$)/.test(path) || /\/preuzmi(?:\/|$)/.test(path)
  if (!excluded) configureOnce(gaId)
  // Where the tag is not mounted, nothing is held for it.
  useEffect(() => {
    if (excluded) markGoogleAnalyticsAbsent()
  }, [excluded])
  if (excluded) return null
  return (
    <>
      <Suspense fallback={null}><PageViews /></Suspense>
      <Script id="_ga-gtag" src={`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(gaId)}`} strategy="afterInteractive" />
    </>
  )
}

export function resetPublicAnalyticsForTests(): void {
  configured = false
}
