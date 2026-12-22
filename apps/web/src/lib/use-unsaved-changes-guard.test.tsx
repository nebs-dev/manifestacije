// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useDirtyTracker, useUnsavedChangesGuard } from "./use-unsaved-changes-guard"

let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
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
  it("lets the click through when the editor confirms", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true)
    await act(async () => root.render(<Probe dirty />))
    expect(click("inside").defaultPrevented).toBe(false)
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
