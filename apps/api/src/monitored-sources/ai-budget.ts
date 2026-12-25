import { zagrebDateKey } from "../common/zagreb-time";
import { estimateCostUsd, type UsageInfo } from "../observability/ai-trace";

/**
 * What automated reading may spend on the model. Checked before every call:
 * what does not fit is put off to a later check, never dropped or failed.
 * The amounts are estimates at list price; the invoice is the authority.
 */
const amount = (name: string, fallback: number) => { const value = Number(process.env[name]); return process.env[name] !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback; };
export const dailyBudgetUsd = () => amount("DISCOVERY_AI_DAILY_USD", 0.5);
export const checkBudgetUsd = () => amount("DISCOVERY_AI_CHECK_USD", 0.25);
/** The dearest single call seen in production: a full window with a long answer. */
const CALL_RESERVE_USD = 0.05;

export type AiUse = { calls: number; inputTokens: number; outputTokens: number; costUsd: number; postponed: number };

/** What this process has seen spent today, so checks running side by side count each other's calls. */
let ledger = { day: "", usd: 0 };

export class AiBudget {
  readonly use: AiUse = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, postponed: 0 };

  /** `spentToday` as the finished checks recorded it; null when that could not be read, and then nothing is spent. */
  constructor(private readonly spentToday: number | null) {
    const day = zagrebDateKey();
    if (ledger.day !== day) ledger = { day, usd: 0 };
    ledger.usd = Math.max(ledger.usd, spentToday ?? 0);
  }

  private left(): number {
    return this.spentToday === null ? 0 : Math.min(checkBudgetUsd() - this.use.costUsd, dailyBudgetUsd() - ledger.usd);
  }

  /** Whether `calls` more fit. A no is counted, so the check says what it left. */
  allows(calls = 1): boolean {
    if (this.room(calls) >= calls) return true;
    this.use.postponed += 1;
    return false;
  }

  /** How many calls fit at most, up to `wanted`. */
  room(wanted: number): number {
    return Math.max(0, Math.min(wanted, Math.floor(this.left() / CALL_RESERVE_USD + 1e-6)));
  }

  readonly onUsage = ({ usage, model }: UsageInfo) => {
    this.use.calls += 1;
    this.use.inputTokens += (usage?.input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0);
    this.use.outputTokens += usage?.output_tokens ?? 0;
    const cost = estimateCostUsd(model, usage)?.total ?? CALL_RESERVE_USD;
    this.use.costUsd = Math.round((this.use.costUsd + cost) * 1e6) / 1e6;
    ledger.usd += cost;
  };
}

export function forgetSpendingForTests() { ledger = { day: "", usd: 0 }; }
