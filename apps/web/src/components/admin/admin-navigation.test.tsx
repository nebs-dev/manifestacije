// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AdminSidebar } from "./admin-sidebar"
import { navItems, navSections } from "./nav"
import DashboardPage from "../../../app/admin/page"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { ButtonLink } from "@/components/ui/button"

const pathname = vi.hoisted(() => ({ value: "/admin/events/pending" }))
const api = vi.hoisted(() => vi.fn())
vi.mock("next/navigation", () => ({ usePathname: () => pathname.value, useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }))
vi.mock("@/lib/admin/api", () => ({ authedFetch: api }))

const ok = (value: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => value, text: async () => "" })
let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })
const render = async (node: React.ReactNode) => { await act(async () => root.render(node)) }

describe("admin navigation (D-7)", () => {
  it("keeps every destination and lists each exactly once", () => {
    const hrefs = navItems.map((item) => item.href)
    expect(new Set(hrefs).size).toBe(hrefs.length)
    expect(hrefs).toHaveLength(19)
  })

  it("renders the destinations under the three section headings, in order", async () => {
    await render(<AdminSidebar />)
    const headings = [...container.querySelectorAll("nav h2")].map((h) => h.textContent)
    expect(headings).toEqual(["Svakodnevni rad", "Sadržaj", "Sustav"])
    for (const section of navSections.filter((s) => s.heading)) {
      const group = [...container.querySelectorAll('[role="group"]')].find((g) => g.querySelector("h2")?.textContent === section.heading)!
      expect(group.getAttribute("aria-labelledby")).toBe(group.querySelector("h2")!.id)
      expect([...group.querySelectorAll("a")].map((a) => a.textContent)).toEqual(section.items.map((i) => i.label))
    }
    expect(container.querySelectorAll("nav a")).toHaveLength(19)
  })

  it("marks only the active destination with aria-current=page", async () => {
    await render(<AdminSidebar />)
    const current = [...container.querySelectorAll('a[aria-current="page"]')]
    expect(current.map((a) => a.getAttribute("href"))).toEqual(["/admin/events/pending"])
  })

  it("highlights the dashboard only on its exact route", async () => {
    pathname.value = "/admin"
    await render(<AdminSidebar />)
    expect([...container.querySelectorAll('a[aria-current="page"]')].map((a) => a.getAttribute("href"))).toEqual(["/admin"])
    pathname.value = "/admin/events/pending"
  })
})

describe("admin dashboard KPI cards (D-7)", () => {
  it("links each card to its work list and shows pending work from the bell endpoint", async () => {
    api.mockReset().mockImplementation(async (path: string) => {
      if (path.includes("pending-counts")) return ok({ revisions: 3, pending: 5, unread: 7 })
      if (path.includes("events/pending")) return ok({ items: [], total: 4 })
      if (path.includes("event-sources")) return ok({ items: [] })
      if (path.includes("duplicates")) return ok([{ status: "OPEN" }, { status: "OPEN" }])
      return ok({ items: [], total: 12 })
    })
    await render(<DashboardPage />)
    await act(async () => { await Promise.resolve() })
    const hrefOf = (name: string) => [...container.querySelectorAll("a")].find((a) => a.textContent?.startsWith(name))?.getAttribute("href")
    expect(hrefOf("Izvori za pregled")).toBe("/admin/sources")
    expect(hrefOf("Događaji na čekanju")).toBe("/admin/events/pending")
    expect(hrefOf("Otvoreni duplikati")).toBe("/admin/duplicates")
    expect(hrefOf("Objavljeni događaji")).toBe("/admin/events?status=PUBLISHED")
    expect(container.textContent).toContain("Izmjene događaja: 3")
    expect(hrefOf("Izmjene događaja")).toBe("/admin/event-revisions")
    expect(hrefOf("Događaji na čekanju")).toBeTruthy()
    // The accessible name of a card link carries its number.
    expect([...container.querySelectorAll("a")].find((a) => a.textContent?.startsWith("Otvoreni duplikati"))!.textContent).toContain("2")
  })

  it("still renders the queues when the pending-counts endpoint fails", async () => {
    api.mockReset().mockImplementation(async (path: string) => {
      if (path.includes("pending-counts")) throw new Error("down")
      return ok(path.includes("duplicates") ? [] : { items: [], total: 0 })
    })
    await render(<DashboardPage />)
    await act(async () => { await Promise.resolve() })
    expect(container.textContent).not.toContain("Čeka vašu odluku")
    expect(container.querySelectorAll("a[href='/admin/sources']").length).toBeGreaterThan(0)
  })
})

describe("ButtonLink", () => {
  it.each([["/admin/events/new"], ["https://example.com/x"]])("is a link, not a button, for %s", async (href) => {
    await render(<ButtonLink href={href} variant="outline">Novi događaj</ButtonLink>)
    const a = container.querySelector("a")!
    expect(a.getAttribute("href")).toBe(href)
    expect(a.getAttribute("role")).toBeNull()
    expect(container.querySelector("button, [role=button]")).toBeNull()
  })
})

describe("navigation controls are never buttons", () => {
  // Base UI adds role="button" to anything rendered through `render` with
  // nativeButton={false}; for an <a> that announces a button for a link.
  it("no source file styles an anchor through Button's render prop", () => {
    const offenders: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) { if (name !== "node_modules" && name !== ".next") walk(path); continue }
        if (!/\.tsx$/.test(name) || /\.test\.tsx$/.test(name)) continue
        if (/nativeButton=\{false\}\s*render=\{<(?:Link|a)\b/.test(readFileSync(path, "utf8"))) offenders.push(path)
      }
    }
    walk(join(process.cwd(), "src")); walk(join(process.cwd(), "app"))
    expect(offenders).toEqual([])
  })
})
