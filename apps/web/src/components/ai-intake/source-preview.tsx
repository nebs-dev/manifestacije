"use client"

import { useEffect, useState } from "react"
import { FileText, Info, Link2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { intakeImageUrl, openIntakeDocument, type IntakeChannel } from "@/lib/ai-intake/api"
import { FIELD_LABELS, type FieldOrigins, type IntakeView } from "@/lib/ai-intake/model"
import { safeExternalUrl } from "@/lib/safe-url"

/**
 * The images kept with the submission itself (no hosted copy), fetched with
 * the session as object URLs, in their order (index n is image n; null when
 * one could not be read).
 */
export function useInlineImages(view: Pick<IntakeView, "id" | "inlineImages">, channel: IntakeChannel): (string | null)[] {
  const [inline, setInline] = useState<(string | null)[]>([])
  useEffect(() => {
    if (!view.inlineImages) return
    let urls: (string | null)[] = []
    let live = true
    void Promise.all(Array.from({ length: view.inlineImages }, (_, n) => intakeImageUrl(channel, view.id, n))).then((list) => {
      urls = list
      if (live) setInline(urls); else urls.forEach((u) => u && URL.revokeObjectURL(u))
    })
    return () => { live = false; urls.forEach((u) => u && URL.revokeObjectURL(u)) }
  }, [channel, view.id, view.inlineImages])
  return inline
}

/**
 * What was sent, so the person can compare it with the fields while reviewing.
 * `withImages={false}` where the images are shown elsewhere (the manual form's
 * own image choice), so they are not fetched twice.
 */
export function SourcePreview({ view, channel, withImages = true }: { view: IntakeView; channel: IntakeChannel; withImages?: boolean }) {
  const link = view.sourceUrl ? safeExternalUrl(view.sourceUrl) : null
  const inline = useInlineImages(withImages ? view : { id: view.id, inlineImages: 0 }, channel)
  return (
    <section aria-label="Izvor" className="flex flex-col gap-2 rounded-xl border border-border bg-muted/20 p-3">
      <h2 className="text-sm font-medium">Izvor</h2>
      <div className="flex flex-wrap items-start gap-2">
        {withImages && view.images.map((src, index) => (
          <a key={src} href={src} target="_blank" rel="noreferrer" className="block overflow-hidden rounded-md border border-border">
            {/* eslint-disable-next-line @next/next/no-img-element -- the organizer's own stored poster */}
            <img src={src} alt={`Poslana slika ${index + 1}`} className="h-24 w-auto object-cover" />
          </a>
        ))}
        {inline.map((src, index) => src && (
          // eslint-disable-next-line @next/next/no-img-element -- a local object URL of the organizer's own image
          <img key={src} src={src} alt={`Poslana slika ${view.images.length + index + 1}`} className="h-24 w-auto rounded-md border border-border object-cover" />
        ))}
        {view.document && (
          <Button type="button" variant="outline" size="sm" onClick={() => void openIntakeDocument(channel, view.id)}>
            <FileText className="size-4" aria-hidden /> PDF, {view.document.pageCount} {view.document.pageCount === 1 ? "stranica" : "stranica"}
          </Button>
        )}
        {link && (
          <a href={link} target="_blank" rel="noreferrer" className="inline-flex max-w-full items-center gap-1 truncate text-sm text-primary underline">
            <Link2 className="size-4 shrink-0" aria-hidden /> <span className="truncate">{view.sourceUrl}</span>
          </a>
        )}
      </div>
      {(view.notices ?? []).map((notice) => (
        <p key={notice} className="flex items-start gap-1.5 text-xs text-amber-800 dark:text-amber-300"><Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />{notice}</p>
      ))}
      {view.text && (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">Poslani tekst</summary>
          <p className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-background p-2 text-xs">{view.text}</p>
        </details>
      )}
    </section>
  )
}

/** A short account of the extraction: what to check and what to add. */
export function OriginsSummary({ origins }: { origins: FieldOrigins }) {
  const list = (fields: string[]) => fields.map((f) => FIELD_LABELS[f as keyof typeof FIELD_LABELS] ?? f).join(", ")
  return (
    <div className="flex flex-col gap-1 rounded-xl border border-border p-3 text-sm" role="status">
      <p className="font-medium">Podatke smo ispunili iz izvora. Pregledajte ih prije slanja.</p>
      {origins.yearAssumed && <p className="text-amber-800 dark:text-amber-300">Izvor ne navodi godinu; pretpostavili smo je. Potvrdite datum.</p>}
      {origins.uncertain.length > 0 && <p className="text-amber-800 dark:text-amber-300">Provjerite: {list(origins.uncertain)}.</p>}
      {origins.missing.length > 0 && <p className="text-muted-foreground">Nije pronađeno (dopunite ako želite): {list(origins.missing)}.</p>}
    </div>
  )
}
