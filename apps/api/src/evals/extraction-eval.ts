import { compareExtraction, normalizeText, type TrackedField } from "../observability/extraction-feedback";

/**
 * Scores extraction against expected values, with the same field rules the
 * editor feedback uses. Deterministic: no model judges another model here.
 */

export type EvalExpected = {
  title: string;
  startsAt?: string;
  endsAt?: string;
  isAllDay?: boolean;
  venueName?: string;
  city?: string;
  category?: string;
  occurrences?: { startsAt: string }[];
};

export type EvalCase = {
  id: string;
  note?: string;
  input: { rawText: string };
  expected: EvalExpected[];
  recordedReply?: string;
};

export type EvalCandidate = EvalExpected & Record<string, unknown>;

export type CaseResult = {
  id: string;
  /** Expected events with no candidate of a similar title. */
  missedEvents: string[];
  /** Candidates that match no expected event. */
  extraEvents: string[];
  /** Fields the model got wrong, per matched event title. */
  errors: { title: string; fields: TrackedField[] }[];
  passed: boolean;
};

export type EvalSummary = {
  promptVersion?: string;
  model?: string;
  cases: number;
  passedCases: number;
  fieldErrors: Partial<Record<TrackedField, number>>;
  missedEvents: number;
  extraEvents: number;
  results: CaseResult[];
};

const key = (title: string | undefined) => (title ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function sameEvent(a: string | undefined, b: string | undefined) {
  const x = normalizeText(a);
  const y = normalizeText(b);
  return Boolean(x && y && (x === y || x.includes(y) || y.includes(x)));
}

export function scoreCase(testCase: EvalCase, candidates: EvalCandidate[]): CaseResult {
  const unmatched = [...candidates];
  const missedEvents: string[] = [];
  const errors: CaseResult["errors"] = [];
  for (const expected of testCase.expected) {
    const index = unmatched.findIndex((c) => sameEvent(c.title, expected.title));
    if (index < 0) { missedEvents.push(expected.title); continue; }
    const [candidate] = unmatched.splice(index, 1);
    const feedback = compareExtraction({ ai: candidate, final: expected, decision: "approved_auto", sourceText: testCase.input.rawText, groundTruth: true });
    // A title or venue worded differently is not an extraction error; a
    // category is a judgement. What counts: dates, times, city, occurrences,
    // missing and invented values.
    if (feedback.confirmedErrors.length) errors.push({ title: expected.title, fields: feedback.confirmedErrors });
  }
  const extraEvents = unmatched.map((c) => c.title ?? "");
  return { id: testCase.id, missedEvents, extraEvents, errors, passed: !missedEvents.length && !extraEvents.length && !errors.length };
}

export function summarize(results: CaseResult[], meta: { promptVersion?: string; model?: string } = {}): EvalSummary {
  const fieldErrors: EvalSummary["fieldErrors"] = {};
  for (const result of results) for (const error of result.errors) for (const field of error.fields) fieldErrors[field] = (fieldErrors[field] ?? 0) + 1;
  return {
    ...meta,
    cases: results.length,
    passedCases: results.filter((r) => r.passed).length,
    fieldErrors,
    missedEvents: results.reduce((n, r) => n + r.missedEvents.length, 0),
    extraEvents: results.reduce((n, r) => n + r.extraEvents.length, 0),
    results,
  };
}

/** Two runs side by side, e.g. the current prompt against a changed one. */
/**
 * Case by case. `regressed` is the gate for a prompt or model change: a case
 * that passed now fails, or any field's error count, missed events or
 * invented events went up, even inside a case that was already failing.
 */
export function compareRuns(before: EvalSummary, after: EvalSummary) {
  const fields = [...new Set([...Object.keys(before.fieldErrors), ...Object.keys(after.fieldErrors)])] as TrackedField[];
  const byId = new Map(before.results.map((r) => [r.id, r]));
  const fieldErrors = Object.fromEntries(fields.map((f) => [f, { before: before.fieldErrors[f] ?? 0, after: after.fieldErrors[f] ?? 0 }]));
  const newlyFailing = after.results.filter((r) => !r.passed && byId.get(r.id)?.passed).map((r) => r.id);
  const worse = Object.values(fieldErrors).some((c) => c.after > c.before)
    || after.missedEvents > before.missedEvents || after.extraEvents > before.extraEvents;
  return {
    promptVersions: { before: before.promptVersion, after: after.promptVersion },
    passedCases: { before: before.passedCases, after: after.passedCases, of: after.cases },
    fieldErrors,
    newlyFailing,
    newlyPassing: after.results.filter((r) => r.passed && byId.get(r.id) && !byId.get(r.id)!.passed).map((r) => r.id),
    regressed: newlyFailing.length > 0 || worse,
  };
}
