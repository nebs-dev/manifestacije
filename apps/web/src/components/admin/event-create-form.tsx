"use client"

import { apiErrorText } from "@/lib/api-error"
import { RichTextEditor } from "@/components/rich-text-editor"
import { PricingSelect } from "@/components/pricing-select"

import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { Save } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Switch } from "@/components/ui/switch"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { EventImagePicker, type EventImageValue } from "@/components/admin/event-image-picker"
import { authedFetch } from "@/lib/admin/api"
import { EVENT_STATUS_OPTIONS, toApiEventStatus } from "@/lib/admin/status"
import type { AdminOrganizer, EventStatus } from "@/lib/admin/types"
import { duplicateCheckInput, useEventDuplicateCheck } from "@/components/event-duplicate-warning"
import { EventScheduleEditor, emptyScheduleRow, scheduleRowsToApi, type ScheduleRow } from "@/components/event-schedule-editor"

type Category = { id: number; name: string; slug: string }
type City = { id: number; name: string }
type Region = { counties?: { cities?: City[] }[] }

export function EventCreateForm() {
  const router = useRouter()
  const [categories, setCategories] = useState<Category[]>([])
  const [cities, setCities] = useState<City[]>([])
  const [organizers, setOrganizers] = useState<AdminOrganizer[]>([])
  const [categoryIds, setCategoryIds] = useState<number[]>([])
  const [saving, setSaving] = useState(false)
  const [scheduleRows, setScheduleRows] = useState<ScheduleRow[]>([emptyScheduleRow()])
  const [form, setForm] = useState({
    title: "",
    description: "",
    cityId: "",
    cityName: "",
    organizerId: "",
    venueName: "",
    address: "",
    repeatWeekly: false,
    repeatWeeklyUntil: "",
    isFree: true as boolean | null,
    priceText: "",
    ticketUrl: "",
    sourceUrl: "",
    status: "draft" as EventStatus,
  })
  const [image, setImage] = useState<EventImageValue>({ imageUrl: "" })

  let duplicateInput = null
  try {
    const schedule = scheduleRowsToApi(scheduleRows)
    duplicateInput = duplicateCheckInput({ ...form, cityId: form.cityId ? Number(form.cityId) : undefined, ...schedule[0], occurrences: scheduleRows.length > 1 ? schedule : undefined,
      repeatWeeklyUntil: form.repeatWeekly && form.repeatWeeklyUntil ? new Date(form.repeatWeeklyUntil).toISOString() : undefined })
  } catch { /* Incomplete schedule: check once a real date/time is available. */ }
  const duplicates = useEventDuplicateCheck(duplicateInput, authedFetch, "/api/admin/duplicates/check")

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

  function update<K extends keyof typeof form>(key: K, value: (typeof form)[K]) {
    setForm((prev) => ({ ...prev, [key]: value }))
  }

  async function save() {
    const primaryCategoryId = categoryIds[0]
    setSaving(true)
    try {
      if (form.repeatWeekly && scheduleRows.length !== 1) throw new Error("Tjedno ponavljanje podržava samo jedan početni termin.")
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
      if (!res.ok) throw new Error(await apiErrorText(res))
      const event = await res.json() as { id: number; _seriesCount?: number }
      const message = event._seriesCount && event._seriesCount > 1
        ? `Kreirano ${event._seriesCount} termina`
        : "Događaj kreiran"
      toast.success(message, { action: { label: "Otvori", onClick: () => router.push(`/admin/events/${event.id}`) } })
    } catch (err) {
      toast.error("Greška pri kreiranju", { description: err instanceof Error ? err.message : String(err) })
    } finally {
      setSaving(false)
    }
  }

  return (
    <form id="admin-event-create-form" onInputCapture={duplicates.cancelPending} onChangeCapture={duplicates.cancelPending} onSubmit={(e) => { e.preventDefault(); void save() }} className="grid grid-cols-1 gap-6 lg:grid-cols-3">
      <div className="lg:col-span-3">{duplicates.warning}</div>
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
              <Field><FieldLabel>Naziv</FieldLabel><Input value={form.title} onChange={(e) => update("title", e.target.value)} /></Field>
              <Field><FieldLabel>Opis</FieldLabel><RichTextEditor rows={5} value={form.description} onChange={(value) => update("description", value)} /></Field>
              <Field>
                <FieldLabel>Raspored</FieldLabel>
                <EventScheduleEditor rows={scheduleRows} onChange={setScheduleRows} />
              </Field>
              <Field>
                <div className="flex items-center gap-2">
                  <Switch checked={form.repeatWeekly} onCheckedChange={(v) => update("repeatWeekly", v)} id="repeat-weekly" />
                  <FieldLabel htmlFor="repeat-weekly" className="mb-0">Ponavlja se svaki tjedan</FieldLabel>
                </div>
                {form.repeatWeekly && (
                  <div className="mt-2">
                    <FieldLabel>Ponavlja se do (uključivo)</FieldLabel>
                    <Input type="date" value={form.repeatWeeklyUntil} onChange={(e) => update("repeatWeeklyUntil", e.target.value)} required={form.repeatWeekly} />
                    <p className="mt-1 text-xs text-muted-foreground">
                      Kreira zaseban događaj svaki tjedan na isti dan i vrijeme kao Početak, do ovog datuma. Svaki termin se posebno uređuje i briše.
                    </p>
                  </div>
                )}
              </Field>
              <Field>
                <FieldLabel>Grad</FieldLabel>
                <Select items={[{ value: "none", label: "Odaberi grad" }, ...cities.map((city) => ({ value: String(city.id), label: city.name }))]} value={form.cityId || "none"} onValueChange={(v) => update("cityId", v === "none" ? "" : String(v ?? ""))}>
                  <SelectTrigger><SelectValue placeholder="Odaberi grad" /></SelectTrigger>
                  <SelectContent><SelectGroup><SelectItem value="none">Odaberi grad</SelectItem>{cities.map((city) => <SelectItem key={city.id} value={String(city.id)}>{city.name}</SelectItem>)}</SelectGroup></SelectContent>
                </Select>
              </Field>
              <Field><FieldLabel>Novi grad ako nije na listi</FieldLabel><Input value={form.cityName} onChange={(e) => update("cityName", e.target.value)} placeholder="npr. Đurđevac" /></Field>
              <Field><FieldLabel>Lokacija / venue</FieldLabel><Input value={form.venueName} onChange={(e) => update("venueName", e.target.value)} /></Field>
              <Field><FieldLabel>Adresa</FieldLabel><Input value={form.address} onChange={(e) => update("address", e.target.value)} /></Field>
            </FieldGroup>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Slika</CardTitle></CardHeader>
          <CardContent><EventImagePicker value={image} onChange={setImage} /></CardContent>
        </Card>
      </div>
      <div className="flex flex-col gap-6">
        <Card>
          <CardHeader><CardTitle>Klasifikacija</CardTitle></CardHeader>
          <CardContent>
            <FieldGroup>
              <Field>
                <FieldLabel>Kategorije</FieldLabel>
                <div className="flex flex-col gap-1.5">
                  {categories.map((cat) => (
                    <label key={cat.id} className="flex items-center gap-2 text-sm">
                      <input type="checkbox" checked={categoryIds.includes(cat.id)} onChange={() => setCategoryIds((prev) => prev.includes(cat.id) ? prev.filter((id) => id !== cat.id) : [...prev, cat.id])} className="size-4 rounded border-input accent-primary" />
                      <span>{cat.name}</span>
                      {categoryIds[0] === cat.id && <span className="text-xs text-muted-foreground">(primarna)</span>}
                    </label>
                  ))}
                </div>
              </Field>
              <Field>
                <FieldLabel>Organizator</FieldLabel>
                <Select items={[{ value: "none", label: "Bez organizatora" }, ...organizers.map((o) => ({ value: String(o.id), label: o.name }))]} value={form.organizerId || "none"} onValueChange={(v) => update("organizerId", v === "none" ? "" : String(v ?? ""))}>
                  <SelectTrigger><SelectValue placeholder="Odaberi organizatora" /></SelectTrigger>
                  <SelectContent><SelectGroup><SelectItem value="none">Bez organizatora</SelectItem>{organizers.map((o) => <SelectItem key={o.id} value={String(o.id)}>{o.name}</SelectItem>)}</SelectGroup></SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel>Status</FieldLabel>
                <Select items={EVENT_STATUS_OPTIONS} value={form.status} onValueChange={(v) => update("status", String(v ?? "draft") as EventStatus)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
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
                <PricingSelect id="isFree" value={form.isFree} onChange={(v) => update("isFree", v)} />
              </Field>
              <Field><FieldLabel>Cijena</FieldLabel><Input value={form.priceText} onChange={(e) => update("priceText", e.target.value)} /></Field>
              <Field><FieldLabel>URL ulaznica</FieldLabel><Input value={form.ticketUrl} onChange={(e) => update("ticketUrl", e.target.value)} /></Field>
              <Field><FieldLabel>URL izvora</FieldLabel><Input value={form.sourceUrl} onChange={(e) => update("sourceUrl", e.target.value)} /></Field>
              <Button type="submit" disabled={saving}><Save data-icon="inline-start" />{saving ? "Spremanje…" : "Kreiraj događaj"}</Button>
            </FieldGroup>
          </CardContent>
        </Card>
      </div>
      </fieldset>
    </form>
  )
}
