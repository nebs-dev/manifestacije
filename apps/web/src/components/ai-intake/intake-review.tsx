"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { AlertCircle, Loader2, RotateCcw } from "lucide-react"
import { Button, ButtonLink } from "@/components/ui/button"
import { OrganizerEventForm, type EventData } from "@/components/organizer/event-form"
import { BatchReview } from "./batch-review"
import { OriginsSummary, SourcePreview } from "./source-preview"
import { getIntake, recordManualFallback, retryIntake, submitOrganizerIntake } from "@/lib/ai-intake/api"
import { formHints } from "@/lib/ai-intake/hints"
import type { IntakeCandidate, IntakeView } from "@/lib/ai-intake/model"

const POLL_MS = 2000

/** The steps the person sees while the model reads; honest about duration, not a fake progress bar. */
function processingText(view: IntakeView, seconds: number): string {
  const what = view.document ? `PDF (${view.document.pageCount} str.)` : view.inputs.images > 1 ? "slike" : view.inputs.images ? "plakat" : view.inputs.url ? "stranicu" : "tekst"
  if (seconds < 20) return `Čitamo ${what}…`
  if (seconds < 60) return "Prepoznajemo događaje, datume i mjesta…"
  return "Dulji programi traju i do nekoliko minuta. Možete zatvoriti stranicu; unos je spremljen i čeka vas pod Moji događaji."
}

function candidateEventData(candidate: IntakeCandidate, view: IntakeView): EventData {
  return {
    title: candidate.title || undefined,
    description: candidate.description || undefined,
    startsAt: candidate.startsAt || undefined,
    endsAt: candidate.endsAt || undefined,
    isAllDay: candidate.isAllDay,
    occurrences: candidate.occurrences.length > 1 ? candidate.occurrences.map((o) => ({ startsAt: o.startsAt, endsAt: o.endsAt ?? null, isAllDay: o.isAllDay })) : undefined,
    cityName: candidate.city || undefined,
    venueName: candidate.venueName || undefined,
    address: candidate.address || null,
    lat: candidate.lat ?? null,
    lng: candidate.lng ?? null,
    locationNote: candidate.locationNote ?? null,
    // Unknown stays unknown.
    isFree: candidate.isFree,
    priceText: candidate.priceText || null,
    ticketUrl: candidate.ticketUrl || null,
    sourceUrl: candidate.sourceUrl || view.sourceUrl || null,
    imageUrl: candidate.imageUrl || view.images[0] || null,
  }
}

/**
 * The manual form, prefilled only with what the person themself sent (never
 * invented). The first image becomes the event image; every other one stays
 * on offer in the form's image choice.
 */
export function fallbackData(view: IntakeView): EventData {
  return { description: view.text ?? undefined, sourceUrl: view.sourceUrl, imageUrl: view.images[0] ?? view.keptImages?.find(Boolean) ?? null }
}

/**
 * The organizer's review of one AI-first submission: waits for the model,
 * then shows the single-event form or the batch review; after a failure it
 * offers a retry and the manual form with what was already uploaded.
 */
export function OrganizerIntakeReview({ id }: { id: number }) {
  const [view, setView] = useState<IntakeView | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [manual, setManual] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [retryError, setRetryError] = useState<string | null>(null)
  const [seconds, setSeconds] = useState(0)
  const started = useRef(Date.now())

  const load = useCallback(async () => {
    try { setView(await getIntake("organizer", id)) } catch (error) { setLoadError(error instanceof Error ? error.message : "Unos nije pronađen.") }
  }, [id])

  useEffect(() => { void load() }, [load])
  useEffect(() => {
    if (view?.state !== "processing") return
    const poll = setInterval(() => { void load() }, POLL_MS)
    const tick = setInterval(() => setSeconds(Math.round((Date.now() - started.current) / 1000)), 1000)
    return () => { clearInterval(poll); clearInterval(tick) }
  }, [view?.state, load])

  async function retry() {
    setRetrying(true)
    setRetryError(null)
    const outcome = await retryIntake("organizer", id)
    setRetrying(false)
    if (!outcome.ok) { setRetryError(outcome.message ?? "Ponovni pokušaj nije uspio."); return }
    started.current = Date.now()
    setSeconds(0)
    if (outcome.view) setView(outcome.view)
  }

  function goManual(reason: "failed" | "no_events" | "chosen") {
    recordManualFallback("organizer", id, reason)
    setManual(true)
  }

  if (loadError) {
    return (
      <div role="alert" className="flex flex-col gap-3 rounded-xl border border-border p-4">
        <p>{loadError}</p>
        <ButtonLink href="/organizer/events/new" variant="outline" className="self-start">Novi unos</ButtonLink>
      </div>
    )
  }
  if (!view) return <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden /> Učitavanje…</p>

  if (manual) {
    return (
      <div className="flex flex-col gap-4">
        <SourcePreview view={view} channel="organizer" withImages={false} />
        <OrganizerEventForm initial={fallbackData(view)} source={{ view, channel: "organizer" }} />
      </div>
    )
  }

  if (view.state === "processing") {
    return (
      <div className="flex flex-col gap-4">
        <div role="status" aria-live="polite" className="flex items-start gap-3 rounded-xl border border-border p-4">
          <Loader2 className="mt-0.5 size-5 shrink-0 animate-spin text-primary" aria-hidden />
          <div className="flex flex-col gap-1">
            <p className="font-medium">{processingText(view, seconds)}</p>
            <p className="text-sm text-muted-foreground">Ne trebate ništa raditi; rezultat se prikazuje sam.</p>
          </div>
        </div>
        <SourcePreview view={view} channel="organizer" />
        <Button type="button" variant="outline" className="self-start" onClick={() => goManual("chosen")}>Ispuni ručno</Button>
      </div>
    )
  }

  if (view.state === "failed") {
    return (
      <div className="flex flex-col gap-4">
        <div role="alert" className="flex items-start gap-3 rounded-xl border border-destructive/50 bg-destructive/5 p-4">
          <AlertCircle className="mt-0.5 size-5 shrink-0 text-destructive" aria-hidden />
          <div className="flex flex-col gap-1">
            <p className="font-medium">Podatke nismo uspjeli izvući.</p>
            <p className="text-sm">{view.error} Ono što ste poslali je spremljeno.</p>
            {retryError && <p className="text-sm text-destructive">{retryError}</p>}
          </div>
        </div>
        <SourcePreview view={view} channel="organizer" />
        <div className="flex flex-wrap gap-3">
          <Button type="button" onClick={() => goManual("failed")}>Ispuni ručno</Button>
          <Button type="button" variant="outline" onClick={() => void retry()} disabled={retrying}>
            {retrying ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <RotateCcw className="size-4" aria-hidden />} Pokušaj ponovno
          </Button>
        </div>
        {view.quota && <p className="text-xs text-muted-foreground">Danas preostalo AI obrada: {view.quota.remaining} od {view.quota.limit}</p>}
      </div>
    )
  }

  const pending = view.candidates.filter((c) => c.status === "pending")
  if (view.candidates.length === 0) {
    return (
      <div className="flex flex-col gap-4">
        <div role="status" className="rounded-xl border border-border p-4">
          <p className="font-medium">U izvoru nismo pronašli nadolazeći događaj.</p>
          <p className="text-sm text-muted-foreground">Prošli događaji se preskaču. Unesite događaj ručno ili pošaljite drugi izvor.</p>
        </div>
        <SourcePreview view={view} channel="organizer" />
        <div className="flex flex-wrap gap-3">
          <Button type="button" onClick={() => goManual("no_events")}>Ispuni ručno</Button>
          <ButtonLink href="/organizer/events/new" variant="outline">Drugi izvor</ButtonLink>
        </div>
      </div>
    )
  }

  if (view.candidates.length === 1 && pending.length === 1) {
    const candidate = pending[0]
    return (
      <OrganizerEventForm
        initial={candidateEventData(candidate, view)}
        ai={{
          prelude: (
            <div className="flex flex-col gap-3">
              <OriginsSummary origins={candidate.origins} />
              <SourcePreview view={view} channel="organizer" withImages={false} />
            </div>
          ),
          hints: formHints(candidate.origins),
          categorySlug: candidate.category,
          confirmDate: candidate.origins.confirmDate,
          doneHref: "/organizer/events",
          submit: async (body) => {
            const outcome = await submitOrganizerIntake(id, [{ candidateIndex: candidate.index, event: body, dateConfirmed: true }])
            if (!outcome.ok) return outcome
            const item = outcome.result.results[0]
            if (item?.status === "failed") return { ok: false, message: item.error ?? "Događaj nije spremljen." }
            return { ok: true, message: item?.eventStatus === "PUBLISHED" ? "Događaj je objavljen." : "Događaj je poslan na pregled." }
          },
        }}
        source={{ view, channel: "organizer" }}
      />
    )
  }

  return (
    <div className="flex flex-col gap-4">
      <SourcePreview view={view} channel="organizer" />
      <BatchReview view={view} onUpdated={setView} doneHref="/organizer/events" />
      {/* Partial extraction: an event the model missed is entered by hand from the same source; the found ones stay saved here. */}
      <Button type="button" variant="outline" className="self-start" onClick={() => goManual("chosen")}>Nedostaje događaj? Ispuni ručno</Button>
    </div>
  )
}
