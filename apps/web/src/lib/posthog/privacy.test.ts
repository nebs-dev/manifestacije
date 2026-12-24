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

  // The SDK reads a search engine's `q` out of the referrer into its own
  // keyword properties: search text that never passes through a URL key.
  it("drops the search keyword the SDK reads out of a referrer", () => {
    const sent = beforeSend(event("$pageview", {
      $current_url: "https://manifestacije.hr/eventi",
      ph_keyword: "koncert osijek ana",
      $session_entry_ph_keyword: "koncert osijek ana",
      utm_source: "newsletter",
    }, { $set: { ph_keyword: "koncert osijek ana" }, $set_once: { $initial_ph_keyword: "koncert osijek ana", $initial_utm_source: "newsletter" } }))
    expect(JSON.stringify(sent)).not.toMatch(/koncert/)
    expect(sent?.properties.utm_source).toBe("newsletter")
    expect(sent?.$set_once).toEqual({ $initial_utm_source: "newsletter" })
  })

  // A message can quote whatever the code was handed — a title being saved,
  // a value typed into a form — and no pattern tells a title from other text.
  // The type and the frames say where it broke; the message is withheld.
  it("sends a captured error's type and frames, never its message", () => {
    const frame = { filename: "https://manifestacije.hr/_next/static/chunks/app.js", function: "save", lineno: 3, colno: 9 }
    const sent = beforeSend(event("$exception", {
      $current_url: "https://manifestacije.hr/admin/events/3",
      $exception_message: "Spremanje nije uspjelo za Koncert kod Andrijane",
      $exception_list: [{ type: "TypeError", value: "Cannot create property 'x' on string 'Koncert kod Andrijane, ana@example.com, Bearer eyJhbGciOi.abcdefgh.ijklmnop'", stacktrace: { type: "raw", frames: [frame] } }],
    }))
    const [exception] = sent?.properties.$exception_list as { type: string; value: string; stacktrace: { frames: unknown[] } }[]
    expect(exception.type).toBe("TypeError")
    expect(exception.value).toMatch(/message withheld/)
    expect(exception.stacktrace.frames).toEqual([frame])
    expect(JSON.stringify(sent)).not.toMatch(/Andrijan|Spremanje|ana@example\.com|eyJhbGciOi/)
  })

  // An error's name is set by whoever made it, and its type is sent as it is
  // unless replaced: it must pass the same check as the name in the value.
  it("sends a captured error's type only when it reads as a class name", () => {
    const sent = beforeSend(event("$exception", {
      $current_url: "https://manifestacije.hr/admin/events/3",
      $exception_list: [
        { type: "Koncert kod Andrijane, 091 234 5678", value: "x", stacktrace: { type: "raw", frames: [] } },
        { type: "DOMException", value: "y" },
      ],
    }))
    const list = sent?.properties.$exception_list as { type: string; value: string }[]
    expect(list.map((e) => e.type)).toEqual(["Error", "DOMException"])
    expect(JSON.stringify(sent)).not.toMatch(/Andrijan|234 5678/)
  })

  it("strips the query from a frame's file, which for an inline script is the page itself", () => {
    const sent = beforeSend(event("$exception", {
      $current_url: "https://manifestacije.hr/kalendar",
      $exception_list: [{ type: "Error", value: "x", stacktrace: { type: "raw", frames: [{ filename: "https://manifestacije.hr/kalendar?probe=private-value", abs_path: "https://manifestacije.hr/kalendar?probe=private-value#x", lineno: 1 }] } }],
    }))
    expect(JSON.stringify(sent)).not.toContain("private-value")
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

  // The recorder writes the page's address into the recording itself (at
  // every full snapshot, and on each navigation), out of beforeSend's reach;
  // it passes each one, and each network request, through this callback.
  it("strips the query from every address the replay recorder writes", () => {
    const mask = config(true).session_recording?.maskCapturedNetworkRequestFn
    expect(mask).toBeTypeOf("function")
    const masked = mask!({ name: "https://manifestacije.hr/kalendar?probe=private-value#frag" } as never)
    expect(masked).toMatchObject({ name: "https://manifestacije.hr/kalendar" })
    expect(mask!({ name: "https://manifestacije.hr/reset-password?token=abc" } as never)).toMatchObject({ name: "https://manifestacije.hr/[sensitive]" })
    expect(mask!({ name: "https://api.manifestacije.hr/api/events?search=Andrijana", initiatorType: "fetch" } as never)).toMatchObject({ name: "https://api.manifestacije.hr/api/events", initiatorType: "fetch" })
  })

  // Links copy the page's query into their own (the calendar's returnTo), and
  // the recorder keeps every attribute of the page as it is.
  it("strips the query from the links and form targets a recorded page contains", () => {
    const mask = config(true).session_recording?.maskAttributeFn
    expect(mask).toBeTypeOf("function")
    const link = {} as Element
    expect(mask!("href", "http://127.0.0.1:3300/eventi/jazz?from=kalendar&returnTo=%2Fkalendar%3Fprobe%3Dprivate-value", link)).toBe("http://127.0.0.1:3300/eventi/jazz")
    expect(mask!("href", "/reset-password?token=abc", link)).toBe("/[sensitive]")
    expect(mask!("action", "/admin/search?q=Andrijana", link)).toBe("/admin/search")
    expect(mask!("formaction", "/x?y=1", link)).toBe("/x")
    expect(mask!("class", "grid gap-4", link)).toBe("grid gap-4")
  })

  // An image's address can be any third party's, as a source's images are:
  // a signed CDN link or a presigned bucket URL carries its token in the
  // query. The site's own image optimizer keeps its size and quality, which
  // the recording needs to load the image, and its source loses its query.
  it("strips the query from image addresses, and keeps only the optimizer's size and quality", () => {
    const mask = config(true).session_recording?.maskAttributeFn
    const img = {} as Element
    expect(mask!("src", "/_next/image?url=%2Fposter.jpg&w=640&q=75", img)).toBe("/_next/image?url=%2Fposter.jpg&w=640&q=75")
    expect(mask!("src", "https://res.cloudinary.com/demo/image/upload/v1/poster.jpg", img)).toBe("https://res.cloudinary.com/demo/image/upload/v1/poster.jpg")
    expect(mask!("src", "https://bucket.s3.amazonaws.com/poster.jpg?X-Amz-Signature=e2e-signed-secret&X-Amz-Credential=AKIA", img)).toBe("https://bucket.s3.amazonaws.com/poster.jpg")
    const optimized = mask!("src", "http://127.0.0.1:3300/_next/image?url=https%3A%2F%2Fscontent.fbcdn.net%2Fv%2Fposter.jpg%3Foh%3De2e-signed-secret%26oe%3D1&w=640&q=75&extra=private-value", img)
    expect(optimized).toBe("http://127.0.0.1:3300/_next/image?url=https%3A%2F%2Fscontent.fbcdn.net%2Fv%2Fposter.jpg&w=640&q=75")
    const srcset = mask!("srcset", "/_next/image?url=https%3A%2F%2Fcdn.example%2Fa.jpg%3Ftoken%3Dsecret-1&w=640&q=75 1x, https://cdn.example/a.jpg?token=secret-2 2x", img)
    expect(srcset).toBe("/_next/image?url=https%3A%2F%2Fcdn.example%2Fa.jpg&w=640&q=75 1x, https://cdn.example/a.jpg 2x")
    // A comma inside an address is not a candidate's end.
    expect(mask!("srcset", "https://res.cloudinary.com/demo/image/upload/w_640,h_480/poster.jpg 1x", img)).toBe("https://res.cloudinary.com/demo/image/upload/w_640,h_480/poster.jpg 1x")
    // A data: URL's own commas make the set unsplittable: kept only without a query.
    expect(mask!("srcset", "data:image/png;base64,iVBORw0KGgo= 1x", img)).toBe("data:image/png;base64,iVBORw0KGgo= 1x")
    expect(mask!("srcset", "data:image/png;base64,iVBORw0KGgo= 1x, https://cdn.example/a.jpg?token=secret 2x", img)).toBe("")
  })

  // Text in attributes is text a visitor reads (a button's label names the
  // file it removes): it gets the same masking as the text on the page.
  it("masks text attributes as it masks the page's text, and leaves other attributes alone", () => {
    const mask = config(true).session_recording?.maskAttributeFn
    const plain = { closest: () => null } as unknown as Element
    const marked = { closest: (selector: string) => (selector === "[data-ph-sensitive]" ? {} : null) } as unknown as Element
    expect(mask!("aria-label", "Ukloni Ana-Horvat-plakat.jpg", marked)).toBe("****************************")
    expect(mask!("alt", "Slika 1: Ana-Horvat.jpg", marked)).toBe("***********************")
    expect(mask!("aria-label", "Zatvori", plain)).toBe("Zatvori")
    expect(mask!("title", "Kontakt: ana@example.com", plain)).not.toContain("ana@example.com")
    expect(mask!("data-state", "open", marked)).toBe("open")
  })

  // maskAllInputs leaves a file input's value (C:\fakepath\<file name>) as
  // it is: the recorder's list of masked input types has no "file".
  it("blocks file inputs from the recording, with images from local files", () => {
    const selector = config(true).session_recording?.blockSelector
    expect(selector).toContain("input[type='file']")
    expect(selector).toContain("img[src^='blob:']")
  })

  it("goes through the site's own /ingest proxy, keeps no cookies, and creates people only on login", () => {
    const c = config(false)
    expect(c.api_host).toBe("/ingest")
    expect(c.ui_host).toBe("https://eu.posthog.com")
    expect(c.persistence).toBe("localStorage")
    // Opting out switches the SDK's persistence off, so what it does after a
    // withdrawal cannot write its storage back (see persistence.test.ts).
    expect(c.opt_out_persistence_by_default).toBe(true)
    expect(c.person_profiles).toBe("identified_only")
    expect(c.mask_all_text).toBe(true)
    expect(c.mask_all_element_attributes).toBe(true)
  })

  it("adds the session headers only to calls to this site's API", () => {
    expect(config(false).tracing_headers).toEqual(["api.manifestacije.hr"])
    expect(posthogConfig({ apiUrl: "not a url", replay: false }).tracing_headers).toEqual([])
  })
})
