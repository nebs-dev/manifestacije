/**
 * Live extraction eval: sends each case in the eval set to the real model,
 * through the production extractor, and scores the answers deterministically.
 *
 *   pnpm --filter api eval:extraction -- --live --max-usd 0.10 --out eval-a.json
 *   pnpm --filter api eval:extraction -- --compare eval-a.json eval-b.json
 *
 * This spends money on the Anthropic account. It refuses to start without
 * both --live and --max-usd, and stops before a call that could take the
 * total over the limit (judged by the worst case: the whole output budget).
 * To compare prompt versions, run it once on each version and --compare the
 * two files. It never changes a prompt, and it sends nothing to Langfuse.
 */
import "dotenv/config";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AiEventParserService, EXTRACTION_MAX_TOKENS, EXTRACTION_MODEL } from "../ai-parser/ai-event-parser.service";
import { compareRuns, scoreCase, summarize, type CaseResult, type EvalCandidate, type EvalCase, type EvalSummary } from "../evals/extraction-eval";
import { estimateCostUsd, MODEL_PRICING_USD_PER_MTOK, type ProviderUsage } from "../observability/ai-trace";

const MODEL = EXTRACTION_MODEL;
const MAX_OUTPUT_TOKENS = EXTRACTION_MAX_TOKENS;
const DEFAULT_CASES = join(__dirname, "../../test/fixtures/extraction-eval/cases.json");

function arg(name: string) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Upper bound for one call: generous input estimate plus the full output budget. */
export function worstCaseCallUsd(inputChars: number) {
  const price = MODEL_PRICING_USD_PER_MTOK[MODEL];
  const inputTokens = 6_000 + Math.ceil(inputChars / 2); // system prompt + text, rounded up hard
  return (inputTokens * price.input + MAX_OUTPUT_TOKENS * price.output) / 1e6;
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

  const file = JSON.parse(readFileSync(arg("--cases") ?? DEFAULT_CASES, "utf8")) as { cases: EvalCase[] };
  const parser = new AiEventParserService();
  let lastUsage: ProviderUsage | undefined;

  let spent = 0;
  const results: CaseResult[] = [];
  let promptVersion: string | undefined;
  for (const testCase of file.cases) {
    const bound = worstCaseCallUsd(testCase.input.rawText.length);
    if (spent + bound > maxUsd) {
      console.error(`Stopping before "${testCase.id}": up to $${bound.toFixed(4)} more would pass the $${maxUsd} limit (spent ~$${spent.toFixed(4)}).`);
      break;
    }
    lastUsage = undefined;
    try {
      const result = await parser.parseBatchWithLlm({
        rawText: testCase.input.rawText,
        telemetry: { operation: "eval.extraction", onUsage: (info) => { lastUsage = info.usage; promptVersion = info.promptVersion; } },
      });
      results.push(scoreCase(testCase, result.candidates as unknown as EvalCandidate[]));
    } catch (error) {
      results.push({ id: testCase.id, missedEvents: testCase.expected.map((e) => e.title), extraEvents: [], errors: [], passed: false });
      console.error(`${testCase.id}: ${(error as Error).message}`);
    }
    // Unknown usage (a failed call) is charged at the bound, to stay safe.
    spent += estimateCostUsd(MODEL, lastUsage)?.total ?? bound;
  }

  const summary: EvalSummary & { spentUsdEstimate: number; ranAt: string } = {
    ...summarize(results, { promptVersion, model: MODEL }),
    spentUsdEstimate: Number(spent.toFixed(4)),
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
  console.log(JSON.stringify(compareRuns(read(a), read(b)), null, 2));
}

if (require.main === module) {
  (process.argv.includes("--compare") ? Promise.resolve(compare()) : live()).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
