// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { CONSENT_STORAGE_KEY, getConsent, saveConsent, subscribeConsent } from "./consent"

describe("privacy consent", () => {
  afterEach(() => localStorage.clear())

  it("has no decision, and stores nothing, until the visitor chooses", () => {
    expect(getConsent()).toBeNull()
    expect(localStorage.getItem(CONSENT_STORAGE_KEY)).toBeNull()
  })

  it("remembers each choice with when it was made", () => {
    saveConsent({ analytics: true, replay: false }, new Date("2026-12-18T10:00:00Z"))
    expect(getConsent()).toEqual({ analytics: true, replay: false, decidedAt: "2026-12-18T10:00:00.000Z", version: 1 })
  })

  it("never records session replay without analytics, which replay depends on", () => {
    expect(saveConsent({ analytics: false, replay: true })).toMatchObject({ analytics: false, replay: false })
  })

  it("asks again when the stored decision is unreadable or from an older notice", () => {
    localStorage.setItem(CONSENT_STORAGE_KEY, "{not json")
    expect(getConsent()).toBeNull()
    localStorage.setItem(CONSENT_STORAGE_KEY, JSON.stringify({ analytics: true, replay: true, decidedAt: "2026-01-01T00:00:00Z", version: 0 }))
    expect(getConsent()).toBeNull()
    localStorage.setItem(CONSENT_STORAGE_KEY, JSON.stringify({ analytics: "yes", replay: true, decidedAt: "2026-01-01T00:00:00Z", version: 1 }))
    expect(getConsent()).toBeNull()
  })

  it("returns the same object until the decision changes, as React's store contract requires", () => {
    saveConsent({ analytics: true, replay: true })
    expect(getConsent()).toBe(getConsent())
  })

  it("tells this tab and other tabs when the decision changes, including a withdrawal", () => {
    const listener = vi.fn()
    const unsubscribe = subscribeConsent(listener)
    saveConsent({ analytics: true, replay: true })
    saveConsent({ analytics: false, replay: false })
    expect(listener).toHaveBeenCalledTimes(2)
    expect(getConsent()).toMatchObject({ analytics: false, replay: false })

    localStorage.setItem(CONSENT_STORAGE_KEY, JSON.stringify({ analytics: true, replay: false, decidedAt: "2026-12-18T10:00:00Z", version: 1 }))
    window.dispatchEvent(new StorageEvent("storage", { key: CONSENT_STORAGE_KEY, storageArea: localStorage }))
    expect(listener).toHaveBeenCalledTimes(3)
    unsubscribe()
    saveConsent({ analytics: true, replay: true })
    expect(listener).toHaveBeenCalledTimes(3)
  })
})
