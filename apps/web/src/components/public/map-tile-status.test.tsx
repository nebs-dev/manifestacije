// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { MapTileNotice } from "./map-tile-status"

let container: HTMLDivElement, root: Root
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); container = document.createElement("div"); document.body.append(container); root = createRoot(container) })
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })
const render = async (phase: "loading" | "ready" | "failed" | "unavailable") => { await act(async () => root.render(<MapTileNotice phase={phase} />)) }

it("says the map is loading, politely, without blocking the markers", async () => {
  await render("loading")
  const status = container.querySelector('[role="status"]')!
  expect(status.textContent).toBe("Učitavanje karte…")
  expect(status.parentElement!.className).toContain("pointer-events-none")
})
it("says plainly when the background map cannot be shown, and that the events still are", async () => {
  for (const phase of ["failed", "unavailable"] as const) {
    await render(phase)
    expect(container.querySelector('[role="status"]')!.textContent).toBe("Podloga karte trenutno nije dostupna. Događaji su i dalje prikazani.")
  }
})
it("shows nothing once the tiles are in", async () => {
  await render("ready")
  expect(container.querySelector('[role="status"]')).toBeNull()
})
