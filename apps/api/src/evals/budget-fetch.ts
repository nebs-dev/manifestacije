/**
 * A spending limit for paid evaluations, enforced on the HTTP request itself.
 * Patching the SDK class is not enough: it loads as separate ESM and CommonJS
 * copies, and on 2026-12-24 the parser held the copy that was not patched.
 */
type Usage = { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
type Price = { input: number; output: number; cacheWrite: number; cacheRead: number };

/** The output format adds a prompt of undisclosed size; this is generous. */
const OUTPUT_FORMAT_TOKENS = 1_500;

export function budgetedFetch(realFetch: typeof fetch, price: Price, maxUsd: number) {
  const spent = { usd: 0, requests: 0, blocked: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };

  const guarded = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!/\/v1\/messages(\?|$)/.test(url)) return realFetch(input, init);
    const body = JSON.parse(String(init?.body)) as { model: string; max_tokens: number; system?: unknown; messages: unknown };
    const headers = new Headers(init?.headers);
    headers.delete("content-length");
    const counted = await realFetch(url.replace("/v1/messages", "/v1/messages/count_tokens"), {
      method: "POST", headers, body: JSON.stringify({ model: body.model, system: body.system, messages: body.messages }),
    });
    if (!counted.ok) {
      spent.blocked += 1;
      throw new Error(`budget: the request could not be priced (count_tokens answered ${counted.status})`);
    }
    const { input_tokens: inputTokens } = await counted.json() as { input_tokens: number };
    const worst = ((inputTokens + OUTPUT_FORMAT_TOKENS) * price.cacheWrite + body.max_tokens * price.output) / 1e6;
    if (!(spent.usd + worst <= maxUsd)) {
      spent.blocked += 1;
      throw new Error(`budget: this request could cost up to $${worst.toFixed(4)}; $${spent.usd.toFixed(4)} spent of $${maxUsd}`);
    }
    // Charged at the worst case until the reply says what it really cost, so a
    // request that times out still counts.
    spent.requests += 1;
    spent.usd += worst;
    const response = await realFetch(input, init);
    if (!response.ok) { spent.usd -= worst; return response; }
    const { usage } = await response.clone().json() as { usage?: Usage };
    if (!usage) return response;
    const [inTokens, out, write, read] = [usage.input_tokens ?? 0, usage.output_tokens ?? 0, usage.cache_creation_input_tokens ?? 0, usage.cache_read_input_tokens ?? 0];
    spent.usd += (inTokens * price.input + out * price.output + write * price.cacheWrite + read * price.cacheRead) / 1e6 - worst;
    spent.input += inTokens; spent.output += out; spent.cacheWrite += write; spent.cacheRead += read;
    return response;
  }) as typeof fetch;

  return { fetch: guarded, spent };
}
