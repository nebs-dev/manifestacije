import { parseRobots, robotsAllow } from "../src/monitored-sources/robots";
import { nextCheckAfter } from "../src/monitored-sources/source-pacing";
import { AiBudget, forgetSpendingForTests } from "../src/monitored-sources/ai-budget";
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
  beforeEach(forgetSpendingForTests);
  afterEach(() => { delete process.env.DISCOVERY_AI_DAILY_USD; delete process.env.DISCOVERY_AI_CHECK_USD; });
  it("counts what calls cost and says no before the limit, not after", () => {
    process.env.DISCOVERY_AI_CHECK_USD = "0.1";
    const budget = new AiBudget(0);
    expect(budget.allows()).toBe(true);
    budget.onUsage(usage(60_000));
    expect(budget.use).toMatchObject({ calls: 1, inputTokens: 60_000, costUsd: 0.06 });
    expect(budget.allows()).toBe(false);
    expect(budget.use.postponed).toBe(1);
  });
  it("shares one day between checks running side by side, and with the ones before", () => {
    process.env.DISCOVERY_AI_DAILY_USD = "0.3";
    const [first, second] = [new AiBudget(0.1), new AiBudget(0.1)];
    expect([first.allows(), second.allows()]).toEqual([true, true]);
    first.onUsage(usage(170_000));
    expect(second.allows()).toBe(false);
    expect(new AiBudget(0.1).allows()).toBe(false);
  });
  it("spends nothing while it cannot tell what was spent", () => { expect(new AiBudget(null).allows()).toBe(false); });
  it("zero switches model calls off", () => {
    process.env.DISCOVERY_AI_DAILY_USD = "0";
    expect(new AiBudget(0).allows()).toBe(false);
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
