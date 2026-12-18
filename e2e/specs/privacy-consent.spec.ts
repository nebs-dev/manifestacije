import type { Page, Request } from "@playwright/test";
import { gunzipSync } from "node:zlib";
import { API_URL } from "../support/env";
import { answerPosthog, expect, test } from "../support/fixtures";

/**
 * Journey: a visitor decides what the site may record, and the decision
 * holds. PostHog is the only external provider here and is stubbed at the
 * browser: every /ingest call is answered locally and read back, so the test
 * sees exactly what would have left the machine.
 */

type Captured = { event: string; properties: Record<string, unknown> };

function decode(request: Request): Captured[] {
  const body = request.postDataBuffer();
  if (!body) return [];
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
  try {
    const parsed = JSON.parse(text) as Captured | Captured[] | { batch?: Captured[] };
    const events = Array.isArray(parsed) ? parsed : "batch" in parsed && Array.isArray(parsed.batch) ? parsed.batch : "event" in parsed ? [parsed as Captured] : [];
    return events.map(expandSnapshot);
  } catch {
    return [];
  }
}

/**
 * Replay data arrives compressed item by item (`cv`: a gzip stream carried as
 * a latin1 string). Expanded here, so what the recording contains can be read.
 */
function expandSnapshot(event: Captured): Captured {
  const items = event.properties.$snapshot_data;
  if (event.event !== "$snapshot" || !Array.isArray(items)) return event;
  const expanded = items.map((item: { cv?: string; data?: unknown }) => {
    if (!item?.cv || typeof item.data !== "string") return item;
    return { ...item, data: JSON.parse(gunzipSync(Buffer.from(item.data, "latin1")).toString("utf8")) };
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
  const events: Captured[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith("/ingest/")) return;
    calls.push(url.pathname);
    if (request.method() === "POST") events.push(...decode(request));
  });
  await page.route("**/ingest/**", answerPosthog);
  return { calls, events, named: (name: string) => events.filter((e) => e.event === name) };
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

    const sent = JSON.stringify(posthog.events);
    expect(sent).not.toContain("reset-password");
    expect(sent).not.toContain("e2e-secret-reset-token");
    expect(sent).not.toContain("ana@example.com");
    expect(sent).not.toContain("grad=osijek");
  });

  test("withdrawing consent stops PostHog and clears what it stored", async ({ page }) => {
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

    await expect.poll(() => page.evaluate(() => Object.keys(window.localStorage).filter((k) => k.startsWith("ph_")))).toEqual([]);
    const sentBefore = posthog.events.length;
    await page.goto("/kalendar");
    await page.goto("/");
    await expect(page.getByRole("dialog", { name: "Kolačići i privatnost" })).toBeHidden();
    expect(posthog.events.length).toBe(sentBefore);
    expect(await page.evaluate(() => JSON.parse(window.localStorage.getItem("mf_privacy_consent") ?? "null"))).toMatchObject({ analytics: false, replay: false });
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

    const sent = JSON.stringify(posthog.events);
    expect(sent).not.toContain("reset-password");
    expect(sent).not.toContain("e2e-secret-reset-token");
    expect(sent).not.toContain("E2e-typed-password-1");
    expect(sent).not.toContain("e2e-typed-search-text");
  });
});

test.describe("privacy consent for editors", () => {
  test.use({ privacyConsent: "accepted" });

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
    await expect.poll(() => posthog.events.some((e) => e.event === "$identify")).toBe(true);
    const identify = posthog.events.find((e) => e.event === "$identify");
    expect(String(identify?.properties.distinct_id)).toMatch(/^user:\d+$/);
    expect(JSON.stringify(posthog.events)).not.toContain("e2e-admin@manifestacije.test");
  });
});

test("the PostHog proxy does not cost the site its trailing-slash redirect", async ({ request }) => {
  const res = await request.get("/kolacici/", { maxRedirects: 0 });
  expect(res.status()).toBe(308);
  expect(res.headers().location).toBe("/kolacici");
});
