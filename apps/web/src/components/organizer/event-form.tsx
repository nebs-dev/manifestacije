"use client"

import { RichTextEditor } from "@/components/rich-text-editor"
import { PricingSelect } from "@/components/pricing-select"

import { duplicateCheckInput, useEventDuplicateCheck } from "@/components/event-duplicate-warning"
import { FormEvent, useEffect, useRef, useState, type ReactNode } from "react"
import { useRouter } from "next/navigation"
import { toast } from "sonner"
import { trackEvent } from "@/lib/analytics"
import { X } from "lucide-react"
import { API_URL } from "@/lib/api"
import { orgFetch, type Category } from "@/lib/organizer/api"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Label } from "@/components/ui/label"
import { FieldError, RequiredMark } from "@/components/ui/field"
import { FormErrorSummary } from "@/components/ui/form-error-summary"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { LocationAutocomplete, type LocationValue } from "@/components/ui/location-autocomplete"
import { EventImagePicker, type EventImageValue } from "@/components/admin/event-image-picker"
import { SourceImageChoices, type IntakeSource } from "@/components/ai-intake/source-image-choices"
import { linkIntakeEvent } from "@/lib/ai-intake/api"
import { EventScheduleEditor, resolveFirstScheduleError, scheduleRowsFromEvent, scheduleRowsToApi, validateScheduleRows, type ScheduleRow } from "@/components/event-schedule-editor"
import { errorIdFor, fieldA11y, saveFailure, useFieldErrors } from "@/lib/form-validation"
import { UNSAVED_CHANGES_MESSAGE, useDirtyTracker, useUnsavedChangesGuard } from "@/lib/use-unsaved-changes-guard"
import { buildOrganizerEventBody, invalidLegacyUrl, organizerUrlErrors } from "@/lib/organizer/event-form-model"

export type EventData = {
  title?: string
  description?: string
  startsAt?: string
  endsAt?: string
  isAllDay?: boolean
  occurrences?: Array<{ id?: number; startsAt: string; endsAt?: string | null; isAllDay?: boolean }>
  cityId?: number
  cityName?: string
  categoryId?: number
  categoryIds?: number[]
  venueName?: string
  address?: string | null
  lat?: number | null
  lng?: number | null
  /** Why the place could not be found without a person (AI-first review). */
  locationNote?: string | null
  isFree?: boolean | null
  priceText?: string | null
  ticketUrl?: string | null
  sourceUrl?: string | null
  imageUrl?: string | null
}

/** A labelled control. `htmlFor` ties the visible label to the control; for a
 *  group of controls (no single input) it renders a plain heading instead. */
/** DOM ids: error keys are the ids of the controls they belong to. */
const ID = {
  title: "organizer-title", description: "organizer-description", schedule: "organizer-schedule", venue: "organizer-venue", location: "organizer-location",
  categories: "organizer-category-first", price: "organizer-price", ticketUrl: "organizer-ticket-url", sourceUrl: "organizer-source-url",
  confirmDate: "organizer-confirm-date",
} as const

/** Existing API messages that name a field (EventsService / EventRevisionsService). */
const SERVER_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/Naziv i opis|naziv događaja/i, ID.title],
  [/kategorij/i, ID.categories],
  [/Nepoznat grad/, ID.location],
  [/termin|Neispravan datum|Završetak|Vrijeme završetka/i, `${ID.schedule}-first`],
]

/** Where a prefilled value came from, in AI-first review. */
export type FieldHint = "extracted" | "uncertain" | "missing"
export type FieldHintKey = "title" | "description" | "schedule" | "venue" | "location" | "categories" | "price" | "ticketUrl"

const HINT_TEXT: Record<FieldHint, string> = { extracted: "Iz izvora", uncertain: "Provjerite", missing: "Nije pronađeno" }
const HINT_CLASS: Record<FieldHint, string> = {
  extracted: "bg-emerald-50 text-emerald-800 ring-emerald-200 dark:bg-emerald-950 dark:text-emerald-200 dark:ring-emerald-900",
  uncertain: "bg-amber-50 text-amber-900 ring-amber-200 dark:bg-amber-950 dark:text-amber-200 dark:ring-amber-900",
  missing: "bg-muted text-muted-foreground ring-border",
}

export function FieldHintBadge({ hint }: { hint?: FieldHint }) {
  if (!hint) return null
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ${HINT_CLASS[hint]}`}>{HINT_TEXT[hint]}</span>
}

function Field({ label, htmlFor, required, error, groupId, hint, children }: {
  label: string
  htmlFor?: string
  required?: boolean
  error?: string
  groupId?: string
  hint?: FieldHint
  children: React.ReactNode
}) {
  return (
    <div role={groupId ? "group" : undefined} aria-labelledby={groupId} className="flex flex-col gap-1.5">
      {htmlFor
        ? <div className="flex flex-wrap items-center gap-2"><Label htmlFor={htmlFor}>{label}{required && <RequiredMark />}</Label><FieldHintBadge hint={hint} /></div>
        : <div id={groupId} className="flex items-center gap-2 text-sm leading-none font-medium">{label}{required && <RequiredMark />}<FieldHintBadge hint={hint} /></div>}
      {children}
      {error && htmlFor && <FieldError id={errorIdFor(htmlFor)}>{error}</FieldError>}
    </div>
  )
}

function ClearableInput({ id, name, value, onChange, placeholder, inputMode, clearLabel, describedBy, invalid }: {
  id?: string
  describedBy?: string
  invalid?: boolean
  name: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  inputMode?: "url"
  clearLabel: string
}) {
  return (
    <div className="flex gap-2">
      {/* type="text": type="url" made the browser refuse to submit the whole
          form when a stored legacy value (e.g. "racesmanager") was present. */}
      <Input id={id} name={name} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} inputMode={inputMode} autoComplete="off" aria-describedby={describedBy} aria-invalid={invalid || undefined} />
      {value && (
        <Button type="button" variant="outline" size="icon" aria-label={clearLabel} title={clearLabel} onClick={() => onChange("")}>
          <X className="size-4" />
        </Button>
      )}
    </div>
  )
}

function LegacyUrlWarning({ value, initial, allowContactLinks = false }: { value: string; initial?: string | null; allowContactLinks?: boolean }) {
  if (!invalidLegacyUrl(value, initial, allowContactLinks)) return null
  return (
    <p className="text-xs text-destructive">
      Spremljena poveznica nije valjana i ne prikazuje se na stranici. Ispravite je ili je obrišite gumbom ×.
    </p>
  )
}

/**
 * AI-first review of one extracted event: the same form, prefilled, with where
 * each value came from, an explicit date confirmation when the date was not
 * certain, and the submission sent to the intake (so the event stays linked
 * to its source) instead of the plain create endpoint.
 */
export type AiReviewOptions = {
  prelude?: ReactNode
  hints?: Partial<Record<FieldHintKey, FieldHint>>
  categorySlug?: string
  confirmDate?: boolean
  submit: (body: Record<string, unknown>) => Promise<{ ok: true; message: string } | { ok: false; message: string }>
  doneHref: string
}

/** `source`: what the person sent to AI-first creation, when they complete the event by hand after it. */
export function OrganizerEventForm({ eventId, initial, published = false, ai, source }: { eventId?: number; initial?: EventData; published?: boolean; ai?: AiReviewOptions; source?: IntakeSource }) {
  const router = useRouter()
  const [dateConfirmed, setDateConfirmed] = useState(!ai?.confirmDate)
  const initialCategorySlug = useRef(ai?.categorySlug)
  const [categories, setCategories] = useState<Category[]>([])
  const [categoryIds, setCategoryIds] = useState<number[]>(
    initial?.categoryIds?.length ? initial.categoryIds : initial?.categoryId ? [initial.categoryId] : []
  )
  const [isFree, setIsFree] = useState<boolean | null>(initial?.isFree ?? null)
  const [location, setLocation] = useState<LocationValue | null>(null)
  // Typed without choosing from the list: saved as the address, and the API finds its place on the map.
  const [addressText, setAddressText] = useState("")
  const savedAddress = initial?.address ?? initial?.venueName ?? null
  const [image, setImage] = useState<EventImageValue>({
    imageUrl: initial?.imageUrl ?? "",
  })
  const [priceText, setPriceText] = useState(initial?.priceText ?? "")
  const [ticketUrl, setTicketUrl] = useState(initial?.ticketUrl ?? "")
  const [sourceUrl, setSourceUrl] = useState(initial?.sourceUrl ?? "")
  const [title, setTitle] = useState(initial?.title || "")
  const [description, setDescription] = useState(initial?.description ?? "")
  const [venueName, setVenueName] = useState(initial?.venueName || "")
  const [loading, setLoading] = useState(false)
  const occurrenceBacked = Boolean(initial?.occurrences?.length)
  const [scheduleRows, setScheduleRows] = useState<ScheduleRow[]>(() => scheduleRowsFromEvent({
    startsAt: initial?.startsAt,
    endsAt: initial?.endsAt,
    isAllDay: initial?.isAllDay,
    occurrences: initial?.occurrences,
  }))

  const { errors, show, clear } = useFieldErrors()
  const submitting = useRef(false)
  const { dirty, markClean } = useDirtyTracker({ title, description, venueName, location, addressText, categoryIds, isFree, priceText, ticketUrl, sourceUrl, image, scheduleRows })
  const { release } = useUnsavedChangesGuard(dirty)
  const A = (id: string, describedBy?: string) => fieldA11y(id, errors, describedBy)

  let duplicateInput = null
  try {
    const schedule = scheduleRowsToApi(scheduleRows)
    if (!eventId) duplicateInput = duplicateCheckInput({ title, venueName, cityName: location?.cityName ?? initial?.cityName, address: location?.address ?? initial?.address ?? undefined, sourceUrl,
      ...schedule[0], occurrences: scheduleRows.length > 1 ? schedule : undefined })
  } catch { /* Incomplete schedule. */ }
  const duplicates = useEventDuplicateCheck(duplicateInput, orgFetch, "/api/organizer/duplicates/check")

  useEffect(() => {
    fetch(`${API_URL}/api/public/categories`)
      .then((r) => r.json())
      .then((list: Category[]) => {
        setCategories(list)
        // The model's category, when the taxonomy has it; the person can change it.
        if (initialCategorySlug.current) {
          const match = list.find((c) => c.slug === initialCategorySlug.current)
          if (match) setCategoryIds((prev) => (prev.length ? prev : [match.id]))
        }
      })
      .catch(() => {})
  }, [])

  function toggleCategory(id: number) {
    clear(ID.categories)
    setCategoryIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [id, ...prev])
  }

  /** The rules the API applies on this path today, reported per field. */
  // The API demands a description and a category only for edits to a
  // published event (a revision); a new submission without a category gets
  // "Ostalo" on the server, so the form does not demand one there either.
  const descriptionRequired = Boolean(eventId && published)
  const categoryRequired = descriptionRequired
  function validate() {
    const found: Record<string, string> = {}
    if (!title.trim()) found[ID.title] = "Unesite naziv događaja."
    // The API demands a description only for edits to a published event.
    if (descriptionRequired && !description.trim()) found[ID.description] = "Unesite opis događaja."
    Object.assign(found, validateScheduleRows(scheduleRows, ID.schedule))
    if (categoryRequired && categoryIds.length === 0) found[ID.categories] = "Odaberite barem jednu kategoriju."
    const urls = organizerUrlErrors({ ticketUrl, sourceUrl }, initial)
    if (urls.ticketUrl) found[ID.ticketUrl] = urls.ticketUrl
    if (urls.sourceUrl) found[ID.sourceUrl] = urls.sourceUrl
    if (!dateConfirmed) found[ID.confirmDate] = "Potvrdite da su datum i vrijeme točni."
    return found
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (submitting.current) return
    const found = validate()
    if (Object.keys(found).length > 0) { show(found); return }
    submitting.current = true
    setLoading(true)
    try {
      const form = new FormData(e.currentTarget)
      const primaryCategoryId = categoryIds[0]
      const schedule = scheduleRowsToApi(scheduleRows)
      const body = {
        title,
        description,
        ...buildOrganizerEventBody({
          schedule,
          sendOccurrences: occurrenceBacked || scheduleRows.length > 1,
          isFree,
          priceText,
          ticketUrl,
          sourceUrl,
          imageUrl: image.imageUrl,
        }),
        // A new event keeps the prefilled place (AI-first) until the person picks another.
        cityName: location?.cityName || (!eventId ? initial?.cityName : undefined) || undefined,
        categoryId: primaryCategoryId,
        categoryIds: categoryIds.length ? categoryIds : undefined,
        venueName: String(form.get("venueName") || "") || (eventId && initial?.venueName ? "" : undefined),
        ...(location ? { address: location.address, lat: location.lat || undefined, lng: location.lng || undefined }
          : addressText.trim() ? { address: addressText.trim() }
          : !eventId && initial?.address ? { address: initial.address, lat: initial.lat ?? undefined, lng: initial.lng ?? undefined } : {}),
      }
      if (!eventId && !await duplicates.beforeSave(body)) return
      if (ai) {
        const outcome = await ai.submit(body)
        if (!outcome.ok) { toast.error("Događaj nije spremljen", { description: outcome.message }); return }
        markClean()
        trackEvent({ name: "submit_event_completed", params: { method: "ai", event_count: 1 } })
        toast.success(outcome.message)
        await release()
        router.push(ai.doneHref)
        return
      }
      const res = eventId
        ? await orgFetch(`/api/organizer/events/${eventId}`, { method: "PUT", body: JSON.stringify(body) })
        : await orgFetch("/api/organizer/events", { method: "POST", body: JSON.stringify(body) })
      if (!res.ok) {
        const failure = await saveFailure(res, SERVER_RULES)
        if (failure.inline) show(resolveFirstScheduleError(failure.inline, scheduleRows, ID.schedule))
        else toast.error("Greška", { description: failure.text })
        return
      }
      if (!eventId && source) {
        const created = (await res.json().catch(() => null)) as { id?: number } | null
        if (created?.id) await linkIntakeEvent(source.channel, source.view.id, created.id)
      }
      markClean()
      if (!eventId) trackEvent({ name: "submit_event_completed", params: { method: "manual" } })
      toast.success(eventId && published ? "Izmjene su poslane na pregled. Trenutačno objavljena verzija ostaje vidljiva." : eventId ? "Događaj ažuriran" : "Događaj poslan na pregled")
      await release()
      router.push("/organizer/events")
    } catch {
      toast.error("Greška pri spajanju na server")
    } finally {
      submitting.current = false
      setLoading(false)
    }
  }

  async function cancel() {
    if (dirty && !window.confirm(UNSAVED_CHANGES_MESSAGE)) return
    markClean()
    await release()
    router.push(ai?.doneHref ?? "/organizer/events")
  }

  return (
    <form id="event-form" noValidate onInputCapture={duplicates.cancelPending} onChangeCapture={duplicates.cancelPending} onSubmit={submit} className="group/organizer-form flex flex-col gap-6 [&_:is(input,textarea,select,button,a,[contenteditable=true])]:scroll-mb-24">
      <FormErrorSummary errors={errors} />
      {ai?.prelude}
      {duplicates.warning}
      <p className="-mb-2 text-xs text-muted-foreground"><span aria-hidden className="text-destructive">*</span> označava obavezno polje.</p>
      {/* Locked from submit until the server answers: a change made during a
          save never reached the server and was then lost when the page moved
          on. display:contents keeps the layout; the duplicate warning stays
          outside so its Continue/Cancel buttons remain usable. */}
      <fieldset disabled={loading} aria-busy={loading} className="contents">
      {/* D-4: the poster first. Organizers usually have one, and it tells the
          reviewer most of what the fields below repeat. */}
      <Card>
        <CardHeader>
          <CardTitle>Plakat ili slika</CardTitle>
          <CardDescription>Neobavezno, ali preporučeno: dodajte plakat ili fotografiju događaja.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {source && <SourceImageChoices source={source} current={image.imageUrl} onChoose={(imageUrl) => setImage({ imageUrl })} />}
          <EventImagePicker
            value={image}
            onChange={setImage}
            hideUrlField
            uploadPath="/api/organizer/uploads/event-image"
            uploadFetch={orgFetch}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Osnovni podaci</CardTitle>
          <CardDescription>{published ? "Izmjene se šalju na pregled. Trenutačno objavljena verzija ostaje vidljiva do odobrenja." : "Podaci su usklađeni s admin unosom."}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Field label="Naziv događaja" htmlFor={ID.title} required error={errors[ID.title]} hint={ai?.hints?.title}>
            <Input id={ID.title} name="title" value={title} onChange={e => { clear(ID.title); setTitle(e.target.value) }} placeholder="npr. Jazz večer u Galeriji" aria-required="true" {...A(ID.title)} />
          </Field>
          <Field label="Opis" htmlFor={ID.description} required={descriptionRequired} error={errors[ID.description]} hint={ai?.hints?.description}>
            <RichTextEditor id={ID.description} name="description" value={description} onChange={(value) => { clear(ID.description); setDescription(value) }} rows={5} placeholder="Opišite događaj…"
              required={descriptionRequired} invalid={Boolean(errors[ID.description])} describedBy={errors[ID.description] ? errorIdFor(ID.description) : undefined} />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Vrijeme i lokacija</CardTitle></CardHeader>
        <CardContent className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <Field label="Raspored" groupId="organizer-schedule-label" hint={ai?.hints?.schedule}>
              <EventScheduleEditor idPrefix={ID.schedule} errors={errors} rows={scheduleRows} onChange={(rows) => { clear(...Object.keys(errors).filter((id) => id.startsWith(ID.schedule))); setScheduleRows(rows) }} />
            </Field>
            {ai?.confirmDate && (
              <div className="mt-3 flex flex-col gap-1">
                <label className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-800 dark:bg-amber-950">
                  <input id={ID.confirmDate} type="checkbox" checked={dateConfirmed} onChange={(e) => { clear(ID.confirmDate); setDateConfirmed(e.target.checked) }}
                    className="mt-0.5 size-4 accent-primary" {...A(ID.confirmDate)} />
                  <span>Provjerio/la sam datum i vrijeme. Izvor ih ne navodi jasno{ai.hints?.schedule === "missing" ? " ili ih nismo pronašli" : ""}, pa ih potvrdite ili ispravite.</span>
                </label>
                {errors[ID.confirmDate] && <FieldError id={errorIdFor(ID.confirmDate)}>{errors[ID.confirmDate]}</FieldError>}
              </div>
            )}
          </div>
          <Field label="Naziv mjesta / dvorane" htmlFor={ID.venue} hint={ai?.hints?.venue}>
            <Input id={ID.venue} name="venueName" value={venueName} onChange={e => setVenueName(e.target.value)} placeholder="npr. Galerija Waldinger" />
          </Field>
          <div className="sm:col-span-2">
            <Field label="Precizna lokacija" htmlFor={ID.location} hint={ai?.hints?.location}>
              <LocationAutocomplete
                id={ID.location}
                value={location}
                text={addressText}
                onChange={(value) => { setLocation(value); setAddressText("") }}
                onTextChange={(text) => { setLocation(null); setAddressText(text) }}
                placeholder="Pretraži adresu ili naziv mjesta…"
              />
              {!location && !addressText && (savedAddress || (!eventId && initial?.cityName)) && (
                <p className="mt-1 text-xs text-muted-foreground">
                  Trenutno: {[savedAddress, !eventId ? initial?.cityName : undefined].filter(Boolean).join(", ")}
                  {initial?.lat != null && initial.lng != null ? " · pronađeno na karti" : initial?.locationNote ? ` · ${initial.locationNote}` : " · mjesto na karti odredit ćemo nakon spremanja"}
                </p>
              )}
            </Field>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle id="organizer-categories-label" className="flex items-center gap-2">Kategorije{categoryRequired && <RequiredMark />}<FieldHintBadge hint={ai?.hints?.categories} /></CardTitle>
          <CardDescription>Odaberite jednu ili više.</CardDescription>
        </CardHeader>
        <CardContent>
          {/* Chips are labels around a visible native checkbox: one tab stop
              each, Space toggles, the checked state is announced, and both
              the box and the name are clickable. */}
          <div role="group" aria-labelledby="organizer-categories-label" className="flex flex-wrap gap-2">
            {categories.map((cat, index) => {
              const checked = categoryIds.includes(cat.id)
              return (
                <label key={cat.id} className={`inline-flex cursor-pointer select-none items-center gap-2 rounded-full border px-3 py-1.5 text-sm transition-colors pointer-coarse:min-h-11 ${checked ? "border-primary bg-primary/10 font-medium" : "border-input bg-background hover:bg-muted"}`}>
                  <input
                    id={index === 0 ? ID.categories : undefined}
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleCategory(cat.id)}
                    className="size-4 rounded border-input accent-primary"
                    {...(index === 0 ? A(ID.categories) : {})}
                  />
                  <span>{cat.name}</span>
                  {categoryIds[0] === cat.id && <span className="text-xs text-muted-foreground">(primarna)</span>}
                </label>
              )
            })}
          </div>
          {errors[ID.categories] && <FieldError id={errorIdFor(ID.categories)} className="mt-2">{errors[ID.categories]}</FieldError>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Ulaznice i cijena</CardTitle></CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Field label="Način naplate" htmlFor="organizer-pricing" hint={ai?.hints?.price}>
            <PricingSelect id="organizer-pricing" value={isFree} onChange={setIsFree} priceInputId={ID.price} />
          </Field>
          <Field label="Cijena (tekst, neobavezno)" htmlFor={ID.price}>
            <ClearableInput id={ID.price} name="priceText" value={priceText} onChange={setPriceText} placeholder="npr. 10 EUR" clearLabel="Obriši cijenu" />
          </Field>
          <Field label="Link za ulaznice" htmlFor={ID.ticketUrl} error={errors[ID.ticketUrl]} hint={ai?.hints?.ticketUrl}>
            <ClearableInput id={ID.ticketUrl} name="ticketUrl" value={ticketUrl} onChange={(v) => { clear(ID.ticketUrl); setTicketUrl(v) }} placeholder="https://…" inputMode="url" clearLabel="Obriši poveznicu za ulaznice"
              invalid={Boolean(errors[ID.ticketUrl])} describedBy={errors[ID.ticketUrl] ? errorIdFor(ID.ticketUrl) : undefined} />
            <LegacyUrlWarning value={ticketUrl} initial={initial?.ticketUrl} allowContactLinks />
          </Field>
          <Field label="Dodaj poveznicu na događaj" htmlFor={ID.sourceUrl} error={errors[ID.sourceUrl]}>
            <ClearableInput id={ID.sourceUrl} name="sourceUrl" value={sourceUrl} onChange={(v) => { clear(ID.sourceUrl); setSourceUrl(v) }} placeholder="https://…" inputMode="url" clearLabel="Obriši poveznicu na događaj"
              invalid={Boolean(errors[ID.sourceUrl])} describedBy={errors[ID.sourceUrl] ? errorIdFor(ID.sourceUrl) : undefined} />
            <LegacyUrlWarning value={sourceUrl} initial={initial?.sourceUrl} />
          </Field>
        </CardContent>
      </Card>

      {/* D-4: the primary action stays in reach while scrolling a long form.
          Sticky (not fixed) so it never leaves the form, and static on a
          touch screen while a field has focus, so it cannot sit on top of the
          field or above the on-screen keyboard. */}
      <div role="group" aria-label="Radnje obrasca" className="sticky bottom-0 z-10 -mx-1 flex gap-3 border-t border-border bg-background/95 px-1 py-3 backdrop-blur supports-[backdrop-filter]:bg-background/80 pointer-coarse:group-has-[:is(input:not([type=checkbox]),textarea,[contenteditable=true]):focus]/organizer-form:static">
        <Button type="submit" disabled={loading}>
          {loading ? "Slanje…" : eventId ? "Spremi promjene" : ai ? "Pošalji događaj" : "Pošalji na pregled"}
        </Button>
        <Button type="button" variant="outline" onClick={cancel}>
          Odustani
        </Button>
      </div>
      </fieldset>
    </form>
  )
}
