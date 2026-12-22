"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import { ArrowRight, Clock, Link2, CopyCheck, CalendarCheck } from "lucide-react"

import { PageHeader } from "@/components/admin/page-header"
import { StatusBadge } from "@/components/admin/status-badge"
import { ConfidenceBadge } from "@/components/admin/confidence-badge"
import { TableLoadingState, ErrorState } from "@/components/admin/states"
import { Button, ButtonLink } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { authedFetch } from "@/lib/admin/api"
import { adaptEventSource, adaptEvent } from "@/lib/admin/adapters"
import { formatDate, formatRelative } from "@/lib/admin/format"
import type { EventSource, AdminEvent } from "@/lib/admin/types"

function responseItems(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) return data as Record<string, unknown>[]
  if (data && typeof data === "object" && Array.isArray((data as { items?: unknown }).items)) {
    return (data as { items: Record<string, unknown>[] }).items
  }
  return []
}

function responseTotal(data: unknown, fallback: number) {
  return data && typeof data === "object" && typeof (data as { total?: unknown }).total === "number"
    ? (data as { total: number }).total
    : fallback
}

export default function DashboardPage() {
  const [sources, setSources] = useState<EventSource[]>([])
  const [pending, setPending] = useState<AdminEvent[]>([])
  const [counts, setCounts] = useState({ sources: 0, pending: 0, duplicates: 0, published: 0 })
  // Same endpoint as the notification bell; absent when it fails, never blocking.
  const [work, setWork] = useState<{ revisions: number; pending: number; unread: number } | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")

  useEffect(() => {
    async function loadWork() {
      try {
        const res = await authedFetch("/api/admin/pending-counts")
        if (!res.ok) return
        const data = await res.json() as { revisions?: number; pending?: number; unread?: number }
        setWork({ revisions: data.revisions ?? 0, pending: data.pending ?? 0, unread: data.unread ?? 0 })
      } catch { /* the queues above still work without it */ }
    }
    void loadWork()
    async function load() {
      try {
        const [srcRes, pendRes, dupRes, evRes] = await Promise.all([
          // Sources are paginated; ask for a wide page since the tile counts
          // review-needing rows client-side.
          authedFetch("/api/admin/event-sources?pageSize=100"),
          authedFetch("/api/admin/events/pending"),
          authedFetch("/api/admin/duplicates"),
          authedFetch("/api/admin/events?status=PUBLISHED&pageSize=10"),
        ])
        if (!srcRes.ok || !pendRes.ok) {
          setError("Greška pri učitavanju. Provjerite jeste li prijavljeni.")
          return
        }
        const [srcData, pendData, dupData, evData] = await Promise.all([
          srcRes.json(),
          pendRes.json(),
          dupRes.ok ? dupRes.json() : [],
          evRes.ok ? evRes.json() : [],
        ])
        const adaptedSrc = responseItems(srcData).map(adaptEventSource)
        const adaptedPend = responseItems(pendData).map(adaptEvent)
        const adaptedAll = responseItems(evData).map(adaptEvent)
        setSources(adaptedSrc.slice(0, 5))
        setPending(adaptedPend.slice(0, 5))
        setCounts({
          sources: adaptedSrc.filter((s) => s.status === "needs_review" || s.status === "parsed").length,
          pending: responseTotal(pendData, adaptedPend.length),
          duplicates: Array.isArray(dupData)
            ? dupData.filter((d: Record<string, unknown>) => d.status === "OPEN").length
            : 0,
          published: responseTotal(evData, adaptedAll.length),
        })
      } catch {
        setError("Greška pri dohvaćanju podataka.")
      } finally {
        setLoading(false)
      }
    }
    load()
  }, [])

  const queues = [
    // `needsWork` queues are highlighted when non-empty; "published" is a total, not a task.
    { label: "Izvori za pregled", value: counts.sources, href: "/admin/sources", icon: Link2, needsWork: true },
    { label: "Događaji na čekanju", value: counts.pending, href: "/admin/events/pending", icon: Clock, needsWork: true },
    { label: "Otvoreni duplikati", value: counts.duplicates, href: "/admin/duplicates", icon: CopyCheck, needsWork: true },
    // The events list reads `status` from its URL, so this opens already filtered.
    { label: "Objavljeni događaji", value: counts.published, href: "/admin/events?status=PUBLISHED", icon: CalendarCheck, needsWork: false },
  ]

  if (error) return <ErrorState description={error} />

  return (
    <>
      <PageHeader
        title="Nadzorna ploča"
        description="Pregled radnih redova za prikupljanje i moderiranje događaja."
        breadcrumbs={[{ label: "Administracija" }, { label: "Nadzorna ploča" }]}
        actions={
          <ButtonLink href="/admin/sources">
            <Link2 data-icon="inline-start" />
            Novi izvor
          </ButtonLink>
        }
      />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {queues.map((q) => {
          const Icon = q.icon
          return (
            <Card key={q.label} size="sm" className="relative transition-shadow hover:ring-primary/40 focus-within:ring-2 focus-within:ring-ring">
              <CardHeader>
                <CardDescription className="flex items-center gap-2">
                  <Icon className="size-4" aria-hidden />
                  {/* One link per card, stretched over it: the whole card is the target. */}
                  <Link
                    href={q.href}
                    className="font-medium text-foreground outline-none after:absolute after:inset-0 after:content-[''] hover:underline"
                  >
                    {q.label}
                    <span className="sr-only">: {loading ? "učitavanje" : q.value}</span>
                  </Link>
                </CardDescription>
                <CardTitle className={`text-3xl tabular-nums ${!loading && q.needsWork && q.value > 0 ? "text-warning" : ""}`} aria-hidden>
                  {loading ? "—" : q.value}
                </CardTitle>
              </CardHeader>
              <CardFooter>
                <span className="flex items-center gap-1 text-sm font-medium text-primary" aria-hidden>
                  Otvori
                  <ArrowRight className="size-3.5" />
                </span>
              </CardFooter>
            </Card>
          )
        })}
      </div>

      {work && (
        <section aria-labelledby="dashboard-work" className="mt-4 rounded-xl border border-border bg-card px-4 py-3">
          <h2 id="dashboard-work" className="text-sm font-semibold">Čeka vašu odluku</h2>
          <ul className="mt-2 flex flex-wrap gap-x-6 gap-y-1 text-sm">
            <li><Link href="/admin/event-revisions" className="hover:underline">Izmjene događaja: <strong className="tabular-nums">{work.revisions}</strong></Link></li>
            <li><Link href="/admin/notifications" className="hover:underline">Obavijesti koje traže radnju: <strong className="tabular-nums">{work.pending}</strong></Link></li>
            <li><Link href="/admin/notifications" className="hover:underline">Nepročitane obavijesti: <strong className="tabular-nums">{work.unread}</strong></Link></li>
          </ul>
        </section>
      )}

      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Nedavni izvori</CardTitle>
            <CardDescription>Najnoviji prikupljeni izvori događaja.</CardDescription>
          </CardHeader>
          <CardContent>
            {loading ? (
              <TableLoadingState rows={4} columns={4} />
            ) : (
              <div className="overflow-hidden rounded-lg border border-border">
                <Table>
                  <TableHeader>
                    <TableRow className="bg-muted/40">
                      <TableHead>Izvor</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="text-right">Pouzdanost</TableHead>
                      <TableHead className="text-right">Dodano</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {sources.map((s) => (
                      <TableRow key={s.id}>
                        <TableCell className="max-w-[260px]">
                          <Link
                            href={`/admin/sources/${s.id}`}
                            className="block truncate font-medium text-foreground hover:underline"
                          >
                            {s.subject}
                          </Link>
                          <div className="truncate text-xs text-muted-foreground">
                            {s.sourceUrl}
                          </div>
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          <StatusBadge status={s.status} />
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-right">
                          {s.confidence > 0 ? (
                            <ConfidenceBadge value={s.confidence} />
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-right text-muted-foreground">
                          {formatRelative(s.createdAt)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Sljedeće za objavu</CardTitle>
            <CardDescription>Događaji koji čekaju pregled.</CardDescription>
          </CardHeader>
          <CardContent>
            {loading ? (
              <TableLoadingState rows={4} columns={2} />
            ) : (
              <ul className="flex flex-col gap-3">
                {pending.map((e) => (
                  <li
                    key={e.id}
                    className="flex flex-col gap-1 border-b border-border pb-3 last:border-0 last:pb-0"
                  >
                    <Link
                      href={`/admin/events/${e.id}`}
                      className="text-sm font-medium hover:underline"
                    >
                      {e.title}
                    </Link>
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <span>{formatDate(e.startsAt)}</span>
                      <span aria-hidden>·</span>
                      <span>{e.city ?? "Bez lokacije"}</span>
                    </div>
                  </li>
                ))}
                {pending.length === 0 && (
                  <li className="text-sm text-muted-foreground">Nema događaja na čekanju.</li>
                )}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
    </>
  )
}
