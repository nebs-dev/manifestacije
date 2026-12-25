"use client"

import { apiErrorText } from "@/lib/api-error"
import { useState } from "react"
import Link from "next/link"
import { Globe, FileText, Play, Loader2, Pause, PlayCircle } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { StatusBadge } from "@/components/admin/status-badge"
import { EmptyState, DeleteButton } from "@/components/admin/states"
import { formatRelative } from "@/lib/admin/format"
import { authedFetch } from "@/lib/admin/api"
import { formatCost, leftUndone, usefulness } from "@/lib/admin/source-checks"
import type { MonitoredSource } from "@/lib/admin/types"

function hostname(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, "") }
  catch { return url }
}

function formatNextCheck(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return "—"
  if (date.getTime() <= Date.now()) return "uskoro"
  return date.toLocaleString("hr-HR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
}

export function MonitoredSourceTable({ sources, onChange }: { sources: MonitoredSource[]; onChange?: () => void }) {
  const [runningId, setRunningId] = useState<string | null>(null)
  const [togglingId, setTogglingId] = useState<string | null>(null)

  async function runNow(id: string, name: string) {
    if (runningId) return
    setRunningId(id)
    try {
      const res = await authedFetch(`/api/admin/monitored-sources/${id}/run`, { method: "POST" })
      if (res.ok) { toast.success("Provjera završena", { description: name }); onChange?.() }
      else toast.error("Provjera neuspješna", { description: await apiErrorText(res) })
    } finally {
      setRunningId(null)
    }
  }

  async function toggleActive(source: MonitoredSource) {
    if (togglingId) return
    setTogglingId(source.id)
    try {
      const res = await authedFetch(`/api/admin/monitored-sources/${source.id}`, {
        method: "PUT",
        body: JSON.stringify({ isActive: !source.isActive }),
      })
      if (res.ok) { onChange?.() }
      else toast.error("Promjena statusa neuspješna")
    } finally {
      setTogglingId(null)
    }
  }

  async function deleteSource(id: string, name: string) {
    const res = await authedFetch(`/api/admin/monitored-sources/${id}`, { method: "DELETE" })
    if (res.ok) { toast.success(`Obrisano: ${name}`); onChange?.() }
    else toast.error("Greška pri brisanju")
  }

  if (sources.length === 0) {
    return (
      <EmptyState
        title="Još nema nadziranih izvora"
        description="Dodajte URL turističke zajednice, organizatora ili portala da se periodički provjerava."
      />
    )
  }

  return (
    <div className="overflow-x-auto rounded-xl border border-border bg-card">
      <Table>
        <TableHeader>
          <TableRow className="bg-muted/40">
            <TableHead>Izvor</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="text-right">Novi</TableHead>
            <TableHead className="text-right">Već imamo</TableHead>
            <TableHead className="text-right">Duplikati</TableHead>
            <TableHead className="text-right whitespace-nowrap">AI trošak</TableHead>
            <TableHead>Korisnost</TableHead>
            <TableHead className="text-right whitespace-nowrap">Zadnja uspješna</TableHead>
            <TableHead className="text-right whitespace-nowrap">Sljedeća provjera</TableHead>
            <TableHead className="text-right">Akcije</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {sources.map((s) => { const useful = usefulness(s); return (
            <TableRow key={s.id} className={!s.isActive ? "opacity-60" : undefined}>
              <TableCell className="max-w-[280px]">
                <div className="flex items-start gap-2">
                  {s.sourceType === "LISTING_PAGE" ? (
                    <Globe className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <FileText className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <div className="min-w-0">
                    <Link href={`/admin/monitored-sources/${s.id}`} className="block truncate font-medium text-foreground hover:underline">
                      {s.name}
                    </Link>
                    <span className="block truncate text-xs text-muted-foreground">{hostname(s.url)}</span>
                  </div>
                </div>
              </TableCell>
              <TableCell>
                <div className="flex items-center gap-1.5">
                  {!s.isActive ? <StatusBadge status="archived" /> : s.lastStatus ? <StatusBadge status={s.lastStatus} /> : <span className="text-xs text-muted-foreground">Još nije provjereno</span>}
                </div>
                {s.consecutiveFailures > 0 && (
                  <span className="mt-1 block max-w-[220px] text-xs text-destructive">
                    Neuspjelih zaredom: {s.consecutiveFailures}{s.lastError ? ` — ${s.lastError}` : ""}
                  </span>
                )}
                {leftUndone(s.stats.last).map((note) => <span key={note} className="mt-1 block max-w-[220px] text-xs text-muted-foreground">{note}</span>)}
              </TableCell>
              <TableCell className="text-right tabular-nums">{s.stats.found}</TableCell>
              <TableCell className="text-right tabular-nums">{s.stats.matched}</TableCell>
              <TableCell className="text-right tabular-nums">{s.stats.duplicates}</TableCell>
              <TableCell className="text-right whitespace-nowrap tabular-nums">{formatCost(s.stats.costUsd)}</TableCell>
              <TableCell className={useful.low ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>{useful.label}</TableCell>
              <TableCell className="text-right whitespace-nowrap text-sm text-muted-foreground">
                {s.lastSuccessAt ? formatRelative(s.lastSuccessAt) : "—"}
              </TableCell>
              <TableCell className="text-right whitespace-nowrap text-sm text-muted-foreground">
                {s.isActive ? formatNextCheck(s.nextCheckAt) : "pauzirano"}
              </TableCell>
              <TableCell className="text-right">
                <div className="flex items-center justify-end gap-1">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={runningId === s.id ? `Provjera u tijeku: ${s.name}` : `Provjeri sada: ${s.name}`}
                    onClick={() => runNow(s.id, s.name)}
                    disabled={runningId !== null}
                  >
                    {runningId === s.id ? <Loader2 className="animate-spin" aria-hidden /> : <Play aria-hidden />}
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={s.isActive ? `Pauziraj: ${s.name}` : `Nastavi: ${s.name}`}
                    onClick={() => toggleActive(s)}
                    disabled={togglingId !== null}
                  >
                    {togglingId === s.id ? <Loader2 className="animate-spin" aria-hidden /> : s.isActive ? <Pause aria-hidden /> : <PlayCircle aria-hidden />}
                  </Button>
                  <DeleteButton label={`Obriši izvor ${s.name}`} onDelete={() => deleteSource(s.id, s.name)} />
                </div>
              </TableCell>
            </TableRow>
          )})}
        </TableBody>
      </Table>
    </div>
  )
}
