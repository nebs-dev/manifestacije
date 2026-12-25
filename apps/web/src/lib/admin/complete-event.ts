import { authedFetch } from "./api"
import { apiErrorText } from "@/lib/api-error"

const FIELD_LABELS: Record<string, string> = {
  description: "opis", isFree: "vrsta ulaza", priceText: "cijena", ticketUrl: "ulaznice", sourceUrl: "izvor",
  imageUrl: "slika", venueName: "mjesto", address: "adresa", organizerName: "organizator", category: "kategorija", startsAt: "termin",
}
export const fieldLabel = (field: string) => FIELD_LABELS[field] ?? field

/**
 * Completes an existing event with what a source or a form holds and the
 * event lacks. Nothing already entered on the event is changed; the message
 * says what was added.
 */
export async function completeEvent(eventId: number, from: { sourceId: number; candidateIndex: number; candidate?: Record<string, unknown> } | Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  const path = "sourceId" in from ? "fill-from-candidate" : "fill"
  let res: Response
  try {
    res = await authedFetch(`/api/admin/content-quality/events/${eventId}/${path}`, { method: "POST", body: JSON.stringify(from) })
  } catch { return { ok: false, message: "Nema veze s poslužiteljem. Ništa nije spremljeno; pokušajte ponovno." } }
  if (!res.ok) return { ok: false, message: await apiErrorText(res) }
  const { filled } = await res.json() as { filled: string[] }
  return { ok: true, message: filled.length ? `Događaj #${eventId} dopunjen: ${filled.map(fieldLabel).join(", ")}.` : `Događaj #${eventId} već ima sve ove podatke.` }
}
