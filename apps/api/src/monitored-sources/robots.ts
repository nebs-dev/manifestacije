import { safeFetchFollowingRedirects } from "../common/ssrf";

/**
 * What a site's robots.txt allows this bot, by RFC 9309: the group that names
 * it, else the one for everybody; the longest matching rule decides, and an
 * allow wins a tie. A site without the file (4xx) allows everything; one whose
 * file cannot be read is left alone until it can.
 */
export const ROBOT_NAME = "manifestacije";
const TIMEOUT_MS = 8_000;
const MAX_BYTES = 512 * 1024;
const KEEP_MS = 24 * 3_600_000;
const RETRY_MS = 30 * 60_000;
const MAX_CRAWL_DELAY_S = 10;

type Rules = { rules: { allow: boolean; path: string }[]; crawlDelayMs: number };
const OPEN: Rules = { rules: [], crawlDelayMs: 0 };
const known = new Map<string, { until: number; answer: Rules | null }>();

export function parseRobots(text: string, robot = ROBOT_NAME): Rules {
  const groups: { agents: string[]; rules: Rules["rules"]; crawlDelayMs: number }[] = [];
  let naming = false;
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const match = /^\s*([a-z-]+)\s*:\s*(.*?)\s*$/i.exec(raw.replace(/#.*/, ""));
    if (!match) continue;
    const [field, value] = [match[1].toLowerCase(), match[2]];
    if (field === "user-agent") {
      if (!naming) groups.push({ agents: [], rules: [], crawlDelayMs: 0 });
      naming = true;
      groups[groups.length - 1].agents.push(value.toLowerCase());
      continue;
    }
    const group = groups[groups.length - 1];
    if (!group || !["allow", "disallow", "crawl-delay"].includes(field)) continue;
    naming = false;
    if (field === "crawl-delay") group.crawlDelayMs = Math.min(Number(value) || 0, MAX_CRAWL_DELAY_S) * 1000;
    // "Disallow:" without a path forbids nothing.
    else if (value) group.rules.push({ allow: field === "allow", path: value });
  }
  const own = groups.filter((group) => group.agents.some((agent) => agent !== "*" && agent && robot.includes(agent)));
  const chosen = own.length ? own : groups.filter((group) => group.agents.includes("*"));
  return { rules: chosen.flatMap((group) => group.rules), crawlDelayMs: Math.max(0, ...chosen.map((group) => group.crawlDelayMs)) };
}

/** Matched piece by piece: as a regular expression, a line of many asterisks could keep the server busy for minutes. */
function matches(rule: string, path: string): boolean {
  const toTheEnd = rule.endsWith("$");
  const [head, ...rest] = (toTheEnd ? rule.slice(0, -1) : rule).split("*");
  if (!path.startsWith(head)) return false;
  let at = head.length;
  const last = toTheEnd ? rest.pop() : undefined;
  for (const part of rest) {
    const found = path.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return !toTheEnd || (last === undefined ? at === path.length : path.length - last.length >= at && path.endsWith(last));
}

export function robotsAllow({ rules }: Rules, url: string): boolean {
  const { pathname, search } = new URL(url);
  const path = pathname + search;
  let best = { length: -1, allow: true };
  for (const rule of rules) {
    if (!matches(rule.path, path)) continue;
    if (rule.path.length > best.length || (rule.path.length === best.length && rule.allow)) best = { length: rule.path.length, allow: rule.allow };
  }
  return best.allow;
}

async function read(origin: string, userAgent: string): Promise<Rules | null> {
  const held = known.get(origin);
  if (held && held.until > Date.now()) return held.answer;
  let answer: Rules | null = null;
  try {
    const { response } = await safeFetchFollowingRedirects(`${origin}/robots.txt`, { headers: { "User-Agent": userAgent }, timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES });
    if (response.ok) answer = parseRobots(await response.text());
    else if (response.status >= 400 && response.status < 500) answer = OPEN;
  } catch { /* unreadable: see above */ }
  known.set(origin, { until: Date.now() + (answer ? KEEP_MS : RETRY_MS), answer });
  return answer;
}

/** Whether this page may be read, and how long to wait between two pages of its site. */
export async function robotsFor(url: string, userAgent: string): Promise<{ allowed: boolean; reason?: string; unread?: true; crawlDelayMs: number }> {
  const rules = await read(new URL(url).origin, userAgent);
  if (!rules) return { allowed: false, reason: "robots.txt nije moguće pročitati", unread: true, crawlDelayMs: 0 };
  return robotsAllow(rules, url) ? { allowed: true, crawlDelayMs: rules.crawlDelayMs } : { allowed: false, reason: "robots.txt ne dopušta čitanje ove stranice", crawlDelayMs: 0 };
}

export function forgetRobotsForTests() { known.clear(); }
