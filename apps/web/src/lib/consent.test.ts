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

/**
 * A choice that cannot be written must still hold: a full or blocked storage
 * leaves the old record in place (or none), and reading that back would undo
 * a withdrawal on this page and bring it back on the next.
 */
describe("privacy consent when storage cannot be written", () => {
  const record = (analytics: boolean, decidedAt: string) => JSON.stringify({ analytics, replay: analytics, decidedAt, version: 1 })
  /** A storage whose writes fail as a full one's do: the old value stays. */
  function fullStorage(initial: string | null) {
    const items = new Map<string, string>(initial ? [[CONSENT_STORAGE_KEY, initial]] : [])
    return {
      items,
      getItem: (key: string) => items.get(key) ?? null,
      setItem: () => { throw new DOMException("quota", "QuotaExceededError") },
      removeItem: (key: string) => { items.delete(key) },
    } as unknown as Storage & { items: Map<string, string> }
  }
  async function freshConsent(storage: Storage | (() => never)) {
    vi.spyOn(window, "localStorage", "get").mockImplementation(typeof storage === "function" ? storage : () => storage)
    vi.resetModules()
    return import("./consent")
  }
  afterEach(() => vi.restoreAllMocks())

  it("applies a withdrawal on this page, and leaves no stored consent behind, when storage is full", async () => {
    const storage = fullStorage(record(true, "2026-12-18T10:00:00.000Z"))
    const consent = await freshConsent(storage)
    expect(consent.getConsent()).toMatchObject({ analytics: true })
    const listener = vi.fn()
    consent.subscribeConsent(listener)

    consent.saveConsent({ analytics: false, replay: false })

    expect(listener).toHaveBeenCalled()
    expect(consent.getConsent()).toMatchObject({ analytics: false, replay: false })
    // The next page asks again rather than reading the old "yes".
    expect(storage.items.has(CONSENT_STORAGE_KEY)).toBe(false)
  })

  it("lets a visitor decide when storage is blocked altogether, for this page", async () => {
    const consent = await freshConsent(() => { throw new DOMException("blocked", "SecurityError") })
    expect(consent.getConsent()).toBeNull()
    consent.saveConsent({ analytics: false, replay: false })
    expect(consent.getConsent()).toMatchObject({ analytics: false })
  })

  // "Nothing non-essential loads until a choice is stored": a yes that cannot
  // be stored closes the banner but starts nothing.
  it("treats a yes that cannot be stored as a no, so nothing loads on its strength", async () => {
    const consent = await freshConsent(fullStorage(null))
    const saved = consent.saveConsent({ analytics: true, replay: true })
    expect(saved).toMatchObject({ analytics: false, replay: false })
    expect(consent.getConsent()).toMatchObject({ analytics: false, replay: false })
  })

  it("does not throw when reading storage throws, and asks for a decision", async () => {
    const consent = await freshConsent({ getItem: () => { throw new DOMException("blocked", "SecurityError") } } as unknown as Storage)
    expect(consent.getConsent()).toBeNull()
  })

  it("lets a newer decision from another tab replace the one this page could not store", async () => {
    const storage = fullStorage(null)
    const consent = await freshConsent(storage)
    consent.saveConsent({ analytics: false, replay: false }, new Date("2026-12-18T10:00:00Z"))
    expect(consent.getConsent()).toMatchObject({ analytics: false })
    storage.items.set(CONSENT_STORAGE_KEY, record(true, "2026-12-18T11:00:00.000Z"))
    expect(consent.getConsent()).toMatchObject({ analytics: true })
    // An older stored decision does not override the newer unstored one.
    storage.items.set(CONSENT_STORAGE_KEY, record(true, "2026-12-18T09:00:00.000Z"))
    consent.saveConsent({ analytics: false, replay: false }, new Date("2026-12-18T12:00:00Z"))
    expect(consent.getConsent()).toMatchObject({ analytics: false })
  })
})
