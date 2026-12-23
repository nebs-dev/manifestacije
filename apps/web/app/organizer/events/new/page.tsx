import { OrganizerIntakeStart } from "@/components/ai-intake/organizer-intake-start"

export default function NewEventPage() {
  return (
    <div className="flex flex-col gap-6">
      <h1 className="font-heading text-2xl font-semibold">Novi događaj</h1>
      <OrganizerIntakeStart />
    </div>
  )
}
