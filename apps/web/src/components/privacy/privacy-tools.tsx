"use client"

import { usePathname } from "next/navigation"
import { useEffect, useSyncExternalStore } from "react"
import { PublicAnalytics } from "@/components/auth/public-analytics"
import { ConsentBanner } from "@/components/privacy/consent-banner"
import { getConsent, subscribeConsent } from "@/lib/consent"
import { rememberLandingAttribution } from "@/lib/attribution"
import { applyConsent, applyRoute, posthogConfigured } from "@/lib/posthog/client"

// The campaign of the page the visit began on, kept in memory only
// (lib/attribution.ts). Read when this module first runs in the browser,
// before any page's effect can rewrite the address.
if (typeof window !== "undefined") rememberLandingAttribution()

/** Stops a Google Analytics tag that already loaded, and removes its cookies. */
function disableGoogleAnalytics(gaId: string, disabled: boolean) {
  ;(window as unknown as Record<string, unknown>)[`ga-disable-${gaId}`] = disabled
  if (!disabled) return
  const host = window.location.hostname
  const domains = ["", host, `.${host}`, `.${host.split(".").slice(-2).join(".")}`]
  for (const cookie of document.cookie.split(";")) {
    const name = cookie.split("=")[0]?.trim()
    if (!name || !/^_ga/.test(name)) continue
    for (const domain of domains) document.cookie = `${name}=; Max-Age=0; path=/${domain ? `; domain=${domain}` : ""}`
  }
}

/**
 * Every non-essential tool, started and stopped by the visitor's choice:
 * PostHog (analytics, errors, replay) and Google Analytics. Without a
 * choice, or with a refusal, neither loads.
 */
export function PrivacyTools({ gaId }: { gaId?: string }) {
  const consent = useSyncExternalStore(subscribeConsent, getConsent, () => null)
  const pathname = usePathname() || ""
  const analytics = consent?.analytics === true

  useEffect(() => { void applyConsent(consent) }, [consent])
  useEffect(() => { applyRoute(pathname) }, [pathname])
  useEffect(() => { if (gaId) disableGoogleAnalytics(gaId, !analytics) }, [gaId, analytics])

  return (
    <>
      {gaId && analytics && <PublicAnalytics gaId={gaId} />}
      <ConsentBanner offersAnalytics={Boolean(gaId) || posthogConfigured} offersReplay={posthogConfigured} />
    </>
  )
}
