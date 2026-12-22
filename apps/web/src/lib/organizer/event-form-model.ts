import { safeExternalUrl } from "@/lib/safe-url"

type ScheduleItem = { id?: number; startsAt: string; endsAt: string | null; isAllDay: boolean }

/** Optional fields are initialized from stored values and sent as explicit null
 * only when cleared; changing the pricing state never resets their inputs. */
export function buildOrganizerEventBody(input: {
  schedule: ScheduleItem[]
  sendOccurrences: boolean
  isFree: boolean | null
  priceText: string
  ticketUrl: string
  sourceUrl: string
  imageUrl: string
}) {
  const first = input.schedule[0]
  return {
    startsAt: first.startsAt,
    endsAt: first.endsAt ?? null,
    isAllDay: first.isAllDay,
    occurrences: input.sendOccurrences ? input.schedule : undefined,
    isFree: input.isFree,
    priceText: input.priceText.trim() || null,
    ticketUrl: input.ticketUrl.trim() || null,
    sourceUrl: input.sourceUrl.trim() || null,
    imageUrl: input.imageUrl || null,
  }
}

/** True when the field still holds a stored value that is not a valid link
 *  (it is never rendered as a link; the organizer should fix or clear it). */
export function invalidLegacyUrl(value: string, initial: string | null | undefined, allowContactLinks = false) {
  const trimmed = value.trim()
  return Boolean(trimmed && initial && trimmed === initial.trim() && !safeExternalUrl(trimmed, { allowContactLinks }))
}

/** Croatian error for a new/changed link that the API would reject; an
 *  unchanged legacy value is allowed through so unrelated edits can be saved. */
export function organizerUrlErrors(
  values: { ticketUrl?: string; sourceUrl: string },
  initial?: { ticketUrl?: string | null; sourceUrl?: string | null },
): { ticketUrl?: string; sourceUrl?: string } {
  const changedAndInvalid = (value: string | undefined, stored: string | null | undefined, allowContactLinks: boolean) => {
    const trimmed = value?.trim()
    if (!trimmed || trimmed === stored?.trim()) return false
    return !safeExternalUrl(trimmed, { allowContactLinks })
  }
  return {
    ...(changedAndInvalid(values.ticketUrl, initial?.ticketUrl, true)
      ? { ticketUrl: "Link za ulaznice mora biti web adresa (npr. https://www.entrio.hr/…), tel: ili mailto: poveznica." } : {}),
    ...(changedAndInvalid(values.sourceUrl, initial?.sourceUrl, false)
      ? { sourceUrl: "Poveznica na događaj mora biti web adresa (npr. https://…)." } : {}),
  }
}

/** The first URL problem, as one message (kept for callers that show one). */
export function organizerUrlError(
  values: { ticketUrl?: string; sourceUrl: string },
  initial?: { ticketUrl?: string | null; sourceUrl?: string | null },
) {
  const errors = organizerUrlErrors(values, initial)
  return errors.ticketUrl ?? errors.sourceUrl ?? null
}
