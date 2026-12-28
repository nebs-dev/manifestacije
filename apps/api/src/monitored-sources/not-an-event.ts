/**
 * What an events page also carries and no visitor can attend: a tender, a
 * decision, a greeting, a membership offer, an overview of other events. Read
 * from the title alone, and only where nothing in it says that something is
 * also held ("Izložba radova s natječaja").
 */
const fold = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/gi, "d").toLowerCase().replace(/\s+/g, " ").trim();

const HELD = /\b(?:koncert|predstav(?!nik|nic)|izlozb|radionic|predavanj|festival|turnir|utrk|projekcij|premijer|dodjel|svecan|promocij|tribin|sajam|smotr|docek|vecer|akcij|otvorenj|susret|jaslic|natjecanj|kviz|matinej|komedij|info ?dan|priredb|maskenbal|proslav|karneval|druzenj|igrokaz)/;
const REPORT = "izvještaj o održanom";
const OVERVIEW = "pregled drugih događanja";
/** What a page prints beside its events: a label, a button, a heading over other articles, an address. No other word can make an event of it. */
const LABEL = /^(?:vezani clanci|povezan[aeio] (?:clanci|objave|vijesti|sadrzaj)|kopiraj (?:link|poveznicu)|podijelit?e?(?: (?:dogadaj|dogadanje|clanak|objavu|link))?|obnova lozinke|zaboravljena lozinka|detalji(?: (?:dogadanja|dogadaja))?|odgovori|komentari|organizatori?|lokacija|vrijeme(?: odrzavanja)?|datum(?: i vrijeme)?|cijen[ae] ulaznic[ae](?!\p{L}).*|autor: .*|https?:\/\/\S+)[\s:!.]*$/u;
/** A story told afterwards, whatever it was about: "[FOTO] Koncert …". Not one that says what is coming, or names a day; its own page then tells whether that has been. */
const AFTERWARDS = /^(?:[[(]\s*(?:foto|video)[^\])]*[\])]|(?:foto|video|foto ?(?:i|\/|\+) ?video)\s*[:|](?!\s*(?:izlozb|dani |vecer |radionic)))(?!.*(?<!\p{L})(?:najav|stize|dolaz(?!ak)|gostuje|uskoro|pocinje|sutra|veceras|\d{1,2}\. ?(?:\d{1,2}\.|sijecnj|veljac|ozujk|travnj|svibnj|lipnj|srpnj|kolovoz|rujn|listopad|studen|prosinc)))/u;
const REASONS: [RegExp, string][] = [
  [/\b(?:javni |javnog )?natjecaj\p{L}*|\bjavn\p{L}+ (?:poziv|nabav|raspra|uvid|savjetovanj)\p{L}*|\bjavni poziv/u, "natječaj ili javni poziv"],
  // "Odluka o odlasku", "Izvještaj za Akademiju" and "Zaključana soba" are a film and two plays.
  [/^(?:odluk|izvjesc|izvjestaj)\p{L}* (?:gradsk|gradonacelnik|nacelnik|zupan|ministarst|opcinsk|vijec|upravn|o (?:dodjel|izbor|imenovanj|raspis|donos|financir|sufinanc|odabir|usvaj|javn|visin|prihvat|ponist|izrad|komunaln|zakup|prodaj|utvrd|porez|proracun|nacin|uvjet))|^(?:rjesenj|izvjesc|izvjestaj)\p{L}* (?:o|s|sa) |^zakljuc(?:ak|ci|ke)(?!\p{L})|^(?:pravilnik|obavijest|priopcenj|zapisnik)\p{L}*|^plan nabave|^poziv na (?:sjednic|dostav)|\bsjednic\p{L}* (?:gradsk|opcinsk|zupanijsk)\p{L}* (?:vijec|skupstin)|\bvijec\p{L}* sazva\p{L}* |\bizbor\p{L}* (?:clanova|ravnatel|predsjedni)|\braspisivanj|^plan obilaska|^poziv (?:na |za )?\d+\. ?(?:sj(?!\p{L})|sjednic)|\bbespovratn\p{L}* sredst|\bodvoz\p{L}* (?:\p{L}+ )?(?:otpad|smec)/u, "službena obavijest"],
  [/^cestitk|^cestit |^sret(?:an|na|no|ni) (?:i |vam |svim )*(?:blagoslovljen|nov|bozic|uskrs|blagdan|praznik|dan |katolick|pravoslavn)|^blagoslovljen|\bcestitka (?:gradonacelni|nacelni|zupan|predsjedni|biskup|ravnatel)/, "čestitka"],
  [/\biskaznic|\bclanarin|\bclanstv|^pretplat|\b(?:upis|prodaj|obnov)\p{L}* pretplat|^krecu upisi(?! u (?:\p{L}+ )?(?:skol|tecaj|radionic))/u, "članstvo ili pretplata"],
  [/\bradno vrijeme|\bzatvoren\p{L}* (?:za|do|zbog)|\bneradn|\b(?:trgovin|trgovack|ducan|ljekarn|restoran|kafic|ugostitelj)\p{L}* (?:\p{L}+ ){0,6}(?:rade|raditi)(?!\p{L})/u, "radno vrijeme"],
  [/\bgdje i kada\b|\bsto (?:sve )?(?:nas )?ceka\b|\bpregled (?:dogadanj|dogadaj|manifestacij)|\bkalendar (?:dogadanj|dogadaj|manifestacij)|^(?:dogadanja|dogadaji|manifestacije|najave)(?: (?:u|na) .*)?$|\bvelika dogadanja\b|^(?:(?:tradicij|blagdansk|bozicn|novogodisnj|adventsk)\p{L}* |i )+(?:dogadanja|manifestacije|priredbe)$/u, OVERVIEW],
  [/^rezultat|^pobjedni(?:k|ca|ci|ce) \p{L}|^odrzan[aoie]?(?!\p{L})|^zavrsi(?:o|la|lo|li|le)(?!\p{L})|^uspjesno (?:odrz|zavrs|proved|realiz)|^(?:foto|video) ?galer|^u slikama|^dodijeljen[aeio]?(?!\p{L})|(?<!\b(?:bi(?:ti|t ce)|ce|je li) )\bodrzan[aoie]?(?!\p{L})/u, REPORT],
  [/^trazite .*(?:partner|ponud|rjesenj|posao)/, "oglas"],
];

/** Whether a title names something that is held: "Koncert klape", and not "nova godina donosi velike akcije". */
export const saysHeld = (title: string) => HELD.test(fold(title).replace(/\bakcij\p{L}*/gu, ""));

/** A call for applications stays one even when it is for an award: "Natječaj za dodjelu stipendija". "Izložba radova s natječaja za dodjelu nagrada" is held. */
const APPLY = /\bnatjecaj\p{L}* za (?:dodjel|zakup|prodaj|prijem|prijam|upis|izbor|financiranj|sufinanciranj)/u;

/** "Božićni koncerti": all of a town's, until the entry gives an hour of its own. */
const SEVERAL = /^(?:(?:tradicij|blagdansk|bozicn|novogodisnj|adventsk)\p{L}* |i )+koncerti$/u;

/** Why an entry is not an event, or null when it may be one. `timed`: it gives a day and an hour. */
export function notAnEvent(title: string, timed = false): string | null {
  const text = fold(title);
  if (LABEL.test(text)) return "natpis stranice";
  if (AFTERWARDS.test(text)) return REPORT;
  if (!timed && SEVERAL.test(text)) return OVERVIEW;
  const call = APPLY.exec(text);
  if (call && !HELD.test(text.slice(0, call.index))) return REASONS[0][1];
  for (const reason of REASONS) if (reason[0].test(text) && (reason[1] === OVERVIEW || !HELD.test(text.replace(/\bradn\p{L}*|\bo (?:dodjel|predstavljanj)\p{L}*/gu, "")))) return reason[1];
  return null;
}
