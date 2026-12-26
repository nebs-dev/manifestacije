import { ROOT_CONTEXT, context } from "@opentelemetry/api";
import { propagateAttributes, startObservation } from "@langfuse/tracing";
import type { LangfuseGeneration, LangfuseSpan } from "@langfuse/tracing";
import { capturesContentFor, type ContentOrigin, langfuseEnabled, recordContentTrace, trackLangfuseRequest } from "./langfuse";
import { CONTENT_OBSERVATION_NAME } from "./langfuse-content-retention";
import { redactDeep, redactString } from "./redact";
import { currentRequestContext, currentRequestId, setLangfuseTraceId } from "./request-context";

/** What a caller of the extractor says about itself, for traces only. */
export type UsageInfo = {
  usage?: ProviderUsage;
  model: string;
  promptVersion: string;
  /** Known only for a reply that arrived. */
  stopReason?: string | null;
  /** False when the API refused the schema and the call ran without it. */
  structuredOutput?: boolean;
};

export type AiTelemetry = {
  /** e.g. "admin.manual_source", "monitored_source.listing", "organizer.submission". */
  operation?: string;
  /** Internal identifiers: event source, monitored source, event, user. Never content. */
  ids?: Record<string, string | number | undefined | null>;
  /** Called once per model call with its token usage, traced or not (the live eval's cost guard). */
  onUsage?: (info: UsageInfo) => void;
  /** Where the text came from; only "request_input" can be captured (see `capturesContentFor`). */
  contentOrigin: ContentOrigin;
};

/**
 * USD per million tokens, from https://platform.claude.com/docs/en/about-claude/pricing
 * (read 2026-12-15). An estimate for the trace; the invoice is the authority.
 */
export const MODEL_PRICING_USD_PER_MTOK: Record<string, { input: number; output: number; cacheWrite: number; cacheRead: number }> = {
  "claude-haiku-4-5": { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 },
  // Prompts of up to 100,000 tokens; longer ones cost five times as much (read 2026-12-25).
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
};

export type ProviderUsage = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
};

export function estimateCostUsd(model: string, usage: ProviderUsage | undefined) {
  const price = MODEL_PRICING_USD_PER_MTOK[model];
  if (!price || !usage) return undefined;
  const input = ((usage.input_tokens ?? 0) * price.input) / 1e6;
  const output = ((usage.output_tokens ?? 0) * price.output) / 1e6;
  const cacheWrite = ((usage.cache_creation_input_tokens ?? 0) * price.cacheWrite) / 1e6;
  const cacheRead = ((usage.cache_read_input_tokens ?? 0) * price.cacheRead) / 1e6;
  return { input, output, cache_write: cacheWrite, cache_read: cacheRead, total: input + output + cacheWrite + cacheRead };
}

export type ExtractionTraceStart = {
  telemetry?: AiTelemetry;
  inputKind: "screenshot" | "document" | "html" | "text";
  model: string;
  promptVersion: string;
  modelParameters: Record<string, string | number>;
  /** The user-turn text sent to the model (never the system prompt, never image bytes). */
  promptText: string;
  images: { mediaType: string; base64: string }[];
  sourceUrl?: string;
};

export type ExtractionTraceEnd = {
  rawOutput: string;
  /** The provider's stop_reason: end_turn, max_tokens, refusal... */
  stopReason?: string | null;
  /** The API refused the output schema and the call was repeated without it. */
  structuredOutputFallback?: boolean;
  usage?: ProviderUsage;
  parseMode: "strict" | "repaired" | "salvaged";
  candidates: Record<string, unknown>[];
  /** The model's own candidates, same order: their quotes (dateText,
   *  timeText) and the start the model gave, before the evidence check. */
  modelCandidates?: Record<string, unknown>[];
};

export type ExtractionTrace = {
  traceId?: string;
  observationId?: string;
  /**
   * The separate trace holding this call's free text (deleted after the
   * retention period), once the ledger has recorded it; undefined when no
   * text was captured. Recording starts with the call, so this has settled
   * by the time the model has answered.
   */
  capturedContentTraceId(): Promise<string | undefined>;
  succeeded(result: ExtractionTraceEnd): void;
  failed(reason: string, details?: { rawOutput?: string; usage?: ProviderUsage; providerStatus?: number }): void;
};


/** Source URL without query or fragment: those can hold tokens. */
function bareUrl(url: string | undefined) {
  if (!url) return undefined;
  try { const u = new URL(url); return `${u.origin}${u.pathname}`; } catch { return undefined; }
}

/** Only the site: a path can name a person (a profile, an organiser's page). */
function urlOrigin(url: string | undefined) {
  if (!url) return undefined;
  try { return new URL(url).origin; } catch { return undefined; }
}

function cleanIds(ids: AiTelemetry["ids"]) {
  return Object.fromEntries(Object.entries(ids ?? {}).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]));
}

/**
 * Opens one Langfuse generation for one model call. Returns a no-op when
 * Langfuse is off, and never throws: tracing must not change what the
 * extractor returns or how long it takes.
 */
export function startExtractionTrace(start: ExtractionTraceStart): ExtractionTrace {
  const reportUsage = (usage?: ProviderUsage, reply?: Pick<UsageInfo, "stopReason" | "structuredOutput">) => {
    try { start.telemetry?.onUsage?.({ usage, model: start.model, promptVersion: start.promptVersion, ...reply }); } catch { /* caller's problem, not the extraction's */ }
  };
  const replyOf = (r: ExtractionTraceEnd) => ({ stopReason: r.stopReason, structuredOutput: !r.structuredOutputFallback });
  const untraced: ExtractionTrace = { capturedContentTraceId: async () => undefined, succeeded: (r) => reportUsage(r.usage, replyOf(r)), failed: (_reason, details) => reportUsage(details?.usage) };
  if (!langfuseEnabled()) return untraced;
  try {
    const operation = start.telemetry?.operation ?? `ai.extract.${start.inputKind}`;
    const requestId = currentRequestId();
    // The browser's PostHog session (present only after analytics consent):
    // from the trace an engineer can open the editor's session replay.
    const posthogSessionId = currentRequestContext()?.posthogSessionId;
    const ids = { ...cleanIds(start.telemetry?.ids), ...(posthogSessionId ? { posthogSessionId } : {}) };
    const capture = capturesContentFor(currentRequestContext()?.actor, start.telemetry?.contentOrigin);
    // Captured text goes into a trace of its own, started from the root
    // context so it is not part of this request's trace. The API deletes it
    // after the retention period; the model call's trace below stays
    // structure only, and keeps the editors' scores after the text is gone.
    // The trace is recorded in the ledger first, and text is put on it only
    // once that succeeded: nothing is sent that could not be found to delete.
    const content: LangfuseSpan | undefined = capture
      ? context.with(ROOT_CONTEXT, () => propagateAttributes(
        { traceName: `${operation}.content`, tags: ["event-extraction-content", operation] },
        () => startObservation(CONTENT_OBSERVATION_NAME, { metadata: { operation, inputKind: start.inputKind, requestId } }),
      ))
      : undefined;
    const recorded = content ? recordContentTrace(content.traceId) : undefined;
    const contentInput = content ? { text: redactString(start.promptText, 12_000), sourceUrl: bareUrl(start.sourceUrl) } : undefined;
    const finishContent = (attributes: { output?: unknown; level?: "ERROR"; statusMessage?: string }) => {
      if (!content || !recorded) return;
      trackLangfuseRequest(recorded.then((ok) => {
        try {
          if (ok) content.update({ input: contentInput, ...attributes });
          content.end();
        } catch { /* tracing never fails the extraction */ }
      }));
    };
    const generation: LangfuseGeneration = propagateAttributes(
      {
        traceName: operation,
        sessionId: requestId,
        version: start.promptVersion,
        tags: ["event-extraction", operation, start.inputKind],
        metadata: { requestId: requestId ?? "", ...ids },
      },
      () => startObservation(
        "event-extraction",
        {
          model: start.model,
          modelParameters: start.modelParameters,
          version: start.promptVersion,
          input: {
            // Images are described, never sent: no screenshot or base64 leaves for monitoring.
            images: start.images.map((image) => ({ mediaType: image.mediaType, approxBytes: Math.round((image.base64.length * 3) / 4) })),
            textChars: start.promptText.length,
            sourceOrigin: urlOrigin(start.sourceUrl),
          },
          metadata: { operation, inputKind: start.inputKind, provider: "anthropic", promptVersion: start.promptVersion, requestId, contentCaptured: capture, ...(content ? { contentTraceId: content.traceId } : {}), ...ids },
        },
        { asType: "generation" },
      ),
    );
    setLangfuseTraceId(generation.traceId);
    content?.update({ metadata: { extractionTraceId: generation.traceId, extractionObservationId: generation.id } });
    const usageDetails = (usage?: ProviderUsage) => usage ? {
      input: usage.input_tokens ?? 0,
      output: usage.output_tokens ?? 0,
      cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
      cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
    } : undefined;
    const cost = (usage?: ProviderUsage) => {
      const estimate = estimateCostUsd(start.model, usage);
      return estimate ? { ...estimate } : undefined;
    };
    return {
      traceId: generation.traceId,
      observationId: generation.id,
      capturedContentTraceId: async () => (content && recorded && (await recorded) ? content.traceId : undefined),
      succeeded(result) {
        reportUsage(result.usage, replyOf(result));
        try {
          const warnings = result.candidates.flatMap((c) => (Array.isArray(c.warnings) ? c.warnings as string[] : []));
          const missing = result.candidates.flatMap((c) => (Array.isArray(c.missingFields) ? c.missingFields as string[] : []));
          generation.update({
            output: { rawChars: result.rawOutput.length, candidates: result.candidates.map((c, i) => structuredFields(c, result.modelCandidates?.[i])) },
            usageDetails: usageDetails(result.usage),
            costDetails: cost(result.usage),
            level: result.parseMode === "strict" && !result.structuredOutputFallback ? "DEFAULT" : "WARNING",
            statusMessage: result.structuredOutputFallback ? "output schema rejected; retried without structured outputs"
              : result.parseMode === "strict" ? undefined : `model JSON needed ${result.parseMode} parsing`,
            metadata: {
              stopReason: result.stopReason ?? undefined,
              structuredOutput: !result.structuredOutputFallback,
              validation: {
                parseMode: result.parseMode,
                candidates: result.candidates.length,
                warnings: warnings.length,
                missingFields: missing,
                candidatesNeedingReview: result.candidates.filter((c) => Array.isArray(c.warnings) && (c.warnings as unknown[]).length > 0).length,
                // The model gave a start and the evidence check threw it out.
                startsRejected: result.candidates.filter((c, i) => startRejected(c, result.modelCandidates?.[i])).length,
              },
            },
          });
          generation.end();
          finishContent({ output: { raw: redactString(result.rawOutput, 20_000), candidates: redactDeep(result.candidates.map(trackedFields)) } });
        } catch { /* tracing never fails the extraction */ }
      },
      failed(reason, details) {
        reportUsage(details?.usage);
        try {
          generation.update({
            output: details?.rawOutput === undefined ? undefined
              : { rawChars: details.rawOutput.length },
            usageDetails: usageDetails(details?.usage),
            costDetails: cost(details?.usage),
            level: "ERROR",
            statusMessage: reason,
            metadata: { providerStatus: details?.providerStatus },
          });
          generation.end();
          finishContent({ output: details?.rawOutput === undefined ? undefined : { raw: redactString(details.rawOutput, 20_000) }, level: "ERROR", statusMessage: reason });
        } catch { /* tracing never fails the extraction */ }
      },
    };
  } catch {
    return untraced;
  }
}

/**
 * What the trace keeps of a candidate when content capture is off: values
 * with a fixed shape (ISO times, flags, numbers, the category slug, the city
 * name) and counts, never the candidate's own wording.
 */
const filled = (v: unknown) => typeof v === "string" && v.trim().length > 0;

/** The model gave a start and the candidate left the evidence check without one. */
function startRejected(c: Record<string, unknown>, model: Record<string, unknown> | undefined) {
  return Boolean(model) && filled(model!.startsAt) && !filled(c.startsAt);
}

/** `model`: the model's own candidate, for its quotes and its proposed start. */
export function structuredFields(c: Record<string, unknown>, model?: Record<string, unknown>) {
  const occurrences = Array.isArray(c.occurrences) ? c.occurrences as Record<string, unknown>[] : [];
  const quotes = model ?? c;
  return {
    startsAt: c.startsAt,
    endsAt: c.endsAt,
    isAllDay: c.isAllDay,
    occurrences: occurrences.map((o) => ({ startsAt: o.startsAt, endsAt: o.endsAt, isAllDay: o.isAllDay })),
    city: c.city,
    category: c.category,
    confidence: c.confidence,
    missingFields: c.missingFields,
    warnings: Array.isArray(c.warnings) ? c.warnings.length : 0,
    hasTitle: filled(c.title),
    hasVenue: filled(c.venueName),
    hasAddress: filled(c.address),
    hasDateQuote: filled(quotes.dateText),
    hasTimeQuote: filled(quotes.timeText),
    startRejected: startRejected(c, model),
  };
}

/** The fields editors check and the feedback loop compares. */
export function trackedFields(c: Record<string, unknown>) {
  const occurrences = Array.isArray(c.occurrences) ? c.occurrences as Record<string, unknown>[] : [];
  return {
    title: c.title,
    startsAt: c.startsAt,
    endsAt: c.endsAt,
    isAllDay: c.isAllDay,
    dateText: c.dateText,
    timeText: c.timeText,
    occurrences: occurrences.map((o) => ({ startsAt: o.startsAt, endsAt: o.endsAt, isAllDay: o.isAllDay })),
    venueName: c.venueName,
    address: c.address,
    city: c.city,
    category: c.category,
    confidence: c.confidence,
    missingFields: c.missingFields,
    warnings: c.warnings,
  };
}
