"use client"

import { useRouter } from "next/navigation"
import { PageHeader } from "@/components/admin/page-header"
import { IntakeEntry } from "@/components/ai-intake/intake-entry"
import { uploadAdminPoster } from "@/lib/ai-intake/api"

export default function AdminIntakePage() {
  const router = useRouter()
  return (
    <>
      <PageHeader
        title="Novi događaji iz izvora"
        description="Plakat, PDF programa, poveznica ili tekst. Pronađene događaje pregledaš i kreiraš kao nacrte ili ih odmah objaviš."
        breadcrumbs={[{ label: "Administracija", href: "/admin" }, { label: "Događaji", href: "/admin/events" }, { label: "Iz izvora" }]}
      />
      <IntakeEntry channel="admin" manualHref="/admin/events/new" uploadImage={uploadAdminPoster} withEmailDetails onStarted={(id) => router.push(`/admin/events/new/ai/${id}`)} />
    </>
  )
}
