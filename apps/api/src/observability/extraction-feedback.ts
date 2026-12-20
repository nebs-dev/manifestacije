import { langfuseCapturesContent, langfuseClient, trackLangfuseRequest } from "./langfuse";
import { redactDeep, redactString } from "./redact";
import { sourceDates, sourceTimes } from "../ai-parser/date-evidence";

/**
 * Turns what an editor did with a parsed candidate into data about the
 * extraction, with no extra step for the editor: the comparison runs when a
 * candidate is approved (imported) or rejected (ignored).
 *
 * Each tracked field gets one verdict. An editor's change alone never makes
 * an AI error: that needs the source text to state the editor's value and
 * not the model's (or not contain the model's value at all).
 *   correct          the editor kept the model's value
 *   missing          the model gave nothing, and the source text states the
 *                    value the editor supplied
 *   extraction_error the editor changed a date, year, time or term, the
 *                    source text states the editor's value and not the model's
 *   editorial        the change looks deliberate: same text reformatted,
 *                    shortened or extended, or a value the source never gave
 *   uncertain        changed, and nothing tells taste from error: category,
 *                    a canonicalised city, a date the source states both ways
 *                    (rescheduled?), and every change on a screenshot or on a
 *                    value a detail page supplied, where no text is at hand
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
  /** Every category the editor kept, primary first. Ticking one in the
   *  editor makes it primary, so the model's category can be kept while
   *  another one becomes primary. */
  categories?: string[] | null;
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

function textVerdict(ai: string, final: string, kind: "title" | "venue" | "city" | "category", groundTruth = false): FieldVerdict {
  const a = normalizeText(ai);
  const f = normalizeText(final);
  if (a === f) return ai === final ? "correct" : "editorial";
  // A different city is as often a canonical name (a district, a village
  // under its town) as a misreading; an invented one is caught as fabricated.
  if (kind === "city") return groundTruth ? "extraction_error" : "uncertain";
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
  /**
   * `final` is a known-correct answer (an evaluation case), not an editor's
   * decision: every difference in a date, time, term or city is the model's.
   */
  groundTruth?: boolean;
}): ExtractionFeedback {
  const { ai, final } = input;
  const fields: ExtractionFeedback["fields"] = {};
  const source = input.sourceText ? normalizeText(input.sourceText) : undefined;
  const inSource = (value: string | null | undefined) => !source || appearsIn(source, value);
  // What the source itself states, for dates and times. Without source text
  // (a screenshot) nothing can be checked, and a change stays "uncertain":
  // an editor's correction is never an AI error on the change alone.
  const now = input.now ?? new Date();
  const statedDates = input.sourceText ? new Set(sourceDates(input.sourceText, now)) : undefined;
  const statedTimes = input.sourceText ? new Set(sourceTimes(input.sourceText)) : undefined;
  /** Changed value: an error only when the source states the editor's value and not the model's. */
  const changedVerdict = (stated: Set<string> | undefined, aiValue: string, finalValue: string, enrichedValue?: boolean): FieldVerdict =>
    input.groundTruth ? "extraction_error"
      : !stated || enrichedValue ? "uncertain" : stated.has(finalValue) && !stated.has(aiValue) ? "extraction_error" : "uncertain";
  /** Value the model left empty: missed only when the source states it; the editor's own addition otherwise. */
  const absent = (stated: Set<string> | undefined, finalValue: string, enrichedValue?: boolean): FieldVerdict =>
    input.groundTruth ? "missing"
      : !stated || enrichedValue ? "uncertain" : stated.has(finalValue) ? "missing" : "editorial";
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
      if (empty(a)) {
        const verdict = input.groundTruth && field !== "category" ? "missing"
          : !source || field === "category" ? "uncertain" : appearsIn(source, String(f)) ? "missing" : "editorial";
        set(field, verdict, a, f);
        continue;
      }
      const keptAmongOthers = field === "category" && !empty(f) && (final.categories ?? []).some((slug) => normalizeText(slug) === normalizeText(String(a)));
      const verdict = empty(f) ? "editorial"
        : keptAmongOthers && normalizeText(String(a)) !== normalizeText(String(f)) ? "editorial"
          : textVerdict(String(a), String(f), kind, input.groundTruth);
      // A value that is nowhere in the source and that the editor replaced
      // was invented, not misread. Judged on the venue's name only (an
      // address may be geocoded or sit elsewhere on the page), and not for
      // values a detail page supplied: the source text is the listing's.
      const judged = field === "venue" ? ai.venueName : a;
      const invented = verdict !== "correct" && field !== "category" && !enrichedField[field] && Boolean(judged) && !inSource(String(judged));
      set(field, invented ? "fabricated" : verdict, a, f);
    }

    // Dates and times: judged against what the source states, see `changed`.
    const a = zagrebParts(ai.startsAt);
    const f = zagrebParts(final.startsAt);
    if (a || f) {
      if (!f) {
        // The truth has no date (an eval case whose source gives none): any
        // value is invented. An approved event always has one.
        set("date", "fabricated", a?.date, null);
      } else if (!a) {
        const dateVerdict = absent(statedDates, f.date, enrichedField.date);
        set("date", dateVerdict, null, f.date);
        // The model returns one start: a blank one is about the date unless
        // the date itself was there to read.
        if (!final.isAllDay) set("startTime", dateVerdict === "missing" ? absent(statedTimes, f.time, enrichedField.startTime) : dateVerdict, null, f.time);
      } else {
        const dateVerdict = a.date === f.date ? "correct" : changedVerdict(statedDates, a.date, f.date, enrichedField.date);
        set("date", dateVerdict, a.date, f.date);
        set("year", a.date.slice(0, 4) === f.date.slice(0, 4) ? "correct" : dateVerdict, a.date.slice(0, 4), f.date.slice(0, 4));
        if (!final.isAllDay || !ai.isAllDay) {
          const sameTime = a.time === f.time && Boolean(ai.isAllDay) === Boolean(final.isAllDay);
          // Switching to or from all day is a judgement about the source, not a misread clock.
          const timeVerdict = sameTime ? "correct" : ai.isAllDay || final.isAllDay ? "uncertain" : changedVerdict(statedTimes, a.time, f.time, enrichedField.startTime);
          set("startTime", timeVerdict, ai.isAllDay ? "cijeli dan" : a.time, final.isAllDay ? "cijeli dan" : f.time);
        }
      }
    }
    const ae = zagrebParts(ai.endsAt);
    const fe = zagrebParts(final.endsAt);
    if (ae || fe) {
      const same = ae && fe && ae.date === fe.date && ae.time === fe.time;
      const verdict = same ? "correct"
        : !ae ? absent(statedTimes, fe!.time, enrichedField.endTime)
          : !fe ? "editorial"
            : changedVerdict(statedTimes, ae.time, fe.time, enrichedField.endTime);
      set("endTime", verdict, ae ? `${ae.date} ${ae.time}` : null, fe ? `${fe.date} ${fe.time}` : null);
    }
    // The dates themselves, not just how many: three dates, one wrong, is an error.
    const dates = (list: CandidateLike["occurrences"]) => (list ?? []).map((o) => zagrebParts(o.startsAt)).filter(Boolean).map((p) => `${p!.date} ${p!.time}`).sort();
    const ao = dates(ai.occurrences);
    const fo = dates(final.occurrences);
    if (ao.length || fo.length) {
      // Each term is a date and a time. An error needs the source to state
      // every term the editor kept, and the model to have given a term the
      // source does not state or left out one it does. A stated term the
      // editor removed may be a cancellation: uncertain.
      const stated = (term: string) => Boolean(statedDates?.has(term.slice(0, 10)) && statedTimes?.has(term.slice(11)));
      const evidence = statedDates && !enrichedField.occurrences;
      const unstatedByModel = ao.some((term) => !stated(term));
      const leftOut = fo.some((term) => !ao.includes(term));
      const verdict = ao.join("|") === fo.join("|") ? "correct"
        : input.groundTruth ? (ao.length ? "extraction_error" : "missing")
        : !evidence ? "uncertain"
          : !ao.length ? (fo.every(stated) ? "missing" : "editorial")
            : fo.every(stated) && (unstatedByModel || leftOut) ? "extraction_error" : "uncertain";
      set("occurrences", verdict, ao, fo);
    }
  }

  const confirmedErrors = (Object.entries(fields) as [TrackedField, { verdict: FieldVerdict }][])
    .filter(([, v]) => CONFIRMED.includes(v.verdict)).map(([k]) => k);
  const changed = Object.values(fields).some((v) => v && v.verdict !== "correct");
  const decision: EditorDecision = input.decision === "rejected" ? "rejected" : changed ? "approved_with_edits" : "approved";
  return { decision, decidedAt: (input.now ?? new Date()).toISOString(), fields, confirmedErrors };
}

export const CORRECTIONS_DATASET = "manifestacije-extraction-corrections";

/** Compared fields whose values are free text rather than a fixed shape. */
const FREE_TEXT_FIELDS = new Set<string>(["title", "venue"]);

/** Where a candidate came from: its model call's Langfuse trace and generation. */
/** `contentCaptured`: the trace was allowed free text. A candidate stored
 *  before this existed has none, and is treated as not captured. */
export type AiTraceRef = {
  traceId: string;
  observationId?: string;
  contentCaptured?: boolean;
  /** The candidate's place in the model's reply. Past candidates are dropped
   *  after the trace is written, so the stored position can differ. */
  candidateIndex?: number;
};

function feedbackKey(ai: AiTraceRef, candidateIndex: number) {
  return `${ai.traceId}-c${ai.candidateIndex ?? candidateIndex}`;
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
  try {
    const client = langfuseClient();
    if (!client || !input.ai?.traceId) return;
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
      // Text only from a trace that was itself allowed it: never an
      // organizer's submission, and never a trace from before the flag.
      const capture = langfuseCapturesContent() && ai.contentCaptured === true;
      // Title and venue are the candidate's own wording; without content
      // capture the example keeps their verdicts (in metadata) but not the words.
      const value = (field: string, v: unknown) => (capture || !FREE_TEXT_FIELDS.has(field) ? v ?? null : null);
      const expected = Object.fromEntries(Object.entries(feedback.fields).map(([k, v]) => [k, value(k, v?.final)]));
      const actual = Object.fromEntries(Object.entries(feedback.fields).map(([k, v]) => [k, value(k, v?.ai)]));
      const verdicts = Object.fromEntries(Object.entries(feedback.fields).map(([k, v]) => [k, v?.verdict]));
      trackLangfuseRequest(ensureDataset(client).then(() => client.dataset.createItem({
        datasetName: CORRECTIONS_DATASET,
        id: key,
        input: !capture
          ? { sourceText: null, note: "content capture is off: read the source locally by eventSourceId", eventSourceId: input.ids.eventSourceId }
          : input.sourceText ? { sourceText: redactString(input.sourceText, 12_000) } : { sourceText: null, note: "screenshot source: open the trace" },
        expectedOutput: redactDeep(expected),
        metadata: redactDeep({ modelOutput: actual, verdicts, confirmedErrors: feedback.confirmedErrors, contentCaptured: capture, ...input.ids }),
        sourceTraceId: ai.traceId,
        sourceObservationId: ai.observationId,
      })));
    }
  } catch {
    /* feedback is advisory: never affects the editor's action */
  }
}
