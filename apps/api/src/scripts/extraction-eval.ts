/**
 * Live extraction eval: sends each case in the eval set to the real model,
 * through the production extractor, and scores the answers deterministically.
 *
 *   pnpm --filter api eval:extraction -- --live --max-usd 0.20 --out eval-a.json
 *   pnpm --filter api eval:extraction -- --compare eval-a.json eval-b.json
 *
 * This spends money on the Anthropic account. It refuses to start without
 * both --live and --max-usd, and stops before a call that could take the
 * total over the limit (judged by the worst case: the whole output budget).
 *
 * The synthetic cases are a few lines each and need at most two events of
 * output, so the eval asks for EVAL_OUTPUT_TOKENS, not the production
 * budget; production's max_tokens is unchanged. A case cut off at that
 * budget, or one where the API refused the schema and the call ran without
 * structured outputs, is reported as not passed, never as a pass.
 * To compare prompt versions, run it once on each version and --compare the
 * two files; --compare exits 1 when the second run regressed (see
 * compareRuns). It never changes a prompt, and it sends nothing to Langfuse.
 */
import "dotenv/config";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AiEventParserService, EXTRACTION_MODEL, EXTRACTION_OUTPUT_SCHEMA } from "../ai-parser/ai-event-parser.service";
import { compareRuns, scoreCase, summarize, type CaseResult, type EvalCandidate, type EvalCase, type EvalSummary } from "../evals/extraction-eval";
import { pinClockTo } from "../evals/reference-clock";
import { estimateCostUsd, MODEL_PRICING_USD_PER_MTOK, type UsageInfo } from "../observability/ai-trace";

const MODEL = EXTRACTION_MODEL;
/** Two events of this schema come to well under 1,000 tokens; double it. */
export const EVAL_OUTPUT_TOKENS = 2048;
/** Measured 2026-12-15 with a stubbed client: the system prompt is 7,624 characters. */
const SYSTEM_PROMPT_CHARS = 8_000;
/** The prompt the API adds to explain the output format (not published; generous). */
const STRUCTURED_OUTPUT_OVERHEAD_TOKENS = 1_500;
const DEFAULT_CASES = join(__dirname, "../../test/fixtures/extraction-eval/cases.json");

function arg(name: string) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/**
 * Upper bound for one call: input at two characters a token (Croatian text
 * tokenises denser than English; this rounds up hard), charged at the
 * cache-write price, plus the whole eval output budget.
 */
export function worstCaseCallUsd(inputChars: number) {
  const price = MODEL_PRICING_USD_PER_MTOK[MODEL];
  const chars = SYSTEM_PROMPT_CHARS + JSON.stringify(EXTRACTION_OUTPUT_SCHEMA).length + inputChars;
  const inputTokens = Math.ceil(chars / 2) + STRUCTURED_OUTPUT_OVERHEAD_TOKENS;
  return (inputTokens * price.input * 1.25 + EVAL_OUTPUT_TOKENS * price.output) / 1e6;
}

export type RunIssue = "ran_without_structured_outputs" | "output_budget_too_small";

/** A pass counts only if the reply came constrained by the schema and complete. */
export function withRunChecks(result: CaseResult, reply: Pick<UsageInfo, "structuredOutput" | "stopReason"> | undefined): CaseResult & { runIssue?: RunIssue } {
  const runIssue: RunIssue | undefined = reply?.structuredOutput === false ? "ran_without_structured_outputs"
    : reply?.stopReason === "max_tokens" ? "output_budget_too_small" : undefined;
  return runIssue ? { ...result, passed: false, runIssue } : result;
}

async function live() {
  const maxUsd = Number(arg("--max-usd"));
  if (!process.argv.includes("--live") || !Number.isFinite(maxUsd) || maxUsd <= 0) {
    console.error("Refusing to run: this calls the paid model. Pass --live and --max-usd <dollars>.");
    process.exit(2);
  }
  if (!process.env.ANTHROPIC_API_KEY) { console.error("ANTHROPIC_API_KEY is not set."); process.exit(2); }
  // No telemetry from an eval run.
  delete process.env.LANGFUSE_PUBLIC_KEY;
  delete process.env.LANGFUSE_SECRET_KEY;
  delete process.env.SENTRY_DSN;

  const file = JSON.parse(readFileSync(arg("--cases") ?? DEFAULT_CASES, "utf8")) as { referenceDate?: string; cases: EvalCase[] };
  // The cases' expected dates are written against the set's reference day, and
  // the replay in CI runs on that day. A live run must too: on the real date a
  // yearless "5. siječnja" or the prompt's "Danas je" would mean something else.
  if (!file.referenceDate) { console.error("The cases file has no referenceDate; refusing to score against the real date."); process.exit(2); }
  const restoreClock = pinClockTo(file.referenceDate);
  const parser = new AiEventParserService();
  let last: UsageInfo | undefined;

  let spent = 0;
  const results: (CaseResult & { runIssue?: RunIssue })[] = [];
  const latencies: number[] = [];
  const tokens = { input: 0, output: 0 };
  let promptVersion: string | undefined;
  for (const testCase of file.cases) {
    const bound = worstCaseCallUsd(testCase.input.rawText.length);
    if (spent + bound > maxUsd) {
      console.error(`Stopping before "${testCase.id}": up to $${bound.toFixed(4)} more would pass the $${maxUsd} limit (spent ~$${spent.toFixed(4)}).`);
      break;
    }
    last = undefined;
    const started = Date.now();
    try {
      const result = await parser.parseBatchWithLlm({
        rawText: testCase.input.rawText,
        outputTokenBudget: EVAL_OUTPUT_TOKENS,
        telemetry: { operation: "eval.extraction", contentOrigin: "automated", onUsage: (info) => { last = info; promptVersion = info.promptVersion; } },
      });
      results.push(withRunChecks(scoreCase(testCase, result.candidates as unknown as EvalCandidate[]), last));
    } catch (error) {
      results.push({ id: testCase.id, missedEvents: testCase.expected.map((e) => e.title), extraEvents: [], errors: [], passed: false });
      console.error(`${testCase.id}: ${(error as Error).message}`);
    }
    latencies.push(Date.now() - started);
    tokens.input += (last as UsageInfo | undefined)?.usage?.input_tokens ?? 0;
    tokens.output += (last as UsageInfo | undefined)?.usage?.output_tokens ?? 0;
    // Unknown usage (a failed call) is charged at the bound, to stay safe.
    spent += estimateCostUsd(MODEL, (last as UsageInfo | undefined)?.usage)?.total ?? bound;
    const reply = last as UsageInfo | undefined;
    console.log(`${testCase.id}: stop=${reply?.stopReason ?? "?"} structuredOutput=${reply?.structuredOutput ?? "?"} in=${reply?.usage?.input_tokens ?? "?"} out=${reply?.usage?.output_tokens ?? "?"} ${latencies[latencies.length - 1]}ms`);
  }

  // The cases are scored; the report's timestamp and file name are the real time.
  restoreClock();
  const summary: EvalSummary & { spentUsdEstimate: number; ranAt: string; outputTokenBudget: number; casesSkippedForBudget: number; runIssues: Record<string, RunIssue>; latencyMs: { p50: number; max: number }; tokens: { input: number; output: number } } = {
    ...summarize(results, { promptVersion, model: MODEL }),
    outputTokenBudget: EVAL_OUTPUT_TOKENS,
    casesSkippedForBudget: file.cases.length - results.length,
    runIssues: Object.fromEntries(results.filter((r) => r.runIssue).map((r) => [r.id, r.runIssue as RunIssue])),
    spentUsdEstimate: Number(spent.toFixed(4)),
    latencyMs: { p50: [...latencies].sort((a, b) => a - b)[Math.floor(latencies.length / 2)] ?? 0, max: Math.max(0, ...latencies) },
    tokens,
    ranAt: new Date().toISOString(),
  };
  const out = arg("--out") ?? `extraction-eval-${Date.now()}.json`;
  writeFileSync(out, JSON.stringify(summary, null, 2));
  console.log(`${summary.passedCases}/${summary.cases} cases passed, ~$${summary.spentUsdEstimate} spent, prompt ${promptVersion ?? "?"}. Written to ${out}.`);
}

function compare() {
  const i = process.argv.indexOf("--compare");
  const [a, b] = [process.argv[i + 1], process.argv[i + 2]];
  if (!a || !b) { console.error("Usage: --compare <before.json> <after.json>"); process.exit(2); }
  const read = (p: string) => JSON.parse(readFileSync(p, "utf8")) as EvalSummary;
  const comparison = compareRuns(read(a), read(b));
  console.log(JSON.stringify(comparison, null, 2));
  // A prompt or model change is not accepted on a regression: non-zero exit.
  if (comparison.regressed) { console.error("Regressed: see newlyFailing, worseCases, missingCases and fieldErrors above."); process.exitCode = 1; }
}

if (require.main === module) {
  (process.argv.includes("--compare") ? Promise.resolve(compare()) : live()).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
