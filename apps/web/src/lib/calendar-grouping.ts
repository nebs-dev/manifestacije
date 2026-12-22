import type { CroEvent } from "./data"

/** An exhibition-like span must cover at least this many calendar days. */
export const LONG_RUNNING_MIN_DAYS = 4
/** Above this many daily events the long-running section starts collapsed. */
export const LONG_RUNNING_COLLAPSE_ABOVE = 5

const dayNumber = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86_400_000

/**
 * True when a calendar entry (as produced by `eventEntriesOn`) is a middle day
 * of one continuous span of at least 4 Zagreb days. Conservative on purpose:
 * - events with several occurrences (festival programmes, recurring events)
 *   are never grouped: each occurrence is a real daily item;
 * - a single occurrence is the same thing as a legacy continuous range;
 * - the first and last day stay daily (opening / closing day);
 * - overnight events span 2 days at most, so they never qualify.
 */
export function isLongRunningEntry(entry: CroEvent): boolean {
  const day = entry.date
  let start: string
  let end: string | undefined
  if (entry.occurrences && entry.occurrences.length > 1) return false
  if (entry.occurrences?.length === 1) {
    const only = entry.occurrences[0]
    start = only.date
    end = only.endDate
  } else {
    // `date` may have been advanced to today for events in progress; the raw
    // start (Zagreb offset ISO) or the retained startDate is the true opening.
    start = entry.startsAtISO?.slice(0, 10) ?? entry.startDate ?? entry.date
    end = entry.endDate
  }
  if (!end || end <= start) return false
  if (dayNumber(end) - dayNumber(start) + 1 < LONG_RUNNING_MIN_DAYS) return false
  return day > start && day < end
}

export function splitDayEntries(list: CroEvent[]) {
  const daily: CroEvent[] = []
  const longRunning: CroEvent[] = []
  for (const entry of list) (isLongRunningEntry(entry) ? longRunning : daily).push(entry)
  return { daily, longRunning }
}

/** Expanded unless the day is already busy; never collapsed when it has no daily events. */
export function defaultLongRunningOpen(dailyCount: number): boolean {
  return dailyCount <= LONG_RUNNING_COLLAPSE_ABOVE
}
