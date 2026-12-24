import Anthropic from "@anthropic-ai/sdk";
import { budgetedFetch } from "../src/evals/budget-fetch";

const price = { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const REPLY = { content: [], usage: { input_tokens: 1000, output_tokens: 200 } };

/** A provider that counts 1,000 input tokens and answers a paid request with `answer`. */
function provider(answer: () => Response | Promise<Response>) {
  const paid = jest.fn(answer);
  const real = (async (input: string | URL | Request) => String(input).includes("count_tokens") ? json({ input_tokens: 1000 }) : paid()) as typeof fetch;
  return { paid, real };
}
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const ask = () => new Anthropic({ apiKey: "unit-test-key", maxRetries: 0 }).messages.create({ model: "claude-haiku-4-5", max_tokens: 1000, messages: [{ role: "user", content: "x" }] });
// Worst case of one request: (1000 + 1500) * 1.25 + 1000 * 5 = 8125 per million.

it("sees the requests the SDK sends and records their real cost", async () => {
  const { paid, real } = provider(() => json(REPLY));
  const budget = budgetedFetch(real, price, 0.01);
  globalThis.fetch = budget.fetch;
  await ask();
  expect(paid).toHaveBeenCalledTimes(1);
  expect(budget.spent).toMatchObject({ requests: 1, input: 1000, output: 200 });
  expect(budget.spent.usd).toBeCloseTo(0.002, 6);
});

it("sends nothing when the worst case would pass the limit", async () => {
  const { paid, real } = provider(() => json(REPLY));
  const budget = budgetedFetch(real, price, 0.009);
  globalThis.fetch = budget.fetch;
  await ask();
  await expect(ask()).rejects.toThrow();
  expect(paid).toHaveBeenCalledTimes(1);
  expect(budget.spent).toMatchObject({ requests: 1, blocked: 1 });
});

it("counts a request that got no answer at its worst case", async () => {
  const { real } = provider(() => Promise.reject(new TypeError("network")));
  const budget = budgetedFetch(real, price, 1);
  globalThis.fetch = budget.fetch;
  await expect(ask()).rejects.toThrow();
  expect(budget.spent.usd).toBeCloseTo(0.008125, 6);
});

it("does not charge a refused request", async () => {
  const { real } = provider(() => json({ type: "error" }, 400));
  const budget = budgetedFetch(real, price, 1);
  globalThis.fetch = budget.fetch;
  await expect(ask()).rejects.toThrow();
  expect(budget.spent.usd).toBeCloseTo(0, 6);
});
