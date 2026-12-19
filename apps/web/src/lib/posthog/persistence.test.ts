// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { posthogConfig } from "./privacy"

/**
 * Seam: the real posthog-js SDK in a browser-like page, configured as the
 * site configures it, with its network stubbed out. Withdrawing consent must
 * leave none of the SDK's own storage behind, however much the SDK does
 * afterwards: a debounced save, a changed setting, a late capture, a reload.
 */

/** What the site's own withdrawal deletes, once (clearPosthogStorage). */
const deletePhKeys = () => {
  for (const store of [window.localStorage, window.sessionStorage]) for (const key of Object.keys(store)) if (key.startsWith("ph_")) store.removeItem(key)
}

const phKeys = () => [window.localStorage, window.sessionStorage].flatMap((store) => Object.keys(store).filter((key) => key.startsWith("ph_")))

/** A page load: a new SDK instance over whatever storage is left. */
async function start(replay = false) {
  vi.resetModules()
  delete (window as unknown as { __PosthogExtensions__?: unknown }).__PosthogExtensions__
  const { default: sdk } = await import("posthog-js")
  sdk.init("phc_persistence_test", {
    ...posthogConfig({ apiUrl: "https://api.manifestacije.hr", replay }),
    api_host: "http://127.0.0.1:9",
    advanced_disable_flags: true,
    disable_session_recording: true,
    capture_pageview: false,
    capture_pageleave: false,
    autocapture: false,
    capture_exceptions: false,
  })
  return sdk
}

describe("PostHog storage after consent is withdrawn (real SDK)", () => {
  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("keeps nothing in storage when the SDK works after the withdrawal", async () => {
    const posthog = await start()
    posthog.register({ role: "ADMIN" })
    expect(phKeys().length).toBeGreaterThan(0)

    posthog.reset()
    posthog.opt_out_capturing()
    // What a withdrawal also does: delete what is there. It must stay deleted.
    deletePhKeys()

    // Work the SDK still does: saves, a late capture, a changed setting.
    posthog.register({ late: "value" })
    posthog.capture("late_event")
    posthog.set_config({ autocapture: true })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(phKeys()).toEqual([])
  })

  it("stores again, with a new identity, when consent is given again on the same page", async () => {
    const posthog = await start()
    posthog.register({ role: "ADMIN" })
    const before = posthog.get_distinct_id()
    posthog.reset()
    posthog.opt_out_capturing()
    deletePhKeys()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(phKeys()).toEqual([])

    posthog.reset()
    posthog.opt_in_capturing({ captureEventName: false })
    posthog.register({ role: "ADMIN" })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(posthog.has_opted_out_capturing()).toBe(false)
    expect(phKeys().length).toBeGreaterThan(0)
    expect(posthog.get_distinct_id()).not.toBe(before)
  })

  it("starts clean after a reload, and gives consent again with a new identity", async () => {
    const posthog = await start()
    posthog.register({ role: "ADMIN" })
    const before = posthog.get_distinct_id()
    posthog.reset()
    posthog.opt_out_capturing()
    deletePhKeys()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(phKeys()).toEqual([])

    // A reload: a new SDK instance over the same storage, started the way the
    // site starts it for a visitor who consents again (it clears the opt-out).
    const reloaded = await start()
    // Initialised while opted out, the SDK has stored nothing yet.
    expect(reloaded.has_opted_out_capturing()).toBe(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(phKeys()).toEqual([])

    reloaded.opt_in_capturing({ captureEventName: false })
    reloaded.register({ role: "ADMIN" })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(phKeys().length).toBeGreaterThan(0)
    expect(reloaded.get_distinct_id()).not.toBe(before)
  })

  it("ends in the state of the last of many quick changes", async () => {
    const posthog = await start()
    for (let i = 0; i < 25; i += 1) {
      posthog.opt_in_capturing({ captureEventName: false })
      posthog.register({ round: i })
      posthog.opt_out_capturing()
    }
    await vi.advanceTimersByTimeAsync(60_000)
    expect(phKeys()).toEqual([])

    posthog.opt_in_capturing({ captureEventName: false })
    posthog.register({ round: "last" })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(phKeys().length).toBeGreaterThan(0)
    posthog.opt_out_capturing()
    posthog.register({ late: true })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(phKeys()).toEqual([])
  })
})
