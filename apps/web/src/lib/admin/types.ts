export type SourceType = "url" | "manual" | "portal" | "organizer" | "tourist-board"

export type SourceStatus =
  | "queued"
  | "parsing"
  | "parsed"
  | "needs_review"
  | "error"
  | "done"

export type EventStatus =
  | "pending"
  | "published"
  | "rejected"
  | "archived"
  | "draft"

export type DuplicateStatus = "open" | "merged" | "dismissed"

export interface AdminOrganizer {
  id: number
  name: string
  slug: string
  status: string
}

export interface EventSource {
  id: string
  sourceUrl: string
  subject: string
  from: string
  type: SourceType
  status: SourceStatus
  confidence: number
  candidateCount: number
  /** Candidates nobody has created or ignored yet — the work left on this row. */
  pendingCandidateCount: number
  createdAt: string
  adminViewedAt: string | null
  rawText?: string
  sourceImageUrl?: string
  /** Poster kept inline when parsing failed and no uploaded copy exists (data: URL). */
  pendingScreenshotSrc?: string
  /** Every evidence image: uploaded copies and inline posters (EVT-07). */
  sourceImageSrcs?: string[]
  /** Editor supplements added for re-parsing (EVT-08), oldest first. */
  supplements?: { id: string; at: string; text?: string; imageCount: number }[]
  updatedAt?: string
  /** Why automatic parsing did not complete; the source is kept for review. */
  parseError?: string
  organizerName: string | null
  organizerEmail: string | null
  firstCandidateTitle?: string
  /** Sent through AI-first creation: what was sent is kept for the manual form. */
  fromIntake?: boolean
}

export interface ParsedCandidate {
  id: string
  sourceId: string
  candidateIndex: number
  title: string
  description: string
  startsAt: string | null
  endsAt: string | null
  isAllDay?: boolean
  occurrences?: EventOccurrenceInput[]
  venueName: string | null
  address: string | null
  city: string | null
  county: string | null
  region: string | null
  category: string | null
  isFree: boolean | null
  /** Editorial, set by an admin in the review card — never by the parser. */
  isFeatured?: boolean
  priceText: string | null
  ticketUrl: string | null
  organizerName: string | null
  imageUrl: string | null
  confidence: number
  missingFields: string[]
  warnings: string[]
  sourceUrl: string
  /** Where the API placed it when it was read, if it could. */
  lat?: number | null
  lng?: number | null
  /** Why it could not be placed without a person. */
  locationNote?: string | null
  _status?: "pending" | "created" | "ignored"
  _eventId?: number
  /** A published event that looks like this candidate. Advisory only — the
   *  candidate stays fully importable, since a wrong guess must not stop a
   *  genuinely new event from being added. */
  _existingEventId?: number
  /** Why it looks like that event. */
  _existingMatch?: { kind?: "same" | "place_conflict" | "programme" | "likely"; reasons: string[] }
  /** It completed an existing event instead of becoming a new one. */
  _enriched?: boolean
  /** Field values a later (supplemental) parse suggests; never applied automatically (EVT-08). */
  _proposal?: CandidateProposal
  /** Added by a supplemental parse rather than the original one. */
  _fromSupplement?: boolean
  /** What the page itself did not say and the settings of its source did. */
  _fromSource?: ("city" | "venueName")[]
  /** Other pages that announce the same event. */
  _alsoAt?: string[]
}

export interface AdminEvent {
  id: string
  title: string
  slug: string
  description: string
  createdAt: string
  updatedAt: string
  publishedAt: string | null
  startsAt: string | null
  endsAt: string | null
  allDay: boolean
  occurrences: EventOccurrenceInput[]
  city: string | null
  cityName: string | null
  county: string | null
  region: string | null
  venue: string | null
  address: string | null
  lat: number | null
  lng: number | null
  category: string | null
  categories: { id: number; name: string; slug: string }[]
  organizer: string | null
  createdBy: { id: number; name: string; email: string } | null
  isFree: boolean | null
  isFeatured: boolean
  priceText: string | null
  ticketUrl: string | null
  sourceUrl: string | null
  sourceType: string | null
  sources: { id: string; type: string; sourceUrl: string | null }[]
  imageUrl: string | null
  status: EventStatus
  confidence: number
  warnings: string[]
  _venueId?: number
  _cityId?: number
  _countyId?: number
  _regionId?: number
  _categoryId?: number
  _categoryIds?: number[]
  _organizerId?: number
}

export interface EventOccurrenceInput {
  id?: number
  startsAt: string
  endsAt?: string | null
  isAllDay?: boolean
}

export interface PaginatedAdminEvents {
  items: AdminEvent[]
  total: number
  page: number
  pageSize: number
  pageCount: number
}

export type MonitoredSourceType = "LISTING_PAGE" | "EVENT_PAGE"
export type MonitoredSourceCheckStatus = "OK" | "UNCHANGED" | "ERROR" | null

export interface MonitoredSource {
  id: string
  name: string
  url: string
  sourceType: MonitoredSourceType
  organizerName: string | null
  isActive: boolean
  checkIntervalMinutes: number
  nextCheckAt: string
  lastCheckedAt: string | null
  lastSuccessAt: string | null
  lastStatus: MonitoredSourceCheckStatus
  consecutiveFailures: number
  lastError: string | null
  /** Used for candidates whose page names neither. */
  cityName: string | null
  venueName: string | null
  stats: MonitoredSourceStats
}

/** Checks and what they found over the last 30 days; decisions over all time. */
export interface MonitoredSourceStats {
  checks: number
  failed: number
  found: number
  matched: number
  duplicates: number
  costUsd: number
  postponed: number
  /** What the last check left undone. */
  last?: Pick<NonNullable<MonitoredSourceRun["result"]>, "outcome" | "partial" | "toRetry" | "ai"> | null
  accepted: number
  rejected: number
  waiting: number
}

export interface MonitoredSourceRun {
  id: string
  status: "QUEUED" | "RUNNING" | "DONE" | "FAILED"
  createdAt: string
  error: string | null
  result: { outcome?: string; itemsFound?: number; itemsNew?: number; candidatesCreated?: number; eventSourceId?: number; partial?: boolean; pages?: number; unread?: number; toRetry?: number
    counts?: Partial<Record<"new" | "incomplete" | "existing" | "updated" | "duplicates" | "known" | "expired" | "irrelevant" | "failures", number>>
    ai?: { calls: number; costUsd: number; postponed: number; reservedUsd?: number; resting?: number }
    /** How the page was read: entries its own form gave, and blocks that needed a reader. */
    listing?: { structured?: number; entries?: number; unresolved?: number }
    /** Taken for no event, so that it can be checked. */
    leftOut?: { title: string; url: string; reason: string }[]; leftOutCount?: number } | null
}

export interface DuplicateCandidate {
  id: string
  eventA: { id: string; title: string; startsAt: string | null; city: string | null }
  eventB: { id: string; title: string; startsAt: string | null; city: string | null }
  score: number
  reason: string
  status: DuplicateStatus
}

export type CandidateProposal = Partial<{
  title: string
  description: string
  startsAt: string
  endsAt: string
  isAllDay: boolean
  occurrences: EventOccurrenceInput[]
  venueName: string
  address: string
  city: string
  category: string
  isFree: boolean | null
  priceText: string
  ticketUrl: string
  organizerName: string
}>
