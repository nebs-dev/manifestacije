"use client"

import { RichTextEditor } from "@/components/rich-text-editor"
import { PricingSelect } from "@/components/pricing-select"

import { useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { Save } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldError, FieldGroup, FieldLabel, FieldTitle, RequiredMark } from "@/components/ui/field"
import { FormErrorSummary } from "@/components/ui/form-error-summary"
import { Switch } from "@/components/ui/switch"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { EventImagePicker, type EventImageValue } from "@/components/admin/event-image-picker"
import { SourceImageChoices, type IntakeSource } from "@/components/ai-intake/source-image-choices"
import { linkIntakeEvent } from "@/lib/ai-intake/api"
import { authedFetch } from "@/lib/admin/api"
import { zagrebDateKey } from "@/lib/event-end"
import { EVENT_STATUS_OPTIONS, toApiEventStatus } from "@/lib/admin/status"
import type { AdminOrganizer, EventStatus } from "@/lib/admin/types"
import { completeEvent } from "@/lib/admin/complete-event"
import { duplicateCheckInput, useEventDuplicateCheck } from "@/components/event-duplicate-warning"
import { EventScheduleEditor, emptyScheduleRow, scheduleRowsToApi, validateScheduleRows, resolveFirstScheduleError, type ScheduleRow } from "@/components/event-schedule-editor"
import { errorIdFor, fieldA11y, saveFailure, useFieldErrors } from "@/lib/form-validation"
import { UNSAVED_CHANGES_MESSAGE, useDirtyTracker, useUnsavedChangesGuard } from "@/lib/use-unsaved-changes-guard"

/** DOM ids: error keys are the ids of the controls they belong to. */
const ID = {
  title: "event-title", description: "event-description", schedule: "event-schedule", repeat: "repeat-weekly", repeatUntil: "event-repeat-until",
  city: "event-city", cityName: "event-city-name", venue: "event-venue", address: "event-address", categories: "event-category-first",
  organizer: "event-organizer", status: "event-status", price: "event-price", ticketUrl: "event-ticket-url", sourceUrl: "event-source-url",
} as const

/** Existing API messages that name a field (see AdminService / EventsService). */
const SERVER_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/naziv događaja/i, ID.title],
  [/Lokacija nije mapirana|Unknown cityId/, ID.city],
  [/Unknown organizerId/, ID.organizer],
  [/Datum ponavljanja|Neispravan datum ponavljanja/, ID.repeatUntil],
  [/Tjedno ponavljanje/, ID.repeat],
  [/termin|Neispravan datum|Završetak|Vrijeme završetka|startsAt/i, `${ID.schedule}-first`],
]

type Category = { id: number; name: string; slug: string }
type City = { id: number; name: string }
type Region = { counties?: { cities?: City[] }[] }

/**
 * `source`: an AI-first submission the editor completes by hand (after a
 * failure, or by choice). Its text, link and first image start the form; every
 * image it holds stays on offer as the event image.
 */
export function EventCreateForm({ source }: { source?: IntakeSource } = {}) {
  const router = useRouter()
  const [categories, setCategories] = useState<Category[]>([])
  const [cities, setCities] = useState<City[]>([])
  const [organizers, setOrganizers] = useState<AdminOrganizer[]>([])
  const [categoryIds, setCategoryIds] = useState<number[]>([])
  const [saving, setSaving] = useState(false)
  const [scheduleRows, setScheduleRows] = useState<ScheduleRow[]>([emptyScheduleRow()])
  const [form, setForm] = useState({
    title: "",
    description: source?.view.text ?? "",
    cityId: "",
    cityName: "",
    organizerId: "",
    venueName: "",
    address: "",
    repeatWeekly: false,
    repeatWeeklyUntil: "",
    isFree: null as boolean | null,
    priceText: "",
    ticketUrl: "",
    sourceUrl: source?.view.sourceUrl ?? "",
    status: "draft" as EventStatus,
  })
  const [image, setImage] = useState<EventImageValue>({ imageUrl: source?.view.images[0] ?? source?.view.keptImages?.find(Boolean) ?? "" })
  const { errors, show, clear } = useFieldErrors()
  const submitting = useRef(false)
  const { dirty, markClean } = useDirtyTracker({ form, categoryIds, scheduleRows, image })
  const { release } = useUnsavedChangesGuard(dirty)
  // Read when the success toast's action is clicked, not when it was made.
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty
  const A = (id: string, describedBy?: string) => fieldA11y(id, errors, describedBy)
  const E = (id: string) => errors[id] ? <FieldError id={errorIdFor(id)}>{errors[id]}</FieldError> : null

  let duplicateInput = null
  try {
    const schedule = scheduleRowsToApi(scheduleRows)
    duplicateInput = duplicateCheckInput({ ...form, cityId: form.cityId ? Number(form.cityId) : undefined, ...schedule[0], occurrences: scheduleRows.length > 1 ? schedule : undefined,
      repeatWeeklyUntil: form.repeatWeekly && form.repeatWeeklyUntil ? new Date(form.repeatWeeklyUntil).toISOString() : undefined })
  } catch { /* Incomplete schedule: check once a real date/time is available. */ }
  const duplicates = useEventDuplicateCheck(duplicateInput, authedFetch, "/api/admin/duplicates/check", (id) => void completeExisting(id))

  useEffect(() => {
    let alive = true
    Promise.all([
      authedFetch("/api/admin/categories").then((res) => res.ok ? res.json() : []),
      authedFetch("/api/admin/organizers").then((res) => res.ok ? res.json() : []),
      authedFetch("/api/admin/regions").then((res) => res.ok ? res.json() : []),
    ]).then(([cats, orgs, regions]: [Category[], AdminOrganizer[], Region[]]) => {
      if (!alive) return
      setCategories(cats)
      setOrganizers(orgs)
      setCities(regions.flatMap((region) => region.counties?.flatMap((county) => county.cities || []) || []).sort((a, b) => a.name.localeCompare(b.name, "hr")))
    }).catch(() => undefined)
    return () => { alive = false }
  }, [])

  const fieldIds: Partial<Record<keyof typeof form, string[]>> = {
    title: [ID.title], description: [ID.description], cityId: [ID.city], cityName: [ID.city], status: [ID.city], repeatWeekly: [ID.repeat, ID.repeatUntil, ID.schedule],
    repeatWeeklyUntil: [ID.repeatUntil],
  }
  function update<K extends keyof typeof form>(key: K, value: (typeof form)[K]) {
    clear(...(fieldIds[key] ?? []))
    setForm((prev) => ({ ...prev, [key]: value }))
  }

  /** The same rules the API applies today, reported per field. */
  function validate() {
    const found: Record<string, string> = {}
    if (!form.title.trim()) found[ID.title] = "Unesite naziv događaja."
    const scheduleErrors = validateScheduleRows(scheduleRows, ID.schedule)
    Object.assign(found, scheduleErrors)
    if (form.repeatWeekly && scheduleRows.length !== 1) found[ID.repeat] = "Tjedno ponavljanje podržava samo jedan početni termin."
    if (form.repeatWeekly) {
      if (!form.repeatWeeklyUntil) found[ID.repeatUntil] = "Odaberite do kojeg datuma se događaj ponavlja."
      else if (Object.keys(scheduleErrors).length === 0 && scheduleRows.length === 1) {
        const first = scheduleRowsToApi(scheduleRows)[0]
        // Calendar days in Zagreb: the last day is included, so the start day itself is allowed.
        if (form.repeatWeeklyUntil < zagrebDateKey(new Date(first.startsAt))) found[ID.repeatUntil] = "Datum ponavljanja ne smije biti prije početka."
      }
    }
    // Publishing needs a place the API can map to a region (assertPublishableLocation).
    if (form.status === "published" && !form.cityId && !form.cityName.trim()) found[ID.city] = "Za objavu odaberite grad ili upišite novi grad."
    return found
  }

  async function completeExisting(eventId: number) {
    const { ok, message } = await completeEvent(eventId, {
      description: form.description || undefined, isFree: form.isFree ?? undefined, priceText: form.priceText || undefined, ticketUrl: form.ticketUrl || undefined,
      sourceUrl: form.sourceUrl || undefined, imageUrl: image.imageUrl || undefined, venueName: form.venueName || undefined, address: form.address || undefined,
    })
    if (!ok) { toast.error("Dopuna nije uspjela", { description: message }); return }
    if (source) await linkIntakeEvent(source.channel, source.view.id, eventId)
    toast.success(message)
    await release()
    router.push(`/admin/events/${eventId}`)
  }

  async function save() {
    if (submitting.current) return
    const found = validate()
    if (Object.keys(found).length > 0) { show(found); return }
    submitting.current = true
    // What this request saves: a change made while it is in flight (a pasted
    // image ignores the save lock) must stay unsaved afterwards.
    const sent = { form, categoryIds, scheduleRows, image }
    const primaryCategoryId = categoryIds[0]
    setSaving(true)
    try {
      const schedule = scheduleRowsToApi(scheduleRows)
      const first = schedule[0]
      const body = {
          title: form.title,
          description: form.description,
          cityId: form.cityId ? Number(form.cityId) : undefined,
          cityName: form.cityName || undefined,
          categoryId: primaryCategoryId,
          categoryIds: categoryIds.length ? categoryIds : undefined,
          organizerId: form.organizerId ? Number(form.organizerId) : null,
          startsAt: first.startsAt,
          endsAt: first.endsAt,
          isAllDay: first.isAllDay,
          occurrences: scheduleRows.length > 1 ? schedule : undefined,
          repeatWeeklyUntil: form.repeatWeekly && form.repeatWeeklyUntil ? new Date(form.repeatWeeklyUntil).toISOString() : undefined,
          venueName: form.venueName || undefined,
          address: form.address || undefined,
          isFree: form.isFree,
          priceText: form.priceText || undefined,
          ticketUrl: form.ticketUrl || undefined,
          sourceUrl: form.sourceUrl || undefined,
          status: toApiEventStatus(form.status),
          imageUrl: image.imageUrl || undefined,
      }
      if (!await duplicates.beforeSave(body)) return
      const res = await authedFetch("/api/admin/events", { method: "POST", body: JSON.stringify(body) })
      if (!res.ok) {
        const failure = await saveFailure(res, SERVER_RULES)
        if (failure.inline) show(resolveFirstScheduleError(failure.inline, scheduleRows, ID.schedule))
        else toast.error("Greška pri kreiranju", { description: failure.text })
        return
      }
      const event = await res.json() as { id: number; _seriesCount?: number }
      if (source) await linkIntakeEvent(source.channel, source.view.id, event.id)
      markClean(sent)
      const message = event._seriesCount && event._seriesCount > 1
        ? `Kreirano ${event._seriesCount} termina`
        : "Događaj kreiran"
      toast.success(message, { action: { label: "Otvori", onClick: () => {
        // The form may have been edited again since this event was created.
        if (dirtyRef.current && !window.confirm(UNSAVED_CHANGES_MESSAGE)) return
        void release().then(() => router.push(`/admin/events/${event.id}`))
      } } })
    } catch (err) {
      toast.error("Greška pri kreiranju", { description: err instanceof Error ? err.message : String(err) })
    } finally {
      submitting.current = false
      setSaving(false)
    }
  }

  return (
    <form id="admin-event-create-form" noValidate onInputCapture={duplicates.cancelPending} onChangeCapture={duplicates.cancelPending} onSubmit={(e) => { e.preventDefault(); void save() }} className="grid grid-cols-1 gap-6 lg:grid-cols-3">
      <div className="flex flex-col gap-3 lg:col-span-3">
        <FormErrorSummary errors={errors} />
        {duplicates.warning}
        <p className="text-xs text-muted-foreground"><span aria-hidden className="text-destructive">*</span> označava obavezno polje.</p>
      </div>
      {/* Locked from submit until the server answers, so nothing typed during
          a save is dropped. The duplicate warning stays outside: its buttons
          must work while the save waits on them. */}
      <fieldset disabled={saving} aria-busy={saving} className="contents">
      <div className="flex flex-col gap-6 lg:col-span-2">
        <Card>
          <CardHeader>
            <CardTitle>Osnovni podaci</CardTitle>
            <CardDescription>Slika nije obavezna za skicu.</CardDescription>
          </CardHeader>
          <CardContent>
            <FieldGroup>
              <Field data-invalid={Boolean(errors[ID.title])}>
                <FieldLabel htmlFor={ID.title}>Naziv<RequiredMark /></FieldLabel>
                <Input id={ID.title} value={form.title} onChange={(e) => update("title", e.target.value)} aria-required="true" {...A(ID.title)} />
                {E(ID.title)}
              </Field>
              <Field>
                <FieldLabel htmlFor={ID.description}>Opis</FieldLabel>
                <RichTextEditor id={ID.description} rows={5} value={form.description} onChange={(value) => update("description", value)} />
              </Field>
              <Field>
                <FieldTitle>Raspored</FieldTitle>
                <EventScheduleEditor idPrefix={ID.schedule} errors={errors} rows={scheduleRows} onChange={(rows) => { clear(...Object.keys(errors).filter((id) => id.startsWith(ID.schedule))); setScheduleRows(rows) }} />
              </Field>
              <Field>
                <div className="flex items-center gap-2">
                  <Switch checked={form.repeatWeekly} onCheckedChange={(v) => update("repeatWeekly", v)} id={ID.repeat} {...A(ID.repeat)} />
                  <FieldLabel htmlFor={ID.repeat} className="mb-0">Ponavlja se svaki tjedan</FieldLabel>
                </div>
                {E(ID.repeat)}
                {form.repeatWeekly && (
                  <div className="mt-2 flex flex-col gap-1.5">
                    <FieldLabel htmlFor={ID.repeatUntil}>Ponavlja se do (uključivo)<RequiredMark /></FieldLabel>
                    <Input id={ID.repeatUntil} type="date" value={form.repeatWeeklyUntil} onChange={(e) => update("repeatWeeklyUntil", e.target.value)} aria-required="true" {...A(ID.repeatUntil, `${ID.repeatUntil}-hint`)} />
                    {E(ID.repeatUntil)}
                    <p id={`${ID.repeatUntil}-hint`} className="text-xs text-muted-foreground">
                      Kreira zaseban događaj svaki tjedan na isti dan i vrijeme kao Početak, do ovog datuma. Svaki termin se posebno uređuje i briše.
                    </p>
                  </div>
                )}
              </Field>
              <Field data-invalid={Boolean(errors[ID.city])}>
                <FieldLabel htmlFor={ID.city}>Grad</FieldLabel>
                <Select items={[{ value: "none", label: "Odaberi grad" }, ...cities.map((city) => ({ value: String(city.id), label: city.name }))]} value={form.cityId || "none"} onValueChange={(v) => update("cityId", v === "none" ? "" : String(v ?? ""))}>
                  <SelectTrigger id={ID.city} {...A(ID.city)}><SelectValue placeholder="Odaberi grad" /></SelectTrigger>
                  <SelectContent><SelectGroup><SelectItem value="none">Odaberi grad</SelectItem>{cities.map((city) => <SelectItem key={city.id} value={String(city.id)}>{city.name}</SelectItem>)}</SelectGroup></SelectContent>
                </Select>
                {E(ID.city)}
              </Field>
              <Field><FieldLabel htmlFor={ID.cityName}>Novi grad ako nije na listi</FieldLabel><Input id={ID.cityName} value={form.cityName} onChange={(e) => update("cityName", e.target.value)} placeholder="npr. Đurđevac" /></Field>
              <Field><FieldLabel htmlFor={ID.venue}>Lokacija / venue</FieldLabel><Input id={ID.venue} value={form.venueName} onChange={(e) => update("venueName", e.target.value)} /></Field>
              <Field><FieldLabel htmlFor={ID.address}>Adresa</FieldLabel><Input id={ID.address} value={form.address} onChange={(e) => update("address", e.target.value)} /></Field>
            </FieldGroup>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Slika</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-4">
            {source && <SourceImageChoices source={source} current={image.imageUrl} onChoose={(imageUrl) => setImage({ imageUrl })} />}
            <EventImagePicker value={image} onChange={setImage} />
          </CardContent>
        </Card>
      </div>
      <div className="flex flex-col gap-6">
        <Card>
          <CardHeader><CardTitle>Klasifikacija</CardTitle></CardHeader>
          <CardContent>
            <FieldGroup>
              <Field aria-labelledby="event-categories-label">
                <FieldTitle id="event-categories-label">Kategorije</FieldTitle>
                <div className="flex flex-col gap-1.5">
                  {categories.map((cat, index) => (
                    <label key={cat.id} className="flex items-center gap-2 text-sm">
                      <input id={index === 0 ? ID.categories : undefined} type="checkbox" checked={categoryIds.includes(cat.id)} onChange={() => setCategoryIds((prev) => prev.includes(cat.id) ? prev.filter((id) => id !== cat.id) : [...prev, cat.id])} className="size-4 rounded border-input accent-primary" />
                      <span>{cat.name}</span>
                      {categoryIds[0] === cat.id && <span className="text-xs text-muted-foreground">(primarna)</span>}
                    </label>
                  ))}
                </div>
              </Field>
              <Field>
                <FieldLabel htmlFor={ID.organizer}>Organizator</FieldLabel>
                <Select items={[{ value: "none", label: "Bez organizatora" }, ...organizers.map((o) => ({ value: String(o.id), label: o.name }))]} value={form.organizerId || "none"} onValueChange={(v) => update("organizerId", v === "none" ? "" : String(v ?? ""))}>
                  <SelectTrigger id={ID.organizer} {...A(ID.organizer)}><SelectValue placeholder="Odaberi organizatora" /></SelectTrigger>
                  <SelectContent><SelectGroup><SelectItem value="none">Bez organizatora</SelectItem>{organizers.map((o) => <SelectItem key={o.id} value={String(o.id)}>{o.name}</SelectItem>)}</SelectGroup></SelectContent>
                </Select>
                {E(ID.organizer)}
              </Field>
              <Field>
                <FieldLabel htmlFor={ID.status}>Status</FieldLabel>
                <Select items={EVENT_STATUS_OPTIONS} value={form.status} onValueChange={(v) => update("status", String(v ?? "draft") as EventStatus)}>
                  <SelectTrigger id={ID.status}><SelectValue /></SelectTrigger>
                  <SelectContent><SelectGroup>{EVENT_STATUS_OPTIONS.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectGroup></SelectContent>
                </Select>
              </Field>
            </FieldGroup>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Cijena i poveznice</CardTitle></CardHeader>
          <CardContent>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="isFree">Način naplate</FieldLabel>
                <PricingSelect id="isFree" value={form.isFree} onChange={(v) => update("isFree", v)} priceInputId={ID.price} />
              </Field>
              <Field><FieldLabel htmlFor={ID.price}>Cijena</FieldLabel><Input id={ID.price} value={form.priceText} onChange={(e) => update("priceText", e.target.value)} /></Field>
              <Field><FieldLabel htmlFor={ID.ticketUrl}>URL ulaznica</FieldLabel><Input id={ID.ticketUrl} value={form.ticketUrl} onChange={(e) => update("ticketUrl", e.target.value)} /></Field>
              <Field><FieldLabel htmlFor={ID.sourceUrl}>URL izvora</FieldLabel><Input id={ID.sourceUrl} value={form.sourceUrl} onChange={(e) => update("sourceUrl", e.target.value)} /></Field>
              <Button type="submit" disabled={saving}><Save data-icon="inline-start" />{saving ? "Spremanje…" : "Kreiraj događaj"}</Button>
            </FieldGroup>
          </CardContent>
        </Card>
      </div>
      </fieldset>
    </form>
  )
}
