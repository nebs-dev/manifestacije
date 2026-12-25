import { expect, it, vi } from "vitest"
import { completeEvent } from "./complete-event"

const api = vi.hoisted(() => vi.fn())
vi.mock("./api", () => ({ authedFetch: api }))

it("a dropped connection is reported like any other failure", async () => {
  api.mockRejectedValue(new TypeError("Failed to fetch"))
  expect(await completeEvent(7, { priceText: "5 €" })).toEqual({ ok: false, message: expect.stringContaining("Nema veze") })
})
