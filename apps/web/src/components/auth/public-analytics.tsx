"use client"

import Script from "next/script"
import { usePathname } from "next/navigation"
import { useEffect } from "react"
import { markGoogleAnalyticsAbsent, markGoogleAnalyticsReady } from "@/lib/analytics"
import { queueGoogleCampaign } from "@/lib/attribution"
import { configureGoogleTag, sendGooglePageView } from "@/lib/google-tag"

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

// Authentication URLs may contain legacy reset/claim secrets. Never mount
// analytics on these routes, including navigation within the app.
export function PublicAnalytics({ gaId }: { gaId: string }) {
  const path = usePathname() || ""
  const excluded = /^\/(reset-password|forgot-password|preuzmi-profil|admin|organizer)(\/|$)/.test(path) || /\/preuzmi(?:\/|$)/.test(path)
  if (!excluded) configureOnce(gaId)
  // One page view per route, sent before the events the page held while the
  // tag mounted, so those are reported on the page they belong to. Where the
  // tag is not mounted, nothing is held for it.
  useEffect(() => {
    if (excluded) { markGoogleAnalyticsAbsent(); return }
    sendGooglePageView(window.location.href, window.location.origin, document.referrer)
    markGoogleAnalyticsReady()
  }, [excluded, path])
  if (excluded) return null
  return <Script id="_ga-gtag" src={`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(gaId)}`} strategy="afterInteractive" />
}
