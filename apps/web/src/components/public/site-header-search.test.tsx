// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SiteHeader } from "@/components/public/site-header"

// D-10: on /eventi the sidebar search is the page's search; the header's
// desktop search box is a second, competing field and is left out there.
const nav = vi.hoisted(() => ({ pathname: "/" }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => nav.pathname }))
vi.mock("next/image", () => ({ default: (props: { alt: string }) => <span role="img" aria-label={props.alt} /> }))
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }))

let container: HTMLDivElement, root: Root
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); container = document.createElement("div"); document.body.append(container); root = createRoot(container) })
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })
const render = async (pathname: string) => { nav.pathname = pathname; await act(async () => root.render(<SiteHeader />)) }
const desktopSearch = () => document.getElementById("site-header-search-form-desktop")
const openMenu = async () => { await act(async () => (container.querySelector('button[aria-label="Izbornik"]') as HTMLButtonElement).click()) }

describe("header search on the events list (D-10)", () => {
  it("leaves the desktop header search out on /eventi", async () => {
    await render("/eventi")
    expect(desktopSearch()).toBeNull()
  })
  it("keeps the desktop header search on every other page", async () => {
    for (const path of ["/", "/kalendar", "/mapa", "/eventi/koncert"]) {
      await render(path)
      expect(desktopSearch(), path).not.toBeNull()
    }
  })
  it("keeps search in the mobile menu on /eventi", async () => {
    await render("/eventi")
    await openMenu()
    expect(container.querySelectorAll('input[aria-label="Pretraži događaje"]')).toHaveLength(1)
  })
})
