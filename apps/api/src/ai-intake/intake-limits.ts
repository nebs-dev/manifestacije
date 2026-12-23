import { zagrebLocalToUtc } from "../common/weekend";
import { zagrebDateKey } from "../common/zagreb-time";

/** AI processings an organizer may start per calendar day (Europe/Zagreb). */
export const DEFAULT_ORGANIZER_AI_DAILY_LIMIT = 20;

/**
 * `ORGANIZER_AI_DAILY_LIMIT` when it is a whole number of zero or more (zero
 * switches AI-first creation off for organizers), the default otherwise.
 */
export function organizerDailyLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ORGANIZER_AI_DAILY_LIMIT?.trim();
  if (!raw || !/^\d{1,4}$/.test(raw)) return DEFAULT_ORGANIZER_AI_DAILY_LIMIT;
  return Number(raw);
}

/** Midnight of today in Zagreb, as an instant: the daily limit resets then, not at UTC midnight. */
export function zagrebDayStart(now = new Date()): Date {
  const [year, month, day] = zagrebDateKey(now).split("-").map(Number);
  return zagrebLocalToUtc(year, month, day);
}

/**
 * A run still marked running after this long was cut off (a restart, a crash):
 * it is failed, and retryable. Longer than the longest legal run — four PDF
 * windows, each up to 180 s with one SDK retry, is about 24 min — so a slow
 * run is never declared dead while it still works; and a result that arrives
 * after all is discarded (see AiIntakeService.finishRun).
 */
export const STALE_RUN_MS = 30 * 60 * 1000;

/** True for a run that is still marked running but was cut off. */
export function isStaleRun(run: { status: string; createdAt: Date } | undefined, now = Date.now()): boolean {
  return run?.status === "running" && now - run.createdAt.getTime() > STALE_RUN_MS;
}

/** Text read together with a PDF (typed, or the page behind a link) is context, with its own budget. */
export const PDF_SUPPLEMENT_CHARS = 8000;
/** What the parser reads from a page or text alongside images (ai-event-parser.service.ts, charLimit). */
export const MEDIA_TEXT_CHARS = 12_000;

export function dailyLimitMessage(limit: number): string {
  return limit === 0
    ? "AI obrada trenutačno nije dostupna. Događaj unesite ručno."
    : `Danas ste iskoristili svih ${limit} AI obrada. Događaj možete unijeti ručno, a AI obrada ponovno je dostupna od ponoći.`;
}
