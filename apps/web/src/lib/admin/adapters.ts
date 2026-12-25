import { NO_STATS } from "@/lib/admin/source-checks"
import { safeExternalUrl } from "@/lib/safe-url"
import type { EventSource, ParsedCandidate, AdminEvent, DuplicateCandidate, MonitoredSource, MonitoredSourceRun } from "./types"
import { toUiEventStatus } from "./status"

type BE = Record<string, unknown>

type InlineShot = { mediaType?: string; base64?: string }

function inlineImageSrc(shot: InlineShot): string | undefined {
  return shot.base64 && /^image\/(jpeg|png|webp|gif)$/.test(shot.mediaType ?? "") && /^[A-Za-z0-9+/]+=*$/.test(shot.base64)
    ? `data:${shot.mediaType};base64,${shot.base64}` : undefined
}

export function adaptEventSource(src: BE): EventSource {
  const parsedJson = src.parsedJson as {
    candidates?: BE[]; title?: string; intake?: unknown; sourceImageUrl?: string; sourceImageUrls?: string[]; parseError?: string
    pendingScreenshot?: InlineShot; pendingScreenshots?: InlineShot[]
    supplements?: { id?: string; at?: string; text?: string; imageUrls?: string[]; inlineImages?: unknown[]; inlineImageCount?: number }[]
  } | null
  const inline = [...(parsedJson?.pendingScreenshots ?? []), ...(parsedJson?.pendingScreenshot ? [parsedJson.pendingScreenshot] : [])].map(inlineImageSrc).filter((src): src is string => Boolean(src))
  const uploaded = [...(parsedJson?.sourceImageUrls ?? []), ...(parsedJson?.sourceImageUrl ? [parsedJson.sourceImageUrl] : [])]
    .map((url) => safeExternalUrl(url)).filter((url): url is string => Boolean(url))
  const supplementImages = (parsedJson?.supplements ?? []).flatMap((item) => (item.imageUrls ?? []).map((url) => safeExternalUrl(url)).filter((url): url is string => Boolean(url)))
  const shot = parsedJson?.pendingScreenshot ?? parsedJson?.pendingScreenshots?.[0]
  const organizer = src.organizer as BE | null
  const firstCandidateTitle = (parsedJson?.candidates?.[0]?.title as string) || parsedJson?.title || undefined
  return {
    id: String(src.id),
    sourceUrl: (src.sourceUrl as string) ?? "",
    subject: (src.rawEmailSubject as string) ?? (src.sourceUrl as string) ?? `Source #${src.id}`,
    from: (src.rawEmailFrom as string) ?? "",
    type: adaptSourceType(src.type as string),
    status: adaptSourceStatus(src.status as string),
    confidence: (src.confidence as number) ?? 0,
    candidateCount: parsedJson?.candidates?.length ?? 0,
    pendingCandidateCount: (parsedJson?.candidates ?? []).filter(
      (candidate) => candidate._status !== "created" && candidate._status !== "ignored"
    ).length,
    createdAt: src.createdAt as string,
    adminViewedAt: (src.adminViewedAt as string | null) ?? null,
    rawText: (src.rawText as string) ?? undefined,
    sourceImageUrl: parsedJson?.sourceImageUrl,
    pendingScreenshotSrc: shot?.base64 && /^image\/(jpeg|png|webp|gif)$/.test(shot.mediaType ?? "") && /^[A-Za-z0-9+/]+=*$/.test(shot.base64)
      ? `data:${shot.mediaType};base64,${shot.base64}` : undefined,
    parseError: typeof parsedJson?.parseError === "string" ? parsedJson.parseError : undefined,
    sourceImageSrcs: [...new Set([...uploaded, ...inline, ...supplementImages])],
    supplements: (parsedJson?.supplements ?? []).filter((item) => typeof item.id === "string").map((item) => ({
      id: item.id as string, at: item.at ?? "", text: item.text,
      imageCount: (item.imageUrls?.length ?? 0) + (item.inlineImages?.length ?? item.inlineImageCount ?? 0),
    })),
    updatedAt: (src.updatedAt as string) ?? undefined,
    organizerName: (organizer?.name as string) ?? null,
    organizerEmail: (organizer?.email as string) ?? null,
    firstCandidateTitle,
    fromIntake: Boolean(parsedJson?.intake),
  }
}

export function adaptEventSourceCandidates(src: BE): ParsedCandidate[] {
  const parsedJson = src.parsedJson as { candidates?: BE[] } | null
  const candidates = parsedJson?.candidates ?? []
  return candidates.map((c, i) => ({
    id: `${src.id}-${i}`,
    sourceId: String(src.id),
    candidateIndex: i,
    title: (c.title as string) || "",
    description: (c.description as string) || "",
    startsAt: (c.startsAt as string) || null,
    endsAt: (c.endsAt as string) || null,
    occurrences: ((c.occurrences as BE[] | undefined) ?? []).map((occurrence) => ({
      id: occurrence.id as number | undefined,
      startsAt: occurrence.startsAt as string,
      endsAt: (occurrence.endsAt as string | null) ?? null,
      isAllDay: (occurrence.isAllDay as boolean) ?? false,
    })),
    venueName: (c.venueName as string) || null,
    address: (c.address as string) || null,
    lat: typeof c.lat === "number" ? c.lat : null,
    lng: typeof c.lng === "number" ? c.lng : null,
    locationNote: (c.locationNote as string) || null,
    city: (c.city as string) || null,
    county: (c.county as string) || null,
    region: (c.region as string) || null,
    category: (c.category as string) || null,
    isFree: (c.isFree as boolean | null) ?? null,
    priceText: (c.priceText as string) || null,
    ticketUrl: (c.ticketUrl as string) || null,
    organizerName: (c.organizerName as string) || null,
    imageUrl: (c.imageUrl as string) || null,
    confidence: (c.confidence as number) ?? 0,
    missingFields: (c.missingFields as string[]) ?? [],
    warnings: (c.warnings as string[]) ?? [],
    sourceUrl: (c.sourceUrl as string) || (src.sourceUrl as string) || "",
    _status: c._status as "pending" | "created" | "ignored" | undefined,
    _eventId: c._eventId as number | undefined,
    _existingEventId: c._existingEventId as number | undefined,
    _existingMatch: c._existingMatch as ParsedCandidate["_existingMatch"],
    _enriched: c._enriched === true,
    _proposal: c._proposal && typeof c._proposal === "object" ? c._proposal as ParsedCandidate["_proposal"] : undefined,
    _fromSupplement: c._fromSupplement === true,
    _fromSource: Array.isArray(c._fromSource) ? c._fromSource as ParsedCandidate["_fromSource"] : undefined,
    _alsoAt: Array.isArray(c._alsoAt) ? (c._alsoAt as string[]).filter((url) => /^https?:\/\//i.test(url)) : undefined,
  }))
}

export function adaptEvent(event: BE): AdminEvent {
  const city = event.city as BE | null
  const county = event.county as BE | null
  const region = event.region as BE | null
  const venue = event.venue as BE | null
  const category = event.category as BE | null
  const organizer = event.organizer as BE | null
  const createdBy = event.createdBy as BE | null
  const rawCats = (event.categories as Array<{ categoryId: number; category: BE }> | null) ?? []
  const categories = rawCats.map((ec) => ({
    id: (ec.category?.id ?? ec.categoryId) as number,
    name: (ec.category?.name as string) || "",
    slug: (ec.category?.slug as string) || "",
  }))
  const primaryCategoryId = (category?.id ?? event.categoryId) as number | undefined
  return {
    id: String(event.id),
    title: (event.title as string) || "",
    slug: (event.slug as string) || "",
    description: (event.description as string) || "",
    createdAt: event.createdAt as string,
    updatedAt: event.updatedAt as string,
    publishedAt: (event.publishedAt as string) || null,
    startsAt: (event.startsAt as string) || null,
    endsAt: (event.endsAt as string) || null,
    allDay: (event.isAllDay as boolean) ?? false,
    occurrences: ((event.occurrences as BE[] | undefined) ?? []).map((occurrence) => ({
      id: occurrence.id as number,
      startsAt: occurrence.startsAt as string,
      endsAt: (occurrence.endsAt as string | null) ?? null,
      isAllDay: (occurrence.isAllDay as boolean) ?? false,
    })),
    city: (city?.name as string) ?? null,
    cityName: (event.cityName as string) ?? null,
    county: (county?.name as string) ?? null,
    region: (region?.name as string) ?? null,
    venue: (venue?.name as string) ?? null,
    address: (event.address as string) ?? null,
    lat: (event.lat as number) ?? null,
    lng: (event.lng as number) ?? null,
    category: (category?.name as string) ?? null,
    categories,
    organizer: (organizer?.name as string) ?? null,
    createdBy: createdBy
      ? { id: createdBy.id as number, name: createdBy.name as string, email: createdBy.email as string }
      : null,
    isFree: (event.isFree as boolean | null) ?? null,
    isFeatured: (event.isFeatured as boolean) ?? false,
    priceText: (event.priceText as string) ?? null,
    ticketUrl: (event.ticketUrl as string) ?? null,
    sourceUrl: (event.sourceUrl as string) ?? null,
    sourceType: (event.sourceType as string) ?? null,
    sources: ((event.sources as BE[] | undefined) ?? []).map((s) => ({
      id: String(s.id),
      type: adaptSourceType(s.type as string),
      sourceUrl: (s.sourceUrl as string) ?? null,
    })),
    imageUrl: (event.imageUrl as string) ?? null,
    status: toUiEventStatus(event.status as string),
    confidence: (event.extractionConfidence as number) ?? 0.5,
    warnings: [],
    _venueId: event.venueId as number | undefined,
    _cityId: event.cityId as number | undefined,
    _countyId: event.countyId as number | undefined,
    _regionId: event.regionId as number | undefined,
    _categoryId: event.categoryId as number | undefined,
    _categoryIds: categories.length ? categories.map((c) => c.id) : primaryCategoryId ? [primaryCategoryId] : [],
    _organizerId: event.organizerId as number | undefined,
  }
}

export function adaptDuplicate(dup: BE): DuplicateCandidate {
  const eventA = dup.eventA as BE
  const eventB = dup.eventB as BE
  return {
    id: String(dup.id),
    eventA: {
      id: String(eventA.id),
      title: (eventA.title as string) || "",
      startsAt: (eventA.startsAt as string) || null,
      city: ((eventA.city as BE)?.name as string) ?? null,
    },
    eventB: {
      id: String(eventB.id),
      title: (eventB.title as string) || "",
      startsAt: (eventB.startsAt as string) || null,
      city: ((eventB.city as BE)?.name as string) ?? null,
    },
    score: (dup.score as number) ?? 0,
    reason: (dup.reason as string) ?? "",
    status: adaptDuplicateStatus(dup.status as string),
  }
}

export function adaptMonitoredSource(src: BE): MonitoredSource {
  const organizer = src.organizer as BE | null
  return {
    id: String(src.id),
    name: (src.name as string) ?? "",
    url: (src.url as string) ?? "",
    sourceType: (src.sourceType as MonitoredSource["sourceType"]) ?? "LISTING_PAGE",
    organizerName: (organizer?.name as string) ?? null,
    isActive: (src.isActive as boolean) ?? true,
    checkIntervalMinutes: (src.checkIntervalMinutes as number) ?? 720,
    nextCheckAt: src.nextCheckAt as string,
    lastCheckedAt: (src.lastCheckedAt as string | null) ?? null,
    lastStatus: (src.lastStatus as MonitoredSource["lastStatus"]) ?? null,
    consecutiveFailures: (src.consecutiveFailures as number) ?? 0,
    lastError: (src.lastError as string | null) ?? null,
    lastSuccessAt: (src.lastSuccessAt as string | null) ?? null,
    cityName: (src.cityName as string | null) ?? null,
    venueName: (src.venueName as string | null) ?? null,
    stats: { ...NO_STATS, ...(src.stats as Partial<MonitoredSource["stats"]> | undefined) },
  }
}

export function adaptMonitoredSourceRun(src: BE): MonitoredSourceRun {
  return {
    id: String(src.id),
    status: (src.status as MonitoredSourceRun["status"]) ?? "QUEUED",
    createdAt: src.createdAt as string,
    error: (src.error as string | null) ?? null,
    result: (src.result as MonitoredSourceRun["result"]) ?? null,
  }
}

function adaptSourceType(type: string): EventSource["type"] {
  const map: Record<string, EventSource["type"]> = {
    EMAIL: "manual",
    URL: "url",
    URL_SUBMISSION: "url",
    MANUAL: "manual",
    SCRAPE_DISCOVERY: "portal",
  }
  return map[type] ?? "manual"
}

function adaptSourceStatus(status: string): EventSource["status"] {
  const map: Record<string, EventSource["status"]> = {
    NEW: "queued",
    PARSED: "parsed",
    NEEDS_REVIEW: "needs_review",
    LINKED: "done",
    REJECTED: "error",
  }
  return map[status] ?? "queued"
}

function adaptDuplicateStatus(status: string): DuplicateCandidate["status"] {
  const map: Record<string, DuplicateCandidate["status"]> = {
    OPEN: "open",
    MERGED: "merged",
    DISMISSED: "dismissed",
  }
  return map[status] ?? "open"
}
