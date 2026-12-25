/** The admin content-quality report (GET /api/admin/content-quality). */

export type IssueGroup = "date" | "location" | "identity" | "info"
export type IssueSeverity = "important" | "suggested"

export type QualityIssue = {
  code: string
  severity: IssueSeverity
  group: IssueGroup
  message: string
  /** in_text: the description holds what the field lacks; address_known: entered, not placed on the map. */
  evidence?: "in_text" | "address_known"
  /** review: a person decides; processing: the system is still at it; unavailable: nothing we hold states it. */
  state?: IssueState
  /** What a dismissal applies to: this finding on this content. */
  fingerprint?: string
  /** The system can set it right on request. */
  fix?: "exhibition_range" | "slug"
}

export type IssueState = "review" | "processing" | "unavailable" | "failed"

export const STATE_LABELS: Record<IssueState, string> = {
  review: "Traži odluku", processing: "U automatskoj obradi", unavailable: "Podatak nije dostupan", failed: "Obrada nije uspjela",
}

/** A value a source gives and the event lacks (or another date than the event's), for a person to accept. */
export type QualitySuggestion = { id: number; code: string; field: string; proposal: Record<string, unknown>; evidence: string | null; source: string | null }

/** What the system wrote on its own in the last 30 days. */
export type AutoCorrection = { id: number; eventId: number; title: string; code: string; field: string; value: unknown; previous: unknown; evidence: string | null; at: string }

export type QualityEventSummary = {
  id: number
  title: string
  slug: string
  status: string
  startsAt: string
  endsAt: string | null
  isAllDay: boolean
  city: string | null
  venue: string | null
  address: string | null
  organizer: string | null
  isFree: boolean | null
  priceText: string | null
  ticketUrl: string | null
  sourceUrl: string | null
  sourceType: string
  hasImage: boolean
  createdAt: string
  publishedAt: string | null
  href: string
}

export type QualityEventRow = QualityEventSummary & { issues: QualityIssue[]; suggestions?: QualitySuggestion[] }

export type DuplicatePairRow = { score: number; reasons: string[]; a: QualityEventSummary; b: QualityEventSummary }

export type ContentQualityReport = {
  generatedAt: string
  since: string
  total: number
  truncated: boolean
  counts: Record<string, number>
  states?: Record<IssueState, number>
  corrected?: AutoCorrection[]
  events: QualityEventRow[]
  duplicates: DuplicatePairRow[]
}

export const ISSUE_LABELS: Record<string, string> = {
  date_month_mismatch: "Mjesec se ne slaže s opisom",
  date_year: "Sumnjiva godina",
  end_before_start: "Završetak prije početka",
  long_run: "Neobično dugo trajanje",
  timed_long_range: "Jedan termin kroz više dana",
  exhibition_timed: "Izložba upisana kao jedan termin",
  recurring_range: "Ponavljanje upisano kao jedan termin",
  permanent_event: "Stalni postav",
  date_text_conflict: "Datum se ne slaže s opisom",
  time_text_conflict: "Sat se ne slaže s opisom",
  midnight_start: "Početak u 00:00",
  missing_city: "Nema grada",
  missing_venue: "Nema mjesta održavanja",
  missing_coordinates: "Nije na karti",
  location_ambiguous: "Potvrdite mjesto na karti",
  location_pending: "Mjesto se određuje automatski",
  wrong_town_point: "Točka je u drugom gradu",
  placeholder_slug: "Adresa stranice ne odgovara naslovu",
  mixed_script: "Ćirilica u tekstu",
  missing_price: "Nema cijene",
  missing_link: "Nema poveznice",
  missing_organizer: "Nema organizatora",
  generic_category: "Samo općenita kategorija",
  short_description: "Kratak opis",
  missing_image: "Nema slike",
}

export const GROUP_LABELS: Record<IssueGroup, string> = {
  date: "Datumi",
  location: "Lokacija",
  identity: "Naslov i adresa",
  info: "Dodatne informacije",
}

export type QualityFilter = {
  /** "all", "duplicates", a group, or one issue code. */
  view: "all" | "duplicates" | IssueGroup | `code:${string}`
  importantOnly: boolean
  /** Only findings whose information is already in the description or address. */
  enteredElsewhere: boolean
  /** Only what waits for a person: without what is unavailable or still in processing. */
  decisionsOnly: boolean
  query: string
}

export const DEFAULT_FILTER: QualityFilter = { view: "all", importantOnly: false, enteredElsewhere: false, decisionsOnly: true, query: "" }

function fold(value: string): string {
  return value.normalize("NFD").replace(/\p{Diacritic}/gu, "").replace(/đ/gi, "d").toLowerCase()
}

function matchesQuery(event: QualityEventSummary, query: string): boolean {
  const q = fold(query.trim())
  if (!q) return true
  if (/^\d+$/.test(q) && String(event.id) === q) return true
  return fold(`${event.title} ${event.city ?? ""} ${event.venue ?? ""} ${event.organizer ?? ""}`).includes(q)
}

function issueMatches(issue: QualityIssue, filter: QualityFilter): boolean {
  if (filter.importantOnly && issue.severity !== "important") return false
  if (filter.enteredElsewhere && !issue.evidence) return false
  if (filter.decisionsOnly && issue.state && issue.state !== "review" && issue.state !== "failed") return false
  if (filter.view === "all") return true
  if (filter.view.startsWith("code:")) return issue.code === filter.view.slice(5)
  return issue.group === filter.view
}

/** Events with at least one finding the filter keeps, each with only those findings, most serious first. */
export function filterEvents(events: QualityEventRow[], filter: QualityFilter): QualityEventRow[] {
  if (filter.view === "duplicates") return []
  return events
    .filter((event) => matchesQuery(event, filter.query))
    .map((event) => ({ ...event, issues: event.issues.filter((issue) => issueMatches(issue, filter)) }))
    .filter((event) => event.issues.length > 0 || (filter.view === "all" && !filter.enteredElsewhere && !filter.importantOnly && Boolean(event.suggestions?.length)))
    .sort((a, b) => importantCount(b) - importantCount(a) || a.startsAt.localeCompare(b.startsAt))
}

function importantCount(event: QualityEventRow): number {
  return event.issues.filter((issue) => issue.severity === "important").length
}

export function filterDuplicates(pairs: DuplicatePairRow[], filter: QualityFilter): DuplicatePairRow[] {
  if (filter.view !== "all" && filter.view !== "duplicates") return []
  if (filter.enteredElsewhere) return []
  return pairs.filter((pair) => matchesQuery(pair.a, filter.query) || matchesQuery(pair.b, filter.query))
}

const ZAGREB = new Intl.DateTimeFormat("hr-HR", { timeZone: "Europe/Zagreb", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" })
const ZAGREB_DAY = new Intl.DateTimeFormat("hr-HR", { timeZone: "Europe/Zagreb", day: "2-digit", month: "2-digit", year: "numeric" })

/** "24. 12. 2026. 19:30" in Zagreb time; an all-day event without the clock. */
export function zagrebWhen(iso: string | null, allDay = false): string {
  if (!iso) return "—"
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return "—"
  return (allDay ? ZAGREB_DAY : ZAGREB).format(date)
}

/** A suggestion in words: "Cijena: 7 €". */
export function suggestionText(suggestion: Pick<QualitySuggestion, "code" | "proposal">): string {
  if (suggestion.code === "source_schedule") {
    const { startsAt, endsAt, isAllDay } = suggestion.proposal as { startsAt: string; endsAt?: string | null; isAllDay?: boolean }
    return `Izvor sada navodi drugi termin: ${zagrebWhen(startsAt, isAllDay)}${endsAt ? ` – ${zagrebWhen(endsAt, isAllDay)}` : ""}.`
  }
  const { value } = suggestion.proposal
  if (typeof value === "boolean") return value ? "ulaz slobodan" : "ulaz se plaća"
  return String(value ?? "")
}
