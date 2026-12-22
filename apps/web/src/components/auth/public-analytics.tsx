"use client"

import { GoogleAnalytics } from "@next/third-parties/google"
import { usePathname } from "next/navigation"
import { useEffect } from "react"
import { markGoogleAnalyticsReady } from "@/lib/analytics"
import { queueGoogleCampaign } from "@/lib/attribution"

let campaignQueued = false

/** Once per page load, before the tag's first page view (lib/attribution.ts). */
function queueLandingCampaign() {
  if (campaignQueued || typeof window === "undefined") return
  campaignQueued = true
  queueGoogleCampaign(window as unknown as { dataLayer?: unknown[] }, window.location.href)
}

// Authentication URLs may contain legacy reset/claim secrets. Never mount
// analytics on these routes, including navigation within the app.
export function PublicAnalytics({ gaId }: { gaId: string }) {
  const path = usePathname() || ""
  const excluded = /^\/(reset-password|forgot-password|preuzmi-profil|admin|organizer)(\/|$)/.test(path) || /\/preuzmi(?:\/|$)/.test(path)
  // After the tag's render, so sendGAEvent finds it: releases what the page tracked while it mounted.
  useEffect(() => { if (!excluded) markGoogleAnalyticsReady() }, [excluded])
  if (excluded) return null
  queueLandingCampaign()
  return <GoogleAnalytics gaId={gaId} />
}
