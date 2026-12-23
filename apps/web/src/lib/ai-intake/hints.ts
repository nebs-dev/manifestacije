import type { FieldHint, FieldHintKey } from "@/components/organizer/event-form"
import type { FieldOrigins, ReviewField } from "./model"

const KEY_FIELDS: Record<FieldHintKey, ReviewField[]> = {
  title: ["title"],
  description: ["description"],
  schedule: ["startsAt"],
  venue: ["venueName"],
  location: ["city", "address"],
  categories: ["category"],
  price: ["price"],
  ticketUrl: ["ticketUrl"],
}

/** One badge per form section: uncertain wins, then extracted; missing only when nothing in it was found. */
export function formHints(origins: FieldOrigins): Partial<Record<FieldHintKey, FieldHint>> {
  const hints: Partial<Record<FieldHintKey, FieldHint>> = {}
  for (const [key, fields] of Object.entries(KEY_FIELDS) as [FieldHintKey, ReviewField[]][]) {
    if (fields.some((f) => origins.uncertain.includes(f))) hints[key] = "uncertain"
    else if (fields.some((f) => origins.extracted.includes(f))) hints[key] = "extracted"
    else hints[key] = "missing"
  }
  if (origins.uncertain.includes("endsAt") && hints.schedule === "extracted") hints.schedule = "uncertain"
  return hints
}
