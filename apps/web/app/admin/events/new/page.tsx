"use client"

import { Sparkles } from "lucide-react"
import { PageHeader } from "@/components/admin/page-header"
import { ButtonLink } from "@/components/ui/button"
import { EventCreateForm } from "@/components/admin/event-create-form"

export default function NewAdminEventPage() {
  return (
    <>
      <PageHeader
        title="Novi događaj"
        description="Ručno kreiraj događaj i po potrebi dodaj sliku."
        breadcrumbs={[{ label: "Administracija", href: "/admin" }, { label: "Događaji", href: "/admin/events" }, { label: "Novi događaj" }]}
        actions={<ButtonLink href="/admin/events/new/ai" variant="outline"><Sparkles data-icon="inline-start" />Iz plakata, PDF-a ili poveznice</ButtonLink>}
      />
      <EventCreateForm />
    </>
  )
}
