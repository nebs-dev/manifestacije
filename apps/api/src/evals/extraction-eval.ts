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

/** What a live run adds to the summary; absent from a replayed one. */
type RunCost = { latencyMs?: { p50: number; max: number }; tokens?: { input: number; output: number }; spentUsdEstimate?: number };

/**
 * Two runs side by side, e.g. the current prompt against a changed one, case
 * by case. `regressed` is the gate for a prompt or model change: a case that
 * passed now fails, a case of the first run is missing from the second (a
 * run stopped early by its budget has fewer cases and so fewer errors), fewer
 * cases pass, or any case got worse on its own (a field's error count, missed
 * or invented events), even one that was already failing and even if another
 * case improved by as much: run-wide totals would hide that. Latency, tokens and
 * cost are shown but do not gate: one live run is too noisy for that.
 */
export function compareRuns(before: EvalSummary & RunCost, after: EvalSummary & RunCost) {
  const fields = [...new Set([...Object.keys(before.fieldErrors), ...Object.keys(after.fieldErrors)])] as TrackedField[];
  const byId = new Map(before.results.map((r) => [r.id, r]));
  const fieldErrors = Object.fromEntries(fields.map((f) => [f, { before: before.fieldErrors[f] ?? 0, after: after.fieldErrors[f] ?? 0 }]));
  const newlyFailing = after.results.filter((r) => !r.passed && byId.get(r.id)?.passed).map((r) => r.id);
  const afterIds = new Set(after.results.map((r) => r.id));
  const missingCases = before.results.filter((r) => !afterIds.has(r.id)).map((r) => r.id);
  const caseErrors = (r: CaseResult) => {
    const counts = new Map<string, number>();
    for (const e of r.errors) for (const f of e.fields) counts.set(f, (counts.get(f) ?? 0) + 1);
    return counts;
  };
  const worseCases = after.results.filter((r) => {
    const was = byId.get(r.id);
    if (!was) return false;
    const [now, then] = [caseErrors(r), caseErrors(was)];
    return [...now].some(([f, n]) => n > (then.get(f) ?? 0))
      || r.missedEvents.length > was.missedEvents.length || r.extraEvents.length > was.extraEvents.length;
  }).map((r) => r.id);
  const worse = worseCases.length > 0 || Object.values(fieldErrors).some((c) => c.after > c.before)
    || after.missedEvents > before.missedEvents || after.extraEvents > before.extraEvents
    || after.passedCases < before.passedCases;
  return {
    promptVersions: { before: before.promptVersion, after: after.promptVersion },
    passedCases: { before: before.passedCases, after: after.passedCases, of: after.cases },
    fieldErrors,
    newlyFailing,
    newlyPassing: after.results.filter((r) => r.passed && byId.get(r.id) && !byId.get(r.id)!.passed).map((r) => r.id),
    missingCases,
    worseCases,
    latencyP50Ms: { before: before.latencyMs?.p50, after: after.latencyMs?.p50 },
    tokens: { before: before.tokens, after: after.tokens },
    spentUsdEstimate: { before: before.spentUsdEstimate, after: after.spentUsdEstimate },
    regressed: newlyFailing.length > 0 || missingCases.length > 0 || worse,
  };
}
