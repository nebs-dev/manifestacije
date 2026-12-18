/**
 * The fixtures every spec builds on.
 *
 * Isolation strategy: the pool accounts are created once per run, and each
 * test leases one it does not share, so two tests never edit the same
 * organizer's events. Anything a test creates is named with `unique()`, which
 * keeps assertions pointed at the test's own rows even though the whole suite
 * shares one database.
 */
import { test as base, expect, type APIRequestContext, type BrowserContext, type Page, type Route } from "@playwright/test";
import path from "node:path";
import { readFileSync } from "node:fs";
import { ACCOUNTS_FILE, API_URL } from "./env";
import { signSession } from "./jwt";
import { AiStub } from "./ai-stub";

export type OrganizerAccount = {
  userId: number;
  email: string;
  name: string;
  authVersion: number;
  organizerId: number;
  organizerName: string;
  organizerSlug: string;
};

export type Accounts = {
  runId: string;
  admin: { userId: number; email: string; authVersion: number };
  organizers: OrganizerAccount[];
  unclaimed: { organizerId: number; slug: string; email: string };
  reference: {
    categories: { id: number; slug: string; name: string }[];
    cities: { id: number; slug: string; name: string }[];
  };
};

/** localStorage keys, from apps/web/src/lib/{admin,organizer}. */
const ADMIN_TOKEN_KEY = "adminToken";
const ORG_TOKEN_KEY = "orgToken";
const ORG_USER_KEY = "orgUser";

let leaseCursor = 0;

const POSTHOG_DIST = path.resolve(__dirname, "..", "..", "apps", "web", "node_modules", "posthog-js", "dist");

/**
 * Stands in for PostHog behind the web app's /ingest proxy. The SDK's lazily
 * loaded extensions (tracing headers, exception capture, the recorder) are
 * served from the installed posthog-js package, the same files PostHog's CDN
 * serves for that version; every API call is answered with an empty success.
 */
export async function answerPosthog(route: Route) {
  const asset = /\/ingest\/static\/[^/]+\/([a-z0-9.-]+\.js)$/.exec(new URL(route.request().url()).pathname)?.[1];
  if (asset) {
    try {
      return await route.fulfill({ status: 200, contentType: "application/javascript", body: readFileSync(path.join(POSTHOG_DIST, asset)) });
    } catch {
      return route.fulfill({ status: 404, body: "" });
    }
  }
  // Remote config and flags: what a PostHog project with session replay
  // enabled answers, so the consent choice is what decides whether it runs.
  if (/\/ingest\/(array\/[^/]+\/config|flags\/?)$/.test(new URL(route.request().url()).pathname)) {
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(POSTHOG_REMOTE_CONFIG) });
  }
  return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
}

const POSTHOG_REMOTE_CONFIG = { sessionRecording: { endpoint: "/s/" }, featureFlags: {}, featureFlagPayloads: {} };

/** From apps/web/src/lib/consent.ts. */
const CONSENT_KEY = "mf_privacy_consent";
export type PrivacyConsent = "undecided" | "declined" | "accepted";

/**
 * Every browser context starts with the privacy choice already made
 * (declined by default), so the consent banner never covers a journey that
 * is not about it, and no context can reach PostHog: its /ingest proxy is
 * answered here. A choice the test makes itself is never overwritten.
 */
async function preparePrivacy(context: BrowserContext, consent: PrivacyConsent) {
  await context.route("**/ingest/**", answerPosthog);
  if (consent === "undecided") return;
  const record = JSON.stringify({ analytics: consent === "accepted", replay: consent === "accepted", decidedAt: "2026-01-01T00:00:00.000Z", version: 1 });
  await context.addInitScript(
    ([key, value]) => { if (!window.localStorage.getItem(key as string)) window.localStorage.setItem(key as string, value as string); },
    [CONSENT_KEY, record] as const
  );
}

/**
 * A label no other test or run can collide with, so a spec can assert on its
 * own rows by name even though the whole suite shares one database.
 */
export function unique(prefix: string): string {
  return `${prefix} ${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

type Fixtures = {
  /** The visitor's privacy choice when a context opens. */
  privacyConsent: PrivacyConsent;
  accounts: Accounts;
  ai: AiStub;
  /** One pool organizer, not shared with any other test in this worker. */
  organizer: OrganizerAccount;
  /** Request context carrying an ADMIN bearer token. */
  adminApi: APIRequestContext;
  /** Request context carrying the leased organizer's bearer token. */
  organizerApi: APIRequestContext;
  /** A page that is already signed in as the admin. */
  adminPage: Page;
  /** A page that is already signed in as the leased organizer. */
  organizerPage: Page;
};

export const test = base.extend<Fixtures>({
  privacyConsent: ["declined", { option: true }],

  context: async ({ context, privacyConsent }, use) => {
    await preparePrivacy(context, privacyConsent);
    await use(context);
  },

  accounts: async ({}, use) => {
    let raw: string;
    try {
      raw = readFileSync(ACCOUNTS_FILE, "utf8");
    } catch {
      throw new Error(`Account manifest missing at ${ACCOUNTS_FILE}. The global setup writes it; run the suite through \`pnpm e2e\`.`);
    }
    await use(JSON.parse(raw) as Accounts);
  },

  ai: async ({ request }, use) => {
    const stub = new AiStub(request);
    await stub.reset();
    await use(stub);
    await stub.reset();
  },

  organizer: async ({ accounts }, use) => {
    const account = accounts.organizers[leaseCursor % accounts.organizers.length];
    leaseCursor += 1;
    if (!account) throw new Error("Organizer pool is empty — check seed-accounts.ts");
    await use(account);
  },

  adminApi: async ({ playwright, accounts }, use) => {
    const token = signSession({
      id: accounts.admin.userId,
      email: accounts.admin.email,
      role: "ADMIN",
      organizerId: null,
      authVersion: accounts.admin.authVersion,
    });
    const context = await playwright.request.newContext({
      baseURL: API_URL,
      extraHTTPHeaders: { Authorization: `Bearer ${token}` },
    });
    await use(context);
    await context.dispose();
  },

  organizerApi: async ({ playwright, organizer }, use) => {
    const token = signSession({
      id: organizer.userId,
      email: organizer.email,
      role: "ORGANIZER",
      organizerId: organizer.organizerId,
      authVersion: organizer.authVersion,
    });
    const context = await playwright.request.newContext({
      baseURL: API_URL,
      extraHTTPHeaders: { Authorization: `Bearer ${token}` },
    });
    await use(context);
    await context.dispose();
  },

  // Each signed-in page gets a browser context of its own rather than sharing
  // the default `page`. Journey 6 has an organizer and an admin acting on the
  // same event in one test, and the app keeps its session in localStorage —
  // one context would hold both tokens at once, which is not a state any real
  // browser is ever in. `contextOptions` carries the project's own settings
  // (viewport, locale, timezone, device), so the phone profiles still apply.
  adminPage: async ({ browser, contextOptions, accounts, privacyConsent }, use) => {
    const token = signSession({
      id: accounts.admin.userId,
      email: accounts.admin.email,
      role: "ADMIN",
      organizerId: null,
      authVersion: accounts.admin.authVersion,
    });
    const context = await browser.newContext(contextOptions);
    await preparePrivacy(context, privacyConsent);
    // addInitScript rather than a one-off evaluate: it re-applies on every
    // navigation, including the redirect a guarded admin page performs.
    await context.addInitScript(
      ([key, value]) => window.localStorage.setItem(key as string, value as string),
      [ADMIN_TOKEN_KEY, token] as const
    );
    const page = await context.newPage();
    await use(page);
    await context.close();
  },

  organizerPage: async ({ browser, contextOptions, organizer, privacyConsent }, use) => {
    const token = signSession({
      id: organizer.userId,
      email: organizer.email,
      role: "ORGANIZER",
      organizerId: organizer.organizerId,
      authVersion: organizer.authVersion,
    });
    const session = JSON.stringify({
      id: organizer.userId,
      email: organizer.email,
      role: "ORGANIZER",
      organizerId: organizer.organizerId,
    });
    const context = await browser.newContext(contextOptions);
    await preparePrivacy(context, privacyConsent);
    await context.addInitScript(
      ([tokenKey, tokenValue, userKey, userValue]) => {
        window.localStorage.setItem(tokenKey as string, tokenValue as string);
        window.localStorage.setItem(userKey as string, userValue as string);
      },
      [ORG_TOKEN_KEY, token, ORG_USER_KEY, session] as const
    );
    const page = await context.newPage();
    await use(page);
    await context.close();
  },
});

export { expect };
