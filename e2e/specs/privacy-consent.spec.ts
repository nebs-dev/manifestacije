import type { Page, Request } from "@playwright/test";
import { gunzipSync } from "node:zlib";
import { API_URL } from "../support/env";
import { answerPosthog, expect, test, unique } from "../support/fixtures";
import { createPublishedEvent } from "../support/factory";
import { futureDate } from "../support/dates";

/**
 * Journey: a visitor decides what the site may record, and the decision
 * holds. PostHog is the only external provider here and is stubbed at the
 * browser: every /ingest call is answered locally and read back, so the test
 * sees exactly what would have left the machine.
 */

type Captured = { event: string; properties: Record<string, unknown> };

/** Requests that ask PostHog for settings rather than send it anything recorded. */
const SETTINGS_PATH = /^\/ingest\/(flags|decide)\//;

function decode(request: Request): Captured[] {
  if (SETTINGS_PATH.test(new URL(request.url()).pathname)) return [];
  const body = request.postDataBuffer();
  if (!body) throw new Error("a POST without a readable body");
  const compression = new URL(request.url()).searchParams.get("compression");
  let text: string;
  // gzip is sent with or without ?compression=gzip-js: go by its magic bytes.
  if (compression === "gzip-js" || (body[0] === 0x1f && body[1] === 0x8b)) text = gunzipSync(body).toString("utf8");
  else {
    text = body.toString("utf8");
    if (text.startsWith("data=")) {
      const value = decodeURIComponent(text.slice(5));
      text = compression === "base64" ? Buffer.from(value, "base64").toString("utf8") : value;
    }
  }
  // A body that cannot be read throws: returning nothing for it would let
  // every "was not sent" assertion pass on the events it hid.
  const parsed = JSON.parse(text) as Captured | Captured[] | { batch?: Captured[] };
  const events = Array.isArray(parsed) ? parsed : "batch" in parsed && Array.isArray(parsed.batch) ? parsed.batch : "event" in parsed ? [parsed as Captured] : null;
  if (!events) throw new Error(`a body that is not a list of events: ${text.slice(0, 80)}`);
  return events.map(expandSnapshot);
}

/** The fields of a DOM change that the SDK compresses one by one. */
const COMPRESSED_FIELDS = ["texts", "attributes", "removes", "adds"] as const;

function gunzipJson(value: string): unknown {
  return JSON.parse(gunzipSync(Buffer.from(value, "latin1")).toString("utf8"));
}

/**
 * Replay data arrives compressed item by item (`cv`: a gzip stream carried as
 * a latin1 string): a full snapshot as a whole, and a DOM change field by
 * field (its added nodes, attributes and texts). Expanded here, so what the
 * recording contains can be read; a field left compressed would hide what it
 * holds from every "was not sent" assertion.
 */
function expandSnapshot(event: Captured): Captured {
  const items = event.properties.$snapshot_data;
  if (event.event !== "$snapshot" || !Array.isArray(items)) return event;
  const expanded = items.map((item: { cv?: string; data?: unknown }) => {
    if (!item?.cv) return item;
    if (typeof item.data === "string") return { ...item, data: gunzipJson(item.data) };
    if (item.data === null || typeof item.data !== "object") return item;
    const data = { ...(item.data as Record<string, unknown>) };
    for (const field of COMPRESSED_FIELDS) if (typeof data[field] === "string") data[field] = gunzipJson(data[field] as string);
    return { ...item, data };
  });
  return { ...event, properties: { ...event.properties, $snapshot_data: expanded } };
}

/**
 * Records every /ingest call this page makes, and every event in them. They
 * are read from the request event, not the route handler: a beacon sent as a
 * page unloads skips routing, and would otherwise leave unseen.
 */
async function watchPosthog(page: Page) {
  const calls: string[] = [];
  const captured: Captured[] = [];
  const undecodable: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith("/ingest/")) return;
    calls.push(url.pathname);
    if (request.method() !== "POST") return;
    try {
      captured.push(...decode(request));
    } catch (error) {
      undecodable.push(`${url.pathname}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  await page.route("**/ingest/**", answerPosthog);
  /** Every event sent so far; fails the test if any body could not be read. */
  const events = () => {
    if (undecodable.length) throw new Error(`PostHog bodies the test could not read: ${undecodable.join("; ")}`);
    return captured;
  };
  return { calls, events, named: (name: string) => events().filter((e) => e.event === name) };
}

test.describe("privacy consent", () => {
  test.use({ privacyConsent: "undecided" });

  test("@smoke nothing non-essential loads before the visitor decides, and a refusal holds", async ({ page }) => {
    const posthog = await watchPosthog(page);
    await page.goto("/");
    const banner = page.getByRole("dialog", { name: "Kolačići i privatnost" });
    await expect(banner).toBeVisible();
    // Refusing is one click, next to accepting.
    await expect(banner.getByRole("button", { name: "Prihvati sve" })).toBeVisible();
    await banner.getByRole("button", { name: "Odbij sve" }).click();
    await expect(banner).toBeHidden();

    await page.goto("/kalendar");
    await expect(page.getByRole("dialog", { name: "Kolačići i privatnost" })).toBeHidden();
    expect(posthog.calls).toEqual([]);
    const stored = await page.evaluate(() => Object.keys(window.localStorage).filter((k) => /ph_/.test(k)));
    expect(stored).toEqual([]);
  });

  test("an ad's campaign survives until the visitor consents on a later page, and a search is counted without its text", async ({ page, adminApi }) => {
    const event = await createPublishedEvent(adminApi, { title: unique("E2E oglas") });
    const posthog = await watchPosthog(page);

    await page.goto(`/eventi/${event.slug}?utm_source=facebook&utm_medium=paid_social&utm_campaign=e2e-bozic&fbclid=e2e-click-id`);
    // In the app, before deciding: the next page's URL has lost the campaign.
    // The back link sits at the top, clear of the banner on a phone.
    await page.getByRole("link", { name: "Natrag", exact: true }).click();
    await expect(page).toHaveURL(/\/eventi$/);
    expect(posthog.calls).toEqual([]);

    await page.getByRole("dialog", { name: "Kolačići i privatnost" }).getByRole("button", { name: "Prihvati sve" }).click();
    await expect.poll(() => posthog.named("$pageview").length).toBeGreaterThan(0);
    const landing = posthog.named("$pageview")[0]?.properties ?? {};
    expect(landing).toMatchObject({ utm_source: "facebook", utm_medium: "paid_social", utm_campaign: "e2e-bozic" });
    expect(String(landing.$current_url)).toMatch(/\/eventi$/);
    expect(JSON.stringify(posthog.events())).not.toContain("e2e-click-id");

    const secret = "ana horvat 0912345678";
    await page.goto(`/eventi?q=${encodeURIComponent(secret)}`);

    await expect.poll(() => posthog.named("search_results").length).toBe(1);
    expect(posthog.named("search_results")[0]?.properties).toMatchObject({ has_text: true, query_length: "11+", result_count: 0, zero_results: true });
    const sent = JSON.stringify(posthog.events()).toLowerCase();
    expect(sent).not.toContain("horvat");
    expect(sent).not.toContain("0912345678");
  });

  test("after consent, pages are recorded without query strings and password pages send nothing", async ({ page }) => {
    const posthog = await watchPosthog(page);
    await page.goto("/");
    await page.getByRole("dialog", { name: "Kolačići i privatnost" }).getByRole("button", { name: "Prihvati sve" }).click();
    await expect.poll(() => posthog.named("$pageview").length).toBeGreaterThan(0);

    await page.goto("/kalendar?grad=osijek&email=ana%40example.com");
    await expect.poll(() => posthog.named("$pageview").some((e) => String(e.properties.$current_url).endsWith("/kalendar"))).toBe(true);

    await page.goto("/reset-password?token=e2e-secret-reset-token");
    await page.goto("/kolacici");
    await expect.poll(() => posthog.named("$pageview").some((e) => String(e.properties.$current_url).endsWith("/kolacici"))).toBe(true);

    const sent = JSON.stringify(posthog.events());
    expect(sent).not.toContain("reset-password");
    expect(sent).not.toContain("e2e-secret-reset-token");
    expect(sent).not.toContain("ana@example.com");
    expect(sent).not.toContain("grad=osijek");
  });

  /** Every `ph_` key in the page's storage, local and session. */
  const storedByPosthog = (page: Page) =>
    page.evaluate(() => [window.localStorage, window.sessionStorage].flatMap((store) => Object.keys(store).filter((key) => key.startsWith("ph_"))));

  test("withdrawing consent stops PostHog and clears what it stored, for good", async ({ page }) => {
    // The SDK saves and retries on timers. A fake clock lets the test run all
    // of them on demand, so it does not depend on when they would have fired.
    await page.clock.install();
    const posthog = await watchPosthog(page);
    await page.goto("/kolacici");
    await page.getByRole("dialog", { name: "Kolačići i privatnost" }).getByRole("button", { name: "Prihvati sve" }).click();
    await expect.poll(() => posthog.named("$pageview").length).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate(() => Object.keys(window.localStorage).some((k) => k.startsWith("ph_")))).toBe(true);

    await page.getByRole("main").getByRole("button", { name: "Postavke kolačića" }).click();
    const dialog = page.getByRole("dialog", { name: "Kolačići i privatnost" });
    await dialog.getByRole("checkbox", { name: /Analitika i dijagnostika/ }).uncheck();
    await expect(dialog.getByRole("checkbox", { name: /Snimanje sesija/ })).not.toBeChecked();
    await dialog.getByRole("button", { name: "Spremi odabir" }).click();
    await expect(dialog).toBeHidden();

    // Everything the SDK still had scheduled runs now: a deferred save, a
    // retry, a flush. None of it may bring its storage back.
    await page.clock.runFor(120_000);
    expect(await storedByPosthog(page)).toEqual([]);
    const sentBefore = posthog.events().length;
    await page.goto("/kalendar");
    await page.goto("/");
    await expect(page.getByRole("dialog", { name: "Kolačići i privatnost" })).toBeHidden();
    // A reload starts nothing and stores nothing.
    await page.reload();
    await page.clock.runFor(120_000);
    expect(await storedByPosthog(page)).toEqual([]);
    expect(posthog.events().length).toBe(sentBefore);
    expect(await page.evaluate(() => JSON.parse(window.localStorage.getItem("mf_privacy_consent") ?? "null"))).toMatchObject({ analytics: false, replay: false });
  });

  // The last decision is the one that holds, however quickly they follow one
  // another: each save closes the dialog, and the next one opens at once.
  test("quick changes of mind end in the state of the last one", async ({ page }) => {
    await page.clock.install();
    const posthog = await watchPosthog(page);
    await page.goto("/kolacici");
    const dialog = page.getByRole("dialog", { name: "Kolačići i privatnost" });
    await dialog.getByRole("button", { name: "Prihvati sve" }).click();
    const choose = async (analytics: boolean) => {
      await page.getByRole("main").getByRole("button", { name: "Postavke kolačića" }).click();
      const box = dialog.getByRole("checkbox", { name: /Analitika i dijagnostika/ });
      if (analytics) await box.check();
      else await box.uncheck();
      await dialog.getByRole("button", { name: "Spremi odabir" }).click();
      await expect(dialog).toBeHidden();
    };
    for (const analytics of [false, true, false, true, false]) await choose(analytics);
    await page.clock.runFor(120_000);
    expect(await storedByPosthog(page)).toEqual([]);
    const sent = posthog.events().length;
    await page.reload();
    await page.clock.runFor(120_000);
    expect(await storedByPosthog(page)).toEqual([]);
    expect(posthog.events().length).toBe(sent);

    // And the other way round: ending in consent, PostHog is on again.
    await choose(true);
    await expect.poll(() => posthog.events().length).toBeGreaterThan(sent);
    await expect.poll(async () => (await storedByPosthog(page)).length).toBeGreaterThan(0);
  });

  test("consent given again after a withdrawal is honoured, also on a later visit", async ({ page }) => {
    const posthog = await watchPosthog(page);
    await page.goto("/kolacici");
    const dialog = page.getByRole("dialog", { name: "Kolačići i privatnost" });
    await dialog.getByRole("button", { name: "Prihvati sve" }).click();
    await expect.poll(() => posthog.named("$pageview").length).toBeGreaterThan(0);

    await page.getByRole("main").getByRole("button", { name: "Postavke kolačića" }).click();
    await dialog.getByRole("checkbox", { name: /Analitika i dijagnostika/ }).uncheck();
    await dialog.getByRole("button", { name: "Spremi odabir" }).click();
    await expect(dialog).toBeHidden();

    // A later visit: the visitor changes their mind and accepts again.
    await page.reload();
    const before = posthog.named("$pageview").length;
    await page.getByRole("main").getByRole("button", { name: "Postavke kolačića" }).click();
    await dialog.getByRole("checkbox", { name: /Analitika i dijagnostika/ }).check();
    await dialog.getByRole("button", { name: "Spremi odabir" }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => posthog.named("$pageview").length).toBeGreaterThan(before);
  });
});

test.describe("session replay", () => {
  test.use({ privacyConsent: "accepted" });

  test("records only with consent, masks what is typed, and never records a password page, even one opened first", async ({ page }) => {
    const posthog = await watchPosthog(page);
    const snapshots = () => posthog.named("$snapshot");

    // The recorder sends only after it sees activity; each poll supplies some.
    let step = 0;
    const nudge = async () => {
      step += 1;
      await page.mouse.move(100 + (step % 7) * 40, 200 + (step % 5) * 30);
    };

    // A reset link is a typical first page: replay must not start there.
    await page.goto("/reset-password?token=e2e-secret-reset-token");
    await page.getByLabel("Nova lozinka", { exact: true }).fill("E2e-typed-password-1");
    // PostHog has started on this page (it asks for flags after init)…
    await expect.poll(async () => {
      await nudge();
      return posthog.calls.some((call) => call.startsWith("/ingest/flags"));
    }).toBe(true);
    // …and never fetched its recorder here.
    expect(posthog.calls.filter((call) => call.includes("recorder"))).toEqual([]);

    await page.goto("/");
    await page.getByPlaceholder("Pretraži događaje, izvođače, mjesta…").fill("e2e-typed-search-text");
    // Recording works on an ordinary page, and what was typed arrives masked.
    await expect.poll(async () => {
      await nudge();
      return JSON.stringify(snapshots()).includes("*********************");
    }, { timeout: 15_000 }).toBe(true);

    const sent = JSON.stringify(posthog.events());
    expect(sent).not.toContain("reset-password");
    expect(sent).not.toContain("e2e-secret-reset-token");
    expect(sent).not.toContain("E2e-typed-password-1");
    expect(sent).not.toContain("e2e-typed-search-text");
  });
});

test.describe("session replay addresses", () => {
  test.use({ privacyConsent: "accepted" });

  // The recorder writes the page's address into the recording itself (at each
  // full snapshot and on each navigation), and keeps every attribute of the
  // page, where links carry the page's query onward (the calendar's returnTo).
  test("a recording keeps no query string from the page, its links, a navigation or the referrer", async ({ page, adminApi, baseURL }) => {
    const date = futureDate(45);
    const title = unique("E2E snimka kalendar");
    const event = await createPublishedEvent(adminApi, { title, date });
    const posthog = await watchPosthog(page);
    let step = 0;
    const nudge = async () => {
      step += 1;
      await page.mouse.move(100 + (step % 7) * 40, 200 + (step % 5) * 30);
    };
    const recorded = () => JSON.stringify(posthog.named("$snapshot"));

    // The calendar is the tab's first page. PostHog keeps the referrer of a
    // session's first page for all its events (save_referrer registers it
    // once, in sessionStorage), so a page opened before this one would fix
    // it to "$direct" whenever PostHog started there before the next
    // navigation: the test failed or passed by that race.
    const referrer = new URL("/kalendar?probe=e2e-replay-referrer-secret", baseURL).href;
    await page.goto(`/kalendar?pogled=mjesec&datum=${date.iso}&probe=e2e-replay-initial-secret`, { referer: referrer });
    // The page itself holds the query in a link: what the recording must not keep.
    const card = page.getByRole("link").filter({ hasText: title }).first();
    await expect(card).toHaveAttribute("href", /e2e-replay-initial-secret/);
    await expect.poll(async () => {
      await nudge();
      return recorded().includes(`/eventi/${event.slug}`);
    }, { timeout: 15_000 }).toBe(true);

    // A navigation inside the app: the recorder notes the new address too.
    await page.evaluate(() => window.history.pushState(null, "", "/kolacici?probe=e2e-replay-navigation-secret"));
    await expect.poll(async () => {
      await nudge();
      return recorded().includes("/kolacici");
    }, { timeout: 15_000 }).toBe(true);

    // An image whose address carries a token, as a source's signed CDN image
    // does: the recording keeps the address and loses the query.
    await page.evaluate(() => {
      const img = document.createElement("img");
      img.alt = "";
      img.src = "/e2e-replay-image.png?X-Amz-Signature=e2e-replay-image-secret";
      img.srcset = "/e2e-replay-image.png?token=e2e-replay-srcset-secret 2x";
      document.querySelector("main")?.append(img);
    });
    await expect.poll(async () => {
      await nudge();
      return recorded().includes("/e2e-replay-image.png");
    }, { timeout: 15_000 }).toBe(true);

    // The referrer did arrive, without its query.
    expect(posthog.events().some((e) => String(e.properties.$referrer ?? "").endsWith("/kalendar"))).toBe(true);
    const sent = JSON.stringify(posthog.events());
    expect(sent).not.toContain("e2e-replay-initial-secret");
    expect(sent).not.toContain("e2e-replay-navigation-secret");
    expect(sent).not.toContain("e2e-replay-referrer-secret");
    expect(sent).not.toContain("e2e-replay-image-secret");
    expect(sent).not.toContain("e2e-replay-srcset-secret");
  });
});

test.describe("privacy consent for editors", () => {
  test.use({ privacyConsent: "accepted" });

  // The recorder masks every input type but "file", whose value is
  // C:\fakepath\<file name>; the bulk upload also shows each chosen file's
  // name, in its list, in a button's label and in a refusal's toast.
  test("a recording keeps no name of a file an editor chooses", async ({ adminPage }) => {
    const posthog = await watchPosthog(adminPage);
    let step = 0;
    const nudge = async () => {
      step += 1;
      await adminPage.mouse.move(100 + (step % 7) * 40, 200 + (step % 5) * 30);
    };
    const recorded = () => JSON.stringify(posthog.named("$snapshot"));
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

    await adminPage.goto("/admin/bulk-posters");
    await expect(adminPage.getByRole("heading", { name: "Masovni unos plakata" })).toBeVisible();
    await expect.poll(async () => {
      await nudge();
      return recorded().includes("Masovni unos plakata");
    }, { timeout: 15_000 }).toBe(true);

    // Chosen the way an editor chooses: the button opens the file dialog.
    const choose = async (file: { name: string; mimeType: string; buffer: Buffer }) => {
      const chooser = adminPage.waitForEvent("filechooser");
      await adminPage.getByRole("button", { name: "Odaberi plakate" }).click();
      await (await chooser).setFiles(file);
    };
    await choose({ name: "e2e-replay-file-Ana-Horvat.txt", mimeType: "text/plain", buffer: Buffer.from("x") });
    await expect(adminPage.getByText(/e2e-replay-file-Ana-Horvat\.txt: podržani/)).toBeVisible();
    await choose({ name: "e2e-replay-file-Ana-Horvat.png", mimeType: "image/png", buffer: png });
    await expect(adminPage.getByRole("status")).toHaveText(/Obrađeno 0 od 1/);
    await expect(adminPage.getByRole("button", { name: "Ukloni e2e-replay-file-Ana-Horvat.png" })).toBeVisible();
    // The list arrived in the recording; the names must not have.
    await expect.poll(async () => {
      await nudge();
      // React writes "Obrađeno 0 od 1" as four text nodes.
      return recorded().includes("Obrađeno");
    }, { timeout: 15_000 }).toBe(true);

    const sent = JSON.stringify(posthog.events());
    expect(sent).not.toContain("e2e-replay-file");
    expect(sent).not.toContain("Ana-Horvat");
    expect(sent.toLowerCase()).not.toContain("fakepath");
  });

  test("an editor's API calls carry the PostHog session, so server events and errors link to it", async ({ adminPage }) => {
    const posthog = await watchPosthog(adminPage);
    const sessionHeaders: string[] = [];
    adminPage.on("request", (request) => {
      if (request.url().startsWith(API_URL)) {
        const session = request.headers()["x-posthog-session-id"];
        if (session) sessionHeaders.push(session);
      }
    });
    await adminPage.goto("/admin/events");
    await expect(adminPage.getByRole("heading", { name: /Događaji/ }).first()).toBeVisible();

    await expect.poll(() => sessionHeaders.length).toBeGreaterThan(0);
    expect(sessionHeaders[0]).toMatch(/^[0-9a-f-]{36}$/);
    // Identified by internal ID, never by e-mail.
    await expect.poll(() => posthog.events().some((e) => e.event === "$identify")).toBe(true);
    const identify = posthog.events().find((e) => e.event === "$identify");
    expect(String(identify?.properties.distinct_id)).toMatch(/^user:\d+$/);
    expect(JSON.stringify(posthog.events())).not.toContain("e2e-admin@manifestacije.test");
  });
});

test("the PostHog proxy does not cost the site its trailing-slash redirect", async ({ request }) => {
  const res = await request.get("/kolacici/", { maxRedirects: 0 });
  expect(res.status()).toBe(308);
  expect(res.headers().location).toBe("/kolacici");
});
