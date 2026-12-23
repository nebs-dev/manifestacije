import {
  BarChart3,
  Building2,
  Images,
  LayoutDashboard,
  Bell,
  Mail,
  Link2,
  Radar,
  Clock,
  CalendarDays,
  Users,
  UserCheck,
  UserCog,
  CopyCheck,
  ListChecks,
  Tags,
  MapPin,
  Handshake,
  type LucideIcon,
} from "lucide-react"

export interface NavItem {
  label: string
  href: string
  icon: LucideIcon
  exact?: boolean
}

const byHref = (href: string): NavItem => {
  const item = allItems.find((entry) => entry.href === href)
  if (!item) throw new Error(`Unknown admin nav destination ${href}`)
  return item
}

const allItems: NavItem[] = [
  { label: "Nadzorna ploča", href: "/admin", icon: LayoutDashboard, exact: true },
  { label: "Dostava emailova", href: "/admin/email-deliveries", icon: Mail },
  { label: "Obavijesti", href: "/admin/notifications", icon: Bell },
  { label: "Izvori", href: "/admin/sources", icon: Link2 },
  { label: "Masovni unos plakata", href: "/admin/bulk-posters", icon: Images },
  { label: "Nadzirani izvori", href: "/admin/monitored-sources", icon: Radar },
  { label: "Događaji na čekanju", href: "/admin/events/pending", icon: Clock },
  { label: "Izmjene događaja", href: "/admin/event-revisions", icon: Clock },
  { label: "Događaji", href: "/admin/events", icon: CalendarDays, exact: true },
  { label: "Statistika unosa", href: "/admin/entry-statistics", icon: BarChart3 },
  { label: "Organizatori", href: "/admin/organizers", icon: Users },
  { label: "Zahtjevi za preuzimanje", href: "/admin/organizer-claims", icon: UserCheck },
  { label: "Korisnici", href: "/admin/users", icon: UserCog },
  { label: "Duplikati", href: "/admin/duplicates", icon: CopyCheck },
  { label: "Kvaliteta sadržaja", href: "/admin/content-quality", icon: ListChecks },
  { label: "Kategorije", href: "/admin/categories", icon: Tags },
  { label: "Partneri", href: "/admin/partners", icon: Handshake },
  { label: "Regije i gradovi", href: "/admin/regions", icon: MapPin },
  { label: "Mjesta održavanja", href: "/admin/venues", icon: Building2 },
]

export interface NavSection {
  id: string
  /** Absent for the dashboard link that sits above the sections. */
  heading?: string
  items: NavItem[]
}

/**
 * Daily work = queues somebody has to clear; Sadržaj = the records those
 * queues produce and maintain; Sustav = what runs in the background or is
 * touched rarely (feeds, mail delivery, statistics, accounts).
 */
export const navSections: NavSection[] = [
  { id: "overview", items: [byHref("/admin")] },
  {
    id: "daily",
    heading: "Svakodnevni rad",
    items: [
      "/admin/sources",
      "/admin/events/pending",
      "/admin/event-revisions",
      "/admin/organizer-claims",
      "/admin/duplicates",
      "/admin/content-quality",
      "/admin/bulk-posters",
      "/admin/notifications",
    ].map(byHref),
  },
  {
    id: "content",
    heading: "Sadržaj",
    items: ["/admin/events", "/admin/organizers", "/admin/categories", "/admin/partners", "/admin/regions", "/admin/venues"].map(byHref),
  },
  {
    id: "system",
    heading: "Sustav",
    items: ["/admin/monitored-sources", "/admin/email-deliveries", "/admin/entry-statistics", "/admin/users"].map(byHref),
  },
]

/** Flat list, in section order. */
export const navItems: NavItem[] = navSections.flatMap((section) => section.items)
