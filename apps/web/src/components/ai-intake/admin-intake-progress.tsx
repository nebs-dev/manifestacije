"use client"

import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { AlertCircle, Loader2, RotateCcw } from "lucide-react"
import { Button, ButtonLink } from "@/components/ui/button"
import { getIntake, retryIntake } from "@/lib/ai-intake/api"
import type { IntakeView } from "@/lib/ai-intake/model"
import { SourcePreview } from "./source-preview"

/**
 * Waits for the admin's extraction, then hands over to the source review,
 * where candidates are checked and created (one, several or all at once).
 */
export function AdminIntakeProgress({ id }: { id: number }) {
  const router = useRouter()
  const [view, setView] = useState<IntakeView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [retrying, setRetrying] = useState(false)

  useEffect(() => {
    let stop = false
    async function tick() {
      try {
        const next = await getIntake("admin", id)
        if (stop) return
        setView(next)
        if (next.state === "ready") { router.replace(`/admin/sources/${id}`); return }
        if (next.state === "processing") setTimeout(() => { void tick() }, 2000)
      } catch (cause) {
        if (!stop) setError(cause instanceof Error ? cause.message : "Izvor nije pronađen.")
      }
    }
    void tick()
    return () => { stop = true }
  }, [id, router, retrying])

  async function retry() {
    const outcome = await retryIntake("admin", id)
    if (!outcome.ok) { setError(outcome.message ?? "Ponovni pokušaj nije uspio."); return }
    setError(null)
    setRetrying((r) => !r)
  }

  if (error) return <p role="alert" className="text-sm text-destructive">{error}</p>
  if (!view || view.state === "processing") {
    return (
      <div className="flex flex-col gap-3">
        <p role="status" className="flex items-center gap-2 text-sm"><Loader2 className="size-4 animate-spin" aria-hidden /> Izvlačim događaje iz izvora…</p>
        {view && <ButtonLink href={`/admin/events/new?izvor=${id}`} variant="outline" className="self-start">Unesi ručno</ButtonLink>}
      </div>
    )
  }
  if (view.state === "failed") {
    return (
      <div className="flex flex-col gap-4">
        <div role="alert" className="flex items-start gap-3 rounded-xl border border-destructive/50 bg-destructive/5 p-4">
          <AlertCircle className="mt-0.5 size-5 shrink-0 text-destructive" aria-hidden />
          <p className="text-sm">{view.error}</p>
        </div>
        <SourcePreview view={view} channel="admin" />
        <div className="flex flex-wrap gap-3">
          <Button type="button" variant="outline" onClick={() => void retry()}><RotateCcw className="size-4" aria-hidden /> Pokušaj ponovno</Button>
          <ButtonLink href={`/admin/sources/${id}`} variant="outline">Otvori izvor</ButtonLink>
          <ButtonLink href={`/admin/events/new?izvor=${id}`}>Unesi ručno</ButtonLink>
        </div>
      </div>
    )
  }
  return <p role="status" className="text-sm">Preusmjeravam na pregled izvora…</p>
}
