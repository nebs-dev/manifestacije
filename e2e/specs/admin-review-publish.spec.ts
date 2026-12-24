import { expect, test, unique } from "../support/fixtures";
import { wellFormedCandidate } from "../support/ai-stub";
import { createPendingOrganizerEvent } from "../support/factory";
import { futureDate } from "../support/dates";
import { confirmDuplicateIfOffered } from "../support/flows";

/**
 * Journey 5 — the daily editorial loop: a source comes in, the AI proposes a
 * candidate, the editor reviews it and publishes, and the event is then live on
 * the public site.
 */

test("@smoke @critical an editor parses a source, reviews the candidate and publishes it", async ({ adminPage: page, ai, adminApi }) => {
  const title = unique("E2E admin izvor");
  const { candidate, sourceText } = wellFormedCandidate({ title });
  await ai.willReturn([candidate]);

  // Pasted text is the one admin path that needs no outbound fetch. A
  // forwarded e-mail keeps its subject, which names the source in the list.
  await page.goto("/admin/sources");
  await expect(page.getByRole("heading", { name: "Izvori", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "+ Zalijepi tekst" }).click();
  await page.getByLabel("Tekst objave ili programa").fill(sourceText);
  await page.getByText("Podaci o e-mailu (neobavezno)").click();
  await page.getByLabel("Predmet").fill(title);
  await page.getByRole("button", { name: "Izvuci podatke" }).click();

  // Read in the background; the progress page opens the review when it is done.
  await expect(page).toHaveURL(/\/admin\/sources\/\d+$/, { timeout: 30_000 });

  // The source is in the list under the e-mail's subject.
  const sourceId = page.url().match(/sources\/(\d+)$/)![1];
  await page.goto("/admin/sources");
  const sourceLink = page.getByRole("link", { name: title }).first();
  await expect(sourceLink).toBeVisible();
  await sourceLink.click();
  await expect(page).toHaveURL(new RegExp(`/admin/sources/${sourceId}$`));

  // The review screen opens on the work: the first undecided candidate is
  // already open with its fields and its actions, beside the list of the rest
  // and the source's own text. Nothing has to be expanded first.
  await expect(page.getByTestId("candidate-rail")).toBeVisible();
  await expect(page.getByTestId("source-evidence")).toBeVisible();
  await expect(page.getByLabel("Naslov")).toHaveValue(title);

  await page.getByRole("button", { name: "Kreiraj i objavi" }).click();
  await confirmDuplicateIfOffered(page);
  await expect(page.getByText("Događaj kreiran i objavljen")).toBeVisible();

  // The event now exists, published, and nothing is left pending on the source.
  const events = (await (await adminApi.get(`/api/admin/events?search=${encodeURIComponent(title)}`)).json()) as {
    items: { id: number; title: string; status: string; slug: string }[];
  };
  const published = events.items.find((event) => event.title === title);
  expect(published, "the candidate did not become an event").toBeTruthy();
  expect(published?.status).toBe("PUBLISHED");

  // And it is reachable on the public site at its own URL.
  await page.goto(`/eventi/${published!.slug}`);
  await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
});

test("@critical an editor approves an organizer's submission from the pending queue", async ({ adminPage: page, adminApi, organizerApi, organizer }) => {
  const title = unique("E2E prijava organizatora");
  await createPendingOrganizerEvent(organizerApi, adminApi, title, futureDate(26));

  await page.goto("/admin/events/pending");
  await expect(page.getByRole("heading", { name: "Događaji na čekanju" })).toBeVisible();

  const row = page.getByRole("row").filter({ hasText: title });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: /^Odobri:/ }).click();

  await expect(page.getByText(`Odobreno: ${title}`)).toBeVisible();

  const events = (await (await adminApi.get(`/api/admin/events?search=${encodeURIComponent(title)}`)).json()) as {
    items: { title: string; status: string; organizerId: number | null }[];
  };
  const approved = events.items.find((event) => event.title === title);
  expect(approved?.status).toBe("PUBLISHED");
  expect(approved?.organizerId, "approval must not detach the submitting organizer").toBe(organizer.organizerId);
});

test("an editor can reject a submission and it leaves the queue", async ({ adminPage: page, adminApi, organizerApi }) => {
  const title = unique("E2E odbijena prijava");
  await createPendingOrganizerEvent(organizerApi, adminApi, title, futureDate(27));

  await page.goto("/admin/events/pending");
  const row = page.getByRole("row").filter({ hasText: title });
  await row.getByRole("button", { name: /^Odbij:/ }).click();
  await expect(page.getByText(`Odbijeno: ${title}`)).toBeVisible();

  const events = (await (await adminApi.get(`/api/admin/events?search=${encodeURIComponent(title)}`)).json()) as {
    items: { title: string; status: string }[];
  };
  expect(events.items.find((event) => event.title === title)?.status).toBe("REJECTED");
});
