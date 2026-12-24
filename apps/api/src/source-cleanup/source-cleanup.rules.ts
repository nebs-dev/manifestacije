/**
 * What the source cleanup may remove, and when. Pure: the service reads the
 * rows, these functions decide, and every decision has a reason that is
 * counted (never the content itself).
 *
 * Scope: AI-first submissions only (an `intake` record in `parsedJson`). The
 * source row, its runs, its links to events, its metadata and the cleanup
 * marker stay; what goes is what was sent (PDF, inline images, hosted copies
 * nobody else uses, pasted text, fetched page) and, for a submission nobody
 * finished, the unused extraction.
 */

export type CleanupMode = "off" | "dry_run" | "apply";

/** Off unless the environment says otherwise; anything unknown is off. */
export function cleanupMode(env: NodeJS.ProcessEnv = process.env): CleanupMode {
  const value = env.SOURCE_CLEANUP_MODE?.trim().toLowerCase();
  return value === "dry_run" || value === "apply" ? value : "off";
}

export const CLEANUP_LIMITS = {
  /** An unfinished submission with no activity for this long is abandoned. */
  abandonedDays: 30,
  /** What was sent for a finished submission is kept this long after it was sent. */
  completedMonths: 12,
  batchSize: 50,
  maxBatches: 20,
} as const;

export type CleanupRule = "abandoned" | "completed";

export type SkipReason =
  | "processing"
  | "recent_activity"
  | "admin_review_pending"
  | "linked_event_in_review"
  | "not_old_enough"
  | "already_cleaned"
  | "not_intake"
  | "changed_during_cleanup";

export type CleanupCandidate = {
  parsedJson: unknown;
  eventId: number | null;
  createdAt: Date;
  updatedAt: Date;
  /** Status of the newest intake run, if any. */
  latestRunStatus: string | null;
  latestRunAt: Date | null;
  /** Statuses of the events created from this source's candidates. */
  linkedEventStatuses: string[];
  /** The source's own review status (NEW, PARSED, NEEDS_REVIEW, LINKED, REJECTED). */
  sourceStatus: string;
};

/** Statuses in which an editor's source still waits in the editors' queue. */
const EDITOR_QUEUE = new Set(["NEW", "PARSED", "NEEDS_REVIEW"]);

type StoredCandidate = { _status?: string; _eventId?: number; imageUrl?: string };

function candidatesOf(parsedJson: unknown): StoredCandidate[] {
  const list = (parsedJson as { candidates?: unknown } | null)?.candidates;
  return Array.isArray(list) ? (list as StoredCandidate[]) : [];
}

export function isIntake(parsedJson: unknown): boolean {
  const intake = (parsedJson as { intake?: unknown } | null)?.intake;
  return Boolean(intake && typeof intake === "object");
}

function channelOf(parsedJson: unknown): string | undefined {
  return ((parsedJson as { intake?: { channel?: unknown } } | null)?.intake?.channel as string | undefined) ?? undefined;
}

function monthsBefore(now: Date, months: number): Date {
  const at = new Date(now);
  at.setUTCMonth(at.getUTCMonth() - months);
  return at;
}

/** Decides one source. `eligible` carries the rule that applies. */
export function classify(source: CleanupCandidate, now: Date): { eligible: true; rule: CleanupRule } | { eligible: false; reason: SkipReason } {
  if (!isIntake(source.parsedJson)) return { eligible: false, reason: "not_intake" };
  if ((source.parsedJson as { cleanup?: unknown }).cleanup) return { eligible: false, reason: "already_cleaned" };
  // A run that is still going owns the source; a stale one is left for the
  // intake's own staleness handling, never cleaned under it.
  if (source.latestRunStatus === "running") return { eligible: false, reason: "processing" };

  const candidates = candidatesOf(source.parsedJson);
  const submitted = Boolean(source.eventId) || candidates.some((c) => c._status === "created");
  const pending = candidates.some((c) => c._status !== "created" && c._status !== "ignored");

  if (submitted) {
    if (source.createdAt >= monthsBefore(now, CLEANUP_LIMITS.completedMonths)) return { eligible: false, reason: "not_old_enough" };
    // An event from this source still waiting for an editor: its source stays.
    if (source.linkedEventStatuses.includes("PENDING_REVIEW")) return { eligible: false, reason: "linked_event_in_review" };
    if (pending && channelOf(source.parsedJson) === "admin") return { eligible: false, reason: "admin_review_pending" };
    return { eligible: true, rule: "completed" };
  }

  const cutoff = new Date(now.getTime() - CLEANUP_LIMITS.abandonedDays * 24 * 60 * 60 * 1000);
  const lastActivity = new Date(Math.max(source.updatedAt.getTime(), source.latestRunAt?.getTime() ?? 0));
  if (lastActivity >= cutoff) return { eligible: false, reason: "recent_activity" };
  // An editor's source with candidates nobody decided, or one an editor has
  // not yet handled (its processing failed, say), is the editors' queue, not
  // an abandoned draft.
  if (channelOf(source.parsedJson) === "admin" && (pending || EDITOR_QUEUE.has(source.sourceStatus))) return { eligible: false, reason: "admin_review_pending" };
  return { eligible: true, rule: "abandoned" };
}

/** Hosted image addresses the source holds as evidence (uploads and kept copies). */
export function hostedEvidence(parsedJson: unknown): string[] {
  const json = (parsedJson ?? {}) as { sourceImageUrls?: unknown; sourceImageUrl?: unknown; keptImages?: unknown; supplements?: { imageUrls?: unknown }[] };
  const urls = [
    ...(Array.isArray(json.sourceImageUrls) ? json.sourceImageUrls : []),
    ...(typeof json.sourceImageUrl === "string" ? [json.sourceImageUrl] : []),
    ...(json.keptImages && typeof json.keptImages === "object" ? Object.values(json.keptImages as Record<string, unknown>) : []),
    ...(Array.isArray(json.supplements) ? json.supplements.flatMap((item) => (Array.isArray(item?.imageUrls) ? item.imageUrls : [])) : []),
  ];
  return [...new Set(urls.filter((url): url is string => typeof url === "string" && url.length > 0))];
}

/** Counts of what the source holds that a cleanup would remove. */
export function contentCounts(source: { parsedJson: unknown; rawText: string | null; rawHtml: string | null; hasDocument: boolean }, rule: CleanupRule) {
  const json = (source.parsedJson ?? {}) as { pendingScreenshots?: unknown[]; pendingScreenshot?: unknown; supplements?: { inlineImages?: unknown[]; text?: string }[] };
  const inline = (json.pendingScreenshots?.length ?? 0) + (json.pendingScreenshot ? 1 : 0)
    + (json.supplements ?? []).reduce((sum, item) => sum + (item?.inlineImages?.length ?? 0), 0);
  return {
    pdfs: source.hasDocument ? 1 : 0,
    inlineImages: inline,
    texts: (source.rawText ? 1 : 0) + (source.rawHtml ? 1 : 0) + (json.supplements ?? []).filter((item) => item?.text).length,
    candidates: rule === "abandoned" ? candidatesOf(source.parsedJson).length : 0,
  };
}

/**
 * The source's JSON after cleanup: evidence gone, a marker left. An abandoned
 * submission also loses its unused extraction (the count stays); a finished
 * one keeps its candidates, which link to the events made from them.
 */
export function scrubbedJson(parsedJson: unknown, rule: CleanupRule, at: Date, keptHosted: string[]): Record<string, unknown> {
  const json = { ...((parsedJson ?? {}) as Record<string, unknown>) };
  const candidates = candidatesOf(parsedJson);
  delete json.pendingScreenshots;
  delete json.pendingScreenshot;
  delete json.keptImages;
  delete json.sourceImageUrl;
  delete json.contextHint;
  json.sourceImageUrls = keptHosted;
  if (Array.isArray(json.supplements)) {
    json.supplements = (json.supplements as Record<string, unknown>[]).map((item) => ({ id: item.id, at: item.at, imageCount: 0 }));
  }
  if (rule === "abandoned") {
    json.candidates = [];
    delete json.title;
  }
  json.cleanup = { at: at.toISOString(), rule, candidates: rule === "abandoned" ? candidates.length : undefined };
  return json;
}

/** A finished source's own candidates still point at the images events use. */
export function candidateImages(parsedJson: unknown): Set<string> {
  return new Set(candidatesOf(parsedJson).map((c) => c.imageUrl).filter((url): url is string => typeof url === "string" && url.length > 0));
}
