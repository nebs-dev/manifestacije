"use client"

import Link from "next/link"
import { useEffect, useId, useState, useSyncExternalStore } from "react"
import { Button } from "@/components/ui/button"
import { getConsent, saveConsent, subscribeConsent, subscribePreferencesRequests } from "@/lib/consent"

/**
 * The privacy choice, shown until the visitor decides and again whenever
 * they open "Postavke kolačića". Refusing is as easy as accepting: both are
 * one click, side by side. Nothing non-essential runs before a choice.
 */
export function ConsentBanner({ offersAnalytics, offersReplay }: { offersAnalytics: boolean; offersReplay: boolean }) {
  const consent = useSyncExternalStore(subscribeConsent, getConsent, () => null)
  const [mounted, setMounted] = useState(false)
  const [open, setOpen] = useState(false)
  const [details, setDetails] = useState(false)
  const [analytics, setAnalytics] = useState(false)
  const [replay, setReplay] = useState(false)
  const titleId = useId()

  useEffect(() => setMounted(true), [])
  useEffect(() => subscribePreferencesRequests(() => {
    const current = getConsent()
    setAnalytics(current?.analytics ?? false)
    setReplay(current?.replay ?? false)
    setDetails(true)
    setOpen(true)
  }), [])

  // Rendered after mount only: the server cannot know the stored choice, and
  // a banner that flashes for someone who already decided is worse than none.
  if (!mounted || !offersAnalytics) return null
  if (consent && !open) return null

  const decide = (choices: { analytics: boolean; replay: boolean }) => {
    saveConsent({ analytics: choices.analytics, replay: offersReplay && choices.replay })
    setOpen(false)
    setDetails(false)
  }

  // D-2: compact by default (about 110 px on a phone instead of ~225 px).
  // One sentence that names what is optional and why, links to the cookie and
  // privacy pages, and the three choices on one row, styled alike, and the detail
  // (categories, tools, links) behind "Postavke". Nothing is preselected and
  // nothing is decided by dismissing or scrolling: the banner stays until a
  // button is pressed.
  return (
    <section
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleId}
      className="fixed inset-x-0 bottom-0 z-50 border-t border-border bg-background/98 px-3 py-2.5 shadow-2xl backdrop-blur sm:inset-x-auto sm:bottom-4 sm:right-4 sm:max-w-md sm:rounded-xl sm:border sm:p-4"
    >
      <h2 id={titleId} className={details ? "font-heading text-base font-semibold text-foreground" : "sr-only"}>Kolačići i privatnost</h2>
      {details ? (
        <p className="mt-2 text-sm text-muted-foreground">
          Nužne kolačiće koristimo uvijek. Uz vaš pristanak koristimo i alate za analitiku i dijagnostiku
          {offersReplay ? " te snimanje sesija s prikrivenim unosima" : ""}, kako bismo pronašli i popravili greške.
          Odluku možete promijeniti ili povući bilo kada putem „Postavke kolačića”.{" "}
          <Link href="/kolacici" className="underline underline-offset-2">Više o kolačićima</Link>
          {" · "}
          <Link href="/pravila-privatnosti" className="underline underline-offset-2">Privatnost</Link>
        </p>
      ) : (
        <p className="text-xs leading-snug text-muted-foreground sm:text-sm">
          Uz vaš pristanak koristimo analitiku i dijagnostiku{offersReplay ? " (i snimanje sesija)" : ""} da bismo pronašli i popravili greške; nužni kolačići rade uvijek.{" "}
          <Link href="/kolacici" className="underline underline-offset-2">Kolačići</Link>
          {" · "}
          <Link href="/pravila-privatnosti" className="underline underline-offset-2">Privatnost</Link>
        </p>
      )}

      {details && (
        <fieldset className="mt-3 space-y-3 rounded-lg border border-border p-3 text-sm">
          <legend className="px-1 font-medium">Odaberite što dopuštate</legend>
          <label className="flex gap-2">
            <input type="checkbox" checked disabled className="mt-0.5" />
            <span><strong>Nužni</strong> — prijava i pamćenje ove odluke. Uvijek uključeni.</span>
          </label>
          <label className="flex gap-2">
            <input type="checkbox" className="mt-0.5" checked={analytics} onChange={(e) => { setAnalytics(e.target.checked); if (!e.target.checked) setReplay(false) }} />
            <span><strong>Analitika i dijagnostika</strong> — kako se stranica koristi i gdje nastaju greške (PostHog, Google Analytics).</span>
          </label>
          {offersReplay && (
            <label className="flex gap-2">
              <input type="checkbox" className="mt-0.5" checked={replay} disabled={!analytics} onChange={(e) => setReplay(e.target.checked)} />
              <span><strong>Snimanje sesija</strong> — snimka kretanja po stranici radi otkrivanja grešaka; unosi u obrasce, adrese e-pošte i brojevi telefona su prikriveni.</span>
            </label>
          )}
        </fieldset>
      )}

      <div className={details ? "mt-3 flex flex-wrap gap-2" : "mt-2 grid grid-cols-3 gap-2"}>
        {details ? (
          <Button type="button" size="sm" onClick={() => decide({ analytics, replay })}>Spremi odabir</Button>
        ) : (
          <Button type="button" variant="outline" size="sm" onClick={() => setDetails(true)}>Postavke</Button>
        )}
        <Button type="button" variant="outline" size="sm" onClick={() => decide({ analytics: false, replay: false })}>Odbij sve</Button>
        <Button type="button" variant="outline" size="sm" onClick={() => decide({ analytics: true, replay: true })}>Prihvati sve</Button>
      </div>
    </section>
  )
}
