"use client"

import { apiErrorText } from "@/lib/api-error"
import { EventSupplementPanel } from "@/components/admin/event-supplement-panel"
import { RichTextEditor } from "@/components/rich-text-editor"
import { PricingSelect } from "@/components/pricing-select"

import { useEffect, useRef, useState } from "react"
import Link from "next/link"
import {
  Save,
  Check,
  Send,
  X,
  Archive,
  Copy,
  TriangleAlert,
  ExternalLink,
  Repeat,
  Loader2,
} from "lucide-react"
import { toast } from "sonner"
import { formatRelative } from "@/lib/admin/format"

const SOURCE_KIND_LABELS: Record<string, string> = {
  MANUAL: "Ručno kreirao admin",
  ORGANIZER_FORM: "Organizator (putem panela)",
  EMAIL: "Email prijava",
  URL_SUBMISSION: "Automatski (URL / nadzor izvora)",
  IMPORTED: "Uvezeno",
}

import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldTitle,
  RequiredMark,
} from "@/components/ui/field"
import { FormErrorSummary } from "@/components/ui/form-error-summary"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Switch } from "@/components/ui/switch"
import { Separator } from "@/components/ui/separator"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { StatusBadge } from "@/components/admin/status-badge"
import { ConfidenceBadge } from "@/components/admin/confidence-badge"
import { authedFetch } from "@/lib/admin/api"
import { safeExternalUrl } from "@/lib/safe-url"
import { EVENT_STATUS_OPTIONS, eventStatusLabel, toApiEventStatus } from "@/lib/admin/status"
import type { AdminEvent, AdminOrganizer } from "@/lib/admin/types"
import { LocationAutocomplete, type LocationValue } from "@/components/ui/location-autocomplete"
import { EventImagePicker, type EventImageValue } from "@/components/admin/event-image-picker"
import { VenueNameInput, type VenueSuggestion } from "@/components/admin/venue-name-input"
import { EventScheduleEditor, resolveFirstScheduleError, scheduleRowsFromEvent, scheduleRowsToApi, validateScheduleRows, type ScheduleRow } from "@/components/event-schedule-editor"
import { errorIdFor, fieldA11y, saveFailure, useFieldErrors } from "@/lib/form-validation"
import { useDirtyTracker, useUnsavedChangesGuard } from "@/lib/use-unsaved-changes-guard"

/** DOM ids: error keys are the ids of the controls they belong to. */
const ID = {
  title: "title", slug: "slug", description: "description", schedule: "event-schedule", venue: "venueName", location: "event-location",
  organizer: "organizerId", status: "status", ticketUrl: "ticketUrl", sourceUrl: "sourceUrl",
} as const

/** Existing API messages that name a field (see EventsService / AdminService). */
const SERVER_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/naziv događaja/i, ID.title],
  [/Lokacija nije mapirana|Unknown cityId/, ID.location],
  [/[Ss]lug/, ID.slug],
  [/Unknown organizerId/, ID.organizer],
  [/termin|Neispravan datum|Završetak|Vrijeme završetka|startsAt/i, `${ID.schedule}-first`],
]

export function EventEditForm({
  event,
  onUpdate,
}: {
  event: AdminEvent
  onUpdate?: () => void
}) {
  const [form, setForm] = useState({
    title: event.title,
    slug: event.slug,
    description: event.description,
    isFree: event.isFree,
    isFeatured: event.isFeatured ?? false,
    priceText: event.priceText ?? "",
    ticketUrl: event.ticketUrl ?? "",
    sourceUrl: event.sourceUrl ?? "",
    status: event.status,
    organizerId: event._organizerId ? String(event._organizerId) : "",
    venueName: event.venue ?? "",
  })
  const occurrenceBacked = event.occurrences.length > 0
  const [scheduleRows, setScheduleRows] = useState<ScheduleRow[]>(() => scheduleRowsFromEvent({
    startsAt: event.startsAt,
    endsAt: event.endsAt,
    isAllDay: event.allDay,
    occurrences: event.occurrences,
  }))
  const [image, setImage] = useState<EventImageValue>({
    imageUrl: event.imageUrl ?? "",
  })
  const [selectedCategoryIds, setSelectedCategoryIds] = useState<number[]>(
    event._categoryIds?.length ? event._categoryIds : (event._categoryId ? [event._categoryId] : [])
  )
  const [location, setLocation] = useState<LocationValue | null>(
    event.lat != null && event.lng != null
      ? { address: event.address ?? event.venue ?? event.city ?? "", lat: event.lat, lng: event.lng, cityName: event.city ?? undefined }
      : null
  )
  // The address when no point is chosen for it: stored but not on the map
  // yet, or typed. Sent without coordinates, and the API looks them up.
  const [addressText, setAddressText] = useState(location ? "" : event.address ?? "")
  const [locationChanged, setLocationChanged] = useState(false)
  const [allCategories, setAllCategories] = useState<{ id: number; name: string; slug: string }[]>([])
  const [organizers, setOrganizers] = useState<AdminOrganizer[]>([])
  const [organizersLoading, setOrganizersLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const { errors, show, clear } = useFieldErrors()
  const submitting = useRef(false)
  const tracked = { form, scheduleRows, image, selectedCategoryIds, location, addressText }
  const { dirty, markClean } = useDirtyTracker(tracked)
  const { release } = useUnsavedChangesGuard(dirty)
  const A = (id: string, describedBy?: string) => fieldA11y(id, errors, describedBy)
  const E = (id: string) => errors[id] ? <FieldError id={errorIdFor(id)}>{errors[id]}</FieldError> : null

  useEffect(() => {
    let alive = true
    authedFetch("/api/admin/categories")
      .then(async (res) => { if (res.ok && alive) setAllCategories(await res.json()) })
      .catch(() => undefined)
    return () => { alive = false }
  }, [])

  useEffect(() => {
    let alive = true
    setOrganizersLoading(true)
    authedFetch("/api/admin/organizers")
      .then(async (res) => {
        if (!res.ok) throw new Error(await apiErrorText(res))
        return res.json() as Promise<AdminOrganizer[]>
      })
      .then((data) => {
        if (alive) setOrganizers(data)
      })
      .catch((err) => {
        if (alive) toast.error("Greška pri učitavanju organizatora", { description: err instanceof Error ? err.message : String(err) })
      })
      .finally(() => {
        if (alive) setOrganizersLoading(false)
      })
    return () => {
      alive = false
    }
  }, [])

  function update<K extends keyof typeof form>(key: K, value: (typeof form)[K]) {
    if (key === "title" || key === "slug" || key === "organizerId") clear(key === "organizerId" ? ID.organizer : key)
    setForm((prev) => ({ ...prev, [key]: value }))
  }

  /** The same rules the API applies today, reported per field. */
  function validate() {
    const found: Record<string, string> = {}
    if (!form.title.trim()) found[ID.title] = "Unesite naziv događaja."
    if (!form.slug.trim()) found[ID.slug] = "Slug ne može biti prazan."
    Object.assign(found, validateScheduleRows(scheduleRows, ID.schedule))
    return found
  }

  const selectedOrganizer = organizers.find((organizer) => String(organizer.id) === form.organizerId)

  async function save(options?: { silent?: boolean; status?: typeof form.status }) {
    if (submitting.current) return false
    const found = validate()
    if (Object.keys(found).length > 0) { show(found); return false }
    submitting.current = true
    setSaving(true)
    try {
      const primaryCategoryId = selectedCategoryIds[0] ?? event._categoryId
      const schedule = scheduleRowsToApi(scheduleRows)
      const first = schedule[0]
      const res = await authedFetch(`/api/admin/events/${event.id}`, {
        method: "PUT",
        body: JSON.stringify({
          title: form.title,
          slug: form.slug,
          description: form.description,
          cityId: locationChanged ? undefined : event._cityId,
          cityName: location ? location.cityName : event.city,
          countyName: location?.countyName,
          regionSlug: location?.regionSlug,
          categoryId: primaryCategoryId,
          categoryIds: selectedCategoryIds.length ? selectedCategoryIds : undefined,
          startsAt: first.startsAt,
          endsAt: first.endsAt ?? null,
          isAllDay: first.isAllDay,
          occurrences: occurrenceBacked || scheduleRows.length > 1 ? schedule : undefined,
          isFree: form.isFree,
          isFeatured: form.isFeatured,
          // null, not undefined: a cleared field must reach the API (EVT-06).
          priceText: form.priceText || null,
          ticketUrl: form.ticketUrl || null,
          sourceUrl: form.sourceUrl || null,
          venueName: form.venueName || undefined,
          address: location?.address || addressText.trim() || (locationChanged ? "" : undefined),
          // null, not undefined: a point removed or typed over must not survive the save.
          lat: location?.lat ?? (locationChanged ? null : undefined),
          lng: location?.lng ?? (locationChanged ? null : undefined),
          imageUrl: image.imageUrl || null,
          organizerId: form.organizerId ? Number(form.organizerId) : null,
          status: toApiEventStatus(options?.status ?? form.status),
        }),
      })
      if (res.ok) {
        // A status action saves a new status: the form takes it, and the
        // clean state is the saved one, so nothing is left to warn about.
        const savedStatus = options?.status ?? form.status
        if (savedStatus !== form.status) setForm((prev) => ({ ...prev, status: savedStatus }))
        markClean({ ...tracked, form: { ...form, status: savedStatus } })
        // The guard's extra history entry goes first, so once the editor
        // sees the confirmation, Back leaves the page in one press.
        await release()
        if (!options?.silent) toast.success("Promjene spremljene", { description: form.title })
        onUpdate?.()
        return true
      } else {
        const failure = await saveFailure(res, SERVER_RULES)
        if (failure.inline) show(resolveFirstScheduleError(failure.inline, scheduleRows, ID.schedule))
        else toast.error("Greška pri spremanju", { description: failure.text })
        return false
      }
    } catch (error) {
      toast.error("Greška pri spremanju", { description: error instanceof Error ? error.message : String(error) })
      return false
    } finally {
      submitting.current = false
      setSaving(false)
    }
  }

  async function statusAction(action: "approve" | "reject" | "publish" | "archive") {
    if (action === "publish" && !image.imageUrl) {
      toast.warning("Događaj nema sliku", { description: "Objava nije blokirana, ali javne kartice će koristiti fallback sliku." })
    }
    const targetStatus = {
      approve: "published",
      publish: "published",
      reject: "rejected",
      archive: "archived",
    } satisfies Record<typeof action, typeof form.status>
    const ok = await save({ silent: true, status: targetStatus[action] })
    if (ok) {
      const labels: Record<string, string> = {
        approve: "Odobreno",
        reject: "Odbijeno",
        publish: "Objavljeno",
        archive: "Arhivirano",
      }
      toast.success(labels[action], { description: form.title })
    }
  }

  const [splitOpen, setSplitOpen] = useState(false)
  const [splitting, setSplitting] = useState(false)
  const [splitForm, setSplitForm] = useState({ firstDate: "", repeatWeeklyUntil: "", startTime: "18:00", endTime: "" })

  async function splitIntoWeeklySeries() {
    if (!splitForm.firstDate || !splitForm.repeatWeeklyUntil || !splitForm.startTime) {
      toast.error("Popuni datum prvog termina, vrijeme i datum do kojeg se ponavlja")
      return
    }
    setSplitting(true)
    try {
      const res = await authedFetch(`/api/admin/events/${event.id}/split-weekly`, {
        method: "POST",
        body: JSON.stringify({
          firstDate: splitForm.firstDate,
          repeatWeeklyUntil: splitForm.repeatWeeklyUntil,
          startTime: splitForm.startTime,
          endTime: splitForm.endTime || undefined,
        }),
      })
      if (!res.ok) throw new Error(await apiErrorText(res))
      const result = await res.json() as { _seriesCount: number }
      toast.success(`Kreirano ${result._seriesCount} termina`, { description: "Prvi termin je ovaj isti događaj — ostali su novi." })
      window.location.reload()
    } catch (err) {
      toast.error("Greška pri razdvajanju", { description: err instanceof Error ? err.message : String(err) })
    } finally {
      setSplitting(false)
    }
  }

  async function duplicateEvent() {
    setSaving(true)
    try {
      const res = await authedFetch(`/api/admin/events/${event.id}/duplicate`, {
        method: "POST",
      })
      if (res.ok) {
        const duplicated = await res.json() as { id: number }
        toast.success("Događaj dupliciran", { description: form.title })
        window.location.href = `/admin/events/${duplicated.id}`
      } else {
        toast.error("Greška pri dupliciranju", { description: await apiErrorText(res) })
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      id="admin-event-edit-form"
      noValidate
      onSubmit={(e) => {
        e.preventDefault()
        save()
      }}
      className="flex flex-col gap-6"
    >
      {/* Locked while a save is in flight: an edit made meanwhile was
          overwritten when the saved event reloaded, and a status action could
          race the save. display:contents keeps the layout. */}
      <fieldset disabled={saving} aria-busy={saving} className="contents">
      <FormErrorSummary errors={errors} />
      {event.warnings.length > 0 && (
        <Card className="border-warning/30 bg-warning/5">
          <CardContent className="flex flex-col gap-1.5 py-1">
            {event.warnings.map((w) => (
              <div
                key={w}
                className="flex items-center gap-2 text-sm text-warning"
              >
                <TriangleAlert className="size-4 shrink-0" />
                {w}
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardContent className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3 text-sm text-muted-foreground">
          <span>Dodano {formatRelative(event.createdAt)}</span>
          <span className="opacity-40">·</span>
          <span>{SOURCE_KIND_LABELS[event.sourceType ?? ""] ?? "Nepoznat izvor"}</span>
          {event.organizer && (
            <>
              <span className="opacity-40">·</span>
              <span>Organizator: {event.organizer}</span>
            </>
          )}
          {event.sources.length > 0 && (
            <>
              <span className="opacity-40">·</span>
              {event.sources.map((s) => (
                <Link key={s.id} href={`/admin/sources/${s.id}`} className="inline-flex items-center gap-1 text-primary hover:underline">
                  Pregled izvora <ExternalLink className="size-3" />
                </Link>
              ))}
            </>
          )}
        </CardContent>
      </Card>

      <EventSupplementPanel
        eventId={String(event.id)}
        current={{ title: form.title, description: form.description, venueName: form.venueName, isFree: form.isFree, priceText: form.priceText, ticketUrl: form.ticketUrl,
          startsAt: event.startsAt, endsAt: event.endsAt, isAllDay: event.allDay, address: location?.address ?? addressText, city: location?.cityName ?? event.city ?? "" }}
        onApply={(fields, proposal) => {
          setForm((prev) => ({
            ...prev,
            ...(fields.includes("title") && proposal.title ? { title: proposal.title } : {}),
            ...(fields.includes("description") && proposal.description ? { description: proposal.description } : {}),
            ...(fields.includes("venueName") && proposal.venueName ? { venueName: proposal.venueName } : {}),
            ...(fields.includes("isFree") ? { isFree: proposal.isFree ?? null } : {}),
            ...(fields.includes("priceText") && proposal.priceText !== undefined ? { priceText: proposal.priceText } : {}),
            ...(fields.includes("ticketUrl") && proposal.ticketUrl !== undefined ? { ticketUrl: proposal.ticketUrl } : {}),
          }))
          // Events with several dates keep their schedule; times are then copied by hand.
          if (!occurrenceBacked && fields.some((field) => field === "startsAt" || field === "endsAt" || field === "isAllDay")) {
            setScheduleRows(scheduleRowsFromEvent({
              startsAt: fields.includes("startsAt") && proposal.startsAt ? proposal.startsAt : event.startsAt,
              endsAt: fields.includes("endsAt") && proposal.endsAt ? proposal.endsAt : event.endsAt,
              isAllDay: fields.includes("isAllDay") ? proposal.isAllDay : event.allDay,
            }))
          }
        }}
      />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className="flex flex-col gap-6 lg:col-span-2">
          <Card>
            <CardHeader>
              <CardTitle>Osnovni podaci</CardTitle>
              <CardDescription>Naslov, opis i poveznice.</CardDescription>
            </CardHeader>
            <CardContent>
              <FieldGroup>
                <Field data-invalid={Boolean(errors[ID.title])}>
                  <FieldLabel htmlFor={ID.title}>Naziv<RequiredMark /></FieldLabel>
                  <Input
                    id={ID.title}
                    value={form.title}
                    aria-required="true"
                    {...A(ID.title)}
                    onChange={(e) => update("title", e.target.value)}
                  />
                  {E(ID.title)}
                </Field>
                <Field data-invalid={Boolean(errors[ID.slug])}>
                  <FieldLabel htmlFor={ID.slug}>Slug<RequiredMark /></FieldLabel>
                  <Input
                    id={ID.slug}
                    value={form.slug}
                    aria-required="true"
                    {...A(ID.slug, "slug-hint")}
                    onChange={(e) => update("slug", e.target.value)}
                    className="font-mono"
                  />
                  <FieldDescription id="slug-hint">
                    Koristi se u javnom URL-u događaja.
                  </FieldDescription>
                  {E(ID.slug)}
                </Field>
                <Field>
                  <FieldLabel htmlFor="description">Opis</FieldLabel>
                  <RichTextEditor
                    id="description"
                    rows={5}
                    value={form.description}
                    onChange={(value) => update("description", value)}
                  />
                </Field>
              </FieldGroup>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Slika</CardTitle>
              <CardDescription>Slika se prikazuje na karticama i stranici događaja.</CardDescription>
            </CardHeader>
            <CardContent>
              <EventImagePicker value={image} onChange={setImage} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Vrijeme i lokacija</CardTitle>
            </CardHeader>
            <CardContent>
              <FieldGroup>
                <Field>
                  <FieldTitle>Raspored</FieldTitle>
                  <EventScheduleEditor idPrefix={ID.schedule} errors={errors} rows={scheduleRows} onChange={(rows) => { clear(...Object.keys(errors).filter((id) => id.startsWith(ID.schedule))); setScheduleRows(rows) }} />
                </Field>
                {!occurrenceBacked && scheduleRows.length === 1 && scheduleRows[0].isAllDay && (
                  <Field className="rounded-lg border border-border p-3">
                    {!splitOpen ? (
                      <button
                        type="button"
                        onClick={() => setSplitOpen(true)}
                        className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
                      >
                        <Repeat className="size-4" />
                        Ovo se zapravo ponavlja svaki tjedan (npr. &ldquo;svakog petka&rdquo;)? Pretvori u seriju termina.
                      </button>
                    ) : (
                      <div className="flex flex-col gap-3">
                        <FieldDescription>
                          Prvi termin postaje ovaj isti događaj (zadržava link), za svaki sljedeći tjedan kreira se novi zaseban događaj.
                        </FieldDescription>
                        <div className="grid gap-3 sm:grid-cols-2">
                          <Field>
                            <FieldLabel htmlFor="split-first-date">Datum prvog termina</FieldLabel>
                            <Input id="split-first-date" type="date" value={splitForm.firstDate} onChange={(e) => setSplitForm((p) => ({ ...p, firstDate: e.target.value }))} />
                          </Field>
                          <Field>
                            <FieldLabel htmlFor="split-until">Ponavlja se do (uključivo)</FieldLabel>
                            <Input id="split-until" type="date" value={splitForm.repeatWeeklyUntil} onChange={(e) => setSplitForm((p) => ({ ...p, repeatWeeklyUntil: e.target.value }))} />
                          </Field>
                          <Field>
                            <FieldLabel htmlFor="split-start">Vrijeme početka</FieldLabel>
                            <Input id="split-start" type="time" value={splitForm.startTime} onChange={(e) => setSplitForm((p) => ({ ...p, startTime: e.target.value }))} />
                          </Field>
                          <Field>
                            <FieldLabel htmlFor="split-end">Vrijeme završetka (opcionalno)</FieldLabel>
                            <Input id="split-end" type="time" value={splitForm.endTime} onChange={(e) => setSplitForm((p) => ({ ...p, endTime: e.target.value }))} />
                          </Field>
                        </div>
                        <div className="flex items-center gap-2">
                          <Button type="button" size="sm" disabled={splitting} onClick={() => void splitIntoWeeklySeries()}>
                            {splitting ? <Loader2 className="size-4 animate-spin" /> : <Repeat className="size-4" />}
                            Podijeli u tjednu seriju
                          </Button>
                          <Button type="button" size="sm" variant="ghost" disabled={splitting} onClick={() => setSplitOpen(false)}>
                            Odustani
                          </Button>
                        </div>
                      </div>
                    )}
                  </Field>
                )}
                <Field>
                  <FieldLabel htmlFor={ID.venue}>Naziv mjesta / dvorane</FieldLabel>
                  <FieldDescription>Kratki naziv lokacije (npr. &ldquo;Galerija Waldinger&rdquo;, &ldquo;HNK Osijek&rdquo;).</FieldDescription>
                  <VenueNameInput
                    id={ID.venue}
                    value={form.venueName}
                    cityName={location?.cityName ?? event.city ?? undefined}
                    onChange={(value) => update("venueName", value)}
                    onPick={(venue: VenueSuggestion) => {
                      update("venueName", venue.name)
                      // A venue confirmed earlier carries its own point; without
                      // one only the name is reused and the map stays as it was.
                      if (venue.lat !== null && venue.lng !== null) {
                        setLocation({ address: venue.address || venue.name, lat: venue.lat, lng: venue.lng, cityName: venue.cityName })
                        setAddressText("")
                        setLocationChanged(true)
                      }
                    }}
                    placeholder="npr. Galerija Waldinger"
                  />
                </Field>
                <Field data-invalid={Boolean(errors[ID.location])}>
                  <FieldLabel htmlFor={ID.location}>Precizna lokacija (koordinate)</FieldLabel>
                  <FieldDescription id="location-hint">
                    {location ? "Ulica i broj za Google Maps." : "Upišite ulicu i broj. Mjesto na karti sustav će pronaći sam nakon spremanja; možete ga i odabrati s popisa."}
                  </FieldDescription>
                  <LocationAutocomplete
                    id={ID.location}
                    aria-describedby={errors[ID.location] ? `location-hint ${errorIdFor(ID.location)}` : "location-hint"}
                    aria-invalid={errors[ID.location] ? true : undefined}
                    value={location}
                    text={addressText}
                    onChange={(value) => {
                      setLocation(value)
                      setAddressText("")
                      setLocationChanged(true)
                    }}
                    onTextChange={(text) => {
                      setLocation(null)
                      setAddressText(text)
                      setLocationChanged(true)
                    }}
                    localSuggest={async (q) => {
                      const city = location?.cityName ?? event.city ?? ""
                      const res = await authedFetch(`/api/admin/venues/search?q=${encodeURIComponent(q)}&city=${encodeURIComponent(city)}`)
                      if (!res.ok) return []
                      // Venues stored without coordinates are offered by name
                      // elsewhere; this picker can only place ones with a point.
                      const venues = (await res.json()) as { label: string; lat: number | null; lng: number | null; cityName: string }[]
                      return venues.filter((venue): venue is { label: string; lat: number; lng: number; cityName: string } => venue.lat !== null && venue.lng !== null)
                    }}
                  />
                  {E(ID.location)}
                </Field>
              </FieldGroup>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Cijena i poveznice</CardTitle>
            </CardHeader>
            <CardContent>
              <FieldGroup>
                <Field
                  orientation="horizontal"
                  className="items-center justify-between rounded-lg border border-border p-3"
                >
                  <FieldLabel htmlFor="isFeatured" className="mb-0">
                    Izdvojeno (featured)
                  </FieldLabel>
                  <Switch
                    id="isFeatured"
                    checked={form.isFeatured}
                    onCheckedChange={(v) => update("isFeatured", v)}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="isFree">Način naplate</FieldLabel>
                  <PricingSelect id="isFree" value={form.isFree} onChange={(v) => update("isFree", v)} priceInputId="priceText" />
                </Field>
                <Field>
                  <FieldLabel htmlFor="priceText">Cijena (tekst)</FieldLabel>
                  <Input
                    id="priceText"
                    placeholder="npr. od 25 EUR"
                    value={form.priceText}
                    onChange={(e) => update("priceText", e.target.value)}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="ticketUrl">URL ulaznica</FieldLabel>
                  <Input
                    id="ticketUrl"
                    inputMode="url"
                    value={form.ticketUrl}
                    onChange={(e) => update("ticketUrl", e.target.value)}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="sourceUrl">URL izvora</FieldLabel>
                  <Input
                    id="sourceUrl"
                    inputMode="url"
                    value={form.sourceUrl}
                    onChange={(e) => update("sourceUrl", e.target.value)}
                  />
                </Field>
              </FieldGroup>
            </CardContent>
          </Card>
        </div>

        <div className="flex flex-col gap-6">
          <Card>
            <CardHeader>
              <CardTitle>Status</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <div className="flex items-center justify-between">
                <span className="text-sm text-muted-foreground">Trenutno</span>
                <StatusBadge status={form.status} />
              </div>
              <div className="flex items-center justify-between">
                <span className="text-sm text-muted-foreground">Pouzdanost</span>
                <ConfidenceBadge value={event.confidence} />
              </div>
              <Separator />
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="status">Promijeni status</FieldLabel>
                  <Select
                    items={EVENT_STATUS_OPTIONS}
                    value={form.status}
                    onValueChange={(v) =>
                      update("status", v as typeof form.status)
                    }
                  >
                    <SelectTrigger id="status" className="w-full">
                      <SelectValue placeholder="Odaberi status">
                        {eventStatusLabel(form.status)}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {EVENT_STATUS_OPTIONS.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
              </FieldGroup>
              {safeExternalUrl(form.sourceUrl) && (
                <a
                  href={safeExternalUrl(form.sourceUrl)}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center gap-1 text-sm text-primary hover:underline"
                >
                  <ExternalLink className="size-3.5" />
                  Otvori izvor
                </a>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Klasifikacija</CardTitle>
            </CardHeader>
            <CardContent>
              <FieldGroup>
                <Field>
                  <FieldTitle id="edit-categories-label">Kategorije</FieldTitle>
                  {allCategories.length > 0 ? (
                    <div role="group" aria-labelledby="edit-categories-label" className="mt-1 flex flex-col gap-1.5">
                      {allCategories.map((cat) => (
                        <label key={cat.id} className="flex cursor-pointer items-center gap-2 text-sm">
                          <input
                            type="checkbox"
                            checked={selectedCategoryIds.includes(cat.id)}
                            onChange={() => {
                              setSelectedCategoryIds((prev) =>
                                prev.includes(cat.id)
                                  ? prev.filter((id) => id !== cat.id)
                                  : [cat.id, ...prev]
                              )
                            }}
                            className="size-4 rounded border-input accent-primary"
                          />
                          <span>{cat.name}</span>
                          {selectedCategoryIds[0] === cat.id && (
                            <span className="text-xs text-muted-foreground">(primarna)</span>
                          )}
                        </label>
                      ))}
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground pt-1">
                      {event.categories.map((c) => c.name).join(", ") || event.category || "—"}
                    </p>
                  )}
                </Field>
                <Field>
                  <FieldLabel htmlFor="organizerId">Organizator</FieldLabel>
                  <Select
                    items={[{ value: "none", label: "Bez organizatora" }, ...organizers.map((o) => ({ value: String(o.id), label: o.name }))]}
                    value={form.organizerId || "none"}
                    onValueChange={(v) => update("organizerId", v === "none" ? "" : String(v ?? ""))}
                  >
                    <SelectTrigger id="organizerId" className="w-full">
                      <SelectValue placeholder="Odaberi organizatora">
                        {selectedOrganizer?.name ?? event.organizer ?? "Bez organizatora"}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value="none">Bez organizatora</SelectItem>
                        {organizers.map((organizer) => (
                          <SelectItem key={organizer.id} value={String(organizer.id)}>
                            {organizer.name}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                  {organizersLoading && (
                    <FieldDescription>Učitavanje organizatora…</FieldDescription>
                  )}
                </Field>
              </FieldGroup>
            </CardContent>
          </Card>
        </div>
      </div>

      <Card>
        <CardContent className="flex flex-wrap items-center gap-2 py-1">
          <Button type="submit" disabled={saving}>
            <Save data-icon="inline-start" />
            {saving ? "Spremanje…" : "Spremi"}
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={duplicateEvent}
            disabled={saving}
          >
            <Copy data-icon="inline-start" />
            Dupliciraj
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => statusAction("approve")}
          >
            <Check data-icon="inline-start" />
            Odobri
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => statusAction("publish")}
          >
            <Send data-icon="inline-start" />
            Objavi
          </Button>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => statusAction("archive")}
            >
              <Archive data-icon="inline-start" />
              Arhiviraj
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => statusAction("reject")}
            >
              <X data-icon="inline-start" />
              Odbij
            </Button>
          </div>
        </CardContent>
      </Card>
      </fieldset>
    </form>
  )
}
