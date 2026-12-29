import { createHash } from "node:crypto";
import { BadRequestException, HttpException } from "@nestjs/common";
import { DiscoveredItemStatus } from "@prisma/client";
import { DISCOVERY_PROMPT_VERSION, MAX_FRAGMENTS, NotBilledError, discoveryModel, requestCeilingUsd, type AiCall, type DiscoveryReader, type VisualFile, type Fragment, type FragmentEvent, type FragmentReading } from "../ai-parser/discovery-reader";
import { zagrebDateKey } from "../common/zagreb-time";
import type { AiTelemetry } from "../observability/ai-trace";
import type { PrismaService } from "../prisma/prisma.service";
import type { AiBudget } from "./ai-budget";
import { halvesOf, MAX_PARTS, partsOf } from "./programme-parts";
import { namesAnotherPlace } from "./same-source-entry";

/** "Danas u 20 h" means another day tomorrow, so such a text is read anew each day. */
const RELATIVE_DAY = /(?<!\p{L})(?:danas|sutra|večeras|sinoć|jučer)(?!\p{L})/iu;
/** An answer is kept while its text is on the page, and this long after. */
const KEPT_MS = 30 * 86_400_000;
const TOUCH_MS = 7 * 86_400_000;
const sha = (...parts: string[]) => createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 32);
/** Answered, and nothing usable. Asking the same again only costs the same again; an outage is another matter. */
const isUnreadable = (error: unknown) => error instanceof HttpException && error.getStatus() !== 503;

/** `events` null: not read yet, and with `resting` not to be read for some time. `unreadable`: read, and no use. `partial`: there was more in it. */
export type Reading = { events: FragmentReading; unreadable?: boolean; /** Refused before any work, for the text or for the request. */ rejected?: boolean; partial?: boolean; resting?: boolean; ai?: AiCall; /** Of a text read in parts: the call behind each event, and which of its answers it was. */ calls?: { ai?: AiCall; candidateIndex: number }[] };

/** What the call is for; written out where it is made, so every model call can be found and classified. */
type Asked = { telemetry: AiTelemetry };

/** The readings of one text's parts as one. With `full`, the first was full and the others go over the same text again. */
function together(readings: Reading[], full: boolean, more = false): Reading {
  if (readings.some(({ events }) => events === null)) return { events: null, ...(readings.some(({ events, resting }) => events === null && resting) ? { resting: true } : {}) };
  const told = readings.flatMap(({ events, ai, calls }) => events!.map((event, candidateIndex) => ({ event, call: calls?.[candidateIndex] ?? { ai, candidateIndex } })));
  // One film at one hour in two halls is two; the same one told once with its hall and once without is one.
  const placesAt = new Map<string, string[]>(), found: typeof told = [];
  for (const some of told) {
    const { title, date, time, place } = some.event, key = JSON.stringify([title, date, time]), places = placesAt.get(key) ?? [];
    if (places.some((other) => !namesAnotherPlace(other, place))) continue;
    placesAt.set(key, [...places, place]);
    found.push(some);
  }
  const partial = more || readings.slice(full ? 1 : 0).some((reading) => reading.partial || reading.unreadable);
  return { events: found.map(({ event }) => event), calls: found.map(({ call }) => call), ...(partial ? { partial: true } : {}), ...(readings.every(({ unreadable }) => unreadable) ? { unreadable: true } : {}), ...(readings[0].ai ? { ai: readings[0].ai } : {}) };
}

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

  /** A text too long for one answer is asked about in parts, and one whose answer came back full once more in halves: see programme-parts.ts. Read only when every part of it is. */
  async texts(fragments: Fragment[], asked: Asked, most = Infinity): Promise<Reading[]> {
    const split = fragments.map((fragment) => partsOf(fragment)), parts = split.flatMap((some) => some.parts);
    // One allowance for the parts and their halves together.
    const left = { texts: most };
    const readings = await this.each(parts, asked, left, split.flatMap((some, index) => some.parts.map(() => index)));
    const again = readings.map((reading, index) => (reading.partial && reading.events?.length ? halvesOf(parts[index]) : []));
    const halves = await this.each(again.flat(), asked, left);
    const whole = readings.map((reading, index) => (again[index].length ? together([reading, ...halves.splice(0, again[index].length)], true) : reading));
    return split.map(({ parts: { length }, more }) => { const own = whole.splice(0, length); return length === 1 ? own[0] : together(own, false, more); });
  }

  /** `owners`: which text each is a part of, and no more than MAX_PARTS new ones of any. */
  private async each(fragments: Fragment[], { telemetry }: Asked, left: { texts: number }, owners?: number[]): Promise<Reading[]> {
    if (!fragments.length) return [];
    const keys = fragments.map((item) => this.key(item.published ?? "", item.title ?? "", item.passage ?? item.text));
    const held = await this.heldAt(keys);
    this.budget.use.cached += held.size;
    const taken = new Map<number, number>();
    const within = (key: string) => { const owner = owners?.[keys.indexOf(key)]; if (owner === undefined) return true; taken.set(owner, (taken.get(owner) ?? 0) + 1); return taken.get(owner)! <= MAX_PARTS; };
    const todo = [...new Set(keys)].filter((key) => !held.has(key)).filter(within).slice(0, left.texts);
    left.texts -= todo.length;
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
