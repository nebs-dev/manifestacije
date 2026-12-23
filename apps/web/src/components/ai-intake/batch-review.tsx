"use client"

import Link from "next/link"
import { useEffect, useMemo, useRef, useState } from "react"
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, Loader2, XCircle } from "lucide-react"
import { toast } from "sonner"
import { Button, ButtonLink } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { PricingSelect } from "@/components/pricing-select"
import { EventScheduleEditor } from "@/components/event-schedule-editor"
import { API_URL } from "@/lib/api"
import { ignoreIntakeCandidates, submitOrganizerIntake } from "@/lib/ai-intake/api"
import { trackEvent } from "@/lib/analytics"
import { PRICING_OPTIONS, pricingState, pricingValue } from "@/lib/pricing"
import {
  applySharedFields, editBody, editProblems, failedIndexes, FIELD_LABELS, formatWhen, initialEdit, initialSelection,
  type CandidateEdit, type Category, type IntakeCandidate, type IntakeView, type SharedFields, type SubmitResult,
} from "@/lib/ai-intake/model"

/** What the source did not give and the person has not filled in since. */
function stillMissing(candidate: IntakeCandidate, edit: CandidateEdit) {
  const filled: Partial<Record<string, boolean>> = {
    title: Boolean(edit.title.trim()), startsAt: Boolean(edit.scheduleRows[0]?.date), city: Boolean(edit.cityName.trim()),
    venueName: Boolean(edit.venueName.trim()), address: Boolean(edit.address.trim()), category: edit.categoryId !== null,
    price: edit.isFree !== null || Boolean(edit.priceText.trim()), ticketUrl: Boolean(edit.ticketUrl.trim()),
    description: Boolean(edit.description.trim()), imageUrl: Boolean(edit.imageUrl), endsAt: Boolean(edit.scheduleRows[0]?.endTime),
  }
  return candidate.origins.missing.filter((field) => !filled[field])
}

const selectClass = "h-9 pointer-coarse:h-11 w-full rounded-md border border-input bg-background px-2 text-sm"

function DuplicateNote({ candidate }: { candidate: IntakeCandidate }) {
  if (!candidate.duplicates.length && !candidate.hiddenDuplicate) return null
  return (
    <div className="flex flex-col gap-1 rounded-md bg-amber-50 p-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200">
      <p className="flex items-center gap-1 font-medium"><AlertTriangle className="size-3.5" aria-hidden /> Možda već postoji</p>
      {candidate.duplicates.map((match) => (
        <a key={match.id} href={match.href} target="_blank" rel="noreferrer" className="underline">
          {match.title} — {formatWhen(match.startsAt)}{match.venueName ? `, ${match.venueName}` : ""}
        </a>
      ))}
      {candidate.hiddenDuplicate && !candidate.duplicates.length && <p>Sličan događaj drugog organizatora čeka objavu.</p>}
      <p>Odaberite ga samo ako je to drugi događaj.</p>
    </div>
  )
}

function CandidateEditor({ index, edit, onChange, categories }: { index: number; edit: CandidateEdit; onChange: (next: CandidateEdit) => void; categories: Category[] }) {
  const id = (name: string) => `batch-${index}-${name}`
  const set = (patch: Partial<CandidateEdit>) => onChange({ ...edit, ...patch })
  return (
    <div className="grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-2">
      <div className="flex flex-col gap-1 sm:col-span-2">
        <Label htmlFor={id("title")}>Naziv</Label>
        <Input id={id("title")} value={edit.title} onChange={(e) => set({ title: e.target.value })} />
      </div>
      <div className="flex flex-col gap-1 sm:col-span-2">
        <span className="text-sm font-medium">Raspored</span>
        <EventScheduleEditor idPrefix={id("schedule")} rows={edit.scheduleRows} onChange={(rows) => set({ scheduleRows: rows, dateConfirmed: true })} />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={id("venue")}>Mjesto / dvorana</Label>
        <Input id={id("venue")} value={edit.venueName} onChange={(e) => set({ venueName: e.target.value })} />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={id("city")}>Grad</Label>
        <Input id={id("city")} value={edit.cityName} onChange={(e) => set({ cityName: e.target.value, lat: undefined, lng: undefined })} />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={id("address")}>Adresa</Label>
        <Input id={id("address")} value={edit.address} onChange={(e) => set({ address: e.target.value, lat: undefined, lng: undefined })} />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={id("category")}>Kategorija</Label>
        <select id={id("category")} className={selectClass} value={edit.categoryId ?? ""} onChange={(e) => set({ categoryId: e.target.value ? Number(e.target.value) : null })}>
          <option value="">Ostalo / nije odabrano</option>
          {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={id("pricing")}>Način naplate</Label>
        <PricingSelect id={id("pricing")} value={edit.isFree} onChange={(isFree) => set({ isFree })} priceInputId={id("price")} />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={id("price")}>Cijena</Label>
        <Input id={id("price")} value={edit.priceText} onChange={(e) => set({ priceText: e.target.value })} placeholder="npr. 10 EUR" />
      </div>
      <div className="flex flex-col gap-1 sm:col-span-2">
        <Label htmlFor={id("ticket")}>Link za ulaznice</Label>
        <Input id={id("ticket")} inputMode="url" value={edit.ticketUrl} onChange={(e) => set({ ticketUrl: e.target.value })} placeholder="https://…" />
      </div>
      <div className="flex flex-col gap-1 sm:col-span-2">
        <Label htmlFor={id("description")}>Opis</Label>
        <Textarea id={id("description")} rows={3} value={edit.description} onChange={(e) => set({ description: e.target.value })} />
      </div>
    </div>
  )
}

/**
 * Review of several events found in one source (a programme, a listing):
 * compact rows, select and deselect, edit any row in place, fill shared
 * fields once for the selected rows, and send them with one action. Each
 * event is saved on its own; a failure is shown on its row and can be sent
 * again without sending the others twice.
 */
export function BatchReview({ view, onUpdated, doneHref }: { view: IntakeView; onUpdated: (view: IntakeView) => void; doneHref: string }) {
  const [categories, setCategories] = useState<Category[]>([])
  const pending = view.candidates.filter((c) => c.status === "pending")
  const [edits, setEdits] = useState<Record<number, CandidateEdit>>(() => Object.fromEntries(pending.map((c) => [c.index, initialEdit(c, view, [])])))
  const [selected, setSelected] = useState<Set<number>>(() => initialSelection(view.candidates))
  const [open, setOpen] = useState<Set<number>>(new Set())
  const [shared, setShared] = useState<SharedFields>({})
  const [sending, setSending] = useState(false)
  const [result, setResult] = useState<SubmitResult | null>(null)
  const sendingRef = useRef(false)
  const initialCandidates = useRef(view.candidates)

  useEffect(() => {
    fetch(`${API_URL}/api/public/categories`).then((r) => r.json()).then((list: Category[]) => {
      setCategories(list)
      // The model's category, now that the taxonomy is known; never overrides a choice already made.
      setEdits((current) => Object.fromEntries(Object.entries(current).map(([key, edit]) => {
        const candidate = initialCandidates.current.find((c) => c.index === Number(key))
        return [key, edit.categoryId ? edit : { ...edit, categoryId: list.find((c) => c.slug === candidate?.category)?.id ?? null }]
      })))
    }).catch(() => {})
  }, [])

  const problems = useMemo(() => Object.fromEntries([...selected].map((index) => [index, edits[index] ? editProblems(edits[index]) : []])), [selected, edits])
  const blocked = [...selected].filter((index) => problems[index]?.length && pending.some((c) => c.index === index))
  const failedSet = new Set(failedIndexes(result))
  const pendingIndexes = new Set(pending.map((c) => c.index))
  // Only a failure on a candidate still waiting can succeed on a resend; a removed one cannot.
  const retryable = [...failedSet].filter((index) => pendingIndexes.has(index))
  const toSend = [...selected].filter((index) => pendingIndexes.has(index))
  const resultFor = (index: number) => result?.results.find((r) => r.candidateIndex === index)

  function toggle(index: number) {
    setSelected((prev) => { const next = new Set(prev); if (next.has(index)) next.delete(index); else next.add(index); return next })
  }
  function toggleOpen(index: number) {
    setOpen((prev) => { const next = new Set(prev); if (next.has(index)) next.delete(index); else next.add(index); return next })
  }
  async function remove(index: number) {
    const next = await ignoreIntakeCandidates(view.id, [index])
    if (!next) { toast.error("Uklanjanje nije uspjelo."); return }
    setSelected((prev) => { const copy = new Set(prev); copy.delete(index); return copy })
    onUpdated(next)
  }

  function applyShared() {
    setEdits((current) => applySharedFields(current, selected, shared))
    toast.success(`Zajednički podaci primijenjeni na ${selected.size} ${selected.size === 1 ? "događaj" : "događaja"}.`)
  }

  async function send(indexes: number[]) {
    if (sendingRef.current || !indexes.length) return
    const stuck = indexes.filter((index) => editProblems(edits[index]).length)
    if (stuck.length) {
      setOpen((prev) => new Set([...prev, ...stuck]))
      toast.error(`${stuck.length} ${stuck.length === 1 ? "događaj treba" : "događaja treba"} provjeru prije slanja.`)
      document.getElementById(`batch-row-${stuck[0]}`)?.scrollIntoView({ block: "center", behavior: "smooth" })
      return
    }
    sendingRef.current = true
    setSending(true)
    try {
      const outcome = await submitOrganizerIntake(view.id, indexes.map((index) => ({ candidateIndex: index, event: editBody(edits[index]) })))
      if (!outcome.ok) { toast.error("Slanje nije uspjelo", { description: outcome.message }); return }
      // A retry only sends the failed ones; earlier results for the others stay.
      setResult((previous) => {
        const merged = new Map((previous?.results ?? []).map((r) => [r.candidateIndex, r]))
        for (const r of outcome.result.results) merged.set(r.candidateIndex, r)
        const results = [...merged.values()]
        return { results, summary: { requested: results.length, created: results.filter((r) => r.status === "created").length, already: results.filter((r) => r.status === "already").length, failed: results.filter((r) => r.status === "failed").length } }
      })
      if (outcome.result.summary.created) trackEvent({ name: "submit_event_completed", params: { method: "ai", event_count: outcome.result.summary.created } })
      if (outcome.result.source) onUpdated(outcome.result.source)
      setSelected(new Set(outcome.result.results.filter((r) => r.status === "failed").map((r) => r.candidateIndex)))
    } catch {
      toast.error("Veza sa serverom nije uspjela. Ništa nije poslano dvaput; pokušajte ponovno.")
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  const done = view.candidates.filter((c) => c.status === "created")
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Pronađeno {view.candidates.length} {view.candidates.length === 1 ? "događaj" : "događaja"}</h2>
        {pending.length > 1 && (
          <div className="flex gap-2 text-sm">
            <Button type="button" variant="ghost" size="sm" onClick={() => setSelected(new Set(pending.map((c) => c.index)))}>Odaberi sve</Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setSelected(new Set())}>Poništi odabir</Button>
          </div>
        )}
      </div>

      {result && (
        <div role="status" className="flex flex-col gap-2 rounded-xl border border-border p-3 text-sm">
          <p className="font-medium">
            Poslano: {result.summary.created + result.summary.already}{result.summary.failed ? ` · Nije uspjelo: ${result.summary.failed}` : ""}
          </p>
          {retryable.length > 0 && (
            <Button type="button" variant="outline" size="sm" className="self-start" disabled={sending} onClick={() => void send(retryable)}>
              Pokušaj ponovno ({retryable.length})
            </Button>
          )}
        </div>
      )}

      {pending.length > 1 && (
        <details className="rounded-xl border border-border p-3">
          <summary className="cursor-pointer text-sm font-medium">Zajednički podaci za odabrane</summary>
          <p className="mt-1 text-xs text-muted-foreground">Ispunite samo ono što je isto za sve odabrane događaje. Prazna polja ništa ne mijenjaju.</p>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1"><Label htmlFor="shared-city">Grad</Label><Input id="shared-city" value={shared.cityName ?? ""} onChange={(e) => setShared({ ...shared, cityName: e.target.value })} /></div>
            <div className="flex flex-col gap-1"><Label htmlFor="shared-venue">Mjesto / dvorana</Label><Input id="shared-venue" value={shared.venueName ?? ""} onChange={(e) => setShared({ ...shared, venueName: e.target.value })} /></div>
            <div className="flex flex-col gap-1"><Label htmlFor="shared-address">Adresa</Label><Input id="shared-address" value={shared.address ?? ""} onChange={(e) => setShared({ ...shared, address: e.target.value })} /></div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="shared-category">Kategorija</Label>
              <select id="shared-category" className={selectClass} value={shared.categoryId ?? ""} onChange={(e) => setShared({ ...shared, categoryId: e.target.value ? Number(e.target.value) : undefined })}>
                <option value="">Bez promjene</option>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="shared-pricing">Način naplate</Label>
              <select id="shared-pricing" className={selectClass} value={shared.isFree === undefined ? "" : pricingState(shared.isFree)}
                onChange={(e) => setShared({ ...shared, isFree: e.target.value === "" ? undefined : pricingValue(e.target.value) })}>
                <option value="">Bez promjene</option>
                {PRICING_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </div>
            <div className="flex flex-col gap-1"><Label htmlFor="shared-price">Cijena</Label><Input id="shared-price" value={shared.priceText ?? ""} onChange={(e) => setShared({ ...shared, priceText: e.target.value })} /></div>
            <div className="flex flex-col gap-1 sm:col-span-2"><Label htmlFor="shared-ticket">Link za ulaznice</Label><Input id="shared-ticket" inputMode="url" value={shared.ticketUrl ?? ""} onChange={(e) => setShared({ ...shared, ticketUrl: e.target.value })} /></div>
          </div>
          <Button type="button" className="mt-3" variant="secondary" disabled={!selected.size} onClick={applyShared}>Primijeni na odabrane ({selected.size})</Button>
        </details>
      )}

      <ul className="flex flex-col gap-2" aria-label="Pronađeni događaji">
        {view.candidates.map((candidate) => {
          const index = candidate.index
          const edit = edits[index]
          const outcome = resultFor(index)
          if (candidate.status !== "pending" || !edit) {
            return (
              <li key={index} id={`batch-row-${index}`} className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-muted/30 p-3 text-sm">
                {candidate.status === "created" ? <CheckCircle2 className="size-4 text-emerald-600" aria-hidden /> : <XCircle className="size-4 text-muted-foreground" aria-hidden />}
                <span className="flex-1 truncate">{candidate.title || "Bez naziva"}</span>
                <span className="text-xs text-muted-foreground">{candidate.status === "created" ? "Poslano" : "Uklonjeno"}</span>
                {outcome?.status === "failed" && <span role="alert" className="basis-full text-xs text-destructive">{outcome.error}</span>}
              </li>
            )
          }
          const isSelected = selected.has(index)
          const rowProblems = isSelected ? problems[index] ?? [] : []
          const isOpen = open.has(index)
          return (
            <li key={index} id={`batch-row-${index}`} className={`flex flex-col gap-2 rounded-xl border p-3 ${failedSet.has(index) ? "border-destructive" : isSelected ? "border-primary/60" : "border-border"}`}>
              <div className="flex items-start gap-3">
                <input type="checkbox" checked={isSelected} onChange={() => toggle(index)} aria-label={`Odaberi: ${edit.title || "bez naziva"}`} className="mt-1 size-5 accent-primary pointer-coarse:size-6" />
                <div className="min-w-0 flex-1">
                  <p className="font-medium leading-snug">{edit.title || <span className="text-destructive">Bez naziva</span>}</p>
                  <p className="text-sm text-muted-foreground">
                    {edit.scheduleRows[0]?.date ? `${edit.scheduleRows[0].date.split("-").reverse().join(".")}.${edit.scheduleRows[0].isAllDay ? "" : ` u ${edit.scheduleRows[0].startTime}`}` : "bez datuma"}
                    {edit.scheduleRows.length > 1 ? ` · ${edit.scheduleRows.length} termina` : ""}
                    {[edit.venueName, edit.cityName].filter(Boolean).length ? ` · ${[edit.venueName, edit.cityName].filter(Boolean).join(", ")}` : ""}
                  </p>
                  {stillMissing(candidate, edit).length > 0 && (
                    <p className="text-xs text-muted-foreground">Nije pronađeno: {stillMissing(candidate, edit).map((f) => FIELD_LABELS[f]).join(", ")}</p>
                  )}
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1 sm:flex-row">
                  <Button type="button" variant="ghost" size="sm" onClick={() => toggleOpen(index)} aria-expanded={isOpen} aria-controls={`batch-edit-${index}`}>
                    {isOpen ? <ChevronUp className="size-4" aria-hidden /> : <ChevronDown className="size-4" aria-hidden />} Uredi
                  </Button>
                  <Button type="button" variant="ghost" size="sm" disabled={sending} onClick={() => void remove(index)} aria-label={`Ukloni: ${edit.title || "bez naziva"}`}>
                    <XCircle className="size-4" aria-hidden /> Ukloni
                  </Button>
                </div>
              </div>
              {candidate.origins.confirmDate && !edit.dateConfirmed && edit.scheduleRows[0]?.date && (
                <label className="flex items-start gap-2 rounded-md bg-amber-50 p-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
                  <input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={edit.dateConfirmed}
                    onChange={(e) => setEdits({ ...edits, [index]: { ...edit, dateConfirmed: e.target.checked } })} />
                  <span>{candidate.origins.yearAssumed ? "Godina nije navedena u izvoru. " : "Datum ili vrijeme nisu sigurni. "}Potvrđujem datum {edit.scheduleRows[0]?.date ? edit.scheduleRows[0].date.split("-").reverse().join(".") + "." : ""}</span>
                </label>
              )}
              <DuplicateNote candidate={candidate} />
              {outcome?.status === "failed" && <p role="alert" className="text-sm text-destructive">{outcome.error}</p>}
              {rowProblems.length > 0 && !(candidate.origins.confirmDate && !edit.dateConfirmed && rowProblems.length === 1) && (
                <p className="text-xs text-destructive">{rowProblems.filter((p) => !(p.startsWith("Potvrdite") && !edit.scheduleRows[0]?.date)).join(" ")}</p>
              )}
              {isOpen && (
                <div id={`batch-edit-${index}`}>
                  <CandidateEditor index={index} edit={edit} categories={categories} onChange={(next) => setEdits((current) => ({ ...current, [index]: next }))} />
                </div>
              )}
            </li>
          )
        })}
      </ul>

      {view.duplicateChecksSkipped > 0 && <p className="text-xs text-muted-foreground">Provjera duplikata preskočena je za {view.duplicateChecksSkipped} događaja (prevelik program).</p>}

      <div role="group" aria-label="Slanje" className="sticky bottom-0 z-10 -mx-1 flex flex-wrap items-center gap-3 border-t border-border bg-background/95 px-1 py-3 backdrop-blur">
        {pending.length > 0 ? (
          <>
            <Button type="button" size="lg" disabled={!toSend.length || sending} onClick={() => void send(toSend)}>
              {sending ? <><Loader2 className="size-4 animate-spin" aria-hidden /> Šaljem…</> : `Pošalji odabrane (${toSend.length})`}
            </Button>
            {blocked.length > 0 && <span className="text-sm text-amber-800 dark:text-amber-300">{blocked.length} za provjeru</span>}
          </>
        ) : (
          <p className="text-sm font-medium">Svi događaji iz ovog izvora su obrađeni.</p>
        )}
        <ButtonLink href={doneHref} variant="outline" size="lg">{done.length ? "Moji događaji" : "Natrag"}</ButtonLink>
      </div>
      {done.length > 0 && pending.length === 0 && (
        <p className="text-sm text-muted-foreground">Događaji su poslani na pregled (ili objavljeni, ako ste pouzdani organizator). Pratite ih u <Link className="underline" href={doneHref}>popisu događaja</Link>.</p>
      )}
    </div>
  )
}
