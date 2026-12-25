import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server"

/**
 * A former address of an event answers with a real 301 to the present one.
 * Here and not in the page: a prerendered page's redirect is a 308 served
 * without a Location header (see next.config.js).
 *
 * The API's whole list is small and kept in memory for a minute, so a page
 * view costs no request of its own. Without the list the page answers as if
 * there were no redirect; the API never holds a visitor up.
 */
const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:3001"
const TTL_MS = Number(process.env.EVENT_REDIRECT_TTL_MS) || 60_000
const TIMEOUT_MS = 1_500

let known: { at: number; slugs: Map<string, string> } | null = null

async function load(): Promise<void> {
  try {
    const res = await fetch(`${API_URL}/api/public/event-redirects`, { signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" })
    if (!res.ok) throw new Error()
    known = { at: Date.now(), slugs: new Map(Object.entries((await res.json()) as Record<string, string>)) }
  } catch {
    // Not asked again for a while, so a failing API is not asked on every view.
    known = { at: Date.now(), slugs: known?.slugs ?? new Map() }
  }
}

export async function middleware(request: NextRequest, event: NextFetchEvent) {
  if (!known) await load()
  else if (Date.now() - known.at > TTL_MS) event.waitUntil(load())
  let slug: string
  try { slug = decodeURIComponent(request.nextUrl.pathname.split("/")[2] ?? "") } catch { return NextResponse.next() }
  const target = known?.slugs.get(slug)
  if (!target || target === slug) return NextResponse.next()
  const url = request.nextUrl.clone()
  url.pathname = `/eventi/${target}`
  return NextResponse.redirect(url, 301)
}

// Not "/eventi/:slug": Next 14 appends "(.json)?" to it, which then reads as
// the parameter's own pattern, and the matcher matches no event at all.
export const config = { matcher: ["/eventi/:slug*"] }
