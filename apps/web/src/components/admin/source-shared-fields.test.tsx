// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { sharedBody, SourceSharedFields } from "./source-shared-fields"

const authedFetch = vi.hoisted(() => vi.fn())
vi.mock("@/lib/admin/api", () => ({ authedFetch }))
vi.mock("@/lib/organizer/api", () => ({ orgFetch: vi.fn() }))
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

const categories = [{ id: 3, name: "Glazba", slug: "glazba" }]
let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ json: async () => categories }))
  authedFetch.mockReset()
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals()
})

function type(id: string, value: string) {
  const input = container.querySelector(`#${id}`) as HTMLInputElement
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event("input", { bubbles: true }))
}
const button = (text: RegExp) => [...container.querySelectorAll("button")].find((b) => text.test(b.textContent ?? ""))!

describe("admin shared values", () => {
  it("sends only filled fields, in the stored candidate's names", () => {
    expect(sharedBody({ cityName: "Vukovar", venueName: "", categoryId: 3, isFree: null, priceText: "5 €" }, categories)).toEqual({ city: "Vukovar", category: "glazba", priceText: "5 €" })
  })

  it("applies to the selected candidates, lists the ones that kept their own value, and replaces those only on a second action", async () => {
    const onApplied = vi.fn()
    authedFetch
      .mockResolvedValueOnce({ ok: true, json: async () => ({ updated: [{ candidateIndex: 1, fields: ["venueName"] }], conflicts: [{ candidateIndex: 0, fields: ["venueName"], title: "Koncert" }], skipped: [] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ updated: [{ candidateIndex: 0, fields: ["venueName"] }], conflicts: [], skipped: [] }) })
    await act(async () => root.render(<SourceSharedFields sourceId="7" selected={[0, 1]} beforeApply={() => true} onApplied={onApplied} />))
    await act(async () => type("source-shared-7-venue", "Hrvatski dom"))
    await act(async () => button(/Primijeni na odabrane \(2\)/).click())
    expect(authedFetch).toHaveBeenNthCalledWith(1, "/api/admin/event-sources/7/shared-fields", expect.objectContaining({ method: "POST" }))
    expect(JSON.parse(authedFetch.mock.calls[0][1].body)).toEqual({ venueName: "Hrvatski dom", candidateIndexes: [0, 1], overwrite: false })
    expect(container.textContent).toContain("Koncert: mjesto")
    await act(async () => button(/Zamijeni i kod njih \(1\)/).click())
    expect(JSON.parse(authedFetch.mock.calls[1][1].body)).toEqual({ venueName: "Hrvatski dom", candidateIndexes: [0], overwrite: true })
    expect(onApplied).toHaveBeenCalledTimes(2)
  })

  it("does nothing when the editor keeps unsaved edits on the open candidate", async () => {
    await act(async () => root.render(<SourceSharedFields sourceId="7" selected={[0]} beforeApply={() => false} onApplied={vi.fn()} />))
    await act(async () => type("source-shared-7-city", "Osijek"))
    await act(async () => button(/Primijeni na odabrane/).click())
    expect(authedFetch).not.toHaveBeenCalled()
  })
})
