// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ConsentRecord } from "@/lib/consent"

/**
 * Seam: applyConsent, with posthog-js replaced by a stand-in whose download
 * the test releases by hand, so a decision can change while it is pending.
 */

const sdk = vi.hoisted(() => {
  let release: () => void = () => undefined
  let gate = Promise.resolve()
  const fake = {
    init: vi.fn(),
    has_opted_out_capturing: vi.fn(() => true),
    opt_in_capturing: vi.fn(),
    opt_out_capturing: vi.fn(),
    reset: vi.fn(),
    identify: vi.fn(),
    capture: vi.fn(),
    startSessionRecording: vi.fn(),
    stopSessionRecording: vi.fn(),
  }
  return {
    fake,
    hold() { gate = new Promise<void>((resolve) => { release = resolve }) },
    release: () => release(),
    gate: () => gate,
  }
})

vi.mock("posthog-js", async () => {
  await sdk.gate()
  return { default: sdk.fake }
})

const granted: ConsentRecord = { analytics: true, replay: true, decidedAt: "2026-12-18T10:00:00.000Z", version: 1 }
const withdrawn: ConsentRecord = { analytics: false, replay: false, decidedAt: "2026-12-18T10:00:05.000Z", version: 1 }

async function freshClient() {
  vi.resetModules()
  vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "phc_test_project_key")
  return import("./client")
}

describe("PostHog in the browser: consent changes while the SDK downloads", () => {
  beforeEach(() => {
    for (const fn of Object.values(sdk.fake)) fn.mockClear()
    sdk.hold()
  })
  afterEach(() => {
    sdk.release()
    vi.unstubAllEnvs()
  })

  it("never starts PostHog when consent is withdrawn before the download finishes", async () => {
    const client = await freshClient()
    const grant = client.applyConsent(granted)
    const withdraw = client.applyConsent(withdrawn)
    sdk.release()
    await Promise.all([grant, withdraw])

    expect(sdk.fake.init).not.toHaveBeenCalled()
    expect(sdk.fake.opt_in_capturing).not.toHaveBeenCalled()
    client.setAnalyticsUser({ id: 4, role: "ADMIN" })
    client.captureAnalytics("probe", {})
    expect(sdk.fake.identify).not.toHaveBeenCalled()
    expect(sdk.fake.capture).not.toHaveBeenCalled()
  })

  it("starts once, with the latest choice, when consent changes again before the download finishes", async () => {
    const client = await freshClient()
    const first = client.applyConsent(granted)
    const second = client.applyConsent({ ...granted, replay: false })
    sdk.release()
    await Promise.all([first, second])

    expect(sdk.fake.init).toHaveBeenCalledTimes(1)
    expect(sdk.fake.init.mock.calls[0][1]).toMatchObject({ disable_session_recording: true })
    client.captureAnalytics("probe", {})
    expect(sdk.fake.capture).toHaveBeenCalledWith("probe", {})
  })

  it("starts normally when the decision stands", async () => {
    const client = await freshClient()
    const grant = client.applyConsent(granted)
    sdk.release()
    await grant

    expect(sdk.fake.init).toHaveBeenCalledTimes(1)
    // An opt-out saved by an earlier withdrawal must not outlive the new consent.
    expect(sdk.fake.opt_in_capturing).toHaveBeenCalledTimes(1)
  })

  describe("events tracked while PostHog is still starting", () => {
    const storeConsent = (record: ConsentRecord) => window.localStorage.setItem("mf_privacy_consent", JSON.stringify(record))
    afterEach(() => window.localStorage.clear())

    it("holds an event from a page that loaded with consent already given, and sends it once PostHog starts", async () => {
      storeConsent(granted)
      const client = await freshClient()
      const grant = client.applyConsent(granted)
      client.captureAnalytics("view_event_detail", { event_slug: "advent" })
      expect(sdk.fake.capture).not.toHaveBeenCalled()
      sdk.release()
      await grant
      expect(sdk.fake.capture).toHaveBeenCalledTimes(1)
      expect(sdk.fake.capture).toHaveBeenCalledWith("view_event_detail", { event_slug: "advent" })
    })

    it("drops an event held on a page the visitor has since left, so it never carries the next page's address", async () => {
      storeConsent(granted)
      const client = await freshClient()
      window.history.pushState({}, "", "/eventi/advent")
      const grant = client.applyConsent(granted)
      client.captureAnalytics("view_event_detail", { event_slug: "advent" })
      window.history.pushState({}, "", "/eventi/badnjak")
      client.captureAnalytics("view_event_detail", { event_slug: "badnjak" })
      sdk.release()
      await grant
      expect(sdk.fake.capture.mock.calls).toEqual([["view_event_detail", { event_slug: "badnjak" }]])
      window.history.pushState({}, "", "/")
    })

    it("keeps what it holds through the undecided reading a page makes while it hydrates", async () => {
      storeConsent(granted)
      const client = await freshClient()
      client.captureAnalytics("search_results", { result_count: 0 })
      await client.applyConsent(null)
      const grant = client.applyConsent(granted)
      sdk.release()
      await grant
      expect(sdk.fake.capture).toHaveBeenCalledWith("search_results", { result_count: 0 })
    })

    it("holds nothing for a visitor who has not said yes", async () => {
      const client = await freshClient()
      client.captureAnalytics("view_event_detail", { event_slug: "advent" })
      const grant = client.applyConsent(granted)
      sdk.release()
      await grant
      expect(sdk.fake.capture).not.toHaveBeenCalled()
    })

    it("drops what it held when the visitor withdraws before PostHog starts", async () => {
      storeConsent(granted)
      const client = await freshClient()
      const grant = client.applyConsent(granted)
      client.captureAnalytics("view_event_detail", { event_slug: "advent" })
      storeConsent(withdrawn)
      const withdraw = client.applyConsent(withdrawn)
      sdk.release()
      await Promise.all([grant, withdraw])
      await client.applyConsent(granted)
      expect(sdk.fake.capture).not.toHaveBeenCalled()
    })
  })
})
