"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"
import { useOrganizerAuth } from "@/hooks/use-organizer-auth"
import { SESSION_UNAVAILABLE_MESSAGE } from "@/lib/session-check"
import { Button, buttonVariants } from "@/components/ui/button"
import { cn } from "@/lib/utils"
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
      <main className="flex min-h-screen items-center justify-center bg-background px-4">
        {children}
      </main>
    )
  }

  return (
    <div className="min-h-screen bg-background">
      <header className="border-b border-border bg-card">
        {/* Phone: brand and account actions share the first row, the three links
            sit in a compact second row (UX-021). From sm up it is one row. */}
        <div className="mx-auto flex max-w-4xl flex-wrap items-center gap-x-3 gap-y-0.5 px-4 py-2 sm:justify-between sm:gap-4 sm:py-3">
          <Link href="/organizer/events" className="mr-auto inline-flex font-heading text-base font-semibold pointer-coarse:min-h-11 pointer-coarse:items-center sm:mr-0">
            Prostor za organizatore
          </Link>
          <div className="order-2 flex items-center gap-1 sm:order-3 sm:gap-3">
            {user && <span className="hidden text-xs text-muted-foreground sm:block">{user.email}</span>}
            <Button variant="ghost" size="icon" aria-label="Postavke kolačića" title="Postavke kolačića" onClick={openConsentPreferences}>
              <Cookie className="size-4" aria-hidden />
            </Button>
            <Button variant="ghost" size="sm" onClick={logout} className="gap-1.5">
              <LogOut className="size-4" aria-hidden />Odjava
            </Button>
          </div>
          <nav aria-label="Prostor za organizatore" className="order-3 -mx-2 flex w-full flex-wrap items-center gap-0.5 sm:order-2 sm:mx-0 sm:w-auto sm:gap-1">
            {[
              { href: "/organizer/events", label: "Događaji", icon: <List className="size-4" aria-hidden /> },
              { href: "/organizer/events/new", label: "Dodaj događaj", icon: <CalendarPlus className="size-4" aria-hidden /> },
              { href: "/organizer/submit-link", label: "Pošalji link", icon: <Link2 className="size-4" aria-hidden /> },
            ].map((item) => (
              // A plain link styled as a button: Base UI's Button rendered as a
              // link announces it as a button, and these are navigation.
              <Link key={item.href} href={item.href} aria-current={pathname === item.href ? "page" : undefined}
                className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "gap-1.5")}>
                {item.icon}{item.label}
              </Link>
            ))}
          </nav>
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
