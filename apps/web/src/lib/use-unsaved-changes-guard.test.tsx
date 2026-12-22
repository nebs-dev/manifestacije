// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useDirtyTracker, useUnsavedChangesGuard } from "./use-unsaved-changes-guard"

const isGuardEntry = (state: unknown) => Boolean(state && typeof state === "object" && "__unsavedGuard" in state)
/** Resolves after the next popstate and every listener it ran. */
const nextPop = () => new Promise<void>((resolve) => window.addEventListener("popstate", () => setTimeout(resolve, 0), { once: true }))

let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  window.history.replaceState(null, "", "/previous")
  window.history.pushState(null, "", "/form")
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

function Probe({ dirty }: { dirty: boolean }) {
  useUnsavedChangesGuard(dirty)
  return <div><a href="/admin/events" id="inside">Događaji</a><a href="https://example.com/x" id="outside">Vani</a><a href="#section" id="hash">Sekcija</a></div>
}
const click = (id: string, init: MouseEventInit = {}) => {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init })
  act(() => { document.getElementById(id)!.dispatchEvent(event) })
  return event
}

describe("useUnsavedChangesGuard", () => {
  it("asks before following an in-app link and cancels the click when declined", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false)
    await act(async () => root.render(<Probe dirty />))
    expect(click("inside").defaultPrevented).toBe(true)
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("nespremljene izmjene"))
  })
  it("follows the link when the editor confirms, once the guard's history entry is gone", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true)
    await act(async () => root.render(<Probe dirty />))
    const followed = vi.fn((event: MouseEvent) => event.preventDefault())
    document.getElementById("inside")!.addEventListener("click", followed)
    const popped = nextPop()
    // The first click is held back while the guard's entry is removed...
    expect(click("inside").defaultPrevented).toBe(true)
    expect(followed).not.toHaveBeenCalled()
    await act(async () => { await popped })
    // ...then the link is followed for real, once, with no second prompt.
    expect(followed).toHaveBeenCalledTimes(1)
    expect(isGuardEntry(window.history.state)).toBe(false)
  })
  it("does nothing when the form is pristine", async () => {
    const confirm = vi.spyOn(window, "confirm")
    await act(async () => root.render(<Probe dirty={false} />))
    expect(click("inside").defaultPrevented).toBe(false)
    expect(confirm).not.toHaveBeenCalled()
    const unload = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(false)
  })
  it("leaves new-tab clicks, same-page anchors and other origins to the browser", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false)
    await act(async () => root.render(<Probe dirty />))
    expect(click("inside", { ctrlKey: true }).defaultPrevented).toBe(false)
    expect(click("hash").defaultPrevented).toBe(false)
    expect(click("outside").defaultPrevented).toBe(false)
    expect(confirm).not.toHaveBeenCalled()
  })
  it("asks the browser to confirm reload and close only while dirty", async () => {
    await act(async () => root.render(<Probe dirty />))
    const unload = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(true)
    await act(async () => root.render(<Probe dirty={false} />))
    const again = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(again)
    expect(again.defaultPrevented).toBe(false)
  })
})

describe("useUnsavedChangesGuard and browser Back/Forward", () => {
  let release: () => Promise<void>
  function Guarded({ dirty }: { dirty: boolean }) { release = useUnsavedChangesGuard(dirty).release; return null }

  it("adds one history entry for the form while it is dirty", async () => {
    const before = window.history.length
    await act(async () => root.render(<Guarded dirty />))
    expect(window.history.length).toBe(before + 1)
    expect(isGuardEntry(window.history.state)).toBe(true)
    expect(window.location.pathname).toBe("/form")
    await act(async () => root.render(<Guarded dirty />))
    expect(window.history.length).toBe(before + 1)
  })

  it("asks on Back; declining keeps the form and its guard", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false)
    await act(async () => root.render(<Guarded dirty />))
    await act(async () => { window.history.back(); await nextPop() })
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(window.location.pathname).toBe("/form")
    expect(isGuardEntry(window.history.state)).toBe(true)
  })

  it("asks on Back once; confirming goes to the previous page without a second prompt", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true)
    await act(async () => root.render(<Guarded dirty />))
    await act(async () => { window.history.back(); await nextPop(); await nextPop() })
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(window.location.pathname).toBe("/previous")
    const unload = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(false)
  })

  it("stays armed when Back is confirmed on a tab's first page, where there is nothing to go back to", async () => {
    // A form opened in a new tab (Ctrl-click, pasted URL) is the tab's first
    // entry: with the guard's entry above it, history.length is 2.
    Object.defineProperty(window.history, "length", { configurable: true, get: () => 2 })
    try {
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(true)
      await act(async () => root.render(<Guarded dirty />))
      await act(async () => { window.history.back(); await nextPop() })
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(window.location.pathname).toBe("/form")
      expect(isGuardEntry(window.history.state)).toBe(true)
      const unload = new Event("beforeunload", { cancelable: true })
      window.dispatchEvent(unload)
      expect(unload.defaultPrevented).toBe(true)
    } finally {
      delete (window.history as unknown as { length?: number }).length
    }
  })

  it("release() removes the entry, so a save that navigates leaves no dead Back step", async () => {
    const confirm = vi.spyOn(window, "confirm")
    await act(async () => root.render(<Guarded dirty />))
    await act(async () => { await release() })
    expect(isGuardEntry(window.history.state)).toBe(false)
    expect(window.location.pathname).toBe("/form")
    expect(confirm).not.toHaveBeenCalled()
  })

  it("stays armed after a jump between anchors of the same page", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false)
    await act(async () => root.render(<Guarded dirty />))
    const toAnchor = nextPop()
    window.location.hash = "#section"
    await act(async () => { await toAnchor })
    expect(confirm).not.toHaveBeenCalled()
    // Still guarded: reload and close still ask.
    const unload = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(true)
  })

  it.each([false, true])("removes the entry by itself when the form turns clean (release() also called: %s), stepping back once", async (alsoRelease) => {
    await act(async () => root.render(<Guarded dirty />))
    const length = window.history.length
    const popped = nextPop()
    await act(async () => { if (alsoRelease) void release(); root.render(<Guarded dirty={false} />) })
    await act(async () => { await popped })
    expect(isGuardEntry(window.history.state)).toBe(false)
    expect(window.location.pathname).toBe("/form")
    // One step back, not two: the page before the form is still behind it.
    expect(window.history.length).toBe(length)
    const next = nextPop()
    window.history.back()
    await act(async () => { await next })
    expect(window.location.pathname).toBe("/previous")
  })

  it("steps off a stale guard entry left by a reload", async () => {
    window.history.pushState({ __unsavedGuard: true }, "", "/form")
    const popped = nextPop()
    await act(async () => root.render(<Guarded dirty={false} />))
    await act(async () => { await popped })
    expect(isGuardEntry(window.history.state)).toBe(false)
    expect(window.location.pathname).toBe("/form")
  })
})

describe("useDirtyTracker", () => {
  let latest: ReturnType<typeof useDirtyTracker>
  function Tracked({ value }: { value: unknown }) { latest = useDirtyTracker(value); return null }
  it("is dirty only while the state differs from the baseline, ignoring row keys", async () => {
    await act(async () => root.render(<Tracked value={{ title: "a", rows: [{ key: "x1", date: "" }] }} />))
    expect(latest.dirty).toBe(false)
    await act(async () => root.render(<Tracked value={{ title: "a", rows: [{ key: "x2", date: "" }] }} />))
    expect(latest.dirty).toBe(false)
    await act(async () => root.render(<Tracked value={{ title: "ab", rows: [{ key: "x2", date: "" }] }} />))
    expect(latest.dirty).toBe(true)
    await act(async () => latest.markClean())
    expect(latest.dirty).toBe(false)
    await act(async () => root.render(<Tracked value={{ title: "a", rows: [{ key: "x2", date: "" }] }} />))
    expect(latest.dirty).toBe(true)
  })
})
