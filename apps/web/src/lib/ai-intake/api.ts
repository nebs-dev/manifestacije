import { orgFetch } from "@/lib/organizer/api"
import { authedFetch } from "@/lib/admin/api"
import type { IntakeView, SubmitResult } from "./model"

export type IntakeChannel = "organizer" | "admin"

const fetcher = (channel: IntakeChannel) => (channel === "organizer" ? orgFetch : authedFetch)
const base = (channel: IntakeChannel) => `/api/${channel}/ai-intake`

/** The API's message for the person (Croatian), or a general one. */
export async function errorMessage(res: Response, fallback = "Nešto nije uspjelo. Pokušajte ponovno."): Promise<string> {
  try {
    const body = await res.json()
    const message = Array.isArray(body?.message) ? body.message.join(" ") : body?.message
    return typeof message === "string" && message ? message : fallback
  } catch {
    return fallback
  }
}

export type IntakeInput = {
  sourceUrl?: string
  text?: string
  screenshots?: { base64: string; mediaType: string; imageUrl?: string }[]
  document?: File | null
  /** Admin only: a forwarded e-mail's subject and sender. */
  emailSubject?: string
  emailFrom?: string
}

export async function startIntake(channel: IntakeChannel, input: IntakeInput): Promise<{ ok: true; view: IntakeView } | { ok: false; status: number; message: string }> {
  const form = new FormData()
  if (input.sourceUrl?.trim()) form.set("sourceUrl", input.sourceUrl.trim())
  if (input.text?.trim()) form.set("text", input.text.trim())
  if (input.screenshots?.length) form.set("screenshots", JSON.stringify(input.screenshots))
  if (input.document) form.set("document", input.document, input.document.name || "program.pdf")
  if (input.emailSubject?.trim()) form.set("emailSubject", input.emailSubject.trim())
  if (input.emailFrom?.trim()) form.set("emailFrom", input.emailFrom.trim())
  const res = await fetcher(channel)(base(channel), { method: "POST", body: form })
  if (!res.ok) return { ok: false, status: res.status, message: await errorMessage(res) }
  return { ok: true, view: await res.json() }
}

export async function getIntake(channel: IntakeChannel, id: number): Promise<IntakeView> {
  const res = await fetcher(channel)(`${base(channel)}/${id}`)
  if (!res.ok) throw new Error(await errorMessage(res, "Unos nije pronađen."))
  return res.json()
}

export async function retryIntake(channel: IntakeChannel, id: number): Promise<{ ok: boolean; message?: string; view?: IntakeView }> {
  const res = await fetcher(channel)(`${base(channel)}/${id}/retry`, { method: "POST" })
  if (!res.ok) return { ok: false, message: await errorMessage(res) }
  return { ok: true, view: await res.json() }
}

export async function submitOrganizerIntake(id: number, items: { candidateIndex: number; event: Record<string, unknown>; dateConfirmed?: boolean }[]): Promise<{ ok: true; result: SubmitResult } | { ok: false; message: string }> {
  const res = await orgFetch(`/api/organizer/ai-intake/${id}/submit`, { method: "POST", body: JSON.stringify({ items }) })
  if (!res.ok) return { ok: false, message: await errorMessage(res) }
  return { ok: true, result: await res.json() }
}

export async function ignoreIntakeCandidates(id: number, candidateIndexes: number[]): Promise<IntakeView | null> {
  const res = await orgFetch(`/api/organizer/ai-intake/${id}/ignore`, { method: "POST", body: JSON.stringify({ candidateIndexes }) })
  return res.ok ? res.json() : null
}

/** Recorded for abandonment analysis; never blocks the person. */
export function recordManualFallback(channel: IntakeChannel, id: number, reason: "failed" | "no_events" | "chosen") {
  void fetcher(channel)(`${base(channel)}/${id}/manual`, { method: "POST", body: JSON.stringify({ reason }) }).catch(() => undefined)
}

export async function organizerQuota(): Promise<{ limit: number; used: number; remaining: number } | null> {
  const res = await orgFetch("/api/organizer/ai-intake/quota").catch(() => null)
  return res?.ok ? res.json() : null
}

export type OpenIntake = { id: number; createdAt: string; title: string; candidates: number; open: number; processing: boolean; failed: boolean }
export async function openOrganizerIntakes(): Promise<OpenIntake[]> {
  const res = await orgFetch("/api/organizer/ai-intake").catch(() => null)
  return res?.ok ? res.json() : []
}

export async function createEventsFromSource(id: number, body: { items: { candidateIndex: number }[]; publish: boolean; organizerId?: number }): Promise<{ ok: true; result: SubmitResult } | { ok: false; message: string }> {
  const res = await authedFetch(`/api/admin/event-sources/${id}/create-events`, { method: "POST", body: JSON.stringify(body) })
  if (!res.ok) return { ok: false, message: await errorMessage(res) }
  return { ok: true, result: await res.json() }
}

export type SharedFieldsOutcome = {
  updated: { candidateIndex: number; fields: string[] }[]
  conflicts: { candidateIndex: number; fields: string[]; title: string }[]
  skipped: number[]
}

/** Shared values for the selected candidates of a source, stored with them (admin review). */
export async function applySourceSharedFields(id: number, body: Record<string, unknown> & { candidateIndexes: number[]; overwrite?: boolean }): Promise<{ ok: true; result: SharedFieldsOutcome } | { ok: false; message: string }> {
  const res = await authedFetch(`/api/admin/event-sources/${id}/shared-fields`, { method: "POST", body: JSON.stringify(body) })
  if (!res.ok) return { ok: false, message: await errorMessage(res) }
  return { ok: true, result: await res.json() }
}

/** Stores an admin's poster copy, so a retry or the manual form can show it later; extraction does not wait for it to succeed. */
export async function uploadAdminPoster(file: File): Promise<string | undefined> {
  const form = new FormData()
  form.append("file", file)
  try {
    const res = await authedFetch("/api/admin/uploads/event-image", { method: "POST", body: form })
    return res.ok ? ((await res.json()) as { imageUrl?: string }).imageUrl : undefined
  } catch {
    return undefined
  }
}

/** An image kept with the submission (no hosted copy), as an object URL for the preview. */
export async function intakeImageUrl(channel: IntakeChannel, id: number, n: number): Promise<string | null> {
  const res = await fetcher(channel)(`${base(channel)}/${id}/images/${n}`).catch(() => null)
  return res?.ok ? URL.createObjectURL(await res.blob()) : null
}

/** A hosted copy of an image kept with the submission, made once, for use as the event image. */
export async function keepIntakeImage(channel: IntakeChannel, id: number, n: number): Promise<{ ok: true; imageUrl: string } | { ok: false; message: string }> {
  const res = await fetcher(channel)(`${base(channel)}/${id}/images/${n}/keep`, { method: "POST" }).catch(() => null)
  if (!res) return { ok: false, message: "Greška pri spajanju na server." }
  if (!res.ok) return { ok: false, message: await errorMessage(res) }
  return { ok: true, imageUrl: ((await res.json()) as { imageUrl: string }).imageUrl }
}

/**
 * Links an event completed by hand to the source it came from, so the source
 * counts as a completed submission. Best effort: the event is already saved.
 */
export async function linkIntakeEvent(channel: IntakeChannel, id: number, eventId: number): Promise<boolean> {
  const res = await fetcher(channel)(`${base(channel)}/${id}/manual-event`, { method: "POST", body: JSON.stringify({ eventId }) }).catch(() => null)
  return Boolean(res?.ok)
}

/** The stored PDF, fetched with the session and opened in a new tab. */
export async function openIntakeDocument(channel: IntakeChannel, id: number) {
  const res = await fetcher(channel)(`${base(channel)}/${id}/document`)
  if (!res.ok) return
  const url = URL.createObjectURL(await res.blob())
  window.open(url, "_blank", "noopener")
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
