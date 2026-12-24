"use client"

import { useRouter } from "next/navigation"
import { IntakeEntry } from "./intake-entry"
import { orgFetch } from "@/lib/organizer/api"

/**
 * Stores the poster copy the review and the manual fallback show. A failure
 * needs no message: the image then travels with the submission, is kept there,
 * and gets its hosted copy when the person chooses it in the manual form.
 */
async function uploadPoster(file: File): Promise<string | undefined> {
  const form = new FormData()
  form.append("file", file)
  try {
    const res = await orgFetch("/api/organizer/uploads/event-image", { method: "POST", body: form })
    return res.ok ? ((await res.json()) as { imageUrl?: string }).imageUrl : undefined
  } catch {
    return undefined
  }
}

export function OrganizerIntakeStart() {
  const router = useRouter()
  return <IntakeEntry channel="organizer" manualHref="/organizer/events/new/rucno" uploadImage={uploadPoster} onStarted={(id) => router.push(`/organizer/events/new/ai/${id}`)} />
}
