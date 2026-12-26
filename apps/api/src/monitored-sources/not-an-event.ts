/**
 * What an events page also carries and no visitor can attend: a tender, a
 * decision, a greeting, a membership offer, an overview of other events. Read
 * from the title alone, and only where nothing in it says that something is
 * also held ("Izložba radova s natječaja").
 */
const fold = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/gi, "d").toLowerCase().replace(/\s+/g, " ").trim();

const HELD = /\b(?:koncert|predstav(?!nik|nic)|izlozb|radionic|predavanj|festival|turnir|utrk|projekcij|premijer|dodjel|svecan|promocij|tribin|sajam|smotr|docek|vecer|akcij|otvorenj|susret|jaslic|natjecanj|kviz|matinej|priredb|maskenbal|proslav|karneval|druzenj|igrokaz)/;
const OVERVIEW = "pregled drugih događanja";
const REASONS: [RegExp, string][] = [
  [/\b(?:javni |javnog )?natjecaj\p{L}*|\bjavn\p{L}+ (?:poziv|nabav|raspra|uvid|savjetovanj)\p{L}*|\bjavni poziv/u, "natječaj ili javni poziv"],
  // "Odluka o odlasku", "Izvještaj za Akademiju" and "Zaključana soba" are a film and two plays.
  [/^(?:odluk|izvjesc|izvjestaj)\p{L}* (?:gradsk|gradonacelnik|nacelnik|zupan|ministarst|opcinsk|vijec|upravn|o (?:dodjel|izbor|imenovanj|raspis|donos|financir|sufinanc|odabir|usvaj|javn|visin|prihvat|ponist|izrad|komunaln|zakup|prodaj|utvrd|porez|proracun|nacin|uvjet))|^(?:rjesenj|izvjesc|izvjestaj)\p{L}* (?:o|s|sa) |^zakljuc(?:ak|ci|ke)(?!\p{L})|^(?:pravilnik|obavijest|priopcenj|zapisnik)\p{L}*|^plan nabave|^poziv na (?:sjednic|dostav)|\bizbor\p{L}* (?:clanova|ravnatel|predsjedni)|\braspisivanj/u, "službena obavijest"],
  [/^cestitk|^cestit |^sret(?:an|na|no|ni) (?:i |vam |svim )*(?:blagoslovljen|nov|bozic|uskrs|blagdan|praznik|dan |katolick|pravoslavn)|^blagoslovljen/, "čestitka"],
  [/\biskaznic|\bclanarin|\bclanstv|^pretplat|\b(?:upis|prodaj|obnov)\p{L}* pretplat/u, "članstvo ili pretplata"],
  [/\bradno vrijeme|\bzatvoren\p{L}* (?:za|do|zbog)|\bneradn/u, "radno vrijeme"],
  [/\bgdje i kada\b|\bsto (?:sve )?(?:nas )?ceka\b|\bpregled (?:dogadanj|dogadaj|manifestacij)|\bkalendar (?:dogadanj|dogadaj|manifestacij)|^(?:dogadanja|dogadaji|manifestacije|najave)(?: (?:u|na) .*)?$/, OVERVIEW],
  [/^rezultat|^pobjedni(?:k|ca|ci|ce) \p{L}|^odrzan[aoie]?(?!\p{L})|^zavrsi(?:o|la|lo|li|le)(?!\p{L})|^uspjesno (?:odrz|zavrs|proved|realiz)|^(?:foto|video) ?galer|^u slikama/u, "izvještaj o održanom"],
];

/** A call for applications stays one even when it is for an award: "Natječaj za dodjelu stipendija". "Izložba radova s natječaja za dodjelu nagrada" is held. */
const APPLY = /\bnatjecaj\p{L}* za (?:dodjel|zakup|prodaj|prijem|prijam|upis|izbor|financiranj|sufinanciranj)/u;

/** Why an entry is not an event, or null when it may be one. */
export function notAnEvent(title: string): string | null {
  const text = fold(title);
  const call = APPLY.exec(text);
  if (call && !HELD.test(text.slice(0, call.index))) return REASONS[0][1];
  for (const reason of REASONS) if (reason[0].test(text) && (reason[1] === OVERVIEW || !HELD.test(text.replace(/\bradn\p{L}*|\bo (?:dodjel|predstavljanj)\p{L}*/gu, "")))) return reason[1];
  return null;
}
