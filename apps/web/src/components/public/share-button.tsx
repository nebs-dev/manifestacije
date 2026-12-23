"use client"

import { useState } from "react"
import { Share2, Check } from "lucide-react"
import { trackEvent } from "@/lib/analytics"
import { publicEventUrl } from "@/lib/share-links"

export function ShareButton({ title, slug }: { title: string; slug: string }) {
  const [copied, setCopied] = useState(false)

  const onShare = async () => {
    // The event's canonical address: the page's URL can carry the visitor's ad
    // campaign (utm_*), which would credit everyone the link reaches to that
    // ad, and a returnTo for the visitor's own listing; a preview host is not
    // where a shared link should lead.
    const url = publicEventUrl(slug)
    const text = [title, url].filter(Boolean).join("\n")
    if (navigator.share) {
      try {
        await navigator.share({ title, text, url })
        trackEvent({ name: "share_event", params: { event_slug: slug, event_title: title, method: "native_share" } })
        return
      } catch (error) {
        // Closing the share sheet is a choice, not a failure: nothing is copied.
        if ((error as { name?: unknown } | null)?.name === "AbortError") return
      }
    }
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      trackEvent({ name: "share_event", params: { event_slug: slug, event_title: title, method: "copy_link" } })
      setTimeout(() => setCopied(false), 2000)
    } catch {
      /* ignore */
    }
  }

  return (
    <button
      onClick={onShare}
      className="inline-flex items-center justify-center gap-2 rounded-full border border-border bg-card px-5 py-3 text-sm font-semibold text-foreground transition-colors hover:bg-muted"
    >
      {copied ? <Check className="size-4" aria-hidden /> : <Share2 className="size-4" aria-hidden />}
      {copied ? "Kopirano" : "Podijeli"}
    </button>
  )
}
