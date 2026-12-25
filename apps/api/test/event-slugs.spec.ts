import { freeSlug, isPlaceholderSlug, recordSlugChange, slugAtPublication, slugTaken } from "../src/events/event-slugs";

/** The two tables, in memory. */
function tables(events: { id: number; slug: string }[], redirects: Record<string, number> = {}) {
  return {
    redirects,
    db: {
      $queryRaw: async (_sql: unknown, id: number) => events.filter((row) => row.id === id),
      event: {
        findFirst: async ({ where }: { where: { OR: [{ slug: string }, unknown]; NOT?: { id: number } } }) => {
          const { slug } = where.OR[0];
          const holders = [...events.filter((row) => row.slug === slug), ...(slug in redirects ? [{ id: redirects[slug] }] : [])];
          return holders.find((row) => row.id !== where.NOT?.id) ?? null;
        },
      },
      eventSlugRedirect: {
        upsert: async ({ create }: { create: { slug: string; eventId: number } }) => { redirects[create.slug] = create.eventId; },
        deleteMany: async ({ where }: { where: { slug: string; eventId: number } }) => { if (redirects[where.slug] === where.eventId) delete redirects[where.slug]; },
      },
    } as never,
  };
}
const published = new Date();

it("knows an address made before the event had a name (#1837)", () => {
  expect(isPlaceholderSlug("novi-dogadaj-3", "Izložba božićnica")).toBe(true);
  expect(isPlaceholderSlug("izlozba-bozicnica-2", "Izložba božićnica")).toBe(false);
  expect(isPlaceholderSlug("bozicni-sajam", "Izložba božićnica i jaslica")).toBe(true);
});

it("never gives an event an address that already leads somewhere else", async () => {
  const { db } = tables([{ id: 1, slug: "koncert" }], { "koncert-2": 9 });
  expect(await freeSlug(db, "Koncert")).toBe("koncert-3");
  expect(await freeSlug(db, "Koncert", 9)).toBe("koncert-2");
});

it("settles the address at the first publication, and leaves a published one alone", async () => {
  const { db } = tables([{ id: 5, slug: "novi-dogadaj-3" }]);
  expect(await slugAtPublication(db, { id: 5, title: "Izložba božićnica", slug: "novi-dogadaj-3", publishedAt: null })).toBe("izlozba-bozicnica");
  expect(await slugAtPublication(db, { id: 5, title: "Izložba božićnica", slug: "novi-dogadaj-3", publishedAt: published })).toBeUndefined();
  await expect(slugAtPublication(db, { id: 5, title: "Novi događaj", slug: "novi-dogadaj-3", publishedAt: null })).rejects.toThrow("Unesite naziv");
});

it("former addresses all lead straight to the event: no chain, no loop, and only once public", async () => {
  const events = [{ id: 5, slug: "a", publishedAt: published }, { id: 6, slug: "nacrt", publishedAt: null }];
  const { db, redirects } = tables(events);
  // As the caller does it: the redirect, then the event's own row.
  const move = async (id: number, next: string) => { await recordSlugChange(db, id, next); events.find((row) => row.id === id)!.slug = next; };
  await move(5, "b");
  await move(5, "c");
  expect(redirects).toEqual({ a: 5, b: 5 });
  await move(5, "a");
  expect(redirects).toEqual({ b: 5, c: 5 });
  await move(6, "d");
  expect(redirects.nacrt).toBeUndefined();
  expect(await slugTaken(db, "b", 6)).toBe(true);
  expect(await slugTaken(db, "b", 5)).toBe(false);
});
