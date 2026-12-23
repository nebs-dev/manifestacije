import { notFound } from "next/navigation"
import { OrganizerIntakeReview } from "@/components/ai-intake/intake-review"

export default function OrganizerIntakePage({ params }: { params: { id: string } }) {
  const id = Number(params.id)
  if (!Number.isInteger(id) || id <= 0) notFound()
  return (
    <div className="flex flex-col gap-6">
      <h1 className="font-heading text-2xl font-semibold">Pregled novog događaja</h1>
      <OrganizerIntakeReview id={id} />
    </div>
  )
}
