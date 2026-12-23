import Link from "next/link"
import { OrganizerEventForm } from "@/components/organizer/event-form"

export default function NewManualEventPage() {
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="font-heading text-2xl font-semibold">Novi događaj</h1>
        <p className="text-sm text-muted-foreground">
          Imate plakat, PDF ili poveznicu? <Link href="/organizer/events/new" className="text-primary underline">Ispunite automatski</Link>.
        </p>
      </div>
      <OrganizerEventForm />
    </div>
  )
}
