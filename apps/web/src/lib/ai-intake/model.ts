import { buildOrganizerEventBody } from "@/lib/organizer/event-form-model"
import { scheduleRowsFromEvent, scheduleRowsToApi, validateScheduleRows, type ScheduleRow } from "@/lib/schedule-editor-model"

/** The fields AI-first review reports on (API: ai-intake/field-origins.ts). */
export type ReviewField = "title" | "startsAt" | "endsAt" | "city" | "venueName" | "address" | "category" | "price" | "ticketUrl" | "description" | "imageUrl"

export type FieldOrigins = {
  extracted: ReviewField[]
  uncertain: ReviewField[]
  missing: ReviewField[]
  yearAssumed: boolean
  confirmDate: boolean
}

export type DuplicateMatch = {
  id: number
  title: string
  startsAt: string
  cityName: string | null
  venueName: string | null
  href: string
  score: number
}

export type IntakeCandidate = {
  index: number
  status: "pending" | "created" | "ignored"
  eventId?: number
  title: string
  description: string
  startsAt: string
  endsAt: string
  isAllDay: boolean
  occurrences: { startsAt: string; endsAt?: string | null; isAllDay?: boolean }[]
  city: string
  venueName: string
  address: string
  category: string
  isFree: boolean | null
  priceText: string
  ticketUrl: string
  imageUrl: string
  sourceUrl: string
  lat?: number
  lng?: number
  /** Why it could not be placed without a person. */
  locationNote?: string
  warnings: string[]
  origins: FieldOrigins
  duplicates: DuplicateMatch[]
  hiddenDuplicate: boolean
}

export type IntakeView = {
  id: number
  state: "processing" | "ready" | "failed"
  error?: string
  channel: "organizer" | "admin"
  inputs: { images: number; pdf: boolean; url: boolean; text: boolean }
  /** How the input was read, when part of it was not (e.g. only the start of a long page). */
  notices?: string[]
  sourceUrl: string | null
  text: string | null
  images: string[]
  inlineImages: number
  /** The hosted copy of each inline image, once one was kept for the manual form. */
  keptImages?: (string | null)[]
  document: { pageCount: number; sizeBytes: number; readMode: "text" | "document" } | null
  createdAt: string
  candidates: IntakeCandidate[]
  duplicateChecksSkipped: number
  quota: { limit: number; used: number; remaining: number } | null
  alreadySubmitted?: boolean
}

export type ItemResult = { candidateIndex: number; status: "created" | "already" | "failed"; eventId?: number; eventStatus?: string; error?: string }
export type SubmitResult = { results: ItemResult[]; summary: { requested: number; created: number; already: number; failed: number }; source?: IntakeView }

/** One candidate as the person is editing it before submitting. */
export type CandidateEdit = {
  title: string
  description: string
  scheduleRows: ScheduleRow[]
  cityName: string
  venueName: string
  address: string
  lat?: number
  lng?: number
  categoryId: number | null
  isFree: boolean | null
  priceText: string
  ticketUrl: string
  sourceUrl: string
  imageUrl: string
  /** Required before submitting when the date was uncertain, missing or its year assumed. */
  dateConfirmed: boolean
}

export type Category = { id: number; name: string; slug: string }

/** The poster the person sent becomes the event image only when the model found none of its own. */
export function initialEdit(candidate: IntakeCandidate, view: Pick<IntakeView, "images" | "sourceUrl">, categories: Category[]): CandidateEdit {
  return {
    title: candidate.title ?? "",
    description: candidate.description ?? "",
    scheduleRows: scheduleRowsFromEvent({
      startsAt: candidate.startsAt || undefined,
      endsAt: candidate.endsAt || undefined,
      isAllDay: candidate.isAllDay,
      occurrences: candidate.occurrences?.length > 1 ? candidate.occurrences.map((o) => ({ startsAt: o.startsAt, endsAt: o.endsAt ?? null, isAllDay: o.isAllDay })) : undefined,
    }),
    cityName: candidate.city ?? "",
    venueName: candidate.venueName ?? "",
    address: candidate.address ?? "",
    lat: candidate.lat,
    lng: candidate.lng,
    categoryId: categories.find((c) => c.slug === candidate.category)?.id ?? null,
    // null stays null: an unknown price is never turned into "free" or "paid".
    isFree: candidate.isFree ?? null,
    priceText: candidate.priceText ?? "",
    ticketUrl: candidate.ticketUrl ?? "",
    sourceUrl: candidate.sourceUrl || view.sourceUrl || "",
    imageUrl: candidate.imageUrl || view.images[0] || "",
    dateConfirmed: !candidate.origins.confirmDate,
  }
}

/** Whether the event is on the map; the reason found while reading holds only until the place is edited. */
export function placeMessage(candidate: IntakeCandidate, edit: CandidateEdit): string | null {
  if (!edit.cityName.trim() || !(edit.venueName.trim() || edit.address.trim())) return null
  if (edit.lat != null && edit.lng != null) return "Mjesto je pronađeno na karti."
  const same = edit.cityName === (candidate.city ?? "") && edit.venueName === (candidate.venueName ?? "") && edit.address === (candidate.address ?? "")
  return (same && candidate.locationNote) || "Mjesto na karti odredit ćemo nakon spremanja."
}

/** Problems that keep one candidate from being submitted, in the person's words. */
export function editProblems(edit: CandidateEdit): string[] {
  const problems: string[] = []
  if (!edit.title.trim()) problems.push("Nedostaje naziv.")
  const schedule = validateScheduleRows(edit.scheduleRows, "batch")
  if (Object.keys(schedule).length) problems.push(Object.values(schedule)[0])
  if (!edit.dateConfirmed) problems.push("Potvrdite datum i vrijeme.")
  return problems
}

/** The organizer event body (same shape the manual form sends). */
export function editBody(edit: CandidateEdit) {
  const schedule = scheduleRowsToApi(edit.scheduleRows)
  return {
    title: edit.title.trim(),
    description: edit.description,
    ...buildOrganizerEventBody({
      schedule,
      sendOccurrences: edit.scheduleRows.length > 1,
      isFree: edit.isFree,
      priceText: edit.priceText,
      ticketUrl: edit.ticketUrl,
      sourceUrl: edit.sourceUrl,
      imageUrl: edit.imageUrl,
    }),
    cityName: edit.cityName.trim() || undefined,
    venueName: edit.venueName.trim() || undefined,
    address: edit.address.trim() || undefined,
    lat: edit.lat,
    lng: edit.lng,
    categoryId: edit.categoryId ?? undefined,
    categoryIds: edit.categoryId ? [edit.categoryId] : undefined,
  }
}

/** Fields that can be set once for many events. Only the ones the person filled are applied. */
export type SharedFields = Partial<Pick<CandidateEdit, "cityName" | "venueName" | "address" | "categoryId" | "isFree" | "priceText" | "ticketUrl" | "imageUrl">>

const PLACE_FIELDS: (keyof SharedFields)[] = ["cityName", "venueName", "address"]
const blank = (value: unknown) => value === undefined || value === null || (typeof value === "string" && value.trim() === "")
const sameValue = (a: unknown, b: unknown) =>
  typeof a === "string" && typeof b === "string" ? a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase() : a === b

/**
 * Applies the shared fields to the selected candidates only, by an explicit
 * action; candidates not selected are returned unchanged. An empty shared
 * field changes nothing (it never clears what a candidate has). A candidate
 * with a different value of its own keeps it and is reported in `conflicts`;
 * only `overwrite`, the person's second explicit choice, replaces it. A price
 * left as "not stated" (null) is a value, like free or paid.
 */
export function applySharedFields(edits: Record<number, CandidateEdit>, selected: Set<number>, shared: SharedFields, overwrite = false): { edits: Record<number, CandidateEdit>; conflicts: { index: number; fields: (keyof SharedFields)[] }[] } {
  const filled = Object.entries(shared).filter(([key, value]) => value !== undefined && (key === "isFree" || value !== "")) as [keyof SharedFields, unknown][]
  const next: Record<number, CandidateEdit> = {}
  const conflicts: { index: number; fields: (keyof SharedFields)[] }[] = []
  for (const [key, edit] of Object.entries(edits)) {
    const index = Number(key)
    if (!selected.has(index)) { next[index] = edit; continue }
    const changed: Partial<CandidateEdit> = {}
    const kept: (keyof SharedFields)[] = []
    for (const [field, value] of filled) {
      const current = edit[field]
      if (sameValue(current, value)) continue
      if (!overwrite && !blank(current)) { kept.push(field); continue }
      Object.assign(changed, { [field]: value })
    }
    if (kept.length) conflicts.push({ index, fields: kept })
    const movedPlace = PLACE_FIELDS.some((field) => field in changed)
    next[index] = Object.keys(changed).length ? { ...edit, ...changed, ...(movedPlace ? { lat: undefined, lng: undefined } : {}) } : edit
  }
  return { edits: next, conflicts }
}

/**
 * Which candidates start selected: every pending one, except a probable
 * duplicate of an event that already exists, which the person opts into.
 */
export function initialSelection(candidates: IntakeCandidate[]): Set<number> {
  return new Set(candidates.filter((c) => c.status === "pending" && c.duplicates.length === 0 && !c.hiddenDuplicate).map((c) => c.index))
}

export const FIELD_LABELS: Record<ReviewField, string> = {
  title: "naziv", startsAt: "datum i vrijeme", endsAt: "završetak", city: "grad", venueName: "mjesto", address: "adresa",
  category: "kategorija", price: "cijena", ticketUrl: "ulaznice", description: "opis", imageUrl: "slika",
}

/** "dd.mm.yyyy. u hh:mm" in Zagreb time, for compact rows. */
export function formatWhen(iso: string, allDay = false): string {
  if (!iso) return "bez datuma"
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return "bez datuma"
  const day = new Intl.DateTimeFormat("hr-HR", { timeZone: "Europe/Zagreb", day: "numeric", month: "numeric", year: "numeric", weekday: "short" }).format(date)
  if (allDay) return day
  const time = new Intl.DateTimeFormat("hr-HR", { timeZone: "Europe/Zagreb", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date)
  return `${day} u ${time}`
}

/** Items to send again after a partial failure: only the ones that failed. */
export function failedIndexes(result: SubmitResult | null): number[] {
  return result ? result.results.filter((r) => r.status === "failed").map((r) => r.candidateIndex) : []
}
