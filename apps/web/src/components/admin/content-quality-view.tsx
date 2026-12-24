"use client"

import { useMemo, useState } from "react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button, ButtonLink } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { EmptyState } from "@/components/admin/states"
import { authedFetch } from "@/lib/admin/api"
import { apiErrorText } from "@/lib/api-error"
import {
  DEFAULT_FILTER,
  GROUP_LABELS,
  ISSUE_LABELS,
  filterDuplicates,
  filterEvents,
  zagrebWhen,
  type ContentQualityReport,
  type DuplicatePairRow,
  type IssueGroup,
  type QualityEventRow,
  type QualityEventSummary,
  type QualityFilter,
} from "@/lib/admin/content-quality"

const STATUS_LABELS: Record<string, string> = { PUBLISHED: "Objavljen", PENDING_REVIEW: "Na čekanju" }

function FilterChip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <Button type="button" size="sm" variant={active ? "default" : "outline"} aria-pressed={active} onClick={onClick}>
      {children}
    </Button>
  )
}

function price(event: QualityEventSummary): string {
  if (event.isFree) return "Besplatno"
  if (event.priceText) return event.priceText
  if (event.ticketUrl) return "Ulaznice (poveznica)"
  return "—"
}

function ComparisonColumn({ event, label, onArchive, busy }: { event: QualityEventSummary; label: string; onArchive: () => void; busy: boolean }) {
  const rows: [string, string][] = [
    ["Početak", zagrebWhen(event.startsAt, event.isAllDay)],
    ["Završetak", zagrebWhen(event.endsAt, event.isAllDay)],
    ["Grad", event.city ?? "—"],
    ["Mjesto", event.venue ?? "—"],
    ["Adresa", event.address ?? "—"],
    ["Organizator", event.organizer ?? "—"],
    ["Cijena", price(event)],
    ["Izvor", event.sourceUrl ? "Poveznica" : event.sourceType],
    ["Slika", event.hasImage ? "Da" : "Ne"],
    ["Uneseno", zagrebWhen(event.createdAt)],
  ]
  return (
    <section aria-label={`${label}: ${event.title}`} className="flex min-w-0 flex-1 flex-col gap-2 rounded-lg border border-border bg-muted/30 p-3">
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="font-medium uppercase tracking-wide">{label}</span>
        <span className="font-mono">#{event.id} · {STATUS_LABELS[event.status] ?? event.status}</span>
      </div>
      <div className="font-medium text-pretty">{event.title}</div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
        {rows.map(([term, value]) => (
          <div key={term} className="contents">
            <dt className="text-muted-foreground">{term}</dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap gap-2">
        <ButtonLink href={event.href} size="sm" variant="outline">
          Uredi #{event.id}
        </ButtonLink>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onArchive}>
          Arhiviraj #{event.id} kao višak
        </Button>
      </div>
    </section>
  )
}

/** `archivedId` is the event an archive took off the public pages; a dismissal passes none. */
function DuplicatePairCard({ pair, onResolved }: { pair: DuplicatePairRow; onResolved: (archivedId?: number) => void }) {
  const [busy, setBusy] = useState(false)
  async function post(path: string, body: object, success: string, description: string, archivedId?: number) {
    setBusy(true)
    try {
      const res = await authedFetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      if (!res.ok) {
        toast.error("Odluka nije spremljena.", { description: await apiErrorText(res) })
        return
      }
      toast.success(success, { description })
      onResolved(archivedId)
    } catch {
      toast.error("Greška pri spajanju na server")
    } finally {
      setBusy(false)
    }
  }
  const dismiss = () => post("/api/admin/content-quality/duplicates/dismiss", { eventAId: pair.a.id, eventBId: pair.b.id }, "Označeno: nisu duplikati", `#${pair.a.id} i #${pair.b.id}`)
  // An explicit operator decision, confirmed: the surplus event is archived
  // (never deleted, so it can be restored in the editor), the other is kept.
  const archive = (surplus: QualityEventSummary, kept: QualityEventSummary) => {
    if (!window.confirm(`Arhivirati #${surplus.id} „${surplus.title}” kao duplikat i zadržati #${kept.id}? Arhivirani događaj nestaje s javnih stranica; vratiti ga možete u uređivaču.`)) return
    void post("/api/admin/content-quality/duplicates/archive", { keepId: kept.id, archiveId: surplus.id }, `Arhiviran #${surplus.id}`, `Zadržan #${kept.id}`, surplus.id)
  }
  return (
    <article aria-label={`Mogući duplikat: #${pair.a.id} i #${pair.b.id}`} className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">Sličnost {Math.round(pair.score * 100)} %</Badge>
        {pair.reasons.map((reason) => (
          <Badge key={reason} variant="outline">{reason}</Badge>
        ))}
      </div>
      <div className="flex flex-col gap-3 md:flex-row">
        <ComparisonColumn event={pair.a} label="Prvi" busy={busy} onArchive={() => archive(pair.a, pair.b)} />
        <ComparisonColumn event={pair.b} label="Drugi" busy={busy} onArchive={() => archive(pair.b, pair.a)} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void dismiss()}>
          Nisu duplikati
        </Button>
        <p className="text-xs text-muted-foreground">
          Ništa se ne spaja ni ne briše automatski: odlučujete vi. Arhiviranje viška traži potvrdu, a arhivirani događaj možete vratiti u uređivaču.
        </p>
      </div>
    </article>
  )
}

function EventIssuesRow({ event }: { event: QualityEventRow }) {
  return (
    <li aria-labelledby={`cq-event-${event.id}`} className="flex flex-col gap-2 rounded-xl border border-border bg-card p-4 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span id={`cq-event-${event.id}`} className="font-medium text-pretty">{event.title}</span>
          <span className="font-mono text-xs text-muted-foreground">#{event.id}</span>
        </div>
        <div className="text-sm text-muted-foreground">
          {zagrebWhen(event.startsAt, event.isAllDay)} · {event.city ?? "bez grada"}
          {event.status !== "PUBLISHED" ? ` · ${STATUS_LABELS[event.status] ?? event.status}` : ""}
        </div>
        <ul className="mt-1 flex flex-col gap-1">
          {event.issues.map((issue) => (
            <li key={issue.code} className="text-sm">
              <span className={issue.severity === "important" ? "font-medium text-destructive" : "font-medium"}>
                {ISSUE_LABELS[issue.code] ?? issue.code}
              </span>
              {issue.evidence === "in_text" ? <Badge variant="outline" className="ml-2">u opisu</Badge> : null}
              {issue.evidence === "address_known" ? <Badge variant="outline" className="ml-2">adresa upisana</Badge> : null}
              <span className="text-muted-foreground"> — {issue.message}</span>
            </li>
          ))}
        </ul>
      </div>
      <ButtonLink href={event.href} size="sm" variant="outline" className="shrink-0 self-start">
        Uredi
      </ButtonLink>
    </li>
  )
}

export function ContentQualityView({ report }: { report: ContentQualityReport }) {
  const [filter, setFilter] = useState<QualityFilter>(DEFAULT_FILTER)
  const [hiddenPairs, setHiddenPairs] = useState<Set<string>>(new Set())
  // An archived event leaves every comparison it is in: another card would
  // otherwise offer to keep it, or show it as still public.
  const [archived, setArchived] = useState<Set<number>>(new Set())
  const openPairs = useMemo(
    () => report.duplicates.filter((pair) => !hiddenPairs.has(`${pair.a.id}:${pair.b.id}`) && !archived.has(pair.a.id) && !archived.has(pair.b.id)),
    [report.duplicates, hiddenPairs, archived],
  )
  const set = (patch: Partial<QualityFilter>) => setFilter((current) => ({ ...current, ...patch }))

  const duplicates = useMemo(
    () => filterDuplicates(openPairs, filter),
    [openPairs, filter],
  )
  // An archived event leaves the notes list and every count too, as it would on a fresh report.
  const liveEvents = useMemo(() => report.events.filter((event) => !archived.has(event.id)), [report.events, archived])
  const counts = useMemo(() => {
    const next = { ...report.counts }
    for (const event of report.events) {
      if (!archived.has(event.id)) continue
      for (const issue of event.issues) next[issue.code] = Math.max(0, (next[issue.code] ?? 0) - 1)
    }
    return next
  }, [report.counts, report.events, archived])
  const events = useMemo(() => filterEvents(liveEvents, filter), [liveEvents, filter])

  const groupCount = (group: IssueGroup) => liveEvents.filter((event) => event.issues.some((issue) => issue.group === group)).length
  const codes = Object.keys(ISSUE_LABELS).filter((code) => (counts[code] ?? 0) > 0)
  const openDuplicates = openPairs.length

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        {Math.max(0, report.total - archived.size)} nadolazećih objavljenih ili poslanih događaja, {liveEvents.length} s nekom napomenom. Samo za pregled:
        ništa se ne mijenja automatski, a nedostatak neobaveznog podatka ne sprječava objavu.
        {report.truncated ? " Prikazano je prvih 1000 događaja." : ""}
      </p>

      <div className="flex flex-col gap-2" role="group" aria-label="Što prikazati">
        <div className="flex flex-wrap gap-2">
          <FilterChip active={filter.view === "all"} onClick={() => set({ view: "all" })}>Sve</FilterChip>
          <FilterChip active={filter.view === "duplicates"} onClick={() => set({ view: "duplicates" })}>
            Mogući duplikati ({openDuplicates})
          </FilterChip>
          {(Object.keys(GROUP_LABELS) as IssueGroup[]).map((group) => (
            <FilterChip key={group} active={filter.view === group} onClick={() => set({ view: group })}>
              {GROUP_LABELS[group]} ({groupCount(group)})
            </FilterChip>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          {codes.map((code) => (
            <FilterChip key={code} active={filter.view === `code:${code}`} onClick={() => set({ view: `code:${code}` })}>
              {ISSUE_LABELS[code]} ({counts[code]})
            </FilterChip>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <FilterChip active={filter.importantOnly} onClick={() => set({ importantOnly: !filter.importantOnly })}>Samo važno</FilterChip>
          <FilterChip active={filter.enteredElsewhere} onClick={() => set({ enteredElsewhere: !filter.enteredElsewhere })}>
            Podatak postoji, nije upisan
          </FilterChip>
          <Input
            type="search"
            aria-label="Traži po naslovu, gradu ili broju"
            placeholder="Naslov, grad ili #broj"
            className="w-full sm:w-64"
            value={filter.query}
            onChange={(event) => set({ query: event.target.value })}
          />
        </div>
      </div>

      {duplicates.length > 0 ? (
        <section aria-labelledby="cq-duplicates" className="flex flex-col gap-3">
          <h2 id="cq-duplicates" className="text-base font-semibold">Mogući duplikati</h2>
          {duplicates.map((pair) => (
            <DuplicatePairCard
              key={`${pair.a.id}:${pair.b.id}`}
              pair={pair}
              onResolved={(archivedId) => {
                setHiddenPairs((current) => new Set(current).add(`${pair.a.id}:${pair.b.id}`))
                if (archivedId) setArchived((current) => new Set(current).add(archivedId))
              }}
            />
          ))}
        </section>
      ) : null}

      {events.length > 0 ? (
        <section aria-labelledby="cq-events" className="flex flex-col gap-3">
          <h2 id="cq-events" className="text-base font-semibold">Događaji s napomenama ({events.length})</h2>
          <ul className="flex flex-col gap-2">
            {events.map((event) => <EventIssuesRow key={event.id} event={event} />)}
          </ul>
        </section>
      ) : null}

      {duplicates.length === 0 && events.length === 0 ? (
        <EmptyState title="Ništa za ovaj odabir" description="Nijedan nadolazeći događaj nema napomenu ove vrste." />
      ) : null}
    </div>
  )
}
