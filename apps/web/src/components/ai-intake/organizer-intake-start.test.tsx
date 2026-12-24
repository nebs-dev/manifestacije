// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const { toast, orgFetch, upload } = vi.hoisted(() => ({
  toast: { warning: vi.fn(), error: vi.fn(), success: vi.fn() },
  orgFetch: vi.fn(),
  upload: { current: undefined as ((file: File) => Promise<string | undefined>) | undefined },
}))
vi.mock("sonner", () => ({ toast }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock("@/lib/organizer/api", () => ({ orgFetch }))
vi.mock("./intake-entry", () => ({
  IntakeEntry: ({ uploadImage }: { uploadImage: (file: File) => Promise<string | undefined> }) => { upload.current = uploadImage; return null },
}))

import { OrganizerIntakeStart } from "./organizer-intake-start"

let container: HTMLDivElement, root: Root
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  orgFetch.mockReset(); toast.warning.mockReset(); toast.error.mockReset()
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(<OrganizerIntakeStart />))
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

const poster = new File(["x"], "plakat.jpg", { type: "image/jpeg" })

it("uses the hosted copy when the upload succeeds", async () => {
  orgFetch.mockResolvedValue({ ok: true, json: async () => ({ imageUrl: "https://img.test/a.jpg" }) })
  await expect(upload.current!(poster)).resolves.toBe("https://img.test/a.jpg")
})

// The photo is kept with the submission, so "nije spremljena" was untrue, and
// on a phone the toasts covered "Ispuni ručno" on the next screen.
it.each([
  ["is refused", () => orgFetch.mockResolvedValue({ ok: false, status: 503 })],
  ["never gets through", () => orgFetch.mockRejectedValue(new TypeError("network"))],
])("says nothing when the upload %s", async (_name, arrange) => {
  arrange()
  await expect(upload.current!(poster)).resolves.toBeUndefined()
  expect(toast.warning).not.toHaveBeenCalled()
  expect(toast.error).not.toHaveBeenCalled()
})
