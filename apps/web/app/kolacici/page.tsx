import type { Metadata } from "next"
import { SiteHeader } from "@/components/public/site-header"
import { SiteFooter } from "@/components/public/site-footer"
import { WEB_URL } from "@/lib/public-api"
import { ConsentPreferencesButton } from "@/components/privacy/consent-preferences-button"

export const metadata: Metadata = {
  title: "Obavijest o kolačićima — Manifestacije",
  description: "Koje kolačiće koristi Manifestacije.hr i kako ih možete kontrolirati.",
  alternates: { canonical: `${WEB_URL}/kolacici` },
}

export default function KolaciciPage() {
  return (
    <>
      <SiteHeader />
      <main className="mx-auto max-w-3xl px-4 py-16 sm:px-6 lg:px-8">
        <h1 className="font-heading text-3xl font-bold text-foreground">Obavijest o kolačićima</h1>
        <p className="mt-2 text-sm text-muted-foreground">Zadnja izmjena: 18. prosinca 2026.</p>

        <div className="prose prose-neutral mt-10 max-w-none dark:prose-invert">

          <h2>Što su kolačići?</h2>
          <p>
            Kolačići (cookies) su male tekstualne datoteke koje web stranica pohranjuje u vaš
            pregledavač. Koriste se za pamćenje postavki, prijava i analitičkih podataka. Ista pravila
            primjenjujemo i na lokalnu pohranu preglednika (localStorage), koju naši alati koriste
            umjesto kolačića.
          </p>

          <p>
            <ConsentPreferencesButton className="rounded-md border border-border px-3 py-1.5 text-sm font-medium no-underline" />
          </p>

          <h2>Koje kolačiće koristimo</h2>

          <h3>Nužni kolačići</h3>
          <p>
            Ovi kolačići su neophodni za funkcioniranje platforme i ne mogu se isključiti.
          </p>
          <table>
            <thead>
              <tr>
                <th>Naziv</th>
                <th>Svrha</th>
                <th>Trajanje</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><code>session</code></td>
                <td>Prijava organizatora / administratora</td>
                <td>Do odjave / 7 dana</td>
              </tr>
              <tr>
                <td><code>mf_privacy_consent</code> (lokalna pohrana)</td>
                <td>Pamti vašu odluku o analitici i snimanju sesija, i kada ste je donijeli</td>
                <td>Do promjene odluke</td>
              </tr>
            </tbody>
          </table>

          <h3>Analitika i dijagnostika (samo uz privolu)</h3>
          <p>
            Uključuju se tek kada ih odobrite. Služe nam da vidimo kako se stranica koristi i gdje
            nastaju greške, osobito u alatima za urednike i organizatore. Podaci se šalju preko naše
            domene i pohranjuju u EU (PostHog). Iz adresa stranica koje šaljemo PostHogu uklanjamo parametre upita; u adresi koju šaljemo
            Google Analyticsu ostaju samo filtri popisa odabrani s ponuđenog popisa i oznake kampanje
            (tekst pretrage i upisani grad uklanjamo), a
            stranice za promjenu lozinke i preuzimanje profila ne šalju ništa.
          </p>
          <table>
            <thead>
              <tr>
                <th>Naziv</th>
                <th>Svrha</th>
                <th>Trajanje</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><code>ph_&lt;ključ&gt;_posthog</code> (lokalna pohrana)</td>
                <td>PostHog: nasumični identifikator preglednika i trenutne sesije; nakon prijave interna brojčana oznaka korisnika, nikad e-mail ili ime</td>
                <td>Dok ne povučete privolu</td>
              </tr>
              <tr>
                <td><code>__ph_opt_in_out_&lt;ključ&gt;</code> (lokalna pohrana)</td>
                <td>PostHog: pamti da ste privolu povukli, da se ništa više ne šalje</td>
                <td>Do nove odluke</td>
              </tr>
              <tr>
                <td><code>_ga</code>, <code>_ga_&lt;ID&gt;</code></td>
                <td>Google Analytics: razlikovanje posjetitelja i sesija (ne učitava se u administraciji ni na stranicama za prijavu)</td>
                <td>Do 2 godine, ili do povlačenja privole</td>
              </tr>
            </tbody>
          </table>

          <h3>Snimanje sesija (zasebna privola)</h3>
          <p>
            Uz zasebnu privolu PostHog snima kretanje po stranici kako bismo vidjeli što je prethodilo
            grešci. Svi unosi u obrasce i nazivi odabranih datoteka su prikriveni, polja za odabir
            datoteka izostavljena, adrese e-pošte i brojevi telefona uklonjeni, a na
            stranicama s popisima osoba u administraciji sav je tekst prikriven. Ne snimaju se mrežni
            zahtjevi, njihov sadržaj ni konzola preglednika. Iz adresa poveznica i slika u snimci uklanjamo
            parametre upita; slike koje prikazuje naš optimizator slika zadržavaju adresu izvorne slike (bez
            parametara upita), širinu i kvalitetu. Koristi istu lokalnu pohranu kao analitika.
          </p>

          <h3>Povlačenje privole</h3>
          <p>
            Odluku mijenjate ili povlačite u bilo kojem trenutku putem „Postavke kolačića” (u podnožju
            stranice, u administraciji uz gumb za odjavu). Nakon povlačenja alati se odmah zaustavljaju,
            a njihovi podaci brišu se iz vašeg preglednika.
          </p>

          <h3>Marketinški kolačići</h3>
          <p>Ne koristimo kolačiće za oglašavanje ni alate poput Meta Pixela.</p>

          <h2>Kolačići trećih strana</h2>
          <p>
            Ako event sadrži ugrađeni sadržaj (npr. Google karta za lokaciju), taj pružatelj
            usluge može postaviti vlastite kolačiće. Na te kolačiće nemamo utjecaj; savjetujemo
            da pregledate politiku privatnosti tih pružatelja.
          </p>

          <h2>Kako upravljati kolačićima</h2>
          <p>
            Kolačiće možete blokirati ili izbrisati u postavkama preglednika:
          </p>
          <ul>
            <li>
              <strong>Chrome</strong>: Postavke → Privatnost i sigurnost → Kolačići i drugi podaci
              stranica
            </li>
            <li>
              <strong>Firefox</strong>: Opcije → Privatnost i sigurnost → Kolačići i podaci stranica
            </li>
            <li>
              <strong>Safari</strong>: Preference → Privatnost → Upravljanje podacima web stranica
            </li>
          </ul>
          <p>
            Blokiranje nužnih kolačića onemogućit će prijavu na organizatorski račun, dok
            pregledavanje javnih događaja ostaje dostupno bez kolačića.
          </p>

          <h2>Kontakt</h2>
          <p>
            Za pitanja o kolačićima kontaktirajte nas na{" "}
            <a href="mailto:info@manifestacije.hr">info@manifestacije.hr</a>.
          </p>
        </div>
      </main>
      <SiteFooter />
    </>
  )
}
