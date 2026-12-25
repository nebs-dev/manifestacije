import { BadRequestException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { slugify, uniqueSlug } from "../common/slug";

/**
 * The address of an event's page. It is made from the title, settled no
 * later than the first publication, and from then on it is a promise: a
 * change leaves a redirect behind, and the old address is never given to
 * another event. Redirects name the event, not its next address, so there is
 * nothing to chain or loop.
 */
type Db = Pick<Prisma.TransactionClient, "event" | "eventSlugRedirect">;

export const UNTITLED = "Novi događaj";

const words = (value: string) => new Set(slugify(value).split("-").filter((word) => word.length > 2));

/** A slug that says nothing about this title: made before the event had one, or for another one. */
export function isPlaceholderSlug(slug: string, title: string): boolean {
  if (/^(?:novi-dogadaj|event)(?:-\d+)?$/.test(slug)) return true;
  const [own, titled] = [words(slug.replace(/-\d+$/, "")), words(title)];
  return own.size > 0 && titled.size > 0 && ![...own].some((word) => titled.has(word));
}

/** Whether another event has this address, or had it. One query: every save asks. */
export async function slugTaken(db: Db, slug: string, eventId?: number): Promise<boolean> {
  return Boolean(await db.event.findFirst({
    where: { OR: [{ slug }, { slugRedirects: { some: { slug } } }], ...(eventId ? { NOT: { id: eventId } } : {}) },
    select: { id: true },
  }));
}

/** A free slug for this title. The event's own current and former addresses count as free. */
export function freeSlug(db: Db, title: string, eventId?: number): Promise<string> {
  return uniqueSlug(title, (slug) => slugTaken(db, slug, eventId));
}

export function assertTitled(event: { title: string; slug: string }): void {
  if (event.title.trim() === UNTITLED && isPlaceholderSlug(event.slug, event.title)) throw new BadRequestException("Unesite naziv događaja prije objave.");
}

/** The slug an event gets as it is published for the first time, when the one it has will not do. */
export async function slugAtPublication(db: Db, event: { id: number; title: string; slug: string; publishedAt: Date | null }): Promise<string | undefined> {
  if (event.publishedAt || !isPlaceholderSlug(event.slug, event.title)) return undefined;
  assertTitled(event);
  return freeSlug(db, event.title, event.id);
}

/**
 * Moves a published event to another address (one `slugTaken` has cleared),
 * inside the transaction that writes it, leaving a redirect at the old one. An event that was never public has no
 * former address worth keeping.
 */
export async function recordSlugChange(db: Db & Pick<Prisma.TransactionClient, "$queryRaw">, eventId: number, next: string): Promise<void> {
  // Read under a lock: of two changes at once, the second leaves the first one's address behind, not the original twice.
  const [event] = await db.$queryRaw<{ id: number; slug: string; publishedAt: Date | null }[]>`SELECT "id", "slug", "publishedAt" FROM "Event" WHERE "id" = ${eventId} FOR UPDATE`;
  if (!event || next === event.slug || !event.publishedAt) return;
  await db.eventSlugRedirect.deleteMany({ where: { slug: next, eventId: event.id } });
  await db.eventSlugRedirect.upsert({ where: { slug: event.slug }, update: { eventId: event.id }, create: { slug: event.slug, eventId: event.id } });
}
