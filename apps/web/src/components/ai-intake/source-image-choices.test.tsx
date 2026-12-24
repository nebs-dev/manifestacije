// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SourceImageChoices } from "./source-image-choices"
import { fallbackData } from "./intake-review"
import type { IntakeView } from "@/lib/ai-intake/model"

const orgFetch = vi.hoisted(() => vi.fn())
const authedFetch = vi.hoisted(() => vi.fn())
const toastError = vi.hoisted(() => vi.fn())
vi.mock("@/lib/organizer/api", () => ({ orgFetch }))
vi.mock("@/lib/admin/api", () => ({ authedFetch }))
vi.mock("sonner", () => ({ toast: { error: toastError, success: vi.fn() } }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }))

function view(over: Partial<IntakeView> = {}): IntakeView {
  return {
    id: 41, state: "failed", channel: "organizer", inputs: { images: 3, pdf: false, url: true, text: true }, sourceUrl: "https://example.hr/program",
    text: "Koncert u subotu", images: ["https://res.cloudinary.com/x/hosted.jpg"], inlineImages: 2, document: null, createdAt: "", candidates: [],
    duplicateChecksSkipped: 0, quota: null, ...over,
  }
}

let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL() { return "blob:inline" }
    static revokeObjectURL() {}
  })
  orgFetch.mockReset()
  authedFetch.mockReset()
  toastError.mockReset()
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals()
})

const imageResponse = { ok: true, blob: async () => new Blob(["x"]) }
const tiles = () => [...container.querySelectorAll('[data-testid="source-image-choices"] button')] as HTMLButtonElement[]

describe("every image the person sent is offered in the manual form", () => {
  it("offers hosted and inline images; an inline one becomes hosted once, on the server, and is reused", async () => {
    orgFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") return { ok: true, json: async () => ({ imageUrl: "https://res.cloudinary.com/x/kept-1.jpg" }) }
      return imageResponse
    })
    const onChoose = vi.fn()
    await act(async () => root.render(<SourceImageChoices source={{ view: view(), channel: "organizer" }} current="" onChoose={onChoose} />))
    expect(tiles()).toHaveLength(3)
    expect(orgFetch).toHaveBeenCalledWith("/api/organizer/ai-intake/41/images/0")
    expect(orgFetch).toHaveBeenCalledWith("/api/organizer/ai-intake/41/images/1")

    await act(async () => tiles()[0].click())
    expect(onChoose).toHaveBeenLastCalledWith("https://res.cloudinary.com/x/hosted.jpg")

    await act(async () => tiles()[2].click())
    expect(orgFetch).toHaveBeenCalledWith("/api/organizer/ai-intake/41/images/1/keep", { method: "POST" })
    expect(onChoose).toHaveBeenLastCalledWith("https://res.cloudinary.com/x/kept-1.jpg")

    await act(async () => tiles()[2].click())
    expect(orgFetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1)
  })

  it("uses a copy kept earlier without asking the server again, and goes through the admin session for an admin", async () => {
    authedFetch.mockResolvedValue(imageResponse)
    const onChoose = vi.fn()
    await act(async () => root.render(<SourceImageChoices source={{ view: view({ images: [], inlineImages: 1, keptImages: ["https://res.cloudinary.com/x/earlier.jpg"] }), channel: "admin" }} current="" onChoose={onChoose} />))
    await act(async () => tiles()[0].click())
    expect(onChoose).toHaveBeenCalledWith("https://res.cloudinary.com/x/earlier.jpg")
    expect(authedFetch).toHaveBeenCalledWith("/api/admin/ai-intake/41/images/0")
    expect(authedFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false)
    expect(orgFetch).not.toHaveBeenCalled()
  })

  it("says so when the copy cannot be made, and keeps the current image", async () => {
    orgFetch.mockImplementation(async (_path: string, init?: RequestInit) => init?.method === "POST"
      ? { ok: false, json: async () => ({ message: "Pohrana slika trenutačno nije dostupna." }) }
      : imageResponse)
    const onChoose = vi.fn()
    await act(async () => root.render(<SourceImageChoices source={{ view: view({ images: [], inlineImages: 1 }), channel: "organizer" }} current="" onChoose={onChoose} />))
    await act(async () => tiles()[0].click())
    expect(onChoose).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledWith("Slika nije spremljena", { description: "Pohrana slika trenutačno nije dostupna." })
  })
})

describe("the manual form after AI-first creation", () => {
  it("starts from what was sent: text, link and the first image, hosted or kept", () => {
    expect(fallbackData(view())).toEqual({ description: "Koncert u subotu", sourceUrl: "https://example.hr/program", imageUrl: "https://res.cloudinary.com/x/hosted.jpg" })
    expect(fallbackData(view({ images: [], keptImages: [null, "https://res.cloudinary.com/x/kept.jpg"] })).imageUrl).toBe("https://res.cloudinary.com/x/kept.jpg")
    expect(fallbackData(view({ images: [], keptImages: undefined })).imageUrl).toBeNull()
  })
})
