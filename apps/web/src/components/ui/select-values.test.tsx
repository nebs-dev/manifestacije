// @vitest-environment jsdom
import React, { act } from "react"
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { createRoot, type Root } from "react-dom/client"
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest"
import { EventCreateForm } from "@/components/admin/event-create-form"
import { AddMonitoredSourceForm } from "@/components/admin/monitored-source-forms"

const api = vi.hoisted(() => vi.fn())
vi.mock("@/lib/admin/api", () => ({ authedFetch: api }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }))
vi.mock("@/components/ui/location-autocomplete", () => ({ LocationAutocomplete: () => null }))
vi.mock("@/components/admin/event-image-picker", () => ({ EventImagePicker: () => null }))

let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  api.mockReset().mockResolvedValue({ ok: true, json: async () => [], text: async () => "" })
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

const triggers = () => [...container.querySelectorAll<HTMLElement>('[data-slot="select-value"]')]

describe("select triggers show labels, never raw values (BUG-2)", () => {
  it("admin create form shows Croatian labels for city, organizer and status", async () => {
    await act(async () => root.render(<EventCreateForm />))
    const texts = triggers().map((t) => t.textContent)
    expect(texts).toContain("Odaberi grad")
    expect(texts).toContain("Bez organizatora")
    expect(texts).toContain("Skica")
    for (const raw of ["none", "draft"]) expect(texts.join("|")).not.toContain(raw)
  })

  it("monitored source form shows the source type label, not LISTING_PAGE", async () => {
    await act(async () => root.render(<AddMonitoredSourceForm onCreated={vi.fn()} />))
    const text = triggers().map((t) => t.textContent).join("|")
    expect(text).not.toMatch(/LISTING_PAGE|EVENT_PAGE/)
    expect(text).toMatch(/Listing stranica|Stranica/)
  })
})

describe("every <Select> maps values to labels", () => {
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    if (name === "node_modules" || name === ".next") return []
    return statSync(full).isDirectory() ? walk(full) : /\.tsx$/.test(name) && !/\.test\./.test(name) && !full.endsWith("ui/select.tsx") ? [full] : []
  })
  it("passes an items map to each Select root or renders SelectValue children", () => {
    const root = path.resolve(__dirname, "../../..")
    const offenders: string[] = []
    for (const file of [...walk(path.join(root, "src")), ...walk(path.join(root, "app"))]) {
      const src = readFileSync(file, "utf8")
      for (const m of src.matchAll(/<Select\b(?![A-Za-z])([\s\S]*?)<SelectValue([^>]*?)(\/>|>([\s\S]*?)<\/SelectValue>)/g)) {
        const hasItems = /\bitems=/.test(m[1])
        const hasChild = m[3] !== "/>" && !!m[4]?.trim()
        if (!hasItems && !hasChild) offenders.push(`${path.relative(root, file)}: ${m[1].slice(0, 70).replace(/\s+/g, " ")}`)
      }
    }
    expect(offenders).toEqual([])
  })
})
