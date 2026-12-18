"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"
import { useOrganizerAuth } from "@/hooks/use-organizer-auth"
import { SESSION_UNAVAILABLE_MESSAGE } from "@/lib/session-check"
import { Button } from "@/components/ui/button"
import { CalendarPlus, List, LogOut, Link2, Cookie } from "lucide-react"
import { openConsentPreferences } from "@/lib/consent"

const PUBLIC_PATHS = ["/organizer/login", "/organizer/register"]

export function OrganizerShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const isPublic = PUBLIC_PATHS.includes(pathname)
  const { user, status, loading, retry, logout } = useOrganizerAuth({ require: !isPublic })

  if (!isPublic && loading) {
    return <div className="flex min-h-screen items-center justify-center text-muted-foreground">Učitavanje…</div>
  }

  if (!isPublic && status === "signed-out") {
    return <div className="flex min-h-screen items-center justify-center text-muted-foreground">Preusmjeravanje na prijavu…</div>
  }

  if (isPublic) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background px-4">
        {children}
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-background">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-4 px-4 py-3">
          <Link href="/organizer/events" className="font-heading text-base font-semibold">
            Prostor za organizatore
          </Link>
          <nav className="flex flex-wrap items-center gap-1">
            <Link href="/organizer/events">
              <Button variant="ghost" size="sm" className="gap-1.5">
                <List className="size-4" />Događaji
              </Button>
            </Link>
            <Link href="/organizer/events/new">
              <Button variant="ghost" size="sm" className="gap-1.5">
                <CalendarPlus className="size-4" />Dodaj događaj
              </Button>
            </Link>
            <Link href="/organizer/submit-link">
              <Button variant="ghost" size="sm" className="gap-1.5">
                <Link2 className="size-4" />Pošalji link
              </Button>
            </Link>
          </nav>
          <div className="flex items-center gap-3">
            {user && <span className="hidden text-xs text-muted-foreground sm:block">{user.email}</span>}
            <Button variant="ghost" size="icon" aria-label="Postavke kolačića" title="Postavke kolačića" onClick={openConsentPreferences}>
              <Cookie className="size-4" />
            </Button>
            <Button variant="ghost" size="sm" onClick={logout} className="gap-1.5">
              <LogOut className="size-4" />Odjava
            </Button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-4xl px-4 py-8">
        {status === "unavailable" && (
          <div role="status" className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning/40 bg-warning/10 px-4 py-3 text-sm">
            <span>{SESSION_UNAVAILABLE_MESSAGE}</span>
            <Button type="button" variant="outline" size="sm" onClick={retry}>Pokušaj ponovno</Button>
          </div>
        )}
        {children}
      </main>
    </div>
  )
}
