// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ConsentBanner } from "@/components/privacy/consent-banner"
import { CONSENT_STORAGE_KEY, getConsent } from "@/lib/consent"

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }))

let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  localStorage.clear()
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); localStorage.clear() })
const render = async (replay = true) => { await act(async () => root.render(<ConsentBanner offersAnalytics offersReplay={replay} />)) }
const button = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === name)!

describe("compact consent banner (D-2)", () => {
  it("is a named dialog with one sentence and three choices, refuse and accept equally prominent", async () => {
    await render()
    const dialog = container.querySelector('[role="dialog"]')!
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)!.textContent).toBe("Kolačići i privatnost")
    expect(dialog.querySelectorAll("p")).toHaveLength(1)
    expect(dialog.textContent).toMatch(/analitiku i dijagnostiku \(i snimanje sesija\)/)
    expect([...dialog.querySelectorAll("button")].map((b) => b.textContent?.trim())).toEqual(["Postavke", "Odbij sve", "Prihvati sve"])
    expect(button("Odbij sve").className).toBe(button("Prihvati sve").className)
    expect(button("Postavke").className).toBe(button("Prihvati sve").className)
    expect(dialog.querySelector('a[href="/kolacici"]')).not.toBeNull()
    expect(dialog.querySelector('a[href="/pravila-privatnosti"]')).not.toBeNull()
    expect(dialog.querySelector('input[type="checkbox"]')).toBeNull()
  })
  it("names session recording only when it is offered", async () => {
    await render(false)
    expect(container.textContent).not.toMatch(/snimanje sesija/i)
  })
  it("opens the detailed choice with nothing optional preselected, and links the privacy page", async () => {
    await render()
    await act(async () => button("Postavke").click())
    const boxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    expect(boxes.map((b) => [b.checked, b.disabled])).toEqual([[true, true], [false, false], [false, true]])
    expect(container.querySelector('a[href="/pravila-privatnosti"]')).not.toBeNull()
    await act(async () => button("Spremi odabir").click())
    expect(getConsent()).toMatchObject({ analytics: false, replay: false })
  })
  it("stores a refusal and an acceptance, and stays until a button is pressed", async () => {
    await render()
    expect(localStorage.getItem(CONSENT_STORAGE_KEY)).toBeNull()
    await act(async () => button("Odbij sve").click())
    expect(getConsent()).toMatchObject({ analytics: false, replay: false })
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    localStorage.clear()
    await act(async () => root.unmount()); root = createRoot(container)
    await render()
    await act(async () => button("Prihvati sve").click())
    expect(getConsent()).toMatchObject({ analytics: true, replay: true })
  })
})
