"use client"

import { useRouter } from "next/navigation"
import { PageHeader } from "@/components/admin/page-header"
import { IntakeEntry } from "@/components/ai-intake/intake-entry"
import { authedFetch } from "@/lib/admin/api"

async function uploadPoster(file: File): Promise<string | undefined> {
  const form = new FormData()
  form.append("file", file)
  try {
    const res = await authedFetch("/api/admin/uploads/event-image", { method: "POST", body: form })
    return res.ok ? ((await res.json()) as { imageUrl?: string }).imageUrl : undefined
  } catch {
    return undefined
  }
}

export default function AdminIntakePage() {
  const router = useRouter()
  return (
    <>
      <PageHeader
        title="Novi događaji iz izvora"
        description="Plakat, PDF programa, poveznica ili tekst. Pronađene događaje pregledaš i kreiraš kao nacrte ili ih odmah objaviš."
        breadcrumbs={[{ label: "Administracija", href: "/admin" }, { label: "Događaji", href: "/admin/events" }, { label: "Iz izvora" }]}
      />
      <IntakeEntry channel="admin" manualHref="/admin/events/new" uploadImage={uploadPoster} onStarted={(id) => router.push(`/admin/events/new/ai/${id}`)} />
    </>
  )
}
