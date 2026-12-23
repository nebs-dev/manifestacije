// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }))
import { trackEvent } from "@/lib/analytics"
import { ShareButton } from "./share-button"

let container: HTMLDivElement, root: Root
const writeText = vi.fn(async (_text: string) => undefined)

async function clickShare() {
  await act(async () => { root.render(<ShareButton title="Advent" slug="advent-osijek" />) })
  await act(async () => { container.querySelector("button")!.click() })
}

describe("share button", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
    window.history.replaceState(null, "", "/eventi/advent-osijek?utm_source=facebook&utm_campaign=bozic&returnTo=%2Feventi")
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
  })
  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.mocked(trackEvent).mockReset()
    writeText.mockReset()
    Reflect.deleteProperty(navigator, "share")
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it("shares the event's canonical address, not the page's host, campaign or return path", async () => {
    vi.stubEnv("NEXT_PUBLIC_WEB_URL", "https://manifestacije.hr")
    const share = vi.fn(async (_data: ShareData) => undefined)
    Object.defineProperty(navigator, "share", { value: share, configurable: true })
    await clickShare()
    expect(share).toHaveBeenCalledWith(expect.objectContaining({ url: `https://manifestacije.hr/eventi/advent-osijek` }))
    expect(JSON.stringify(share.mock.calls)).not.toMatch(/utm_|returnTo/)
    expect(trackEvent).toHaveBeenCalledWith(expect.objectContaining({ name: "share_event", params: expect.objectContaining({ method: "native_share" }) }))
  })

  it("does nothing when the visitor closes the share sheet", async () => {
    const share = vi.fn(async (_data: ShareData) => { throw new DOMException("cancelled", "AbortError") })
    Object.defineProperty(navigator, "share", { value: share, configurable: true })
    await clickShare()
    expect(share).toHaveBeenCalled()
    expect(writeText).not.toHaveBeenCalled()
    expect(trackEvent).not.toHaveBeenCalled()
  })

  it("copies the clean address where the browser cannot share", async () => {
    vi.stubEnv("NEXT_PUBLIC_WEB_URL", "https://manifestacije.hr")
    await clickShare()
    expect(writeText).toHaveBeenCalledWith(`https://manifestacije.hr/eventi/advent-osijek`)
    expect(trackEvent).toHaveBeenCalledWith(expect.objectContaining({ name: "share_event", params: expect.objectContaining({ method: "copy_link" }) }))
  })
})
