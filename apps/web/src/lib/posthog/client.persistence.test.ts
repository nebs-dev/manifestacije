// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * Seam: applyConsent over the real posthog-js SDK in a browser-like page, with
 * its network failing. What matters is the SDK's own storage, after a
 * withdrawal and after quick changes of mind. Its own file: a second SDK
 * instance in the same page shares state with the first.
 */

const phKeys = () => [window.localStorage, window.sessionStorage].flatMap((store) => Object.keys(store).filter((key) => key.startsWith("ph_")))

// applyConsent is what the site calls: it stops the recorder, resets, opts out
// and deletes, in that order. One SDK instance for the whole journey.
describe("PostHog storage through applyConsent (real SDK)", () => {
  const granted = { analytics: true, replay: false, decidedAt: "2026-12-19T10:00:00.000Z", version: 1 }
  const withdrawn = { analytics: false, replay: false, decidedAt: "2026-12-19T10:00:05.000Z", version: 1 }
  const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const stored = (step: string) => vi.waitFor(() => expect(phKeys().length, step).toBeGreaterThan(0), { timeout: 5000 })

  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    vi.resetModules()
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "phc_persistence_client")
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("leaves no stored state after a withdrawal, however long the SDK keeps working, and after quick changes", async () => {
    const client = await import("./client")
    await client.applyConsent(granted)
    await stored("after the first consent")

    await client.applyConsent(withdrawn)
    // Real time: the SDK's own timers run, nothing is faked here.
    await settle(1500)
    expect(phKeys()).toEqual([])

    // Consent given again after the withdrawal stores again, once there is
    // something to store: here an editor signing in.
    await client.applyConsent(granted)
    client.setAnalyticsUser({ id: 7, role: "ADMIN" })
    await stored("after consent given again")

    // Quick decisions, all at once: the last one stands.
    await Promise.all([withdrawn, granted, withdrawn, granted, withdrawn].map((decision) => client.applyConsent(decision)))
    await settle(1500)
    expect(phKeys()).toEqual([])

    await Promise.all([withdrawn, granted].map((decision) => client.applyConsent(decision)))
    client.setAnalyticsUser({ id: 8, role: "ADMIN" })
    await stored("after a quick change that ends in consent")
    await client.applyConsent(withdrawn)
    await settle(1500)
    expect(phKeys()).toEqual([])
  }, 30_000)
})
