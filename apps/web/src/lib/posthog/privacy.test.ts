import { describe, expect, it } from "vitest"
import type { CaptureResult } from "posthog-js"
import { beforeSend, isSensitivePath, maskReplayText, posthogConfig, sanitizeUrl } from "./privacy"

const event = (name: string, properties: Record<string, unknown>, extra: Partial<CaptureResult> = {}) =>
  ({ uuid: "u", event: name, properties, ...extra }) as CaptureResult

describe("PostHog privacy: URLs", () => {
  it("drops the query and the fragment, where reset and claim tokens travel", () => {
    expect(sanitizeUrl("https://manifestacije.hr/reset-password?token=abc123#x")).toBe("https://manifestacije.hr/reset-password")
    expect(sanitizeUrl("https://manifestacije.hr/eventi/jazz?utm_source=fb")).toBe("https://manifestacije.hr/eventi/jazz")
    expect(sanitizeUrl("/admin/events/12?search=Andrijana")).toBe("/admin/events/12")
    expect(sanitizeUrl("not a url ?q=1")).toBe("not a url ")
  })

  it("treats password and claim pages as sensitive, and the editors' tools as not", () => {
    for (const path of ["/reset-password", "/forgot-password", "/preuzmi-profil", "/organizatori/udruga-x/preuzmi"]) {
      expect({ path, sensitive: isSensitivePath(path) }).toEqual({ path, sensitive: true })
    }
    for (const path of ["/admin/events/12", "/organizer/events/new", "/eventi/jazz", "/"]) {
      expect({ path, sensitive: isSensitivePath(path) }).toEqual({ path, sensitive: false })
    }
  })
})

describe("PostHog privacy: what leaves the browser", () => {
  it("sends nothing from a password or claim page, replay included", () => {
    expect(beforeSend(event("$pageview", { $current_url: "https://manifestacije.hr/reset-password?token=abc", $pathname: "/reset-password" }))).toBeNull()
    expect(beforeSend(event("$snapshot", { $current_url: "https://manifestacije.hr/preuzmi-profil?token=abc" }))).toBeNull()
  })

  it("does not reveal a password or claim page through a later event's session, previous-page or first-seen properties", () => {
    const sent = beforeSend(event("$pageview", {
      $current_url: "https://manifestacije.hr/",
      $pathname: "/",
      $session_entry_url: "https://manifestacije.hr/reset-password?token=abc",
      $session_entry_pathname: "/reset-password",
      $prev_pageview_pathname: "/preuzmi-profil",
    }, { $set_once: { $initial_current_url: "https://manifestacije.hr/organizer/preuzmi/xyz", $initial_pathname: "/organizer/preuzmi/xyz" } }))
    expect(sent?.properties).toMatchObject({ $current_url: "https://manifestacije.hr/", $pathname: "/" })
    expect(sent?.properties.$session_entry_url).toBe("https://manifestacije.hr/[sensitive]")
    expect(sent?.properties.$session_entry_pathname).toBe("/[sensitive]")
    expect(JSON.stringify(sent)).not.toMatch(/reset-password|preuzmi|token|xyz/)
  })

  it("strips queries from every URL it carries, including the person's first-seen URL", () => {
    const sent = beforeSend(event("$pageview", {
      $current_url: "https://manifestacije.hr/kalendar?grad=osijek&email=ana@example.com",
      $referrer: "https://www.google.com/search?q=koncert+osijek",
      $initial_current_url: "https://manifestacije.hr/?fbclid=1",
      $pathname: "/kalendar",
    }, { $set_once: { $initial_current_url: "https://manifestacije.hr/?token=abc" } }))
    expect(sent?.properties).toMatchObject({
      $current_url: "https://manifestacije.hr/kalendar",
      $referrer: "https://www.google.com/search",
      $initial_current_url: "https://manifestacije.hr/",
      $pathname: "/kalendar",
    })
    expect(sent?.$set_once).toEqual({ $initial_current_url: "https://manifestacije.hr/" })
    expect(JSON.stringify(sent)).not.toMatch(/ana@example|token=|q=koncert/)
  })

  it("redacts e-mail addresses, phone numbers and tokens in a captured error", () => {
    const sent = beforeSend(event("$exception", {
      $current_url: "https://manifestacije.hr/admin/events/3",
      $exception_list: [{ type: "Error", value: "Spremanje nije uspjelo za ana@example.com, 091 234 5678, Bearer eyJhbGciOi.abcdefgh.ijklmnop" }],
    }))
    const text = JSON.stringify(sent)
    expect(text).toContain("Spremanje nije uspjelo")
    expect(text).not.toMatch(/ana@example\.com|091 234 5678|eyJhbGciOi/)
  })
})

describe("PostHog privacy: session replay text", () => {
  it("keeps wording that explains the screen, without contact details", () => {
    expect(maskReplayText("Spremi događaj", undefined, "/admin/events/3")).toBe("Spremi događaj")
    expect(maskReplayText("Kontakt: ana@example.com, 091 234 5678", undefined, "/admin/events/3")).not.toMatch(/ana@example|234 5678/)
  })

  it("masks all text on pages that list people, and inside anything marked sensitive", () => {
    expect(maskReplayText("Ana Anić", undefined, "/admin/users")).toBe("********")
    expect(maskReplayText("Ana Anić", undefined, "/admin/organizer-claims")).toBe("********")
    const marked = { closest: (selector: string) => (selector === "[data-ph-sensitive]" ? {} : null) } as unknown as HTMLElement
    expect(maskReplayText("Ana Anić", marked, "/admin/events/3")).toBe("********")
  })
})

describe("PostHog configuration", () => {
  const config = (replay: boolean) => posthogConfig({ apiUrl: "https://api.manifestacije.hr", replay })

  it("records a session only when replay was consented to, with every input masked and no network bodies or console", () => {
    expect(config(false).disable_session_recording).toBe(true)
    const withReplay = config(true)
    expect(withReplay.disable_session_recording).toBe(false)
    expect(withReplay.session_recording).toMatchObject({ maskAllInputs: true, maskTextSelector: "*", recordHeaders: false, recordBody: false })
    expect(withReplay.enable_recording_console_log).toBe(false)
    expect(withReplay.capture_performance).toBe(false)
  })

  it("goes through the site's own /ingest proxy, keeps no cookies, and creates people only on login", () => {
    const c = config(false)
    expect(c.api_host).toBe("/ingest")
    expect(c.ui_host).toBe("https://eu.posthog.com")
    expect(c.persistence).toBe("localStorage")
    expect(c.person_profiles).toBe("identified_only")
    expect(c.mask_all_text).toBe(true)
    expect(c.mask_all_element_attributes).toBe(true)
  })

  it("adds the session headers only to calls to this site's API", () => {
    expect(config(false).tracing_headers).toEqual(["api.manifestacije.hr"])
    expect(posthogConfig({ apiUrl: "not a url", replay: false }).tracing_headers).toEqual([])
  })
})
