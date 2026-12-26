import { expect, test, unique } from "../support/fixtures";
import { wellFormedCandidate } from "../support/ai-stub";
import { AI_STUB_URL } from "../support/env";
import { futureDate } from "../support/dates";

/**
 * Journey 8 — a long listing page that only a reader can settle.
 *
 * Its programme is running text without headings or links, printed oldest day
 * first, so the upcoming days sit far down the page. What this spec holds to
 * account is the journey, not the arithmetic (that is `listing-reader.spec.ts`
 * and `discovery-reader.spec.ts`): the page reaches the editor, the days that
 * are over are never sent to the model, the number of requests is bounded, an
 * event repeated all over the page arrives once, and re-checking an unchanged
 * page costs nothing.
 */

type QueueRow = {
  id: number;
  type: string;
  parsedJson: { candidates?: { title?: string }[] } | null;
};

const calendar = (params: Record<string, string | number>) =>
  `${AI_STUB_URL}/fixture/calendar-page?${new URLSearchParams(
    Object.entries(params).map(([k, v]) => [k, String(v)]),
  )}`;

async function myRows(adminApi: { get(path: string): Promise<{ json(): Promise<unknown> }> }, label: string) {
  const queue = (await (await adminApi.get("/api/admin/event-sources?pageSize=100")).json()) as { items: QueueRow[] };
  return queue.items.filter((row) => row.type === "SCRAPE_DISCOVERY" && JSON.stringify(row.parsedJson ?? {}).includes(label));
}

const cardsIn = (rows: QueueRow[]) => rows.flatMap((row) => row.parsedJson?.candidates ?? []);

type RunResult = { outcome?: string; reason?: string; ai?: { calls: number } };

/** What the source's own run log says about its most recent check. */
async function lastRun(
  adminApi: { get(path: string): Promise<{ json(): Promise<unknown> }> },
  sourceId: number,
): Promise<RunResult> {
  const runs = (await (await adminApi.get(`/api/admin/monitored-sources/${sourceId}/runs`)).json()) as
    { status: string; result: RunResult | null }[];
  return runs[0]?.result ?? {};
}

/** The exhibition the page repeats under every single day. */
const exhibition = (label: string, upcoming: number) =>
  wellFormedCandidate({ title: `${label} trajna izložba`, date: futureDate(upcoming + 1), timeText: "19:00", endTimeText: "", endsAt: null, address: "", imageUrl: "", venueName: "" }).candidate;

async function watch(adminApi: { post(path: string, init: { data: unknown }): Promise<{ json(): Promise<unknown> }> }, label: string, url: string) {
  const source = (await (await adminApi.post("/api/admin/monitored-sources", { data: { name: label, url, sourceType: "LISTING_PAGE" } })).json()) as { id: number };
  const run = () => adminApi.post(`/api/admin/monitored-sources/${source.id}/run`, { data: {} });
  await run();
  return { id: source.id, run };
}

test("@critical a long page of running text reaches the editor once, and only its upcoming part is paid for", async ({ adminApi, ai }) => {
  const label = unique("E2E dugi kalendar");
  await ai.willReturn([exhibition(label, 40)]);
  const { id } = await watch(adminApi, label, calendar({ past: 90, upcoming: 40, tag: label }));

  const calls = await ai.callCount();
  expect((await lastRun(adminApi, id)).ai?.calls).toBe(calls);
  // Bounded: a longer page must not buy an unbounded number of requests.
  expect(calls).toBeGreaterThan(0);
  expect(calls).toBeLessThanOrEqual(2);
  const sent = (await ai.allTexts()).join("\n");
  expect(sent).toContain(label);
  // The exhibition stands under every past day too, with a date ahead of its own.
  // It is told five times at most, each with a line or two around it, and
  // that is all any request may carry of the 90 days gone by.
  const past = Array.from({ length: 90 }, (_, index) => index + 1).filter((over) => sent.includes(`program dana ${over}\n`));
  expect(past.length).toBeLessThanOrEqual(5);
  for (const over of [45, 90]) expect(past).not.toContain(over);

  const cards = cardsIn(await myRows(adminApi, label));
  expect(cards.map((card) => card.title)).toEqual([`${label} trajna izložba`]);
});

test("@critical re-checking the same long page costs nothing and adds nothing", async ({ adminApi, ai }) => {
  const label = unique("E2E dugi bez promjene");
  await ai.willReturn([exhibition(label, 3)]);
  const { id, run } = await watch(adminApi, label, calendar({ past: 90, upcoming: 3, tag: label }));
  expect(await myRows(adminApi, label)).toHaveLength(1);

  const before = await ai.callCount();
  await run();
  expect(await lastRun(adminApi, id)).toMatchObject({ outcome: "unchanged", reason: "fingerprint" });
  expect(await ai.callCount()).toBe(before);
  expect(await myRows(adminApi, label)).toHaveLength(1);
});
