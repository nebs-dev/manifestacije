import type { Metadata } from "next"
import { SiteHeader } from "@/components/public/site-header"
import { SiteFooter } from "@/components/public/site-footer"
import { WEB_URL } from "@/lib/public-api"
import { ConsentPreferencesButton } from "@/components/privacy/consent-preferences-button"

export const metadata: Metadata = {
  title: "Politika privatnosti — Manifestacije",
  description: "Kako Manifestacije.hr obrađuje i štiti vaše osobne podatke.",
  alternates: { canonical: `${WEB_URL}/pravila-privatnosti` },
}

export default function PravilaPrivatnostiPage() {
  return (
    <>
      <SiteHeader />
      <main className="mx-auto max-w-3xl px-4 py-16 sm:px-6 lg:px-8">
        <h1 className="font-heading text-3xl font-bold text-foreground">Politika privatnosti</h1>
        <p className="mt-2 text-sm text-muted-foreground">Zadnja izmjena: 24. prosinca 2026.</p>

        <div className="prose prose-neutral mt-10 max-w-none dark:prose-invert">

          <h2>1. Voditelj obrade</h2>
          <p>
            Voditelj obrade osobnih podataka je Nebojša Stojanović, vlasnik platforme
            Manifestacije.hr (dalje: „mi”, „nas” ili „Platforma”). Za sva pitanja vezana uz
            privatnost obratite nam se na:{" "}
            <a href="mailto:info@manifestacije.hr">info@manifestacije.hr</a>.
          </p>

          <h2>2. Koje podatke prikupljamo</h2>

          <h3>a) Posjetitelji</h3>
          <p>
            Posjetitelji koji pregledavaju događaje ne moraju stvarati račun niti davati osobne
            podatke. Naši poslužitelji automatski bilježe standardne tehničke podatke: IP adresu,
            vrstu preglednika, datum i vrijeme pristupa, te URL stranice — isključivo u svrhu
            sigurnosti i dijagnostike tehničkih problema. Ti se zapisi brišu nakon 30 dana.
          </p>

          <h3>b) Organizatori događaja</h3>
          <p>
            Organizatori koji se registriraju za objavu događaja daju nam: ime i prezime ili naziv
            organizacije, e-mail adresu i lozinku (čuva se u kriptiranom obliku). Objavljeni
            događaji mogu sadržavati kontaktne podatke organizatora koje on sam unese (npr.
            telefon, web stranica).
          </p>

          <h3>c) Podneseni događaji</h3>
          <p>
            Ako pošaljete prijedlog događaja putem obrasca, prikupljamo sadržaj samog obrasca
            (naziv, opis, datum, lokacija). Ove podatke koristimo isključivo za moderaciju i
            eventualno objavljivanje događaja.
          </p>

          <h3>d) Dijagnostika uredničkih alata</h3>
          <p>
            Kada urednik ili organizator radi u administraciji (stvara, uređuje, šalje, odobrava ili
            objavljuje događaj, učitava sliku ili šalje izvor na automatsku obradu), poslužitelj bilježi
            vrstu radnje, je li uspjela, koliko je trajala, vrstu eventualne greške te interne brojčane
            oznake (korisnika, uloge, događaja, izvora). Uz same radnje ne bilježimo sadržaj: naslove,
            opise, poslani tekst, slike, e-mail adrese ni imena. Kad nastane greška, PostHogu šaljemo
            njezinu vrstu, mjesto u kodu i tehničke oznake (kod greške, HTTP status), ali ne i
            njezinu poruku. Poruku greške bilježi samo Sentry, nakon što
            iz nje uklonimo e-mail adrese, brojeve telefona i pristupne ključeve; poruke grešaka baze
            podataka ne šaljemo. Takva poruka ipak može sadržavati dio upisanog teksta, primjerice naslov
            događaja. Ti se zapisi koriste isključivo za pronalaženje i otklanjanje grešaka.
          </p>
          <p>
            Da bismo pronašli spore dijelove sustava, poslužitelj Sentryju šalje i mjerenja trajanja
            za sve izmjene koje unose organizatori i administratori te za mali uzorak ostalih
            zahtjeva: predložak putanje zahtjeva (bez identifikatora i naziva iz adrese), status,
            trajanje te trajanje
            pojedinih upita bazi i poziva vanjskim servisima. Ta mjerenja ne sadrže upisani sadržaj,
            parametre iz adrese, IP adresu ni podatke o pregledniku.
          </p>

          <h3>e) Automatska obrada izvora događaja</h3>
          <p>
            Kada urednik ili organizator pošalje izvor događaja (tekst, poveznicu, sliku ili PDF) na
            automatsku obradu, njegov sadržaj šaljemo tvrtki Anthropic (model Claude), koja iz njega
            izdvaja podatke o događaju (naziv, datum, mjesto). Anthropic te podatke obrađuje kao naš
            izvršitelj obrade, prema našim uputama i ugovoru o obradi podataka, i ne koristi ih za
            treniranje svojih modela. Anthropic ih briše u roku od 30 dana; dulje ih smije čuvati
            samo ako to traži zakon, ako je to potrebno radi provedbe njegovih pravila korištenja ili
            ako ih njegovi automatski sustavi označe kao kršenje tih pravila (tada do 2 godine).
            Anthropicova ugovorna strana za korisnike njegovih usluga iz Europskog gospodarskog
            prostora je Anthropic Ireland, Limited. Anthropic podatke pohranjuje u SAD-u, a samu
            obradu modelom može izvršiti i u drugim zemljama. Prijenos izvan Europske unije odvija se uz standardne ugovorne klauzule
            Europske komisije.
          </p>
          <p>
            Za praćenje kvalitete te obrade Langfuse (podaci se pohranjuju u EU) prima tehničke
            podatke o svakom pozivu: trajanje, broj znakova i tokena, procijenjeni trošak, ishod,
            strukturu rezultata (npr. datum, vrijeme, grad, kategoriju), vrstu i veličinu priložene
            slike, web stranicu izvora (samo domenu), oznaku zahtjeva i interne brojčane oznake (npr.
            izvora i događaja) te, ako ste pristali na analitiku, oznaku vaše PostHog sesije. Pritom
            ne prima poslani tekst ni slike. Kad urednik odobri ili odbije rezultat, Langfuse prima i
            iz te odluke izvedenu ocjenu točnosti pojedinih podataka te, ako je model pogriješio,
            prepoznate i ispravljene vrijednosti bez slobodnog teksta (npr. datum, vrijeme, grad,
            kategoriju).
          </p>
          <p>
            Bilježenje sadržaja u Langfuseu trenutačno je isključeno. Ako ga uključimo, bilježit ćemo
            samo sadržaj koji jedna od dvije određene članice našeg uredničkog tima sama pošalje na
            automatsku obradu sa svog administratorskog ili organizatorskog korisničkog računa (popis
            tih računa utvrđen je u kodu aplikacije, a postavke ga mogu samo suziti), a da se pritom
            ništa ne preuzima s poveznice:
            tekst koji napiše ili zalijepi, što može biti i poruka koju je primila od organizatora
            (npr. proslijeđeni e-mail), te slike i plakate koje priloži. Ne bilježimo sadržaj preuzet
            s poveznice ili web-stranice, ponovnu obradu već spremljenih izvora, dopune postojećih
            događaja ni automatsko preuzimanje događaja s praćenih stranica, bez obzira na to tko ih
            pokrene. Tada Langfuse prima i poslani tekst i rezultat obrade,
            uključujući tekst koji je model pročitao sa slike, nakon što iz njih uklonimo e-mail
            adrese, brojeve telefona, kontaktne retke i pristupne ključeve. Imena osoba spomenuta
            u tekstu izvan kontaktnih redaka ne uklanjamo. Same slike ne šaljemo. Taj sadržaj naša
            aplikacija automatski briše nakon 7 dana (rok je određen u kodu i ne može se produljiti
            postavkom), a u sigurnosnim kopijama pružatelja može ostati još do 30 dana. Ako brisanje
            ne radi, prestajemo ga slati. Sadržaj koji na obradu pošalju drugi korisnici (organizatori
            i ostali administratori) nikad se ne šalje Langfuseu.
          </p>

          <h3>f) Analitika i snimanje sesija (samo uz privolu)</h3>
          <p>
            Ako na to pristanete, preglednik šalje podatke o korištenju stranice i greškama (PostHog,
            Google Analytics), a uz zasebnu privolu i snimku kretanja po stranici (PostHog). Za greške
            PostHog prima njihovu vrstu i mjesto u kodu, bez poruke. U snimkama su
            svi unosi u obrasce i nazivi odabranih datoteka prikriveni, polja za odabir datoteka
            izostavljena, a adrese e-pošte i brojevi telefona uklonjeni; stranice za
            promjenu lozinke i preuzimanje profila ne snimaju se niti se s njih išta šalje. Iz adresa
            stranica koje šalje PostHog, i iz poveznica i slika u snimkama, uklanjamo parametre upita u kojima
            mogu biti tokeni. U adresi stranice koju šaljemo Google Analyticsu ostaju samo filtri popisa
            odabrani s ponuđenog popisa (npr. kategorija i regija), broj stranice i oznake kampanje; tekst
            pretrage, upisani grad i ostale parametre upita uklanjamo prije slanja. Oznaku kampanje s kojom ste došli na stranicu (parametri <code>utm_</code>) preglednik
            do vaše odluke drži samo u memoriji i šalje je PostHogu i Google Analyticsu tek ako pristanete na
            analitiku. Za pretragu PostHog prima samo je li upisan tekst, njegovu približnu duljinu i broj
            rezultata, nikad sam tekst. Slike koje prikazuje naš optimizator slika snimka bilježi s adresom izvorne slike
            (bez parametara upita), širinom i kvalitetom, kako bi se slika mogla prikazati. Privolu
            možete povući u bilo kojem trenutku putem „Postavke kolačića”.
          </p>

          <h2>3. Svrha i pravna osnova obrade</h2>
          <table>
            <thead>
              <tr>
                <th>Svrha</th>
                <th>Pravna osnova (GDPR)</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Prikaz i pretraga događaja</td>
                <td>Legitimni interes (čl. 6. st. 1. f)</td>
              </tr>
              <tr>
                <td>Upravljanje računom organizatora</td>
                <td>Izvršenje ugovora (čl. 6. st. 1. b)</td>
              </tr>
              <tr>
                <td>Sigurnost i dijagnostika</td>
                <td>Legitimni interes (čl. 6. st. 1. f)</td>
              </tr>
              <tr>
                <td>Dijagnostika uredničkih alata na poslužitelju i praćenje grešaka (PostHog, Sentry)</td>
                <td>
                  Legitimni interes (čl. 6. st. 1. f): da alati za objavu događaja rade ispravno. Bilježe
                  se interne oznake, vrste radnji i ishodi te poruke grešaka bez e-mail adresa, telefona i
                  ključeva, bez pristupa vašem uređaju.
                </td>
              </tr>
              <tr>
                <td>Automatska obrada izvora događaja (Anthropic) i praćenje njezine kvalitete (Langfuse)</td>
                <td>
                  Legitimni interes (čl. 6. st. 1. f): brža i točnija objava događaja. Sadržaj šalje
                  samo osoba koja je izvor sama predala na obradu.
                </td>
              </tr>
              <tr>
                <td>Analitika i dijagnostika u pregledniku (PostHog, Google Analytics)</td>
                <td>Privola (čl. 6. st. 1. a), koju možete povući u bilo kojem trenutku</td>
              </tr>
              <tr>
                <td>Snimanje sesija (PostHog)</td>
                <td>Zasebna privola (čl. 6. st. 1. a), koju možete povući u bilo kojem trenutku</td>
              </tr>
            </tbody>
          </table>

          <h2>4. Dijeljenje podataka s trećim stranama</h2>
          <p>
            Vaše osobne podatke ne prodajemo niti ustupamo trećim stranama za marketinške svrhe.
            Podatke možemo dijeliti s:
          </p>
          <ul>
            <li>
              <strong>Pružatelji tehničkih usluga</strong> — hosting, baze podataka i pohrana
              datoteka (npr. Railway, Cloudinary). Svi obrađuju podatke samo po našim uputama i
              vezani su ugovorom o obradi podataka.
            </li>
            <li>
              <strong>Automatska obrada izvora događaja</strong> — Anthropic (Anthropic Ireland,
              Limited; podaci se obrađuju izvan EU-a), kao izvršitelj obrade, za sadržaj poslan na
              automatsku obradu (vidi 2.e).
            </li>
            <li>
              <strong>Dijagnostika i praćenje grešaka</strong> — PostHog (podaci se pohranjuju u EU),
              Sentry te Langfuse (usluga tvrtke ClickHouse; podaci se pohranjuju u EU, a podršku i
              održavanje mogu pružati i povezana društva i podizvršitelji izvan EU-a) za praćenje
              automatske obrade izvora događaja (vidi 2.e).
            </li>
            <li>
              <strong>Analitika uz privolu</strong> — Google Analytics, samo ako ste na to pristali.
            </li>
            <li>
              <strong>Nadležna tijela</strong> — jedino ako to zahtijeva zakon ili rješenje suda.
            </li>
          </ul>

          <h2>5. Kolačići (cookies)</h2>
          <p>
            Nužne kolačiće i lokalnu pohranu (prijava, pamćenje vaše odluke o kolačićima) koristimo
            uvijek. Analitiku i snimanje sesija uključujemo samo uz vašu privolu, svaku zasebno, i
            nijedan od tih alata ne učitava se prije vaše odluke. Kolačiće za oglašavanje ne koristimo.
            Više informacija u{" "}
            <a href="/kolacici">Obavijesti o kolačićima</a>.
          </p>

          <h2>6. Pohrana i brisanje podataka</h2>
          <ul>
            <li>Tehnički zapisi poslužitelja: 30 dana.</li>
            <li>Snimke sesija (uz privolu): do 30 dana.</li>
            <li>Tekst i rezultati automatske obrade u Langfuseu (samo ako je bilježenje sadržaja uključeno, vidi 2.e): naša ih aplikacija briše nakon 7 dana; u sigurnosnim kopijama pružatelja mogu ostati još do 30 dana.</li>
            <li>Tehnički zapisi automatske obrade u Langfuseu (bez poslanog teksta i slika): za njih zasad nije određen rok čuvanja i ne brišu se automatski.</li>
            <li>
              Izvori poslani na automatsku obradu (tekst, poveznica, slike i PDF): čuvaju se uz izvor kako bi ga urednik
              mogao pregledati i kako bi se obrada mogla ponoviti. Za izvore poslane kroz unos događaja uz automatsku obradu
              (organizator ili urednik) određeni su rokovi brisanja: za unos koji nije dovršen (iz njega nije poslan nijedan
              događaj, ni automatski ni ručno) 30 dana od zadnje aktivnosti, a za dovršeni unos 12 mjeseci od slanja.
              Tada se brišu poslani tekst, slike i PDF, a kod nedovršenog unosa i prijedlozi događaja izdvojeni iz njega
              (kod dovršenog unosa prijedlozi ostaju kao zapis onoga što je iz izvora pročitano). Ostaju događaji koji su
              iz izvora nastali i njihova veza s izvorom, osnovni podaci o izvoru (vrsta, vrijeme slanja, poslana poveznica te predmet
              i pošiljatelj proslijeđenog e-maila) i tehnički zapis obrade (bez sadržaja). Slika koju
              koristi neki događaj ili drugi zapis se ne briše. Izvor koji je u obradi ili čeka pregled urednika ne briše
              se. Automatsko brisanje po tim rokovima još nije uključeno. Dok se ne uključi, kao i za ostale izvore (npr. skupni
              unos plakata u uredništvu), za koje rok zasad nije određen, izvori se brišu kad urednik obriše izvor, a na
              zahtjev i ranije (kao podaci računa, niže).
            </li>
            <li>Ostali zapisi radnji i grešaka u alatima za dijagnostiku: do 12 mjeseci.</li>
            <li>Podaci računa organizatora: čuvaju se dok je račun aktivan. Na zahtjev brišemo račun i sve vezane osobne podatke u roku od 30 dana.</li>
            <li>Objavljeni događaji mogu ostati vidljivi kao arhiva kulturnih zbivanja i nakon brisanja računa, ali bez osobnih podataka autora.</li>
          </ul>

          <h2>7. Vaša prava</h2>
          <p>Sukladno GDPR-u imate pravo:</p>
          <ul>
            <li>pristupa vašim osobnim podacima;</li>
            <li>ispravka netočnih podataka;</li>
            <li>brisanja podataka („pravo na zaborav”);</li>
            <li>ograničenja obrade;</li>
            <li>prigovora na obradu;</li>
            <li>prenosivosti podataka;</li>
            <li>povlačenja privole u bilo kojem trenutku, bez utjecaja na zakonitost obrade prije povlačenja.</li>
          </ul>
          <p>
            Privolu za analitiku i snimanje sesija povlačite sami, bez zahtjeva:{" "}
            <ConsentPreferencesButton className="underline underline-offset-2" />. Nakon povlačenja alati
            se zaustavljaju, a njihovi podaci brišu se iz vašeg preglednika.
          </p>
          <p>
            Zahtjev pošaljite na{" "}
            <a href="mailto:info@manifestacije.hr">info@manifestacije.hr</a>. Odgovaramo u roku od
            30 dana. Imate i pravo podnijeti pritužbu Agenciji za zaštitu osobnih podataka (
            <a href="https://azop.hr" target="_blank" rel="noopener noreferrer">azop.hr</a>).
          </p>

          <h2>8. Izmjene politike</h2>
          <p>
            Politiku možemo povremeno ažurirati. O značajnim izmjenama obavijestit ćemo
            organizatore e-mailom. Datum zadnje izmjene uvijek je vidljiv na vrhu ove stranice.
          </p>
        </div>
      </main>
      <SiteFooter />
    </>
  )
}
