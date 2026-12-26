import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, unique } from "../support/fixtures";
import { wellFormedCandidate } from "../support/ai-stub";
import { futureDate, type FixtureDate } from "../support/dates";
import { createPublishedEvent } from "../support/factory";
import { confirmDuplicateIfOffered, pickLocation, stubGeocoder } from "../support/flows";
import { makePdf } from "../support/make-pdf";

/**
 * AI-first event creation: one place to hand in a poster, a PDF programme, a
 * link or text; the model fills the fields; the person reviews and sends.
 * The model is the only thing faked (support/anthropic-stub.mjs).
 */

/** A date the parser accepts from plain ASCII text (a PDF built here has no Croatian glyphs). */
const numeric = (date: FixtureDate) => `${date.day}.${date.month}.${date.year}.`;

const POSTERS = ["poster-jazz.jpg", "poster-no-price.jpg"].map((name) => ({
  name, mimeType: "image/jpeg", buffer: readFileSync(join(process.cwd(), "apps/api/test/fixtures/intake-eval", name)),
}));

type IntakeRow = { id: number; processing: boolean; failed: boolean; open: number };
type OrgEvent = { id: number; title: string; status: string };

test("@smoke @critical @mobile an organizer pastes text, checks the prefilled form and sends one event", async ({ organizerPage: page, organizerApi, ai }) => {
  const title = unique("E2E AI jedan");
  const { candidate, sourceText } = wellFormedCandidate({ title, date: futureDate(33), venueName: "Dvorana AI", isFree: null });
  await ai.willReturn([candidate]);

  await page.goto("/organizer/events/new");
  await expect(page.getByRole("button", { name: "Fotografiraj plakat" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Ispuni ručno" })).toBeVisible();
  await page.getByRole("button", { name: "+ Zalijepi tekst" }).click();
  await page.getByLabel("Tekst objave ili programa").fill(sourceText);
  await page.getByRole("button", { name: "Izvuci podatke" }).click();

  await expect(page).toHaveURL(/\/organizer\/events\/new\/ai\/\d+$/);
  await expect(page.getByLabel(/Naziv događaja/)).toHaveValue(title);
  await expect(page.getByText("Iz izvora").first()).toBeVisible();
  // The source did not state a price: it stays "not stated", never free or paid.
  await expect(page.locator("#organizer-pricing")).toHaveValue("UNKNOWN");
  await page.getByRole("button", { name: "Pošalji događaj" }).click();
  await confirmDuplicateIfOffered(page);

  await expect(page).toHaveURL(/\/organizer\/events$/);
  await expect(page.getByText(title)).toBeVisible();
  const events = (await (await organizerApi.get("/api/organizer/events")).json()) as OrgEvent[];
  expect(events.find((event) => event.title === title)?.status).toBe("PENDING_REVIEW");
  expect(await ai.callCount()).toBe(1);
});

test("@critical a PDF programme becomes a batch: a probable duplicate stays out, shared fields go to the selected without silently replacing their own values, a removed one fails alone", async ({ organizerPage: page, organizerApi, adminApi, ai }) => {
  const run = unique("E2E program");
  const dates: [FixtureDate, FixtureDate, FixtureDate] = [futureDate(40), futureDate(41), futureDate(42)];
  const titles: [string, string, string] = [`${run} prva`, `${run} druga`, `${run} treca`];
  // Its own venue and address for the two new ones: an event another spec or browser made
  // on the same day at the same place would rightly be flagged as a duplicate.
  const venues = [`${run} dvorana`, `${run} dvorana`, "Gradski park"];
  const candidates = titles.map((title, i) => wellFormedCandidate({ title, date: dates[i]!, dateText: numeric(dates[i]!), venueName: venues[i]!, ...(i < 2 ? { address: `${run} ulica ${i + 1}` } : {}) }).candidate);
  // The third already exists on the site.
  await createPublishedEvent(adminApi, { title: titles[2], date: dates[2], cityName: "Osijek" });
  await ai.willReturn(candidates);

  const pdf = makePdf([titles.flatMap((title, i) => [title, `Datum: ${numeric(dates[i]!)} Vrijeme: 19:00 - 21:00`, "Mjesto: Gradski park, Osijek", "Program za cijelu obitelj, ulaz slobodan uz prijavu."])]);
  await page.goto("/organizer/events/new");
  await page.getByLabel("Odaberi slike ili PDF").setInputFiles({ name: "program.pdf", mimeType: "application/pdf", buffer: pdf });
  await expect(page.getByText("program.pdf")).toBeVisible();
  await page.getByRole("button", { name: "Izvuci podatke" }).click();

  await expect(page.getByRole("heading", { name: "Pronađeno 3 događaja" })).toBeVisible();
  const id = Number(page.url().match(/ai\/(\d+)$/)?.[1]);
  expect(await ai.lastCall(), "a text PDF is read as text, not sent as a file").toMatchObject({ documents: 0 });
  await expect(page.getByLabel(`Odaberi: ${titles[0]}`)).toBeChecked();
  await expect(page.getByLabel(`Odaberi: ${titles[2]}`)).not.toBeChecked();
  await expect(page.getByText("Možda već postoji")).toBeVisible();

  await page.getByText("Zajednički podaci za odabrane").click();
  await page.getByLabel("Cijena", { exact: true }).first().fill("5 EUR");
  await page.getByLabel("Način naplate").first().selectOption("PAID");
  await page.getByRole("button", { name: "Primijeni na odabrane (2)" }).click();
  // The model said "free"; a shared value never silently replaces a different
  // one. The person sees which kept their own value and replaces it on purpose.
  await expect(page.getByText("Nije promijenjeno jer već imaju drugačiju vrijednost")).toBeVisible();
  await page.getByRole("button", { name: "Zamijeni i kod njih (2)" }).click();

  // Meanwhile the second one is removed from another device.
  expect((await organizerApi.post(`/api/organizer/ai-intake/${id}/ignore`, { data: { candidateIndexes: [1] } })).ok()).toBe(true);
  await page.getByRole("button", { name: "Pošalji odabrane (2)" }).click();

  await expect(page.getByText("Poslano: 1 · Nije uspjelo: 1")).toBeVisible();
  await expect(page.getByText("Ovaj događaj ste uklonili s popisa.")).toBeVisible();
  // A removed event cannot succeed on a resend, so none is offered; nothing is left to send.
  await expect(page.getByRole("button", { name: /Pokušaj ponovno/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Pošalji odabrane \(0\)/ })).toBeDisabled();
  // A resend of the whole batch (a double submit, a flaky network) creates nothing twice.
  const resend = await organizerApi.post(`/api/organizer/ai-intake/${id}/submit`, { data: { items: [{ candidateIndex: 0, event: { title: titles[0], description: "x", startsAt: candidates[0]!.startsAt, isAllDay: false, isFree: null } }] } });
  expect(((await resend.json()) as { results: { status: string }[] }).results[0]?.status).toBe("already");

  const events = (await (await organizerApi.get("/api/organizer/events")).json()) as (OrgEvent & { priceText?: string; isFree?: boolean | null })[];
  const mine = events.filter((event) => event.title.startsWith(run));
  expect(mine.map((event) => event.title)).toEqual([titles[0]]);
  expect(mine[0]).toMatchObject({ status: "PENDING_REVIEW", isFree: false, priceText: "5 EUR" });
});

test("@critical @mobile photos of a poster reach the model together with the text", async ({ organizerPage: page, ai }) => {
  const { candidate, sourceText } = wellFormedCandidate({ title: unique("E2E plakat"), date: futureDate(47) });
  await ai.willReturn([candidate]);
  await page.goto("/organizer/events/new");
  await page.getByLabel("Odaberi slike ili PDF").setInputFiles(POSTERS);
  await expect(page.getByRole("img", { name: "Slika 2" })).toBeVisible();
  await page.getByRole("button", { name: "+ Zalijepi tekst" }).click();
  await page.getByLabel("Tekst objave ili programa").fill(sourceText);
  await page.getByRole("button", { name: "Izvuci podatke" }).click();
  await expect(page.getByLabel(/Naziv događaja/)).toHaveValue(candidate.title);
  expect(await ai.lastCall()).toMatchObject({ images: 2, documents: 0 });
});

test("@critical a scanned PDF is sent to the model as the document itself", async ({ organizerPage: page, ai }) => {
  // A line too short to read as text (a scan's text layer is empty or a stray
  // word), unique per run: the same file again within a day is the same submission.
  const { candidate } = wellFormedCandidate({ title: unique("E2E sken"), date: futureDate(50) });
  await ai.willReturn([candidate]);
  await page.goto("/organizer/events/new");
  await page.getByLabel("Odaberi slike ili PDF").setInputFiles({ name: "sken.pdf", mimeType: "application/pdf", buffer: makePdf([[candidate.title.replace(/[^\x20-\x7e]/g, "")], []]) });
  await page.getByRole("button", { name: "Izvuci podatke" }).click();
  await expect(page.getByLabel(/Naziv događaja/)).toHaveValue(candidate.title);
  expect(await ai.lastCall()).toMatchObject({ documents: 1, images: 0 });
  await expect(page.getByRole("button", { name: /PDF, 2 stranica/ })).toBeVisible();
});

test("@critical @mobile when the model is down the organizer keeps what they sent and fills the form by hand", async ({ organizerPage: page, organizerApi, adminApi, ai }) => {
  const marker = unique("E2E pad modela");
  await ai.willFail(503);
  await page.goto("/organizer/events/new");
  await page.getByLabel("Odaberi slike ili PDF").setInputFiles(POSTERS);
  await expect(page.getByRole("img", { name: "Slika 2" })).toBeVisible();
  await page.getByRole("button", { name: "+ Zalijepi tekst" }).click();
  await page.getByLabel("Tekst objave ili programa").fill(`${marker}\nKoncert u subotu navečer.`);
  await page.getByRole("button", { name: "Izvuci podatke" }).click();

  await expect(page.getByText("Podatke nismo uspjeli izvući.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Pokušaj ponovno" })).toBeVisible();
  // The submission is kept and listed for later.
  const open = (await (await organizerApi.get("/api/organizer/ai-intake")).json()) as IntakeRow[];
  expect(open.some((row) => row.failed)).toBe(true);

  const sourceId = Number(page.url().match(/ai\/(\d+)$/)?.[1]);
  await page.getByRole("button", { name: "Ispuni ručno" }).click();
  await expect(page.locator("#organizer-description")).toHaveValue(new RegExp(marker));
  await expect(page.getByLabel(/Naziv događaja/)).toHaveValue("");
  // Both photos are still there to choose from, without uploading them again.
  await expect(page.getByTestId("source-image-choices").getByRole("img", { name: /^Poslana slika [12]$/ })).toHaveCount(2);

  // Completed by hand, the event is linked to what was sent: the source counts as a finished submission.
  await stubGeocoder(page);
  await page.getByLabel(/Naziv događaja/).fill(marker);
  await page.locator("#event-form input[type='date']").first().fill(futureDate(29).iso);
  await page.locator("#event-form input[type='time']").first().fill("19:00");
  await page.locator("#event-form input[type='time']").nth(1).fill("21:00");
  await page.getByPlaceholder("npr. Galerija Waldinger").fill("Galerija Waldinger");
  await pickLocation(page, "Trg Ante Starčevića", /Trg Ante Starčevića 1/);
  await page.getByRole("checkbox", { name: "Glazba" }).check();
  await page.getByRole("button", { name: "Pošalji na pregled" }).click();
  await confirmDuplicateIfOffered(page);
  await expect(page).toHaveURL(/\/organizer\/events$/);
  const events = (await (await organizerApi.get("/api/organizer/events")).json()) as (OrgEvent & { id: number })[];
  const created = events.find((event) => event.title === marker);
  expect(created?.status).toBe("PENDING_REVIEW");
  const source = (await (await adminApi.get(`/api/admin/event-sources/${sourceId}`)).json()) as { eventId: number | null };
  expect(source.eventId).toBe(created?.id);
});

test("@critical an admin creates several events from one source as drafts for an organizer", async ({ adminPage: page, adminApi, ai }) => {
  const run = unique("E2E admin AI");
  const built = [0, 1].map((i) => wellFormedCandidate({ title: `${run} ${i + 1}`, date: futureDate(60 + i), venueName: `${run} dvorana` }));
  await ai.willReturn(built.map((b) => b.candidate));

  await page.goto("/admin/events/new");
  await page.getByRole("link", { name: "Iz plakata, PDF-a ili poveznice" }).click();
  await page.getByRole("button", { name: "+ Zalijepi tekst" }).click();
  await page.getByLabel("Tekst objave ili programa").fill(built.map((b) => b.sourceText).join("\n\n"));
  await page.getByRole("button", { name: "Izvuci podatke" }).click();

  await expect(page).toHaveURL(/\/admin\/sources\/\d+$/);
  const id = Number(page.url().match(/sources\/(\d+)$/)?.[1]);
  await page.getByLabel("Odaberi sve neobrađene").check();
  await page.getByRole("button", { name: "Kreiraj nacrte (2)" }).click();
  await expect(page.getByText("Kreirano kao nacrt: 2")).toBeVisible();

  const source = (await (await adminApi.get(`/api/admin/event-sources/${id}`)).json()) as { parsedJson: { candidates: { _status?: string }[] } };
  expect(source.parsedJson.candidates.map((c) => c._status)).toEqual(["created", "created"]);
  // A second click (or a resend) creates nothing new.
  const again = (await (await adminApi.post(`/api/admin/event-sources/${id}/create-events`, { data: { items: [{ candidateIndex: 0 }, { candidateIndex: 1 }] } })).json()) as { summary: { created: number; already: number } };
  expect(again.summary).toMatchObject({ created: 0, already: 2 });
});
