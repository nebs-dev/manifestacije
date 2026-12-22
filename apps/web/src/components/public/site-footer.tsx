import Image from "next/image"
import Link from "next/link"
import { categories } from "@/lib/data"
import { ConsentPreferencesButton } from "@/components/privacy/consent-preferences-button"

// Links stay compact with a mouse; on touch screens each gets a 44 px tall hit area.
const FOOTER_LINK = "inline-flex items-center text-ink-foreground/80 transition-colors hover:text-accent pointer-coarse:min-h-11"
const FOOTER_BOTTOM_LINK = "inline-flex items-center transition-colors hover:text-ink-foreground/80 pointer-coarse:min-h-11"

export function SiteFooter() {
  return (
    <footer className="border-t border-white/10 bg-ink text-ink-foreground">
      <div className="mx-auto max-w-7xl px-4 py-14 sm:px-6 lg:px-8">
        <div className="grid gap-10 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <Link href="/" className="flex items-center gap-2">
              <Image src="/logo/logo.svg" alt="Manifestacije" width={36} height={36} className="size-9 rounded-xl" />
              <span className="font-heading text-xl font-bold">
                Manifestacije
              </span>
            </Link>
            <p className="mt-4 max-w-xs text-sm leading-relaxed text-ink-muted">
              Otkrij što se događa u Slavoniji i Baranji — manifestacije, koncerti,
              radionice i skriveni lokalni događaji, po regijama i datumu.
            </p>
          </div>

          <div>
            <h3 className="text-sm font-semibold uppercase tracking-wider text-ink-muted">
              Kategorije
            </h3>
            <ul className="mt-4 space-y-2.5 text-sm pointer-coarse:space-y-0">
              {categories.slice(0, 6).map((c) => (
                <li key={c.slug}>
                  <Link
                    href={`/kategorije/${c.slug}`}
                    className={FOOTER_LINK}
                  >
                    {c.name}
                  </Link>
                </li>
              ))}
            </ul>
          </div>

          <div>
            <h3 className="text-sm font-semibold uppercase tracking-wider text-ink-muted">
              Otkrij
            </h3>
            <ul className="mt-4 space-y-2.5 text-sm pointer-coarse:space-y-0">
              <li>
                <Link href="/danas" className={FOOTER_LINK}>
                  Danas
                </Link>
              </li>
              <li>
                <Link href="/ovaj-vikend" className={FOOTER_LINK}>
                  Ovaj vikend
                </Link>
              </li>
              <li>
                <Link href="/kalendar" className={FOOTER_LINK}>
                  Kalendar
                </Link>
              </li>
              <li>
                <Link href="/gradovi" className={FOOTER_LINK}>
                  Gradovi
                </Link>
              </li>
              <li>
                <Link href="/regije" className={FOOTER_LINK}>
                  Regije
                </Link>
              </li>
            </ul>
          </div>

          <div>
            <h3 className="text-sm font-semibold uppercase tracking-wider text-ink-muted">
              Platforma
            </h3>
            <ul className="mt-4 space-y-2.5 text-sm pointer-coarse:space-y-0">
              <li>
                <Link href="/eventi" className={FOOTER_LINK}>
                  Svi događaji
                </Link>
              </li>
              <li>
                <Link href="/prosli-dogadaji" className={FOOTER_LINK}>
                  Prošli događaji
                </Link>
              </li>
              <li>
                <Link href="/mapa" className={FOOTER_LINK}>
                  Karta
                </Link>
              </li>
              <li>
                <Link href="/dodaj-event" className={FOOTER_LINK}>
                  Dodaj event
                </Link>
              </li>
              <li>
                <Link href="/organizer/login" className={FOOTER_LINK}>
                  Za organizatore
                </Link>
              </li>
            </ul>
          </div>
        </div>

        <div className="mt-12 flex flex-col items-center justify-between gap-4 border-t border-white/10 pt-6 text-sm text-ink-muted sm:flex-row">
          <p>© {new Date().getFullYear()} Manifestacije · Otkrij Slavoniju i Baranju</p>
          <div className="flex flex-wrap justify-center gap-x-4">
            <Link href="/pravila-privatnosti" className={FOOTER_BOTTOM_LINK}>Privatnost</Link>
            <Link href="/uvjeti-koristenja" className={FOOTER_BOTTOM_LINK}>Uvjeti</Link>
            <Link href="/kolacici" className={FOOTER_BOTTOM_LINK}>Kolačići</Link>
            <ConsentPreferencesButton className={FOOTER_BOTTOM_LINK} />
          </div>
        </div>
      </div>
    </footer>
  )
}
