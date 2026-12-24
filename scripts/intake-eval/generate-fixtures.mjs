#!/usr/bin/env node
/**
 * Builds the sanitized fixtures of the AI intake eval: posters (JPEG), a
 * text PDF programme, a multi-page PDF programme and a scanned PDF (a poster
 * printed as an image, with no text layer). Every event in them is invented;
 * the venues and towns are public places. The expected values the eval scores
 * against are written by hand in apps/api/test/fixtures/intake-eval/cases.json,
 * from what these pages say, not from any model's reading.
 *
 *   node scripts/intake-eval/generate-fixtures.mjs
 *
 * Needs the Playwright Chromium the E2E suite installs.
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { chromium } from "@playwright/test"

const out = join(process.cwd(), "apps/api/test/fixtures/intake-eval")
mkdirSync(out, { recursive: true })

const base = `
  * { box-sizing: border-box; margin: 0; padding: 0 }
  body { width: 900px; font-family: Georgia, "Times New Roman", serif; }
  .poster { width: 900px; height: 1260px; padding: 70px; display: flex; flex-direction: column; justify-content: space-between; }
  .small { font-size: 26px; } .mid { font-size: 38px; } .big { font-size: 92px; line-height: 1; font-weight: 800; }
`

const posters = {
  "poster-jazz.jpg": `
    <div class="poster" style="background: linear-gradient(160deg,#0b1d3a,#3a0b2e); color:#f6e7c1; font-family: 'Helvetica Neue', Arial, sans-serif">
      <div class="small" style="letter-spacing:6px">UDRUGA JAZZ OSIJEK PREDSTAVLJA</div>
      <div><div class="big">JAZZ<br>NA TVRĐI</div><div class="mid" style="margin-top:30px">Ivana Kovač Quartet</div></div>
      <div class="mid">PETAK, 15. SIJEČNJA 2027.<br>u 20:30 h</div>
      <div class="mid">Kulturni centar Osijek<br><span class="small">Kapucinska 32, Osijek</span></div>
      <div class="small">Ulaznice: 12 € · online: https://ulaznice.example.hr/jazz-tvrdja</div>
    </div>`,
  "poster-no-year.jpg": `
    <div class="poster" style="background:#f3efe6; color:#5a1010; text-align:center">
      <div class="mid">Katedralni zbor Đakovo</div>
      <div class="big" style="font-size:78px">Novogodišnji<br>koncert</div>
      <div class="mid">Subota, 16. siječnja<br>u 19 sati</div>
      <div class="mid">Katedrala sv. Petra i Pavla, Đakovo</div>
      <div class="small">Ulaz slobodan</div>
    </div>`,
  "poster-multi-date.jpg": `
    <div class="poster" style="background:#ffd84d; color:#1d2b53; font-family: 'Comic Sans MS', 'Chalkboard SE', sans-serif">
      <div class="mid">Dječje kazalište Branka Mihaljevića u Osijeku</div>
      <div class="big" style="font-size:84px">Mala sirena</div>
      <div class="mid">lutkarska predstava za djecu od 4 godine</div>
      <div class="mid">22., 23. i 24. siječnja 2027.<br>svaki dan u 18 h</div>
      <div class="small">Trg Ante Starčevića 7, Osijek · Ulaznice 8 € na blagajni kazališta</div>
    </div>`,
  "poster-no-price.jpg": `
    <div class="poster" style="background:#14342b; color:#e8f5e9; font-family: Verdana, sans-serif">
      <div class="small">Gradska knjižnica Vinkovci</div>
      <div class="big" style="font-size:70px">Susret s autoricom<br>Martom Babić</div>
      <div class="mid">predstavljanje romana „Zimsko svjetlo"</div>
      <div class="mid">četvrtak 4.2.2027. · 18:00</div>
      <div class="small">Gradska knjižnica i čitaonica Vinkovci, Ulica bana Josipa Jelačića 1, Vinkovci</div>
    </div>`,
  "poster-programme.jpg": `
    <div class="poster" style="background:#fff; color:#222; font-family: Arial, sans-serif; justify-content:flex-start; gap:26px">
      <div class="big" style="font-size:60px; color:#b3261e">Zimske večeri u Vukovaru</div>
      <div class="small">Program · veljača 2027. · Organizator: Turistička zajednica grada Vukovara</div>
      <table class="small" style="border-collapse:collapse; width:100%; font-size:24px">
        <tr><td style="padding:10px 0;width:230px"><b>pet 5.2. · 19:00</b></td><td>Koncert tamburaškog sastava „Ravnica" — Hrvatski dom Vukovar, ulaz 5 €</td></tr>
        <tr><td style="padding:10px 0"><b>sub 6.2. · 10:00</b></td><td>Zimski sajam domaćih proizvoda — Trg Republike Hrvatske, ulaz slobodan</td></tr>
        <tr><td style="padding:10px 0"><b>pet 12.2. · 20:00</b></td><td>Stand-up večer „Smijeh na Dunavu" — Hrvatski dom Vukovar, ulaznice 10 €</td></tr>
        <tr><td style="padding:10px 0"><b>sub 13.2. · 11:00</b></td><td>Radionica izrade maski za djecu — Gradska knjižnica Vukovar, ulaz slobodan</td></tr>
        <tr><td style="padding:10px 0"><b>sub 20.2. · 18:30</b></td><td>Projekcija filma „Rijeka" — Kino Vukovar</td></tr>
      </table>
      <div class="small" style="margin-top:auto">Sve informacije: https://tz-vukovar.example.hr/zimske-veceri</div>
    </div>`,
  "poster-incomplete.jpg": `
    <div class="poster" style="background:#000; color:#fff; text-align:center; justify-content:center; gap:60px">
      <div class="big" style="font-size:100px">ROCK<br>FEST</div>
      <div class="mid">USKORO!</div>
      <div class="mid">Datum i mjesto održavanja<br>bit će objavljeni naknadno.</div>
      <div class="small">Pratite nas: rockfest.example.hr</div>
    </div>`,
  "poster-slash-date.jpg": `
    <div class="poster" style="background:#e3f2fd; color:#0d47a1; font-family: 'Trebuchet MS', sans-serif">
      <div class="small">ŠRD Linjak Slavonski Brod</div>
      <div class="big" style="font-size:72px">Zimski kup u<br>udičarenju</div>
      <div class="mid">27/02/2027 · okupljanje 7.30, početak 8.00</div>
      <div class="mid">Jezero Jelas, Slavonski Brod</div>
      <div class="small">Kotizacija 15 € · prijave do 20/02/2027</div>
    </div>`,
  "poster-two-part-a.jpg": `
    <div class="poster" style="background:#4a148c; color:#fff">
      <div class="small">Hrvatsko narodno kazalište u Osijeku</div>
      <div class="big" style="font-size:80px">Gala večer<br>operete</div>
      <div class="mid">5. ožujka 2027.</div>
      <div class="small">Županijska 9, Osijek</div>
    </div>`,
  "poster-two-part-b.jpg": `
    <div class="poster" style="background:#fafafa; color:#333; font-family: Arial, sans-serif; justify-content:flex-start; gap:30px">
      <div class="mid"><b>Gala večer operete — informacije</b></div>
      <div class="mid">Početak u 19:30 h, trajanje oko 2 sata.</div>
      <div class="mid">Ulaznice: parter 20 €, balkon 15 €.</div>
      <div class="mid">Prodaja: blagajna HNK Osijek i https://hnk-osijek.example.hr/ulaznice</div>
    </div>`,
}

const textPdf = `
  <style>body{font-family: Arial, sans-serif; font-size: 13pt; margin: 40px} h1{font-size:22pt} li{margin:8px 0}</style>
  <h1>Ožujak u Gradskoj knjižnici Đakovo</h1>
  <p>Program događanja · Gradska knjižnica Đakovo, Ulica kralja Tomislava 13, Đakovo · Ulaz na sve programe je slobodan.</p>
  <ul>
    <li><b>Utorak, 2. ožujka 2027. u 18 h</b> — Predavanje „Povijest Đakova u razglednicama”, predavač dr. Ivan Horvat</li>
    <li><b>Četvrtak, 11. ožujka 2027. u 17.30 h</b> — Radionica origamija za djecu od 7 do 12 godina (prijave na 031 000 000)</li>
    <li><b>Srijeda, 17. ožujka 2027. u 19 h</b> — Književna večer: predstavljanje zbirke pjesama „Šokačka zemlja”</li>
    <li><b>Petak, 26. ožujka 2027. u 18 h</b> — Kviz znanja „Tko zna, zna” za odrasle, ekipe do 4 člana</li>
  </ul>`

const multiPagePdf = `
  <style>body{font-family: Georgia, serif; font-size: 12.5pt; margin: 40px} h1{font-size:22pt} h2{font-size:16pt;margin-top:18px} .p{page-break-after:always}</style>
  <div class="p">
    <h1>Festival „Slavonske zime” 2027.</h1>
    <p>Organizator: Udruga Slavonske zime, Našice. Festival traje od 12. do 20. veljače 2027. Ulaznice za koncerte: 7 € u pretprodaji, 10 € na dan koncerta. Ostali programi su besplatni.</p>
    <h2>Petak, 12. veljače 2027.</h2>
    <p><b>19:00</b> — Svečano otvaranje i koncert KUD-a „Seljačka sloga”, Dvorac Pejačević, Pejačevićev trg 5, Našice (koncert, ulaznica)</p>
    <h2>Subota, 13. veljače 2027.</h2>
    <p><b>10:00 – 16:00</b> — Sajam zimnice i rukotvorina, Park dvorca Pejačević, Našice</p>
    <p><b>20:00</b> — Koncert grupe „Zlatni dukati”, Sportska dvorana Našice, Ulica kralja Tomislava 15 (koncert, ulaznica)</p>
  </div>
  <div class="p">
    <h2>Nedjelja, 14. veljače 2027.</h2>
    <p><b>11:00</b> — Valentinovo za djecu: predstava „Ljubav i ljubičica”, Hrvatski dom Našice</p>
    <h2>Srijeda, 17. veljače 2027.</h2>
    <p><b>18:00</b> — Predavanje „Zimski običaji Slavonije”, Zavičajni muzej Našice</p>
    <h2>Petak, 19. veljače 2027.</h2>
    <p><b>19:30</b> — Večer tamburice: koncert „Najljepše starogradske”, Dvorac Pejačević, Našice (koncert, ulaznica)</p>
  </div>
  <div>
    <h2>Subota, 20. veljače 2027.</h2>
    <p><b>09:00</b> — Zimski pohod „Krndija”, polazak ispred Turističke zajednice Našice, Trg dr. Franje Tuđmana 4</p>
    <p><b>21:00</b> — Završni koncert i vatromet, Pejačevićev trg, Našice (besplatno)</p>
    <p>Više informacija: https://slavonske-zime.example.hr</p>
  </div>`

const scannedPoster = `
  <div class="poster" style="background:#fffbe6; color:#3e2723; font-family: 'Courier New', monospace; justify-content:flex-start; gap:30px; transform: rotate(-1.2deg)">
    <div class="mid" style="font-size:44px"><b>KINO URANIA OSIJEK — FILMSKI VIKEND</b></div>
    <div class="small">Šetalište kardinala Franje Šepera 6, Osijek · ulaznica 4 € po filmu</div>
    <div class="mid">Petak 29.1.2027. u 19:00 — „Ljeto u Baranji” (dokumentarni)</div>
    <div class="mid">Petak 29.1.2027. u 21:15 — „Noćni vlak” (drama)</div>
    <div class="mid">Subota 30.1.2027. u 17:00 — „Medvjedić Bruno” (animirani, za djecu)</div>
    <div class="mid">Subota 30.1.2027. u 20:00 — „Posljednja berba” (drama)</div>
  </div>`

const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 1260 } })
  for (const [file, html] of Object.entries(posters)) {
    await page.setContent(`<style>${base}</style>${html}`)
    await page.screenshot({ path: join(out, file), type: "jpeg", quality: 82 })
  }
  // The scanned PDF: the poster as a picture, printed; no text layer.
  await page.setContent(`<style>${base}</style>${scannedPoster}`)
  const shot = await page.screenshot({ type: "jpeg", quality: 70 })
  await page.setContent(`<style>@page{size:A4;margin:0} body{margin:0}</style><img src="data:image/jpeg;base64,${shot.toString("base64")}" style="width:100%">`)
  writeFileSync(join(out, "scanned-programme.pdf"), await page.pdf({ format: "A4", printBackground: true }))

  await page.setContent(textPdf)
  writeFileSync(join(out, "text-programme.pdf"), await page.pdf({ format: "A4" }))
  await page.setContent(multiPagePdf)
  writeFileSync(join(out, "multi-page-programme.pdf"), await page.pdf({ format: "A4" }))
} finally {
  await browser.close()
}
console.log(`fixtures written to ${out}`)
