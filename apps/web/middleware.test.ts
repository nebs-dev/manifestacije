import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const visit = async (middleware: typeof import("./middleware").middleware, path: string) => {
  const waiting: Promise<unknown>[] = []
  const res = await middleware(new NextRequest(`https://manifestacije.hr${path}`), { waitUntil: (job: Promise<unknown>) => waiting.push(job) } as never)
  await Promise.all(waiting)
  return res
}

describe("former event addresses", () => {
  const api = vi.fn()
  beforeEach(() => { vi.resetModules(); vi.useFakeTimers(); api.mockReset(); vi.stubGlobal("fetch", api) })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
  const answer = (map: object) => ({ ok: true, json: async () => map })

  it("answers with a 301 and keeps the query", async () => {
    api.mockResolvedValue(answer({ "novi-dogadaj-3": "izlozba-bozicnica" }))
    const { middleware } = await import("./middleware")
    const res = await visit(middleware, "/eventi/novi-dogadaj-3?from=mapa")
    expect(res.status).toBe(301)
    expect(res.headers.get("location")).toBe("https://manifestacije.hr/eventi/izlozba-bozicnica?from=mapa")
  })

  it("takes the event's calendar file along, and an idle instance reads the list anew", async () => {
    api.mockResolvedValue(answer({}))
    const { middleware } = await import("./middleware")
    await visit(middleware, "/eventi/a")
    vi.advanceTimersByTime(3_600_000)
    api.mockResolvedValue(answer({ a: "b" }))
    const res = await visit(middleware, "/eventi/a/calendar.ics")
    expect(res.headers.get("location")).toBe("https://manifestacije.hr/eventi/b/calendar.ics")
  })

  it("lets every other address through, and asks the API once a minute at most", async () => {
    api.mockResolvedValue(answer({ a: "b" }))
    const { middleware } = await import("./middleware")
    for (const path of ["/eventi/b", "/eventi/constructor", "/eventi/%E0%A4%A"]) expect((await visit(middleware, path)).headers.get("x-middleware-next")).toBe("1")
    expect(api).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(61_000)
    api.mockResolvedValue(answer({ b: "c" }))
    await visit(middleware, "/eventi/x")
    expect((await visit(middleware, "/eventi/b")).status).toBe(301)
    expect(api).toHaveBeenCalledTimes(2)
  })

  it("shows the page when the API does not answer", async () => {
    api.mockRejectedValue(new Error("down"))
    const { middleware } = await import("./middleware")
    await visit(middleware, "/eventi/a")
    expect((await visit(middleware, "/eventi/a")).headers.get("x-middleware-next")).toBe("1")
    expect(api).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(6_000)
    api.mockResolvedValue(answer({ a: "b" }))
    await visit(middleware, "/eventi/x")
    expect((await visit(middleware, "/eventi/a")).status).toBe(301)
  })
})
