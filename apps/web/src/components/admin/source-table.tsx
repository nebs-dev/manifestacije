"use client"

import { useState } from "react"
import Link from "next/link"
import { Eye, RefreshCw, Globe, Mail, FileText, Trash2, Loader2 } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { StatusBadge } from "@/components/admin/status-badge"
import { ConfidenceBadge } from "@/components/admin/confidence-badge"
import { EmptyState, DeleteButton } from "@/components/admin/states"
import { formatRelative } from "@/lib/admin/format"
import { authedFetch } from "@/lib/admin/api"
import type { EventSource } from "@/lib/admin/types"

const PAGE_SIZE_OPTIONS = [10, 25, 50, 100].map((size) => ({ value: String(size), label: `${size} / str.` }))

function sourceDisplayName(s: EventSource): { primary: string; secondary: string } {
  const isGeneric = /^Source #\d+$/i.test(s.subject ?? "")

  const context = !isGeneric && s.subject ? s.subject : s.sourceUrl ? hostname(s.sourceUrl) : s.from || "Ručni unos"

  // A batch (many candidates from one listing page) showing just the first
  // event's title as the primary label reads as "this row is about one
  // event" — lead with the source itself and the count instead. A single
  // parsed candidate is a different case: the event title *is* the useful
  // "what is this about" answer, more so than "Ručni unos" / a generic subject.
  if (s.candidateCount > 1) {
    const preview = s.firstCandidateTitle ? ` — npr. "${s.firstCandidateTitle}"` : ""
    return { primary: context, secondary: `${s.candidateCount} kandidata${preview}` }
  }

  if (s.firstCandidateTitle) {
    return { primary: s.firstCandidateTitle, secondary: context }
  }

  if (!isGeneric && s.subject) {
    const secondary = s.sourceUrl ? hostname(s.sourceUrl) : ""
    return { primary: s.subject, secondary }
  }

  if (s.sourceUrl) {
    return { primary: hostname(s.sourceUrl), secondary: s.sourceUrl }
  }

  if (s.from) {
    return { primary: s.from, secondary: "Ručni unos" }
  }

  return { primary: "Ručni unos", secondary: "" }
}

function hostname(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, "") }
  catch { return url }
}

const typeIcon: Record<string, React.ReactNode> = {
  url: <Globe className="size-3.5 shrink-0 text-muted-foreground" />,
  manual: <FileText className="size-3.5 shrink-0 text-muted-foreground" />,
  portal: <Globe className="size-3.5 shrink-0 text-muted-foreground" />,
  organizer: <Mail className="size-3.5 shrink-0 text-muted-foreground" />,
  "tourist-board": <Globe className="size-3.5 shrink-0 text-muted-foreground" />,
}

export function SourceTable({
  sources,
  onReparse,
  onDelete,
  pagination,
  onPageChange,
  onPageSizeChange,
}: {
  sources: EventSource[]
  onReparse?: () => void
  onDelete?: () => void
  pagination?: { page: number; pageSize: number; total: number }
  onPageChange?: (page: number) => void
  onPageSizeChange?: (pageSize: number) => void
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [confirming, setConfirming] = useState(false)
  const [bulkBusy, setBulkBusy] = useState(false)
  const [reparsingId, setReparsingId] = useState<string | null>(null)

  const allSelected = sources.length > 0 && sources.every((s) => selected.has(s.id))

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
    setConfirming(false)
  }

  function toggleAll() {
    setSelected(allSelected ? new Set() : new Set(sources.map((s) => s.id)))
    setConfirming(false)
  }

  async function bulkDelete() {
    setBulkBusy(true)
    const results = await Promise.all(
      [...selected].map((id) => authedFetch(`/api/admin/event-sources/${id}`, { method: "DELETE" }))
    )
    setBulkBusy(false)
    const failed = results.filter((r) => !r.ok).length
    if (failed === 0) toast.success(`Obrisano ${results.length} izvora`)
    else toast.warning(`${results.length - failed} obrisano, ${failed} nije uspjelo`)
    setSelected(new Set())
    setConfirming(false)
    onDelete?.()
  }

  async function reparse(id: string, label: string) {
    if (reparsingId) return
    setReparsingId(id)
    try {
      const res = await authedFetch(`/api/admin/event-sources/${id}/reparse`, { method: "POST" })
      if (res.ok) { toast.success("Reparsiranje završeno", { description: label }); onReparse?.() }
      else toast.error("Reparsiranje neuspješno")
    } finally {
      setReparsingId(null)
    }
  }

  async function deleteSource(id: string, label: string) {
    const res = await authedFetch(`/api/admin/event-sources/${id}`, { method: "DELETE" })
    if (res.ok) {
      toast.success(`Obrisano: ${label}`)
      setSelected((p) => { const n = new Set(p); n.delete(id); return n })
      onDelete?.()
    } else {
      toast.error("Greška pri brisanju")
    }
  }

  const pageCount = pagination ? Math.max(1, Math.ceil(pagination.total / pagination.pageSize)) : 1
  const pageStart = !pagination || pagination.total === 0 ? 0 : (pagination.page - 1) * pagination.pageSize + 1
  const pageEnd = pagination ? Math.min(pagination.total, pagination.page * pagination.pageSize) : 0

  if (sources.length === 0 && (!pagination || pagination.total === 0)) {
    return (
      <EmptyState
        title="Još nema izvora"
        description="Zalijepite URL ili dodajte ručni izvor da biste započeli prikupljanje događaja."
      />
    )
  }

  return (
    <div className="flex flex-col gap-2">
      {selected.size > 0 && (
        <div className="flex items-center gap-3 rounded-lg border border-destructive/20 bg-destructive/5 px-3 py-2 text-sm">
          <span className="font-medium">{selected.size} odabrano</span>
          {confirming ? (
            <>
              <span className="text-destructive">Sigurno obrisati {selected.size} izvora?</span>
              <Button variant="destructive" size="sm" onClick={bulkDelete} disabled={bulkBusy}>
                Da, obriši
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>
                Ne
              </Button>
            </>
          ) : (
            <Button variant="destructive" size="sm" onClick={() => setConfirming(true)}>
              <Trash2 data-icon="inline-start" />
              Obriši odabrano
            </Button>
          )}
          <button onClick={() => { setSelected(new Set()); setConfirming(false) }} className="ml-auto cursor-pointer text-muted-foreground hover:text-foreground">
            Odustani
          </button>
        </div>
      )}
      <div className="overflow-x-auto rounded-xl border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="bg-muted/40">
              <TableHead className="w-10">
                <label className="inline-flex items-center justify-center pointer-coarse:min-w-11">
                  <input
                    type="checkbox"
                    checked={allSelected}
                    aria-label="Odaberi sve izvore na stranici"
                    onChange={toggleAll}
                    className="size-4 cursor-pointer rounded border-border accent-primary"
                  />
                </label>
              </TableHead>
              <TableHead>Izvor</TableHead>
              <TableHead>Organizator</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Pouzdanost</TableHead>
              <TableHead className="text-right">Kandidati</TableHead>
              <TableHead className="text-right whitespace-nowrap">Dodano</TableHead>
              <TableHead className="text-right">Akcije</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sources.map((s) => {
              const { primary, secondary } = sourceDisplayName(s)
              return (
                <TableRow key={s.id} className={selected.has(s.id) ? "bg-muted/30" : !s.adminViewedAt ? "bg-primary/5" : undefined}>
                  <TableCell>
                    <label className="inline-flex items-center justify-center pointer-coarse:min-w-11">
                      <input
                        type="checkbox"
                        checked={selected.has(s.id)}
                        aria-label={`Odaberi izvor ${primary}`}
                        onChange={() => toggle(s.id)}
                        className="size-4 cursor-pointer rounded border-border accent-primary"
                      />
                    </label>
                  </TableCell>
                  <TableCell className="max-w-[320px]">
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5">{typeIcon[s.type] ?? <FileText className="size-3.5 shrink-0 text-muted-foreground" />}</span>
                      <div className="min-w-0">
                        <Link href={`/admin/sources/${s.id}`} className={`block truncate text-foreground hover:underline pointer-coarse:py-3 ${!s.adminViewedAt ? "font-bold" : "font-medium"}`}>
                          {primary}
                        </Link>
                        {secondary && secondary !== primary && (
                          <span className="block truncate text-xs text-muted-foreground">{secondary}</span>
                        )}
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="text-sm">
                    {s.organizerName ? (
                      <div>
                        <span className="font-medium">{s.organizerName}</span>
                        {s.organizerEmail && <span className="block text-xs text-muted-foreground">{s.organizerEmail}</span>}
                      </div>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell><StatusBadge status={s.status} /></TableCell>
                  <TableCell className="text-right">
                    {s.confidence > 0 ? <ConfidenceBadge value={s.confidence} /> : <span className="text-muted-foreground">—</span>}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {s.pendingCandidateCount > 0 ? (
                      <span>
                        <span className="font-semibold">{s.pendingCandidateCount}</span>
                        {s.candidateCount !== s.pendingCandidateCount && (
                          <span className="text-muted-foreground"> / {s.candidateCount}</span>
                        )}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">{s.candidateCount ? "obrađeno" : "—"}</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap text-sm text-muted-foreground">
                    {formatRelative(s.createdAt)}
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex items-center justify-end gap-1">
                      <Button variant="outline" size="sm" nativeButton={false} render={<Link href={`/admin/sources/${s.id}`} />}>
                        <Eye data-icon="inline-start" />
                        Pregled
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={reparsingId === s.id ? `Reparsiranje u tijeku: ${primary}` : `Ponovno parsiraj: ${primary}`}
                        onClick={() => reparse(s.id, primary)}
                        disabled={reparsingId !== null}
                      >
                        {reparsingId === s.id ? <Loader2 className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}
                      </Button>
                      <DeleteButton label={`Obriši izvor ${primary}`} onDelete={() => deleteSource(s.id, primary)} />
                    </div>
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </div>
      {pagination && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-sm text-muted-foreground">
            {pagination.total === 0 ? "Nema rezultata" : `Prikaz ${pageStart}–${pageEnd} od ${pagination.total}`}
          </div>
          <div className="flex items-center gap-2">
            <Select items={PAGE_SIZE_OPTIONS} value={String(pagination.pageSize)} onValueChange={(v) => { if (v) onPageSizeChange?.(Number(v)) }}>
              <SelectTrigger className="w-28" aria-label="Broj izvora po stranici">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {[10, 25, 50, 100].map((size) => (
                    <SelectItem key={size} value={String(size)}>{size} / str.</SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            <Button variant="outline" disabled={pagination.page <= 1} onClick={() => onPageChange?.(pagination.page - 1)}>
              Prethodna
            </Button>
            <span className="text-sm text-muted-foreground">
              {pagination.page} / {pageCount}
            </span>
            <Button variant="outline" disabled={pagination.page >= pageCount} onClick={() => onPageChange?.(pagination.page + 1)}>
              Sljedeća
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
