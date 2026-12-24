"use client"

import { useParams } from "next/navigation"
import { PageHeader } from "@/components/admin/page-header"
import { AdminIntakeProgress } from "@/components/ai-intake/admin-intake-progress"

export default function AdminIntakeProgressPage() {
  const { id } = useParams<{ id: string }>()
  return (
    <>
      <PageHeader
        title="Obrada izvora"
        breadcrumbs={[{ label: "Administracija", href: "/admin" }, { label: "Događaji", href: "/admin/events" }, { label: "Iz izvora", href: "/admin/events/new/ai" }, { label: `#${id}` }]}
      />
      <AdminIntakeProgress id={Number(id)} />
    </>
  )
}
