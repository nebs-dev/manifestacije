import { langfuseClient } from "./langfuse";
import { redactDeep, redactString } from "./redact";

/**
 * Turns what an editor did with a parsed candidate into data about the
 * extraction, with no extra step for the editor: the comparison runs when a
 * candidate is approved (imported) or rejected (ignored).
 *
 * Each tracked field gets one verdict:
 *   correct          the editor kept the model's value
 *   missing          the model gave nothing, the editor supplied a value
 *   extraction_error the editor changed a value that is not a matter of taste
 *                    (date, year, times, city, number of occurrences)
 *   editorial        the change looks deliberate: same text reformatted,
 *                    shortened or extended
 *   uncertain        changed, and nothing tells taste from error (category,
 *                    venue wording)
 *   fabricated       the model's value does not occur in the source text at
 *                    all (only judged for text sources, never screenshots)
 *
 * Only `extraction_error`, `missing` and `fabricated` count as confirmed
 * errors and become evaluation examples. Nothing here changes a prompt.
 */

export type FieldVerdict = "correct" | "missing" | "extraction_error" | "editorial" | "uncertain" | "fabricated";
export type TrackedField = "title" | "date" | "year" | "startTime" | "endTime" | "venue" | "city" | "category" | "occurrences";
export type EditorDecision = "approved" | "approved_with_edits" | "rejected";

export type ExtractionFeedback = {
  decision: EditorDecision;
  decidedAt: string;
  /** `fromEnrichment`: the value came from a monitored source's detail-page call, not the candidate's own trace. */
  fields: Partial<Record<TrackedField, { verdict: FieldVerdict; ai: unknown; final: unknown; fromEnrichment?: true }>>;
  confirmedErrors: TrackedField[];
};

type CandidateLike = {
  title?: string | null;
  startsAt?: string | Date | null;
  endsAt?: string | Date | null;
  isAllDay?: boolean | null;
  venueName?: string | null;
  address?: string | null;
  city?: string | null;
  category?: string | null;
  occurrences?: { startsAt?: string | Date | null }[] | null;
  _enrichedFields?: string[];
};

const CONFIRMED: FieldVerdict[] = ["extraction_error", "missing", "fabricated"];

/** Wall-clock date and time in Europe/Zagreb, so an ISO string with an offset
 *  and a Date for the same moment compare equal. */
function zagrebParts(value: string | Date | null | undefined): { date: string; time: string } | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Zagreb", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(d).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/** Lower case, no diacritics, punctuation or quotes, single spaces. */
export function normalizeText(value: string | null | undefined): string {
  return (value ?? "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/gi, "d")
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/**
 * Whether a value occurs in the source allowing for Croatian inflection
 * ("Kino Urania" in "u Kinu Urania"): every word of three or more letters
 * must begin a word of the source with the same stem (all but its last two
 * letters, at least three).
 */
export function appearsIn(normalizedSource: string, value: string | null | undefined): boolean {
  const words = normalizeText(value).split(" ").filter((w) => w.length >= 3);
  if (!words.length) return true;
  const sourceWords = normalizedSource.split(" ");
  return words.every((w) => {
    const stem = w.slice(0, Math.max(3, w.length - 2));
    return sourceWords.some((s) => s.startsWith(stem));
  });
}

const empty = (v: unknown) => v === undefined || v === null || v === "";

function textVerdict(ai: string, final: string, kind: "title" | "venue" | "city" | "category"): FieldVerdict {
  const a = normalizeText(ai);
  const f = normalizeText(final);
  if (a === f) return ai === final ? "correct" : "editorial";
  if (kind === "city") return "extraction_error";
  if (kind === "category") return "uncertain";
  if (a && f && (a.includes(f) || f.includes(a))) return "editorial";
  return "uncertain";
}

export function compareExtraction(input: {
  ai: CandidateLike;
  final: CandidateLike;
  decision: EditorDecision | "approved_auto";
  /** The text the model read; omit for screenshot sources. */
  sourceText?: string;
  now?: Date;
}): ExtractionFeedback {
  const { ai, final } = input;
  const fields: ExtractionFeedback["fields"] = {};
  const source = input.sourceText ? normalizeText(input.sourceText) : undefined;
  const inSource = (value: string | null | undefined) => !source || appearsIn(source, value);
  const enriched = new Set(ai._enrichedFields ?? []);
  const enrichedField: Partial<Record<TrackedField, boolean>> = {
    date: enriched.has("startsAt"), year: enriched.has("startsAt"), startTime: enriched.has("startsAt"),
    endTime: enriched.has("endsAt"), venue: enriched.has("venueName") || enriched.has("address"), occurrences: enriched.has("occurrences"),
  };

  const set = (field: TrackedField, verdict: FieldVerdict, aiValue: unknown, finalValue: unknown) => {
    fields[field] = { verdict, ai: aiValue ?? null, final: finalValue ?? null, ...(enrichedField[field] ? { fromEnrichment: true as const } : {}) };
  };

  if (input.decision !== "rejected") {
    // Text fields.
    for (const [field, a, f, kind] of [
      ["title", ai.title, final.title, "title"],
      ["venue", [ai.venueName, ai.address].filter(Boolean).join(", "), [final.venueName, final.address].filter(Boolean).join(", "), "venue"],
      ["city", ai.city, final.city, "city"],
      ["category", ai.category, final.category, "category"],
    ] as const) {
      if (empty(a) && empty(f)) continue;
      if (empty(a)) { set(field, "missing", a, f); continue; }
      const verdict = empty(f) ? "editorial" : textVerdict(String(a), String(f), kind);
      // A value that is nowhere in the source and that the editor replaced
      // was invented, not misread. Judged on the venue's name only (an
      // address may be geocoded or sit elsewhere on the page), and not for
      // values a detail page supplied: the source text is the listing's.
      const judged = field === "venue" ? ai.venueName : a;
      const invented = verdict !== "correct" && field !== "category" && !enrichedField[field] && Boolean(judged) && !inSource(String(judged));
      set(field, invented ? "fabricated" : verdict, a, f);
    }

    // Dates and times: a change is never a matter of taste.
    const a = zagrebParts(ai.startsAt);
    const f = zagrebParts(final.startsAt);
    if (a || f) {
      if (!f) {
        // The truth has no date (an eval case whose source gives none): any
        // value is invented. An approved event always has one.
        set("date", "fabricated", a?.date, null);
      } else if (!a) {
        set("date", "missing", null, f.date);
        if (!final.isAllDay) set("startTime", "missing", null, f.time);
      } else {
        set("date", a.date === f.date ? "correct" : "extraction_error", a.date, f.date);
        set("year", a.date.slice(0, 4) === f.date.slice(0, 4) ? "correct" : "extraction_error", a.date.slice(0, 4), f.date.slice(0, 4));
        if (!final.isAllDay || !ai.isAllDay) set("startTime", a.time === f.time && Boolean(ai.isAllDay) === Boolean(final.isAllDay) ? "correct" : "extraction_error", ai.isAllDay ? "cijeli dan" : a.time, final.isAllDay ? "cijeli dan" : f.time);
      }
    }
    const ae = zagrebParts(ai.endsAt);
    const fe = zagrebParts(final.endsAt);
    if (ae || fe) {
      const same = ae && fe && ae.date === fe.date && ae.time === fe.time;
      set("endTime", same ? "correct" : !ae ? "missing" : !fe ? "editorial" : "extraction_error", ae ? `${ae.date} ${ae.time}` : null, fe ? `${fe.date} ${fe.time}` : null);
    }
    // The dates themselves, not just how many: three dates, one wrong, is an error.
    const dates = (list: CandidateLike["occurrences"]) => (list ?? []).map((o) => zagrebParts(o.startsAt)).filter(Boolean).map((p) => `${p!.date} ${p!.time}`).sort();
    const ao = dates(ai.occurrences);
    const fo = dates(final.occurrences);
    if (ao.length || fo.length) set("occurrences", ao.join("|") === fo.join("|") ? "correct" : !ao.length ? "missing" : "extraction_error", ao, fo);
  }

  const confirmedErrors = (Object.entries(fields) as [TrackedField, { verdict: FieldVerdict }][])
    .filter(([, v]) => CONFIRMED.includes(v.verdict)).map(([k]) => k);
  const changed = Object.values(fields).some((v) => v && v.verdict !== "correct");
  const decision: EditorDecision = input.decision === "rejected" ? "rejected" : changed ? "approved_with_edits" : "approved";
  return { decision, decidedAt: (input.now ?? new Date()).toISOString(), fields, confirmedErrors };
}

export const CORRECTIONS_DATASET = "manifestacije-extraction-corrections";

/** Where a candidate came from: its model call's Langfuse trace and generation. */
export type AiTraceRef = { traceId: string; observationId?: string };

function feedbackKey(ai: AiTraceRef, candidateIndex: number) {
  return `${ai.traceId}-c${candidateIndex}`;
}

/** An ignored candidate put back to pending: overwrite its decision score. */
export function sendDecisionReopened(ai: AiTraceRef, candidateIndex: number): void {
  try {
    langfuseClient()?.score.create({ traceId: ai.traceId, observationId: ai.observationId, id: `${feedbackKey(ai, candidateIndex)}-decision`, name: "editor_decision", value: "reopened", dataType: "CATEGORICAL" });
  } catch {
    /* advisory */
  }
}

let datasetReady: Promise<unknown> | undefined;
/** Creates the dataset once per process; an error (already exists, offline)
 *  is ignored and the item is attempted anyway. */
function ensureDataset(client: NonNullable<ReturnType<typeof langfuseClient>>) {
  datasetReady ??= client.api.datasets.create({
    name: CORRECTIONS_DATASET,
    description: "Candidates whose date, time, city, occurrences or other values an editor corrected, or that the model invented. Expected output is the editor's approved value.",
  }).catch(() => undefined);
  return datasetReady;
}

/**
 * Sends the verdicts to Langfuse as scores on the candidate's trace, and a
 * candidate with confirmed errors as a dataset item (the editor's values as
 * the expected output). Fire and forget: never awaited by the editor's
 * request, never throws, and a no-op when Langfuse is off or the candidate
 * was not traced.
 */
export function sendExtractionFeedback(input: {
  feedback: ExtractionFeedback;
  ai?: AiTraceRef;
  /** The detail-page call's trace, for fields it supplied. */
  aiEnrich?: AiTraceRef;
  ids: { eventSourceId: number; candidateIndex: number; eventId?: number };
  /** Only for text sources. Screenshots are never sent. */
  sourceText?: string;
}): void {
  const client = langfuseClient();
  if (!client || !input.ai?.traceId) return;
  try {
    const { feedback, ai } = input;
    const base = { traceId: ai.traceId, observationId: ai.observationId };
    // Unique per trace: a re-parse is a new trace and keeps the old scores.
    const key = feedbackKey(ai, input.ids.candidateIndex);
    client.score.create({ ...base, id: `${key}-decision`, name: "editor_decision", value: feedback.decision, dataType: "CATEGORICAL" });
    client.score.create({ ...base, id: `${key}-errors`, name: "confirmed_extraction_errors", value: feedback.confirmedErrors.length, dataType: "NUMERIC" });
    for (const [field, value] of Object.entries(feedback.fields)) {
      if (!value) continue;
      // A field the detail page supplied is scored on that call's trace, or not at all.
      const target = value.fromEnrichment ? input.aiEnrich : ai;
      if (!target) continue;
      client.score.create({ traceId: target.traceId, observationId: target.observationId, id: `${feedbackKey(target, input.ids.candidateIndex)}-${field}`, name: `field_${field}`, value: value.verdict, dataType: "CATEGORICAL" });
    }
    if (feedback.confirmedErrors.length) {
      const expected = Object.fromEntries(Object.entries(feedback.fields).map(([k, v]) => [k, v?.final ?? null]));
      const actual = Object.fromEntries(Object.entries(feedback.fields).map(([k, v]) => [k, v?.ai ?? null]));
      void ensureDataset(client).then(() => client.dataset.createItem({
        datasetName: CORRECTIONS_DATASET,
        id: key,
        input: input.sourceText ? { sourceText: redactString(input.sourceText, 12_000) } : { sourceText: null, note: "screenshot source: open the trace" },
        expectedOutput: redactDeep(expected),
        metadata: redactDeep({ modelOutput: actual, confirmedErrors: feedback.confirmedErrors, ...input.ids }),
        sourceTraceId: ai.traceId,
        sourceObservationId: ai.observationId,
      })).catch(() => undefined);
    }
  } catch {
    /* feedback is advisory: never affects the editor's action */
  }
}
