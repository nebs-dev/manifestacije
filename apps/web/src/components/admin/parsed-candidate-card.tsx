"use client"

import { apiErrorText } from "@/lib/api-error"
import { RichTextEditor } from "@/components/rich-text-editor"
import { PricingSelect } from "@/components/pricing-select"

import { completeEvent } from "@/lib/admin/complete-event"
import { duplicateCheckInput, useEventDuplicateCheck } from "@/components/event-duplicate-warning"
import { useState, useEffect, useRef } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import {
  CalendarPlus,
  X,
  ExternalLink,
  TriangleAlert,
  ChevronDown,
  Undo2,
  SkipForward,
} from "lucide-react"
import { toast } from "sonner"

import { Button, ButtonLink } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { FieldError, RequiredMark } from "@/components/ui/field"
import { FormErrorSummary } from "@/components/ui/form-error-summary"
import { Separator } from "@/components/ui/separator"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { ConfidenceBadge } from "@/components/admin/confidence-badge"
import { VenueNameInput, type VenueSuggestion } from "@/components/admin/venue-name-input"
import { authedFetch } from "@/lib/admin/api"
import { safeExternalUrl } from "@/lib/safe-url"
import type { CandidateProposal, ParsedCandidate } from "@/lib/admin/types"
import { LocationAutocomplete, type LocationValue } from "@/components/ui/location-autocomplete"
import { EventImagePicker, type EventImageValue } from "@/components/admin/event-image-picker"
import { EventScheduleEditor, scheduleRowsFromEvent, scheduleRowsToApi, validateScheduleRows, type ScheduleRow } from "@/components/event-schedule-editor"
import { scheduleFieldId } from "@/lib/schedule-editor-model"
import { errorIdFor, fieldA11y, focusFirstInvalid, useFieldErrors } from "@/lib/form-validation"

type BackendCategory = { id: number; name: string; slug: string }

type CandidateForm = {
  title: string
  description: string
  city: string
  venueName: string
  address: string
  isFree: boolean | null
  isFeatured: boolean
  priceText: string
  ticketUrl: string
  organizerName: string
  sourceUrl: string
}

/**
 * `htmlFor` is not decoration here. Without it the label names no control, so
 * a screen reader reads the input as unlabelled and `getByLabel` — the locator
 * a test for this form would naturally use — finds nothing; the audit had to
 * reach fields through an XPath sibling hop instead.
 */
function Field({
  label,
  htmlFor,
  required,
  error,
  children,
}: {
  label: string
  htmlFor?: string
  required?: boolean
  error?: string
  children: React.ReactNode
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={htmlFor} className="text-xs text-muted-foreground">{label}{required && <RequiredMark />}</Label>
      {children}
      {error && htmlFor && <FieldError id={errorIdFor(htmlFor)}>{error}</FieldError>}
    </div>
  )
}

/** What each "Nedostaje" badge names, in Croatian. */
const MISSING_FIELD_LABELS: Record<string, string> = {
  title: "Naslov", startsAt: "Datum i vrijeme", city: "Grad", category: "Kategorija",
}

function slugToId(slug: string, cats: BackendCategory[]): number | undefined {
  return cats.find((c) => c.slug === slug || c.name.toLowerCase() === slug.toLowerCase())?.id
}

export function ParsedCandidateCard({
  candidate,
  onUpdate,
  alwaysOpen = false,
  onProcessed,
  onDirtyChange,
  onSkip,
  hasNext = false,
}: {
  candidate: ParsedCandidate
  onUpdate?: () => void
  /** Rendered as the one candidate being worked on: no disclosure to click. */
  alwaysOpen?: boolean
  /** Called once a decision has been recorded, so the caller can advance. */
  onProcessed?: () => void
  /** Reports whether this form holds edits that are not saved anywhere. */
  onDirtyChange?: (dirty: boolean) => void
  /** Moves to the next candidate without deciding this one (the caller guards unsaved edits). */
  onSkip?: () => void
  /** Whether another candidate follows this one in the current list. */
  hasNext?: boolean
}) {
  const router = useRouter()
  const fid = (name: string) => `cand-${candidate.id}-${name}`
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const completing = useRef(false)
  const { errors, show, clear } = useFieldErrors()
  const scheduleId = fid("schedule")
  const [allCategories, setAllCategories] = useState<BackendCategory[]>([])
  const [selectedCategoryIds, setSelectedCategoryIds] = useState<number[]>([])
  // Where the API placed the candidate when it was read. The editor sees it
  // and can choose another; changing the address or town drops it.
  const [autoPlace] = useState<LocationValue | null>(() => candidate.lat != null && candidate.lng != null
    ? { address: candidate.address || candidate.venueName || candidate.city || "", lat: candidate.lat, lng: candidate.lng, cityName: candidate.city || undefined }
    : null)
  const [location, setLocation] = useState<LocationValue | null>(autoPlace)

  const [form, setForm] = useState<CandidateForm>(() => ({
    title: candidate.title || "",
    description: candidate.description || "",
    city: candidate.city || "",
    venueName: candidate.venueName || "",
    address: candidate.address || "",
    isFree: candidate.isFree,
    // Editorial, not parsed: an admin ticks this during review, so it starts
    // off unless a previous review of the same candidate already set it.
    isFeatured: candidate.isFeatured === true,
    priceText: candidate.priceText || "",
    ticketUrl: candidate.ticketUrl || "",
    organizerName: candidate.organizerName || "",
    sourceUrl: candidate.sourceUrl || "",
  }))
  const [scheduleRows, setScheduleRows] = useState<ScheduleRow[]>(() => scheduleRowsFromEvent({
    startsAt: candidate.startsAt,
    endsAt: candidate.endsAt,
    isAllDay: candidate.isAllDay,
    occurrences: candidate.occurrences,
  }))
  const [image, setImage] = useState<EventImageValue>({
    imageUrl: candidate.imageUrl || "",
  })

  useEffect(() => {
    let alive = true
    authedFetch("/api/admin/categories")
      .then(async (res) => {
        if (!res.ok || !alive) return
        const cats = (await res.json()) as BackendCategory[]
        if (!alive) return
        setAllCategories(cats)
        const initial: number[] = []
        if (candidate.category) {
          const id = slugToId(candidate.category, cats)
          if (id) initial.push(id)
        }
        if (initial.length > 0) setSelectedCategoryIds(initial)
      })
      .catch(() => undefined)
    return () => { alive = false }
  }, [candidate.category])

  // VEN-04: posters often name only the club ("Oxygene"). If that venue was
  // confirmed on an earlier event, its address is already known — so fill it
  // in rather than making the editor look it up again. Only an unambiguous
  // match is used: with the same name in two towns (VEN-05) nothing is
  // filled, because a silently wrong address is worse than an empty field.
  const [venueFilledFrom, setVenueFilledFrom] = useState<string | null>(null)
  useEffect(() => {
    if (!candidate.venueName || candidate.address) return
    const controller = new AbortController()
    const params = new URLSearchParams({ q: candidate.venueName })
    if (candidate.city) params.set("city", candidate.city)
    authedFetch(`/api/admin/venues/search?${params}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok || controller.signal.aborted) return
        const venues = (await response.json()) as VenueSuggestion[]
        const wanted = candidate.venueName!.trim().toLowerCase()
        const byName = venues.filter((venue) => venue.name.trim().toLowerCase() === wanted)
        const inCity = candidate.city
          ? byName.filter((venue) => venue.cityName.trim().toLowerCase() === candidate.city!.trim().toLowerCase())
          : []
        const match = inCity.length === 1 ? inCity[0] : byName.length === 1 ? byName[0] : null
        if (!match || controller.signal.aborted) return
        // Not setDirty: nothing the editor typed was touched, and an
        // untouched candidate should not start out looking edited.
        setForm((current) => current.address || current.venueName !== (candidate.venueName ?? "")
          ? current
          : { ...current, address: match.address || current.address, city: match.cityName || current.city })
        if (match.lat !== null && match.lng !== null) {
          setLocation((current) => current ?? { address: match.address || match.name, lat: match.lat!, lng: match.lng!, cityName: match.cityName })
        }
        setVenueFilledFrom(match.name)
      })
      .catch(() => undefined)
    return () => controller.abort()
  }, [candidate.venueName, candidate.address, candidate.city])

  const isCreated = candidate._status === "created"
  const isIgnored = candidate._status === "ignored"
  const isPending = !isCreated && !isIgnored
  const [open, setOpen] = useState(alwaysOpen)
  const [dirty, setDirty] = useState(false)
  // Only the caller knows whether losing these edits matters — it is the one
  // that can refuse to switch candidates or warn on leaving the page.
  useEffect(() => { onDirtyChange?.(dirty) }, [dirty, onDirtyChange])
  // A decision clears the edits: they are either in the created event now, or
  // deliberately discarded with the candidate.
  const settle = () => { setDirty(false); onProcessed?.() }
  const proposal = isPending ? candidate._proposal : undefined
  const proposalKey = proposal ? JSON.stringify(proposal) : ""
  const [dismissedProposal, setDismissedProposal] = useState<string | null>(null)
  // A new proposal (after a supplement) opens the card so the editor sees it.
  useEffect(() => { if (proposalKey) setOpen(true) }, [proposalKey])

  function applyProposal(selected: ProposalField[]) {
    if (!proposal) return
    const next: Partial<CandidateForm> = {}
    for (const field of selected) {
      if (field === "isFree") next.isFree = (proposal.isFree ?? null) as boolean | null
      else if (field in form) (next as Record<string, unknown>)[field] = String(proposal[field] ?? "")
    }
    setForm((current) => ({ ...current, ...next }))
    // A point belongs to the place it was found for.
    if ("city" in next || "address" in next || "venueName" in next) setLocation(null)
    if (selected.some((field) => field === "startsAt" || field === "endsAt" || field === "isAllDay" || field === "occurrences")) {
      setScheduleRows(scheduleRowsFromEvent({
        startsAt: selected.includes("startsAt") ? proposal.startsAt ?? candidate.startsAt : candidate.startsAt,
        endsAt: selected.includes("endsAt") ? proposal.endsAt ?? candidate.endsAt : candidate.endsAt,
        isAllDay: selected.includes("isAllDay") ? proposal.isAllDay : candidate.isAllDay,
        occurrences: selected.includes("occurrences") ? proposal.occurrences : candidate.occurrences,
      }))
    }
    if (selected.includes("category") && proposal.category) {
      const id = slugToId(proposal.category, allCategories)
      if (id) setSelectedCategoryIds((current) => [id, ...current.filter((other) => other !== id)])
    }
    setDismissedProposal(proposalKey)
    toast.success("Prijedlog je primijenjen u obrazac", { description: "Provjerite podatke prije kreiranja događaja." })
  }

  const liveMissingFields = [
    !form.title.trim() && "title",
    (!scheduleRows[0]?.date || (!scheduleRows[0].isAllDay && !scheduleRows[0].startTime)) && "startsAt",
    !form.city.trim() && "city",
    selectedCategoryIds.length === 0 && "category",
  ].filter(Boolean) as string[]

  const liveWarnings = candidate.warnings.filter((w) => {
    if (selectedCategoryIds.length > 0 && /kategorij/i.test(w)) return false
    if (form.city.trim() && /grad/i.test(w)) return false
    return true
  })

  function setField<K extends keyof CandidateForm>(key: K, value: CandidateForm[K]) {
    setDirty(true)
    setForm((current) => ({ ...current, [key]: value }))
    if (key === "address" || key === "city" || (key === "venueName" && location === autoPlace && !form.address)) setLocation(null)
  }

  /** A venue the admin confirmed before brings its address, city and — when
   *  it has them — its coordinates (VEN-02). Everything stays editable; this
   *  fills the fields, it does not lock them. */
  function pickVenue(venue: VenueSuggestion) {
    setDirty(true)
    setForm((current) => ({ ...current, venueName: venue.name, address: venue.address || current.address, city: venue.cityName || current.city }))
    setLocation(venue.lat !== null && venue.lng !== null
      ? { address: venue.address || venue.name, lat: venue.lat, lng: venue.lng, cityName: venue.cityName }
      : null)
  }

  function toggleCategory(id: number) {
    setDirty(true)
    setSelectedCategoryIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [id, ...prev]
    )
  }

  let duplicateInput: ReturnType<typeof duplicateCheckInput> | null = null
  try {
    const schedule = scheduleRowsToApi(scheduleRows)
    if (isPending) duplicateInput = duplicateCheckInput({ title: form.title, cityName: location?.cityName || form.city, venueName: form.venueName,
      address: location?.address || form.address, sourceUrl: form.sourceUrl.trim() || null, ...schedule[0], occurrences: candidate.occurrences?.length || scheduleRows.length > 1 ? schedule : undefined })
  } catch { /* Incomplete parsed schedule remains for review. */ }
  // The stored match is about the event as it was read; for one edited into another, the live check above speaks.
  const asRead = form.title.trim() === candidate.title.trim() && (!candidate.startsAt || new Date(duplicateInput?.occurrences?.[0]?.startsAt ?? duplicateInput?.startsAt ?? "").getTime() === new Date(candidate.startsAt).getTime())
  const duplicates = useEventDuplicateCheck(duplicateInput, authedFetch, "/api/admin/duplicates/check", (id) => void completeExisting(id))

  /** Where a "Nedostaje" badge points. Null when that control is not rendered. */
  function missingTarget(field: string): string | null {
    const first = scheduleRows[0]
    const id = field === "title" ? fid("title")
      : field === "city" ? fid("city")
      : field === "category" ? fid("category-first")
      : field === "startsAt" && first ? scheduleFieldId(scheduleId, first.key, first.date ? "start" : "date")
      : null
    return id && document.getElementById(id) ? id : null
  }

  function validate() {
    const found: Record<string, string> = {}
    if (!form.title.trim()) found[fid("title")] = "Unesite naslov događaja."
    Object.assign(found, validateScheduleRows(scheduleRows, scheduleId))
    return found
  }

  async function createEvent(publish = false) {
    if (submitting.current || completing.current) return
    const found = validate()
    if (Object.keys(found).length > 0) { show(found); return }
    submitting.current = true
    setBusy(true)
    try {
      const primaryCategoryId = selectedCategoryIds[0]
      const schedule = scheduleRowsToApi(scheduleRows)
      const first = schedule[0]
      if (!await duplicates.beforeSave({ title: form.title, cityName: location?.cityName || form.city, venueName: form.venueName,
        address: location?.address || form.address, sourceUrl: form.sourceUrl.trim() || null, ...first, occurrences: candidate.occurrences?.length || scheduleRows.length > 1 ? schedule : undefined })) return
      const res = await authedFetch(
        `/api/admin/event-sources/${candidate.sourceId}/create-event`,
        {
          method: "POST",
          body: JSON.stringify({
            candidateIndex: candidate.candidateIndex,
            publish,
            candidate: {
              title: form.title,
              description: form.description,
              startsAt: first.startsAt,
              endsAt: first.endsAt,
              isAllDay: first.isAllDay,
              occurrences: candidate.occurrences?.length || scheduleRows.length > 1 ? schedule : undefined,
              city: location?.cityName || form.city,
              venueName: form.venueName,
              // Picking a location on the map is optional; without that the
              // parsed street address is still the best one we have and must
              // not be dropped on the floor.
              address: (location !== autoPlace && location?.address) || form.address || undefined,
              // null drops the point found automatically, when the editor removed it.
              lat: location?.lat ?? (autoPlace ? null : undefined),
              lng: location?.lng ?? (autoPlace ? null : undefined),
              countyName: location?.countyName,
              regionSlug: location?.regionSlug,
              category: allCategories.find((c) => c.id === primaryCategoryId)?.slug || candidate.category,
              categoryIds: selectedCategoryIds,
              isFree: form.isFree,
              isFeatured: form.isFeatured,
              priceText: form.priceText,
              ticketUrl: form.ticketUrl,
              organizerName: form.organizerName,
              imageUrl: image.imageUrl,
              // null explicitly clears the source URL instead of falling back
              // to the parent source's URL — see admin.service.ts.
              sourceUrl: form.sourceUrl.trim() || null,
            },
          }),
        }
      )
      if (res.ok) {
        const data = await res.json()
        toast.success(publish ? "Događaj kreiran i objavljen" : "Događaj kreiran", {
          action: { label: "Otvori", onClick: () => router.push(`/admin/events/${data.event.id}`) },
        })
        settle()
        onUpdate?.()
      } else {
        toast.error("Greška pri kreiranju", { description: await apiErrorText(res) })
      }
    } catch (error) {
      toast.error("Greška pri kreiranju", { description: error instanceof Error ? error.message : String(error) })
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  /** The candidate is an event we have: what that one lacks is added to it, and the candidate is settled. */
  async function completeExisting(eventId: number) {
    // Not `busy`: a save waiting on the duplicate warning is what this replaces.
    if (completing.current) return
    completing.current = true
    setBusy(true)
    try {
      const { ok, message } = await completeEvent(eventId, { sourceId: Number(candidate.sourceId), candidateIndex: candidate.candidateIndex, candidate: {
        description: form.description, isFree: form.isFree, priceText: form.priceText, ticketUrl: form.ticketUrl, sourceUrl: form.sourceUrl,
        imageUrl: image.imageUrl, venueName: form.venueName, address: form.address,
      } })
      if (!ok) { toast.error("Dopuna nije uspjela", { description: message }); return }
      toast.success(message)
      settle()
      onUpdate?.()
    } finally {
      completing.current = false
      setBusy(false)
    }
  }

  /** Puts an ignored candidate back on the pending list. */
  async function unignoreCandidate() {
    setBusy(true)
    try {
      const res = await authedFetch(
        `/api/admin/event-sources/${candidate.sourceId}/ignore-candidate`,
        { method: "POST", body: JSON.stringify({ candidateIndex: candidate.candidateIndex, undo: true }) }
      )
      if (res.ok) {
        toast.success("Vraćeno na čekanje")
        onUpdate?.()
      } else {
        toast.error("Vraćanje nije uspjelo", { description: await apiErrorText(res) })
      }
    } finally {
      setBusy(false)
    }
  }

  async function ignoreCandidate() {
    setBusy(true)
    try {
      const res = await authedFetch(
        `/api/admin/event-sources/${candidate.sourceId}/ignore-candidate`,
        {
          method: "POST",
          body: JSON.stringify({ candidateIndex: candidate.candidateIndex }),
        }
      )
      if (res.ok) {
        toast.success("Kandidat ignoriran")
        settle()
        onUpdate?.()
      } else {
        toast.error("Greška", { description: await apiErrorText(res) })
      }
    } finally {
      setBusy(false)
    }
  }

  const summaryParts = [
    scheduleRows[0]?.date ? new Date(`${scheduleRows[0].date}T12:00:00`).toLocaleDateString("hr") : null,
    form.city || null,
    candidate.category || null,
  ].filter(Boolean).join(" · ")

  return (
    <Card onInputCapture={duplicates.cancelPending} onChangeCapture={duplicates.cancelPending} className={[isIgnored ? "opacity-50" : "", alwaysOpen ? "overflow-visible" : ""].filter(Boolean).join(" ") || undefined}>
      {/* The header. As the active candidate there is nothing to disclose, so
          it is a heading rather than a button: one fewer click per candidate,
          which over a six-candidate row was six of the fourteen clicks the
          walkthrough measured. */}
      {(() => {
        const Tag = alwaysOpen ? "div" : "button"
        return (
      <Tag
        {...(alwaysOpen ? {} : { type: "button" as const, onClick: () => setOpen((o) => !o) })}
        className={[
          "flex w-full items-start gap-3 px-5 py-4 text-left rounded-t-xl",
          alwaysOpen ? "" : "hover:bg-muted/30 transition-colors",
        ].join(" ")}
      >
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-medium text-sm leading-snug">{candidate.title || "—"}</span>
            {isCreated && candidate._eventId && (
              <span className="text-xs text-success">✓ {candidate._enriched ? "Dopunjen događaj" : "Event"} #{candidate._eventId}</span>
            )}
            {isIgnored && <span className="text-xs text-muted-foreground">Ignorirano</span>}
            {candidate._fromSupplement && isPending && <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary">Novo iz dopune</span>}
            {proposal && dismissedProposal !== proposalKey && <span className="rounded-full bg-accent/20 px-2 py-0.5 text-xs font-semibold text-accent-foreground">Prijedlog izmjena</span>}
            {!isCreated && candidate._existingEventId && (
              <span className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5 text-xs font-semibold text-warning">
                <TriangleAlert className="size-3" aria-hidden />
                Vjerojatno već uvezen
              </span>
            )}
            {liveMissingFields.length > 0 && (
              <span className="text-xs text-warning">nedostaje: {liveMissingFields.join(", ")}</span>
            )}
          </div>
          {summaryParts && (
            <p className="text-xs text-muted-foreground mt-0.5">{summaryParts}</p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <ConfidenceBadge value={candidate.confidence} />
          {!alwaysOpen && (
            <ChevronDown className={["size-4 text-muted-foreground transition-transform", open ? "rotate-180" : ""].join(" ")} />
          )}
        </div>
      </Tag>
        )
      })()}

      <div className="px-5 pb-3">{duplicates.warning}</div>
      {/* Expanded body */}
      {open && <>
      <Separator />
      <CardContent className="flex flex-col gap-4 pt-4">
        <FormErrorSummary errors={errors} />
        {proposal && dismissedProposal !== proposalKey && (
          <ProposalPanel proposal={proposal} current={{ ...form, startsAt: candidate.startsAt, endsAt: candidate.endsAt, isAllDay: candidate.isAllDay, category: candidate.category }}
            onApply={applyProposal} onDismiss={() => setDismissedProposal(proposalKey)} />
        )}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Naslov" htmlFor={fid("title")} required error={errors[fid("title")]}>
            <Input id={fid("title")} value={form.title} disabled={!isPending} aria-required="true" {...fieldA11y(fid("title"), errors)} onChange={(e) => { clear(fid("title")); setField("title", e.target.value) }} />
          </Field>
          <div className="sm:col-span-2">
            <Field label="Raspored">
              <EventScheduleEditor idPrefix={scheduleId} errors={errors} rows={scheduleRows} onChange={(rows) => { clear(...Object.keys(errors).filter((id) => id.startsWith(scheduleId))); setDirty(true); setScheduleRows(rows) }} disabled={!isPending} />
            </Field>
          </div>
          {!isCreated && candidate._existingEventId && (
            <div className="sm:col-span-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 text-sm">
              <TriangleAlert className="size-4 shrink-0 text-warning" aria-hidden />
              <span className="font-semibold text-warning">Vjerojatno već uvezen</span>
              <span className="text-muted-foreground">
                {candidate._existingMatch?.reasons.join(" · ") || "Postoji događaj sličnog naslova i rasporeda."}
              </span>
              <Link
                href={`/admin/events/${candidate._existingEventId}`}
                target="_blank"
                className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
              >
                Event #{candidate._existingEventId}
                <ExternalLink className="size-3" aria-hidden />
              </Link>
              <span className="text-muted-foreground">
                Provjeri prije kreiranja — ako je ovo ipak drugi event, kreiraj ga normalno.
              </span>
              {isPending && candidate._existingMatch?.kind !== "programme" && asRead && (
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void completeExisting(candidate._existingEventId!)}>
                  Dopuni postojeći događaj
                </Button>
              )}
            </div>
          )}
          {Boolean(candidate._fromSource?.length || candidate._alsoAt?.length) && (
            <p className="sm:col-span-2 text-xs text-muted-foreground">
              {candidate._fromSource?.length ? `${candidate._fromSource.map((field) => (field === "city" ? "Grad" : "Mjesto")).join(" i ")} iz postavki izvora, ne sa stranice. ` : ""}
              {candidate._alsoAt?.length ? <>Najavljeno i na: {candidate._alsoAt.map((url, n) => <span key={url}>{n > 0 && ", "}<a className="underline" href={url} target="_blank" rel="noopener noreferrer">{new URL(url).hostname}</a></span>)}</> : null}
            </p>
          )}
          <Field label="Grad" htmlFor={fid("city")}>
            <Input id={fid("city")} value={form.city} disabled={!isPending} onChange={(e) => setField("city", e.target.value)} placeholder="npr. Osijek" />
          </Field>
          <Field label="Lokacija / venue" htmlFor={fid("venue")}>
            <VenueNameInput
              id={fid("venue")}
              value={form.venueName}
              cityName={location?.cityName || form.city}
              disabled={!isPending}
              onChange={(value) => setField("venueName", value)}
              onPick={pickVenue}
            />
          </Field>
          <div className="sm:col-span-2">
            <Field label="Adresa" htmlFor={`address-${candidate.id}`}>
              {venueFilledFrom && (
                <p className="mb-1 text-xs text-muted-foreground">
                  Adresa je popunjena iz spremljenih mjesta ({venueFilledFrom}). Provjerite je prije kreiranja.
                </p>
              )}
              <Input
                id={`address-${candidate.id}`}
                value={form.address}
                disabled={!isPending}
                onChange={(e) => setField("address", e.target.value)}
                placeholder="npr. Kapucinska ulica 41"
              />
            </Field>
          </div>
          <div className="sm:col-span-2">
            <Field label="Precizna lokacija (koordinate)" htmlFor={fid("location")}>
              <LocationAutocomplete
                id={fid("location")}
                value={location}
                onChange={(value) => { setDirty(true); setLocation(value) }}
                disabled={!isPending}
                placeholder="Pretraži adresu ili naziv mjesta…"
                localSuggest={async (q) => {
                  const res = await authedFetch(`/api/admin/venues/search?q=${encodeURIComponent(q)}&city=${encodeURIComponent(form.city)}`)
                  if (!res.ok) return []
                  // The venue search also answers with venues that have an
                  // address but no coordinates; this picker needs a point.
                  const venues = (await res.json()) as { label: string; lat: number | null; lng: number | null; cityName: string }[]
                  return venues.filter((venue): venue is { label: string; lat: number; lng: number; cityName: string } => venue.lat !== null && venue.lng !== null)
                }}
              />
              {isPending && (
                <p className="mt-1 text-xs text-muted-foreground">
                  {location && location === autoPlace
                    ? "Pronađeno automatski. Ako mjesto nije točno, odaberite drugo."
                    : location ? null : (form.address === (candidate.address ?? "") && form.venueName === (candidate.venueName ?? "") && form.city === (candidate.city ?? "") && candidate.locationNote) || "Mjesto na karti sustav će odrediti sam iz adrese i naziva nakon kreiranja."}
                </p>
              )}
            </Field>
          </div>
          <Field label="Organizator" htmlFor={fid("organizer")}>
            <Input id={fid("organizer")} value={form.organizerName} disabled={!isPending} onChange={(e) => setField("organizerName", e.target.value)} />
          </Field>
          <Field label="Cijena" htmlFor={fid("price")}>
            <Input id={fid("price")} value={form.priceText} disabled={!isPending} onChange={(e) => setField("priceText", e.target.value)} placeholder="npr. 8 EUR" />
          </Field>
          <Field label="Ulaznice URL" htmlFor={fid("ticket")}>
            <Input id={fid("ticket")} value={form.ticketUrl} disabled={!isPending} onChange={(e) => setField("ticketUrl", e.target.value)} />
          </Field>
          <Field label="Način naplate" htmlFor={fid("pricing")}>
            <PricingSelect id={fid("pricing")} value={form.isFree} disabled={!isPending} onChange={(v) => setField("isFree", v)} />
          </Field>
          <div className="sm:col-span-2">
            <div className="flex items-center justify-between rounded-lg border border-border p-3">
              <Label htmlFor={fid("featured")} className="mb-0 text-sm">
                Izdvojeno (featured)
              </Label>
              <Switch
                id={fid("featured")}
                checked={form.isFeatured}
                disabled={!isPending}
                onCheckedChange={(v) => setField("isFeatured", v)}
              />
            </div>
          </div>
          <div className="sm:col-span-2">
            <Field label="Opis" htmlFor={fid("description")}>
              <RichTextEditor id={fid("description")} value={form.description} disabled={!isPending} onChange={(value) => setField("description", value)} rows={3} />
            </Field>
          </div>
        </div>

        <div className="rounded-2xl border border-border p-3">
          <EventImagePicker
            value={image}
            onChange={(next) => { setDirty(true); setImage(next) }}
            disabled={!isPending}
            suggestedImageUrl={candidate.imageUrl}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <Label id={fid("categories-label")} className="text-xs text-muted-foreground">Kategorije</Label>
          {allCategories.length > 0 ? (
            <div role="group" aria-labelledby={fid("categories-label")} className="grid grid-cols-2 gap-1">
              {allCategories.map((cat, index) => (
                <label key={cat.id} className="flex cursor-pointer items-center gap-2 text-sm">
                  <input
                    id={index === 0 ? fid("category-first") : undefined}
                    type="checkbox"
                    checked={selectedCategoryIds.includes(cat.id)}
                    disabled={!isPending}
                    onChange={() => toggleCategory(cat.id)}
                    className="size-4 rounded border-border accent-primary"
                  />
                  <span>{cat.name}</span>
                  {selectedCategoryIds[0] === cat.id && (
                    <span className="text-xs text-muted-foreground">(primarna)</span>
                  )}
                </label>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{candidate.category || "—"}</p>
          )}
        </div>

        {(liveMissingFields.length > 0 || liveWarnings.length > 0) && (
          <>
            <Separator />
            <div className="flex flex-col gap-2">
              {liveMissingFields.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs font-medium text-muted-foreground">
                    Nedostaje:
                  </span>
                  {liveMissingFields.map((f) => (
                    <Badge
                      key={f}
                      variant="secondary"
                      className="cursor-pointer rounded-md bg-warning/10 text-warning hover:bg-warning/20"
                      render={
                        <button
                          type="button"
                          title={`Idi na polje: ${MISSING_FIELD_LABELS[f] ?? f}`}
                          onClick={() => {
                            // A field that is not on screen (e.g. the category
                            // list before it loads) is simply left alone.
                            const target = missingTarget(f)
                            if (target) focusFirstInvalid({ [target]: "" })
                          }}
                        />
                      }
                    >
                      {MISSING_FIELD_LABELS[f] ?? f}
                    </Badge>
                  ))}
                </div>
              )}
              {liveWarnings.map((w) => (
                <div
                  key={w}
                  className="flex items-center gap-1.5 text-xs text-destructive"
                >
                  <TriangleAlert className="size-3.5 shrink-0" />
                  {w}
                </div>
              ))}
            </div>
          </>
        )}

        <Field label="URL izvora" htmlFor={fid("sourceUrl")}>
          <div className="flex items-center gap-2">
            <Input
              id={fid("sourceUrl")}
              value={form.sourceUrl}
              disabled={!isPending}
              onChange={(e) => setField("sourceUrl", e.target.value)}
              placeholder="https://…"
            />
            {safeExternalUrl(form.sourceUrl) && (
              <ButtonLink variant="outline"
                size="icon" href={safeExternalUrl(form.sourceUrl) ?? "#"} target="_blank" rel="noreferrer" aria-label="Otvori URL izvora">
                <ExternalLink className="size-4" />
              </ButtonLink>
            )}
          </div>
        </Field>
      </CardContent>

      {isPending && alwaysOpen && (
        <CardFooter
          role="group"
          aria-label="Radnje za kandidata"
          className="sticky bottom-0 z-10 flex-wrap gap-x-4 gap-y-2 rounded-b-xl bg-card shadow-[0_-6px_10px_-8px_rgba(0,0,0,0.25)]"
        >
          <div className="flex min-w-0 flex-1 basis-56 flex-col gap-0.5 text-xs" data-testid="candidate-action-status">
            <span className={Object.keys(errors).length > 0 ? "font-medium text-destructive" : liveMissingFields.length > 0 ? "text-warning" : "text-success"}>
              {Object.keys(errors).length > 0
                ? `Ispravite ${Object.keys(errors).length} ${Object.keys(errors).length === 1 ? "polje" : "polja"}`
                : liveMissingFields.length > 0
                  ? `Nedostaje: ${liveMissingFields.map((f) => MISSING_LABELS[f] ?? f).join(", ")}`
                  : "Obvezna polja su ispunjena"}
            </span>
            {DUPLICATE_VERDICT_TEXT[duplicates.verdict] && (
              <span className={duplicates.verdict === "possible" || duplicates.verdict === "unavailable" ? "text-warning" : "text-muted-foreground"}>
                {DUPLICATE_VERDICT_TEXT[duplicates.verdict]}
              </span>
            )}
            {!hasNext && <span className="text-muted-foreground">Posljednji kandidat na popisu.</span>}
          </div>
          <Button onClick={() => createEvent(false)} disabled={busy} aria-busy={busy}>
            <CalendarPlus data-icon="inline-start" />
            Kreiraj i sljedeći
          </Button>
          <Button variant="outline" onClick={() => createEvent(true)} disabled={busy}>
            <CalendarPlus data-icon="inline-start" />
            Kreiraj i objavi
          </Button>
          {onSkip && (
            <Button variant="ghost" onClick={onSkip} disabled={busy || !hasNext}>
              <SkipForward data-icon="inline-start" />
              Preskoči
            </Button>
          )}
          <Button variant="outline" onClick={ignoreCandidate} disabled={busy}>
            <X data-icon="inline-start" />
            Ignoriraj
          </Button>
        </CardFooter>
      )}

      {isPending && !alwaysOpen && (
        <CardFooter className="gap-2 flex-wrap">
          <Button onClick={() => createEvent(false)} disabled={busy}>
            <CalendarPlus data-icon="inline-start" />
            Kreiraj događaj
          </Button>
          <Button variant="outline" onClick={() => createEvent(true)} disabled={busy}>
            <CalendarPlus data-icon="inline-start" />
            Kreiraj i objavi
          </Button>
          <Button variant="outline" onClick={ignoreCandidate} disabled={busy} className="ml-auto">
            <X data-icon="inline-start" />
            Ignoriraj
          </Button>
        </CardFooter>
      )}

      {isIgnored && (
        <CardFooter>
          <Button variant="outline" onClick={unignoreCandidate} disabled={busy}>
            <Undo2 data-icon="inline-start" />
            Vrati na čekanje
          </Button>
        </CardFooter>
      )}
      </>}
    </Card>
  )
}

const MISSING_LABELS: Record<string, string> = { title: "naslov", startsAt: "datum i vrijeme", city: "grad", category: "kategorija" }
const DUPLICATE_VERDICT_TEXT: Record<string, string> = {
  checking: "Provjera duplikata…",
  possible: "Mogući duplikat — provjerite",
  unavailable: "Provjera duplikata nije dostupna",
  none: "Nema mogućih duplikata",
  idle: "",
}

export type ProposalField = keyof CandidateProposal

const PROPOSAL_LABELS: Record<ProposalField, string> = {
  title: "Naslov", description: "Opis", startsAt: "Početak", endsAt: "Završetak", isAllDay: "Cijeli dan", occurrences: "Termini",
  venueName: "Mjesto", address: "Adresa", city: "Grad", category: "Kategorija", isFree: "Način naplate", priceText: "Cijena",
  ticketUrl: "Ulaznice", organizerName: "Organizator",
}

function proposalValue(field: ProposalField, value: unknown): string {
  if (value === undefined || value === null || value === "") return "—"
  if (field === "isFree") return value === true ? "Besplatno" : value === false ? "Naplata" : "Cijena nije navedena"
  if (field === "isAllDay") return value ? "Da" : "Ne"
  if ((field === "startsAt" || field === "endsAt") && typeof value === "string") {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat("hr-HR", { timeZone: "Europe/Zagreb", dateStyle: "medium", timeStyle: "short" }).format(date)
  }
  if (field === "occurrences" && Array.isArray(value)) return `${value.length} termina`
  const text = String(value)
  return text.length > 160 ? `${text.slice(0, 159)}…` : text
}

/** Field-by-field review of a supplemental parse; only ticked fields reach the form (EVT-08). */
export function ProposalPanel({ proposal, current, onApply, onDismiss, note }: {
  proposal: CandidateProposal
  current: Record<string, unknown>
  onApply: (fields: ProposalField[]) => void
  onDismiss: () => void
  note?: string
}) {
  const fields = (Object.keys(PROPOSAL_LABELS) as ProposalField[]).filter((field) => proposal[field] !== undefined)
  const [selected, setSelected] = useState<ProposalField[]>(fields)
  return (
    <section aria-label="Prijedlog izmjena iz dopune" className="flex flex-col gap-3 rounded-lg border border-accent/40 bg-accent/10 p-3">
      <div>
        <p className="text-sm font-semibold">Prijedlog izmjena iz dopune</p>
        <p className="text-xs text-muted-foreground">Ništa nije promijenjeno. Označite polja koja želite preuzeti — ostala polja i vaše izmjene ostaju kakve jesu.</p>
        {note && <p className="mt-1 text-xs text-muted-foreground">{note}</p>}
      </div>
      <ul className="flex flex-col gap-2">
        {fields.map((field) => (
          <li key={field}>
            <label className="flex cursor-pointer items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1 size-4 accent-primary" checked={selected.includes(field)}
                onChange={(event) => setSelected((current) => event.target.checked ? [...current, field] : current.filter((item) => item !== field))} />
              <span className="min-w-0 flex-1">
                <span className="font-medium">{PROPOSAL_LABELS[field]}</span>
                <span className="block break-words text-xs text-muted-foreground">Sada: {proposalValue(field, current[field])}</span>
                <span className="block break-words text-xs">Prijedlog: <strong>{proposalValue(field, proposal[field])}</strong></span>
              </span>
            </label>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" onClick={() => onApply(selected)} disabled={!selected.length}>Primijeni odabrano ({selected.length})</Button>
        <Button type="button" size="sm" variant="ghost" onClick={onDismiss}>Zanemari prijedlog</Button>
      </div>
    </section>
  )
}
