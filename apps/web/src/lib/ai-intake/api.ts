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
}

export async function startIntake(channel: IntakeChannel, input: IntakeInput): Promise<{ ok: true; view: IntakeView } | { ok: false; status: number; message: string }> {
  const form = new FormData()
  if (input.sourceUrl?.trim()) form.set("sourceUrl", input.sourceUrl.trim())
  if (input.text?.trim()) form.set("text", input.text.trim())
  if (input.screenshots?.length) form.set("screenshots", JSON.stringify(input.screenshots))
  if (input.document) form.set("document", input.document, input.document.name || "program.pdf")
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

export async function submitOrganizerIntake(id: number, items: { candidateIndex: number; event: Record<string, unknown> }[]): Promise<{ ok: true; result: SubmitResult } | { ok: false; message: string }> {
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

/** An image kept with the submission (no hosted copy), as an object URL for the preview. */
export async function intakeImageUrl(id: number, n: number): Promise<string | null> {
  const res = await orgFetch(`/api/organizer/ai-intake/${id}/images/${n}`).catch(() => null)
  return res?.ok ? URL.createObjectURL(await res.blob()) : null
}

/** The stored PDF, fetched with the session and opened in a new tab. */
export async function openIntakeDocument(channel: IntakeChannel, id: number) {
  const res = await fetcher(channel)(`${base(channel)}/${id}/document`)
  if (!res.ok) return
  const url = URL.createObjectURL(await res.blob())
  window.open(url, "_blank", "noopener")
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
