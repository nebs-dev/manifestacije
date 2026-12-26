import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PrismaClient, type Prisma } from "@prisma/client";
import { coreTitleSimilarity, probableDuplicate, type DuplicateRecord } from "../duplicates/duplicate-matching";
import { discoveryIdentityKey, discoveryKeysOf, discoveryScope, discoveryTitleKey, isUndatedKey, type IdentifiableCandidate } from "../monitored-sources/discovery-identity";
import { notAnEvent } from "../monitored-sources/not-an-event";
import { differencesFrom, type Held } from "../monitored-sources/source-differences";
import { zagrebDateKey } from "../common/zagreb-time";
import { filmTitle, isCinemaProgramme } from "../monitored-sources/programme-schedule";

/**
 * Sets aside the cards of the review queue that need no editor: events that
 * are over, events already published, cards that repeat another card, and
 * cards that announce no event.
 *
 *   node dist/scripts/discovery-backlog.js                    says what it would do; writes nothing
 *   node dist/scripts/discovery-backlog.js --json             the same as a plan, to be read and approved
 *   node dist/scripts/discovery-backlog.js --apply plan.json  does exactly what the plan says ("-" reads it from stdin)
 *   node dist/scripts/discovery-backlog.js --undo plan.json   puts those cards back
 *
 * A card is set aside the way an editor ignores one, with the reason written
 * on it, and nothing is deleted. A card that changed since the plan was made,
 * or that somebody has decided meanwhile, is left alone. So is one that says
 * something else than the event it matches: another day, hour or price, or that
 * it is off. Events are only read.
 */
type Card = IdentifiableCandidate & {
  _status?: string; _setAside?: SetAside; _feedback?: unknown; _discoveryKey?: string; _alsoKeys?: string[]; _alsoAt?: string[];
  venueName?: string; address?: string; category?: string; description?: string; sourceUrl?: string; warnings?: string[];
  occurrences?: { startsAt: string; endsAt?: string | null; isAllDay?: boolean }[];
};
export type Row = { id: number; sourceUrl: string | null; createdAt: Date | string; parsedJson: unknown };
export type Reason = "over" | "published" | "repeated" | "cinema-day" | "no-event" | "stale";
export type SetAside = { by: "backlog"; reason: Reason; note: string; at: string; /** The status its package had. */ was?: string; done?: Done };
/** What was written elsewhere for this card, so that exactly that is taken back: identities decided, and what the standing card took over. */
type Done = { decided?: string[]; keys?: string[]; at?: string[]; moved?: string[] };
export type PlanItem = { source: number; index: number; title: string; startsAt: string; reason: Reason; note: string; /** What the whole card said when the plan was made. */ said?: string; eventId?: number; /** The card that stands for a repeated one. */ into?: Standing };
type Standing = { source: number; index: number; title: string; startsAt: string; key?: string; /** What it said, beside what it answers for: both grow as cards are handed over to it. */ said?: string };
const ownWords = ({ _alsoKeys: _keys, _alsoAt: _at, ...card }: Card) => saidBy(card);
const saidBy = (card: Card) => createHash("sha256").update(JSON.stringify(card)).digest("hex").slice(0, 16);
export type Plan = {
  madeAt: string;
  before: { rows: number; cards: number };
  after: { rows: number; cards: number; undated: number; maybePublished: number; differ: number };
  byReason: Record<Reason, number>;
  items: PlanItem[];
};

const DAY = 86_400_000;
/** An announcement without a date is worth asking about while it is news. */
const NEWS = 60 * DAY;
const cardsOf = (row: Row) => { const cards = (row.parsedJson as { candidates?: Card[] } | null)?.candidates; return Array.isArray(cards) ? cards : []; };
export const isWaiting = (card: { _status?: string }) => card._status !== "created" && card._status !== "ignored";
/** Older readings wrote days without their zeros ("2026-9-13T"). */
const time = (value?: string | null) => (value ? new Date(value.replace(/^(\d{4})-(\d{1,2})-(\d{1,2})T?/, (_all, year, month, day) => `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}T`).replace(/T$/, "")).getTime() : NaN);
/** The last moment a card speaks of; not a number when it gives no start. */
function lastMoment(card: Card): number {
  if (!Number.isFinite(time(card.startsAt))) return NaN;
  return Math.max(...[card.startsAt, card.endsAt, ...(card.occurrences ?? []).flatMap((term) => [term.startsAt, term.endsAt])].map(time).filter(Number.isFinite));
}
const asInput = (card: Card) => ({ ...card, title: card.category === "film" ? filmTitle(card.title ?? "") : card.title ?? "", startsAt: card.startsAt ?? "", cityName: card.city, isFilm: card.category === "film" });

const asHeld = (some: object): Held => {
  const { city, venue, ...rest } = some as Held & { city?: string | { name: string } | null; venue?: { name: string } | null };
  return { ...rest, cityName: (typeof city === "string" ? city : city?.name) ?? rest.cityName, venueName: venue?.name ?? rest.venueName };
};

export function planBacklog(rows: Row[], events: DuplicateRecord[], now = new Date()): Plan {
  const waiting = rows.flatMap((row) => cardsOf(row).map((card, index) => ({ row, card, index }))).filter(({ card }) => isWaiting(card));
  // A film with all its screenings first, so that cards of single ones find it.
  const whole = (card: Card) => Number(card.category === "film" && (card.occurrences?.length ?? 0) > 1);
  const newest = [...waiting].sort((a, b) => whole(b.card) - whole(a.card) || new Date(b.row.createdAt).getTime() - new Date(a.row.createdAt).getTime() || b.row.id - a.row.id || a.index - b.index);
  const items: PlanItem[] = [];
  const kept: { card: Card; row: Row; index: number }[] = [];
  const byKey = new Map<string, { row: Row; index: number; card: Card }>();
  const standing = (held: { row: Row; index: number; card: Card }): Standing => ({ source: held.row.id, index: held.index, title: held.card.title ?? "", startsAt: held.card.startsAt ?? "", ...(held.card._discoveryKey ? { key: held.card._discoveryKey } : {}), said: ownWords(held.card) });
  const sayTheSame = (held: object, card: Card) => !differencesFrom(asHeld(held), asHeld(card), { place: false }).length;
  let undated = 0, maybePublished = 0, differ = 0;
  for (const { row, card, index } of newest) {
    const put = (reason: Reason, note: string, { eventId, into }: Pick<PlanItem, "eventId" | "into"> = {}) => items.push({ source: row.id, index, title: card.title ?? "", startsAt: card.startsAt ?? "", reason, note, said: saidBy(card), ...(eventId ? { eventId } : {}), ...(into ? { into } : {}) });
    const last = lastMoment(card);
    // A day's grace: an hour read wrongly, or a night that ends the day after, must not hide an event.
    if (last < now.getTime() - DAY) { put("over", `Završilo ${zagrebDateKey(new Date(last - 1))}.`); continue; }
    const none = notAnEvent(card.title ?? "");
    if (none) { put("no-event", none); continue; }
    if (isCinemaProgramme(card.title ?? "")) { put("cinema-day", "Dnevni program kina; filmovi se sada čitaju pojedinačno."); continue; }

    if (!Number.isFinite(last) && now.getTime() - new Date(row.createdAt).getTime() > NEWS) { put("stale", "Najava bez datuma starija od 60 dana."); continue; }

    const listing = row.sourceUrl ?? "";
    const keys = discoveryKeysOf(card).length ? discoveryKeysOf(card) : [discoveryIdentityKey(card, listing, discoveryScope(listing))].filter((key): key is string => Boolean(key));
    // One shared identity is not enough: the older card of a film may hold a screening the newer one lacks.
    // Nor is one page and day: a programme under one address names several events.
    const oneName = (held: Card) => discoveryTitleKey(held.title) === discoveryTitleKey(card.title) || coreTitleSimilarity(held.title ?? "", card.title ?? "", card.city) >= 0.5;
    const same = keys.map((key) => byKey.get(key)).find((held) => held && oneName(held.card) && sayTheSame(held.card, card));
    if (same) { put("repeated", `Ista kartica već je u paketu #${same.row.id}.`, { into: standing(same) }); continue; }
    if (Number.isFinite(last)) {
      const matches = events.map((event) => ({ event, match: probableDuplicate(asInput(card), event) })).filter((found) => found.match).sort((a, b) => Number(b.match!.certain) - Number(a.match!.certain) || b.match!.score - a.match!.score);
      const [best] = matches;
      if (best?.match?.certain) {
        if (sayTheSame(best.event, card)) { put("published", `${best.event.status === "PENDING_REVIEW" ? "Već čeka objavu" : "Već objavljeno"} kao #${best.event.id}: ${best.match.reasons.join("; ")}.`, { eventId: best.event.id }); continue; }
        differ += 1;
      }
      const twin = kept.find((other) => probableDuplicate(asInput(card), { id: 0, slug: "", status: "PUBLISHED", ...asInput(other.card) } as unknown as DuplicateRecord)?.certain && sayTheSame(other.card, card));
      if (twin) { put("repeated", `Isti događaj već je u paketu #${twin.row.id}: „${twin.card.title}”.`, { into: standing(twin) }); continue; }
      if (best && !best.match!.certain) maybePublished += 1;
      kept.push({ card, row, index });
    } else undated += 1;
    for (const key of keys) if (!byKey.has(key)) byKey.set(key, { row, index, card });
  }
  const gone = new Set(items.map((item) => `${item.source}:${item.index}`));
  const left = waiting.filter(({ row, index }) => !gone.has(`${row.id}:${index}`));
  const byReason: Record<Reason, number> = { over: 0, published: 0, repeated: 0, "cinema-day": 0, "no-event": 0, stale: 0 };
  for (const item of items) byReason[item.reason] += 1;
  return {
    madeAt: now.toISOString(),
    before: { rows: new Set(waiting.map(({ row }) => row.id)).size, cards: waiting.length },
    after: { rows: new Set(left.map(({ row }) => row.id)).size, cards: left.length, undated, maybePublished, differ },
    byReason,
    items: items.sort((a, b) => a.source - b.source || a.index - b.index),
  };
}

/** Is the card still the one the plan speaks of? */
const isSame = (card: Card | undefined, item: Pick<PlanItem, "title" | "startsAt">) => Boolean(card) && (card!.title ?? "") === item.title && (card!.startsAt ?? "") === item.startsAt;

/** The cards of one package after the plan, or after it is taken back; `changed` is what was really touched. */
export function carryOut(cards: Card[], items: PlanItem[], undo: boolean, at: string, done = new Map<PlanItem, Done>(), was?: string): { cards: Card[]; changed: PlanItem[] } {
  const changed: PlanItem[] = [], next = [...cards];
  for (const item of items) {
    const card = cards[item.index];
    if (!isSame(card, item)) continue;
    // An editor's own word, given before the plan is carried out or since, stands.
    if (undo ? card._status !== "ignored" || card._setAside?.by !== "backlog" || card._feedback : !isWaiting(card) || (item.said && item.said !== saidBy(card))) continue;
    const { _setAside: _gone, ...rest } = card;
    next[item.index] = undo ? { ...rest, _status: "pending" } : { ...card, _status: "ignored", _setAside: { by: "backlog", reason: item.reason, note: item.note, at, ...(was ? { was } : {}), ...(done.has(item) ? { done: done.get(item) } : {}) } };
    changed.push(item);
  }
  return { cards: next, changed };
}

/** What a later check has to know: this one we have, that one is no event. A card that is only over or repeated says nothing about its event; one without a date would come back at the next check. */
function decisionOf(item: PlanItem, at: string): Prisma.DiscoveredEventUncheckedUpdateManyInput | null {
  if (item.reason === "published" && item.eventId) return { importedEventId: item.eventId };
  return item.reason === "no-event" || item.reason === "cinema-day" || item.reason === "stale" ? { ignoredAt: new Date(at) } : null;
}

type Package = { candidates?: Card[] } | null | undefined;
const without = (own: string[] | undefined, gone: string[] = []) => { const left = (own ?? []).filter((value) => !gone.includes(value)); return left.length ? left : undefined; };

/** Rewrites one card of a package under the lock an editor's own decision takes. */
async function rewrite(db: Prisma.TransactionClient, at: Standing, change: (card: Card) => Card | null): Promise<boolean> {
  await db.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${at.source} FOR UPDATE`;
  const held = (await db.eventSource.findUnique({ where: { id: at.source } }))?.parsedJson as Package;
  const card = held?.candidates?.[at.index], next = card && (isSame(card, at) || (at.key && card._discoveryKey === at.key)) ? change(card) : null;
  if (!next) return false;
  await db.eventSource.update({ where: { id: at.source }, data: { parsedJson: { ...held, candidates: held!.candidates!.map((some, index) => (index === at.index ? next : some)) } as object } });
  return true;
}

/**
 * The card that stands for a repeated one answers for it from now on: a later
 * change or decision finds it by either identity. Null when that card is no
 * longer waiting or says something else by now, and the repeated one then has to stay.
 */
async function handOver(db: Prisma.TransactionClient, item: PlanItem, repeated: Card): Promise<Done | null> {
  const theirs = discoveryKeysOf(repeated), done: Done = {};
  const taken = await rewrite(db, item.into!, (card) => {
    if (!isWaiting(card) || (item.into!.said && item.into!.said !== ownWords(card))) return null;
    done.keys = theirs.filter((key) => !discoveryKeysOf(card).includes(key));
    done.at = [repeated.sourceUrl].filter((url): url is string => Boolean(url) && url !== card.sourceUrl && !card._alsoAt?.includes(url!));
    return { ...card, ...(done.keys.length ? { _alsoKeys: [...(card._alsoKeys ?? []), ...done.keys] } : {}), ...(done.at.length ? { _alsoAt: [...(card._alsoAt ?? []), ...done.at] } : {}) };
  });
  if (!taken) return null;
  const open = await db.discoveredEvent.findMany({ where: { identityKey: { in: theirs }, importedEventId: null, ignoredAt: null, lastEventSourceId: item.source }, select: { identityKey: true } });
  done.moved = open.map((row) => row.identityKey);
  if (done.moved.length) await db.discoveredEvent.updateMany({ where: { identityKey: { in: done.moved } }, data: { lastEventSourceId: item.into!.source } });
  return done;
}

async function takeBack(db: Prisma.TransactionClient, item: PlanItem, { keys, at, moved }: Done) {
  if (keys?.length || at?.length) await rewrite(db, item.into!, ({ _alsoKeys, _alsoAt, ...card }) => ({ ...card, ...(without(_alsoKeys, keys) ? { _alsoKeys: without(_alsoKeys, keys) } : {}), ...(without(_alsoAt, at) ? { _alsoAt: without(_alsoAt, at) } : {}) }));
  if (moved?.length) await db.discoveredEvent.updateMany({ where: { identityKey: { in: moved }, lastEventSourceId: item.into!.source }, data: { lastEventSourceId: item.source } });
}

export async function applyPlan(prisma: PrismaClient, plan: Pick<Plan, "items" | "madeAt">, undo = false) {
  const at = new Date().toISOString();
  const bySource = new Map<number, PlanItem[]>();
  for (const item of plan.items) bySource.set(item.source, [...(bySource.get(item.source) ?? []), item]);
  const done = { packages: 0, cards: 0, leftAlone: 0 };
  for (const [id, items] of bySource) {
    const changed = await prisma.$transaction(async (db) => {
      const read = async () => { const source = await db.eventSource.findUnique({ where: { id } }); return source?.type === "SCRAPE_DISCOVERY" ? (source.parsedJson as Package) : null; };
      // The lock an editor's own decision takes, so that neither overwrites the other.
      await db.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${id} FOR UPDATE`;
      const cards = (await read())?.candidates;
      if (!Array.isArray(cards)) return [];
      const { status } = await db.eventSource.findUniqueOrThrow({ where: { id }, select: { status: true } });
      const written = new Map<PlanItem, Done>();
      const ready: PlanItem[] = [];
      for (const item of carryOut(cards, items, undo, at).changed) {
        const card = cards[item.index];
        if (undo) {
          const { decided, ...rest } = card._setAside?.done ?? {};
          // Only what the plan itself wrote is taken back.
          const data = decisionOf(item, at);
          if (data && decided?.length) await db.discoveredEvent.updateMany({ where: { identityKey: { in: decided }, ...(item.eventId ? { importedEventId: item.eventId } : { ignoredAt: new Date(card._setAside!.at) }) }, data: item.eventId ? { importedEventId: null } : { ignoredAt: null } });
          if (item.into) await takeBack(db, item, rest);
        } else {
          const own: Done = {}, data = decisionOf(item, at);
          if (item.into) { const handed = await handOver(db, item, card); if (!handed) continue; Object.assign(own, handed); }
          const keys = data ? discoveryKeysOf(card).filter((key) => !isUndatedKey(key) || item.reason !== "published") : [];
          // Only what is undecided is decided.
          if (keys.length) own.decided = (await db.discoveredEvent.findMany({ where: { identityKey: { in: keys }, importedEventId: null, ignoredAt: null }, select: { identityKey: true } })).map((row) => row.identityKey);
          if (data && own.decided?.length) await db.discoveredEvent.updateMany({ where: { identityKey: { in: own.decided } }, data });
          written.set(item, own);
        }
        ready.push(item);
      }
      // Read again: the card that stands for a repeated one may lie in this very package.
      const held = await read(), next = carryOut(held!.candidates!, ready, undo, at, written, status);
      // Back as it was before the first of these cards was set aside.
      const before = undo ? next.changed.map((item) => held!.candidates![item.index]._setAside!).sort((a, b) => a.at.localeCompare(b.at))[0]?.was : undefined;
      if (next.changed.length) await db.eventSource.update({ where: { id }, data: { parsedJson: { ...held, candidates: next.cards } as object, status: (next.cards.some(isWaiting) ? before ?? status : "LINKED") as typeof status } });
      return next.changed;
    }, { timeout: 60_000 });
    if (changed.length) done.packages += 1;
    done.cards += changed.length;
    done.leftAlone += items.length - changed.length;
  }
  return done;
}

const REASONS: Record<Reason, string> = { over: "over", published: "already published", repeated: "repeats another card", "cinema-day": "a cinema's day, not a film", "no-event": "announces no event", stale: "an old announcement without a date" };

async function main() {
  const [mode, file] = process.argv.slice(2).filter((argument) => argument !== "--");
  const prisma = new PrismaClient();
  try {
    if (mode === "--apply" || mode === "--undo") {
      if (!file) throw new Error(`${mode} needs the plan's file, or "-" for stdin`);
      const plan = JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8")) as Plan;
      if (!Array.isArray(plan.items) || !plan.items.length) throw new Error("The plan names no cards");
      console.log(JSON.stringify(await applyPlan(prisma, plan, mode === "--undo")));
      return;
    }
    const [rows, events] = await Promise.all([
      prisma.eventSource.findMany({ where: { type: "SCRAPE_DISCOVERY" }, select: { id: true, sourceUrl: true, createdAt: true, parsedJson: true } }),
      prisma.event.findMany({ where: { status: { in: ["PUBLISHED", "PENDING_REVIEW"] }, OR: [{ startsAt: { gte: new Date(Date.now() - 2 * DAY) } }, { endsAt: { gte: new Date(Date.now() - 2 * DAY) } }, { occurrences: { some: { startsAt: { gte: new Date(Date.now() - 2 * DAY) } } } }] }, include: { venue: true, city: true, occurrences: true, categories: { include: { category: true } } } }),
    ]);
    const plan = planBacklog(rows, events.map((event) => ({ ...event, isFilm: event.categories.some(({ category }) => category.slug === "film") })) as unknown as DuplicateRecord[]);
    if (mode === "--json") { console.log(JSON.stringify(plan)); return; }
    console.log(`Waiting now: ${plan.before.cards} cards in ${plan.before.rows} packages.`);
    for (const [reason, count] of Object.entries(plan.byReason)) console.log(`  ${String(count).padStart(5)}  ${REASONS[reason as Reason]}`);
    console.log(`Left for an editor: ${plan.after.cards} cards in ${plan.after.rows} packages, ${plan.after.undated} of them without a date, ${plan.after.maybePublished} perhaps published already, ${plan.after.differ} differing from an event we have.\nNothing was written. --json prints the plan for --apply.`);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) main().catch((error) => { console.error(error); process.exit(1); });
