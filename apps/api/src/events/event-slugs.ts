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

/** A free slug for this title. The event's own current and former addresses count as free. */
export function freeSlug(db: Db, title: string, eventId?: number): Promise<string> {
  return uniqueSlug(title, async (slug) => {
    const [event, former] = [
      await db.event.findUnique({ where: { slug }, select: { id: true } }),
      await db.eventSlugRedirect.findUnique({ where: { slug }, select: { eventId: true } }),
    ];
    return Boolean((event && event.id !== eventId) || (former && former.eventId !== eventId));
  });
}

/** The slug an event gets as it is published for the first time, when the one it has will not do. */
export async function slugAtPublication(db: Db, event: { id: number; title: string; slug: string; publishedAt: Date | null }): Promise<string | undefined> {
  if (event.publishedAt || !isPlaceholderSlug(event.slug, event.title)) return undefined;
  if (event.title.trim() === UNTITLED) throw new BadRequestException("Unesite naziv događaja prije objave.");
  return freeSlug(db, event.title, event.id);
}

/** Moves an event to another address, leaving a redirect when the old one was ever public. */
export async function recordSlugChange(db: Db, event: { id: number; slug: string; publishedAt: Date | null }, next: string): Promise<void> {
  if (next === event.slug) return;
  const former = await db.eventSlugRedirect.findUnique({ where: { slug: next }, select: { eventId: true } });
  if (former && former.eventId !== event.id) throw new BadRequestException("Ta adresa vodi na drugi događaj.");
  if (former) await db.eventSlugRedirect.delete({ where: { slug: next } });
  if (event.publishedAt) await db.eventSlugRedirect.upsert({ where: { slug: event.slug }, update: { eventId: event.id }, create: { slug: event.slug, eventId: event.id } });
}
