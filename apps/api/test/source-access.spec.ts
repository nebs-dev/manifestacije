import { parseRobots, robotsAllow } from "../src/monitored-sources/robots";
import { nextCheckAfter } from "../src/monitored-sources/source-pacing";
import { AiBudget } from "../src/monitored-sources/ai-budget";
import { decodeText } from "../src/monitored-sources/source-fetch";

describe("robots.txt", () => {
  const may = (text: string, path: string) => robotsAllow(parseRobots(text), `https://tz.example${path}`);
  it.each([
    ["nothing said", "", "/dogadanja", true],
    ["everything closed", "User-agent: *\nDisallow: /", "/dogadanja", false],
    ["an empty rule", "User-agent: *\nDisallow:", "/dogadanja", true],
    ["another robot's rules", "User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow: /admin", "/dogadanja", true],
    ["our own group before the common one", "User-agent: *\nDisallow: /\n\nUser-agent: Manifestacije\nAllow: /", "/dogadanja", true],
    ["several robots in one group", "User-agent: a\nUser-agent: *\nDisallow: /tajno", "/tajno/1", false],
    ["the longer rule", "User-agent: *\nDisallow: /wp-admin/\nAllow: /wp-admin/admin-ajax.php", "/wp-admin/admin-ajax.php?action=x", true],
    ["a wildcard and an end", "User-agent: *\nDisallow: /*.pdf$", "/doc/program.pdf", false],
    ["the same rule elsewhere", "User-agent: *\nDisallow: /*.pdf$", "/doc/program.pdf?x=1", true],
  ])("%s", (_name, text, path, allowed) => { expect(may(text, path)).toBe(allowed); });
  it("reads how far apart to come, within reason", () => {
    expect(parseRobots("User-agent: *\nCrawl-delay: 5").crawlDelayMs).toBe(5000);
    expect(parseRobots("User-agent: *\nCrawl-delay: 3600").crawlDelayMs).toBe(10_000);
  });
});

it("a source that offers nothing is visited less and less, up to once a week", () => {
  const now = new Date("2027-01-01T00:00:00Z");
  const days = (empty: number, minutes = 1440) => (nextCheckAfter(now, minutes, empty).getTime() - now.getTime()) / 86_400_000;
  expect([0, 2, 3, 4, 5, 9].map((empty) => days(empty))).toEqual([1, 1, 2, 4, 7, 7]);
  expect(days(9, 20_160)).toBe(14);
});

describe("the AI budget of automated reading", () => {
  const usage = (tokens: number) => ({ usage: { input_tokens: tokens, output_tokens: 0 }, model: "claude-haiku-4-5", promptVersion: "x" });
  type Job = { id: number; source: number; ai?: { costUsd: number; reservedUsd: number } };
  /** The day's jobs, one transaction at a time, as the advisory lock has it. */
  function day(...jobs: Job[]) {
    const rows = new Map(jobs.map((job) => [job.id, job]));
    let queue = Promise.resolve<unknown>(undefined), broken = false;
    const ingestionJob = { update: async ({ where, data }: { where: { id: number }; data: { result: { ai: Job["ai"] } } }) => { if (broken) throw new Error("down"); rows.get(where.id)!.ai = structuredClone(data.result.ai); } };
    const spent = (source?: number) => [...rows.values()].filter((job) => !source || job.source === source).reduce((sum, { ai }) => sum + (ai ? ai.costUsd + ai.reservedUsd : 0), 0);
    let paidChecks: { brought: number; at: Date }[] = [];
    const prisma = {
      ingestionJob, $queryRaw: async () => paidChecks,
      $transaction: (work: (tx: unknown) => Promise<unknown>) => {
        const run = queue.then(() => work({ ingestionJob, $queryRaw: async (parts: TemplateStringsArray, ...values: number[]) => (parts.join("").includes("advisory") ? [] : [{ spent: spent(), own: spent(values[0]) }]) }));
        queue = run.catch(() => undefined);
        return run;
      },
    };
    return { budget: (id: number) => new AiBudget(prisma as never, id, rows.get(id)!.source), ai: (id: number) => rows.get(id)!.ai, breakDown: () => { broken = true; }, earlier: (checks: typeof paidChecks) => { paidChecks = checks; } };
  }
  afterEach(() => { delete process.env.DISCOVERY_AI_DAILY_USD; delete process.env.DISCOVERY_AI_CHECK_USD; });

  it("sets the most a request can cost aside before it is made, and settles it with what it did cost", async () => {
    const today = day({ id: 1, source: 1 });
    const budget = today.budget(1);
    let during: unknown;
    expect(await budget.spend(0.02, async (onUsage) => { during = today.ai(1); onUsage(usage(6_000)); return "ok"; })).toBe("ok");
    expect(during).toMatchObject({ reservedUsd: 0.02, costUsd: 0 });
    expect(today.ai(1)).toMatchObject({ calls: 1, inputTokens: 6_000, costUsd: 0.006, reservedUsd: 0 });
  });
  it("never goes over the day, however many checks ask at once", async () => {
    process.env.DISCOVERY_AI_DAILY_USD = "0.05";
    const today = day(...[1, 2, 3, 4, 5].map((id) => ({ id, source: id })));
    const request = jest.fn(async (onUsage: (info: ReturnType<typeof usage>) => void) => { onUsage(usage(20_000)); return true; });
    const answers = await Promise.all([1, 2, 3, 4, 5].map((id) => today.budget(id).spend(0.02, request)));
    expect(answers.filter(Boolean)).toHaveLength(2);
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("gives one source no second helping on the same day", async () => {
    process.env.DISCOVERY_AI_CHECK_USD = "0.03";
    const today = day({ id: 1, source: 7, ai: { costUsd: 0.02, reservedUsd: 0 } }, { id: 2, source: 7 }, { id: 3, source: 8 });
    const own = today.budget(2);
    expect(await own.spend(0.02, async () => true)).toBeNull();
    expect(own.use.postponed).toBe(1);
    expect(await today.budget(3).spend(0.02, async () => true)).toBe(true);
  });
  it("counts a request that failed without a word as paid in full, and one refused at the door as free", async () => {
    const today = day({ id: 1, source: 1 }, { id: 2, source: 2 });
    await expect(today.budget(1).spend(0.02, async () => { throw new Error("timeout"); })).rejects.toThrow("timeout");
    expect(today.ai(1)).toMatchObject({ costUsd: 0.02, reservedUsd: 0 });
    await expect(today.budget(2).spend(0.02, async () => { throw new Error("401"); }, () => true)).rejects.toThrow("401");
    expect(today.ai(2)).toMatchObject({ costUsd: 0, reservedUsd: 0 });
  });
  it("keeps counting what a stopped check had set aside", async () => {
    process.env.DISCOVERY_AI_DAILY_USD = "0.05";
    const today = day({ id: 1, source: 1, ai: { costUsd: 0, reservedUsd: 0.04 } }, { id: 2, source: 2 });
    expect(await today.budget(2).spend(0.02, async () => true)).toBeNull();
  });
  it("spends nothing while it cannot write down what it spends, nor when model calls are switched off", async () => {
    const request = jest.fn(async () => true);
    const today = day({ id: 1, source: 1 });
    today.breakDown();
    expect(await today.budget(1).spend(0.01, request)).toBeNull();
    process.env.DISCOVERY_AI_DAILY_USD = "0";
    expect(await day({ id: 1, source: 1 }).budget(1).spend(0.01, request)).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });
  it("lets a source rest whose paid reading keeps bringing nothing, and tries again after a week", async () => {
    const today = day({ id: 1, source: 1 });
    const checks = (days: number, brought = 0) => [0, 1, 2].map((n) => ({ brought, at: new Date(Date.now() - (days + n) * 86_400_000) }));
    today.earlier(checks(1));
    const resting = today.budget(1);
    expect(await resting.spend(0.01, async () => true)).toBeNull();
    expect(resting.use).toMatchObject({ resting: 1, postponed: 0 });
    today.earlier(checks(8));
    expect(await today.budget(1).spend(0.01, async () => true)).toBe(true);
    today.earlier(checks(1, 1));
    expect(await today.budget(1).spend(0.01, async () => true)).toBe(true);
  });
});

it("reads an old site's windows-1250 text", () => {
  const bytes = Buffer.from([0x8a, 0x65, 0x74, 0x6e, 0x6a, 0x61, 0x20, 0xe8]);
  expect(decodeText(bytes, "text/html; charset=windows-1250")).toBe("Šetnja č");
  expect(decodeText(Buffer.from("Šetnja č"), "text/html")).toBe("Šetnja č");
});

it("a robots.txt rule of many asterisks is matched at once", () => {
  const from = Date.now();
  expect(robotsAllow(parseRobots("User-agent: *\nDisallow: /*a*a*a*a*a*a*a*b"), `https://tz.example/${"a".repeat(2000)}`)).toBe(true);
  expect(robotsAllow(parseRobots("User-agent: *\nDisallow: /*kalendar*2020$"), "https://tz.example/hr/kalendar/godina-2020")).toBe(false);
  expect(Date.now() - from).toBeLessThan(500);
});
