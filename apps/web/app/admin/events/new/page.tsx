"use client"

import { Suspense, useEffect, useState } from "react"
import { useSearchParams } from "next/navigation"
import { Loader2, Sparkles } from "lucide-react"
import { PageHeader } from "@/components/admin/page-header"
import { ButtonLink } from "@/components/ui/button"
import { EventCreateForm } from "@/components/admin/event-create-form"
import { SourcePreview } from "@/components/ai-intake/source-preview"
import { getIntake } from "@/lib/ai-intake/api"
import type { IntakeView } from "@/lib/ai-intake/model"

/**
 * `?izvor=<id>`: the editor completes an AI-first submission by hand. What was
 * sent stays on screen and starts the form; nothing is sent to the model again.
 */
function NewEventFromSource() {
  const raw = useSearchParams().get("izvor")
  const id = raw && /^\d+$/.test(raw) ? Number(raw) : null
  const [view, setView] = useState<IntakeView | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!id) return
    getIntake("admin", id).then(setView, (cause: unknown) => setError(cause instanceof Error ? cause.message : "Izvor nije pronađen."))
  }, [id])
  if (!id) return <EventCreateForm />
  if (error) return <><p role="alert" className="mb-4 text-sm text-destructive">{error} Događaj možete unijeti i bez njega.</p><EventCreateForm /></>
  if (!view) return <p role="status" className="flex items-center gap-2 text-sm"><Loader2 className="size-4 animate-spin" aria-hidden /> Učitavanje izvora…</p>
  return (
    <div className="flex flex-col gap-4">
      <SourcePreview view={view} channel="admin" withImages={false} />
      <EventCreateForm source={{ view, channel: "admin" }} />
    </div>
  )
}

export default function NewAdminEventPage() {
  return (
    <>
      <PageHeader
        title="Novi događaj"
        description="Ručno kreiraj događaj i po potrebi dodaj sliku."
        breadcrumbs={[{ label: "Administracija", href: "/admin" }, { label: "Događaji", href: "/admin/events" }, { label: "Novi događaj" }]}
        actions={<ButtonLink href="/admin/events/new/ai" variant="outline"><Sparkles data-icon="inline-start" />Iz plakata, PDF-a ili poveznice</ButtonLink>}
      />
      <Suspense fallback={null}><NewEventFromSource /></Suspense>
    </>
  )
}
