import { createHash } from "node:crypto";
import { BadRequestException, HttpException } from "@nestjs/common";
import { DiscoveredItemStatus } from "@prisma/client";
import { DISCOVERY_PROMPT_VERSION, MAX_FRAGMENTS, NotBilledError, discoveryModel, requestCeilingUsd, type AiCall, type DiscoveryReader, type VisualFile, type Fragment, type FragmentEvent, type FragmentReading } from "../ai-parser/discovery-reader";
import { zagrebDateKey } from "../common/zagreb-time";
import type { AiTelemetry } from "../observability/ai-trace";
import type { PrismaService } from "../prisma/prisma.service";
import type { AiBudget } from "./ai-budget";

/** "Danas u 20 h" means another day tomorrow, so such a text is read anew each day. */
const RELATIVE_DAY = /(?<!\p{L})(?:danas|sutra|večeras|sinoć|jučer)(?!\p{L})/iu;
/** An answer is kept while its text is on the page, and this long after. */
const KEPT_MS = 30 * 86_400_000;
const TOUCH_MS = 7 * 86_400_000;
const sha = (...parts: string[]) => createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 32);
/** Answered, and nothing usable. Asking the same again only costs the same again; an outage is another matter. */
const isUnreadable = (error: unknown) => error instanceof HttpException && error.getStatus() !== 503;

/** `events` null: not read yet, and with `resting` not to be read for some time. `unreadable`: read, and no use. `partial`: there was more in it. */
export type Reading = { events: FragmentReading; unreadable?: boolean; /** Refused before any work, for the text or for the request. */ rejected?: boolean; partial?: boolean; resting?: boolean; ai?: AiCall };

/** What the call is for; written out where it is made, so every model call can be found and classified. */
type Asked = { telemetry: AiTelemetry };

/**
 * What the model is asked in the course of one check. Every text is paid for
 * once: its answer is kept under what it says, together with the model and
 * the question, so a page that moves one entry costs nothing and one that
 * adds an entry costs that entry. What the budget had no room for, or the
 * provider could not answer, comes back unread and is asked at a later check.
 */
export class PaidReading {
  failures = 0;
  constructor(private readonly prisma: PrismaService, private readonly reader: DiscoveryReader | undefined, private readonly budget: AiBudget, readonly sourceId: number, private readonly sourceUrl: string) {}

  private key = (...parts: string[]) => `${this.sourceUrl}#read-${sha(discoveryModel(), DISCOVERY_PROMPT_VERSION, RELATIVE_DAY.test(parts.join(" ")) ? zagrebDateKey() : "", ...parts)}`;

  async texts(fragments: Fragment[], { telemetry }: Asked, most = Infinity): Promise<Reading[]> {
    if (!fragments.length) return [];
    const keys = fragments.map((item) => this.key(item.published ?? "", item.title ?? "", item.text));
    const held = await this.heldAt(keys);
    this.budget.use.cached += held.size;
    const todo = [...new Set(keys)].filter((key) => !held.has(key)).slice(0, most);
    for (let at = 0; at < todo.length; at += MAX_FRAGMENTS) {
      const some = todo.slice(at, at + MAX_FRAGMENTS);
      const asked = some.map((key) => fragments[keys.indexOf(key)]);
      let readings = await this.ask(asked, telemetry);
      // One text the model refuses must not take the others with it: each is asked alone, once.
      if (asked.length > 1 && readings.length && readings.every((reading) => reading.unreadable)) {
        readings = [];
        for (const fragment of asked) readings.push((await this.ask([fragment], telemetry))[0] ?? { events: null });
      }
      // Every one refused: that is about the request, not about what the texts say, and they are asked again later.
      if (readings.length && readings.every((reading) => reading.rejected)) readings = asked.map(() => ({ events: null }));
      for (const [index, key] of some.entries()) await this.settle(key, readings[index], held);
    }
    return keys.map((key) => held.get(key) ?? { events: null, ...(this.budget.use.resting > 0 ? { resting: true } : {}) });
  }

  /** A poster or a scanned programme: read once, whatever text comes with it. */
  async file(bytes: Buffer, mediaType: string, fragment: Fragment, { telemetry }: Asked, pages = 1): Promise<Reading> {
    const key = this.key("file", createHash("sha256").update(bytes).digest("hex"));
    const held = await this.heldAt([key]);
    this.budget.use.cached += held.size;
    if (!held.has(key)) await this.settle(key, (await this.ask([fragment], telemetry, { base64: bytes.toString("base64"), mediaType, pages }))[0], held);
    return held.get(key) ?? { events: null };
  }

  private async heldAt(keys: string[]): Promise<Map<string, Reading>> {
    const rows = await this.prisma.discoveredSourceItem.findMany({ where: { monitoredSourceId: this.sourceId, normalizedUrl: { in: keys } }, select: { normalizedUrl: true, parsedDetail: true, updatedAt: true } });
    const ageing = rows.filter((row) => Date.now() - row.updatedAt.getTime() > TOUCH_MS).map((row) => row.normalizedUrl);
    if (ageing.length) await this.prisma.discoveredSourceItem.updateMany({ where: { monitoredSourceId: this.sourceId, normalizedUrl: { in: ageing } }, data: { lastSeenAt: new Date() } });
    return new Map(rows.flatMap((row) => { const reading = (row.parsedDetail as { reading?: Reading } | null)?.reading; return reading ? [[row.normalizedUrl, reading] as const] : []; }));
  }

  private async settle(key: string, reading: Reading | undefined, held: Map<string, Reading>) {
    if (!reading) return;
    held.set(key, reading);
    if (reading.events === null) return;
    const data = { parsedDetail: { reading } as object, status: DiscoveredItemStatus.PROCESSED, lastSeenAt: new Date() };
    await this.prisma.discoveredSourceItem.upsert({ where: { monitoredSourceId_normalizedUrl: { monitoredSourceId: this.sourceId, normalizedUrl: key } }, update: data, create: { ...data, monitoredSourceId: this.sourceId, normalizedUrl: key, sourceUrl: this.sourceUrl } });
    await this.prisma.discoveredSourceItem.deleteMany({ where: { monitoredSourceId: this.sourceId, OR: [{ normalizedUrl: { contains: "#read-" } }, { normalizedUrl: { contains: "#window-" } }], updatedAt: { lt: new Date(Date.now() - KEPT_MS) } } });
  }

  private async ask(fragments: Fragment[], telemetry: AiTelemetry, file?: VisualFile): Promise<Reading[]> {
    const { reader } = this;
    if (!reader) return [];
    const resting = this.budget.use.resting;
    try {
      const answer = await this.budget.spend(requestCeilingUsd(fragments, file), (onUsage) => { const reported = { ...telemetry, onUsage }; return reader.read(fragments, { file, sourceUrl: this.sourceUrl, telemetry: reported }); }, (error) => error instanceof NotBilledError || error instanceof BadRequestException);
      if (!answer) return fragments.map(() => ({ events: null, resting: this.budget.use.resting > resting }));
      return answer.readings.map((events, index) => ({ events, ...(answer.partial[index] ? { partial: true } : {}), ...(answer.ai ? { ai: answer.ai } : {}) }));
    } catch (error) {
      this.failures += 1;
      // An outage takes nothing away from what was read without the model.
      if (!isUnreadable(error)) { if (error instanceof HttpException) return []; throw error; }
      return fragments.map(() => ({ events: [] as FragmentEvent[], unreadable: true, ...(error instanceof BadRequestException ? { rejected: true } : {}) }));
    }
  }
}
