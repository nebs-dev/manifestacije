import { dateParts } from "@/lib/data"

export function eventCardDateDisplay(eventDate: string, displayDate?: string) {
  const date = displayDate ?? eventDate
  return {
    date,
    weekday: dateParts(date).weekday,
  }
}

/** Month shown with a trailing dot ("pro.") plus the full date for assistive tech. */
export function dateBadgeLabels(date: string) {
  const { day, month, monthLong, year } = dateParts(date)
  return { day, month: `${month}.`, full: `${day}. ${monthLong} ${year}.` }
}
