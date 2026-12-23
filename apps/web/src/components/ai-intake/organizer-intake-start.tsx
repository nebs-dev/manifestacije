"use client"

import { useRouter } from "next/navigation"
import { toast } from "sonner"
import { IntakeEntry } from "./intake-entry"
import { orgFetch } from "@/lib/organizer/api"

/** Stores the poster copy the review and the manual fallback show; extraction does not wait for it to succeed. */
async function uploadPoster(file: File): Promise<string | undefined> {
  const form = new FormData()
  form.append("file", file)
  try {
    const res = await orgFetch("/api/organizer/uploads/event-image", { method: "POST", body: form })
    if (!res.ok) throw new Error()
    return ((await res.json()) as { imageUrl?: string }).imageUrl
  } catch {
    toast.warning("Slika će se koristiti za obradu, ali nije spremljena.")
    return undefined
  }
}

export function OrganizerIntakeStart() {
  const router = useRouter()
  return <IntakeEntry channel="organizer" manualHref="/organizer/events/new/rucno" uploadImage={uploadPoster} onStarted={(id) => router.push(`/organizer/events/new/ai/${id}`)} />
}
