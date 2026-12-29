import { plainText } from "../common/rich-text";
import { safeHttpUrlOrUndefined } from "../common/safe-url";
import { streetOf } from "../locations/place";

/**
 * Facts a text states about its event in so many words: the price, a free
 * entry, a ticket link, a labelled place. Each comes with the words it was
 * read from. A text that states two different values states none: which one
 * holds is a question for a person, never a pick of ours.
 */
export type Fact<T = string> = { value: T; evidence: string };
export type Facts = {
  isFree?: Fact<boolean>; priceText?: Fact; ticketUrl?: Fact; link?: Fact; address?: Fact; venueName?: Fact;
};

const TICKET_HOSTS = /(?:^|\.)(?:entrio\.hr|ulaznice\.hr|eventim\.hr|mojekarte\.hr|core-event\.co|kupiulaznice\.hr|adriaticket\.com|ticketshop\.hr|blitzticket\.com|karte\.hr|ulaznice\.\S+)$/i;
const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"')\]]+/gi;
const MONEY = /(\d{1,4}(?:[.,]\d{1,2})?)\s?(?:€|eur(?:a|o|i)?\b)/gi;
/** Only what stands right before the amount says what it buys: "Ulaznica 5 €", "Cijena: 5 €". */
const ENTRY_BEFORE = /(?:(?:^|[^\p{L}])(?:ulaznic\p{L}*|ulaz|kart[aeu]|upad)(?![\p{L}])[^.\n\d]{0,30}|(?:^|\n)\W*cijen[ae]\s*:?\s*)$/iu;
/** A range, a lowest price, a price for some, or what else a ticket is worth: true, and not the price. "Po cijeni od 20 eura" is one. */
const NOT_ONE_PRICE = /(?:\d\s*(?:€|eur)?\s*[-–—/]|(?:^|\s)(?:(?<!\bcijeni\s)od|do|preko|iznad|oko))\s*$/i;
/** "80 eura po osobi", "10 EUR po djetetu za jedan dan": what one pays, and for how much of it. */
const PER_HEAD = /^\s*(po\s+(?:osobi|djetetu|sudioniku|polazniku)(?:\s+(?:za\s+jedan\s+dan|na\s+dan|dnevno))?)(?!\p{L})/iu;
/** What one may hire, park or taste beside the event. */
const BESIDE_ENTRY = /najam|najm|unajm|iznajm|posu[dđ]|parki|degustacij/i;
/** A meal or a bed named right before the sum is what the sum is for. "Večer" is an evening. */
const BOARD_BEFORE = /(?<!\p{L})(?:ve[cč]er[aeu]|ru[cč]ak|doru[cč]ak|no[cć]enje|smje[sš]taj)(?!\p{L})[^.;\n]{0,30}$/iu;
const NOT_ENTRY = /nagrad|\bfond|popust|kaucij|vrijednost|kotizacij|bon\b/i;
const OTHER_MONEY = /vrijednost|uključ|nagrad|\bfond|popust|kaucij|član|djec|umirov|student|učeni|grup|ekip|pretprodaj/i;
const FREE = /(?:ulaz|sudjelovanje|prisustvovanje)\s+(?:je\s+|su\s+)?(?:slobod(?:an|no)|besplat(?:an|no))|(?:slobodan|besplatan)\s+ulaz|bez\s+naplate(?:\s+ulaza)?/i;
const PARTLY_FREE = /(?:besplat|slobod)\p{L}*[^.\n]{0,30}(?<!\p{L})(?:za(?!\s+(?:sve|sva|svih|javnost|gra[đd]an\p{L}*)(?:\s+(?:sve|posjetitelj|gra[đd]an|zainteresiran|uzrast|dob)\p{L}*)*\s*(?:$|[.,;:!?()\n–-]|(?:uz|i|te|na|u)(?!\p{L})))|do(?!\s+popunj))(?!\p{L})/iu;
/** "Za djecu je ulaz besplatan", "odrasli plaćaju": free for some. */
const FREE_FOR_SOME = /(?:^|[^\p{L}])za\s+[^,.;:\n]{2,40}$/iu;
const PAID_ELSEWHERE = /pla[ćc]a(?:ju|nje|te)?(?!\p{L})|napla[ćc]uje/iu;
const NOT_FREE = /\bnije\s+(?:slobod|besplat)/i;
const NO_PLACE_YET = /^(?:uskoro|naknadno|online|bit će|tba\b|nepoznat)/i;
const PLACE_LABEL = /(?:📍|\b(?:adresa|lokacija|mjesto(?: održavanja| odrzavanja)?)\s*:)\s*([^\n]{3,140})/giu;

const sentence = (text: string, index: number) => {
  const stop = text.lastIndexOf(". ", index);
  const from = Math.max(text.lastIndexOf("\n", index) + 1, stop < 0 ? 0 : stop + 2);
  const ends = [text.indexOf("\n", index), text.indexOf(". ", index)].filter((at) => at > index);
  return text.slice(from, ends.length ? Math.min(...ends) + 1 : text.length).trim().slice(0, 200);
};
const only = <T>(facts: Fact<T>[], key: (value: T) => string = String): Fact<T> | undefined =>
  new Set(facts.map((fact) => key(fact.value))).size === 1 ? facts[0] : undefined;

export function factsIn(source: string | null | undefined): Facts {
  const text = plainText(source);
  if (!text) return {};
  const facts: Facts = {};

  const money = [...text.matchAll(MONEY)];
  const before = (index: number) => text.slice(Math.max(0, index - 60), index);
  const amounts = money.map((match) => ({ value: `${match[1].replace(",", ".").replace(/\.0+$/, "").replace(".", ",")} €`, evidence: sentence(text, match.index!) }));
  const stated = amounts.filter((_amount, index) => ENTRY_BEFORE.test(before(money[index].index!)));
  const price = only(amounts) && stated[0];
  const free = FREE.exec(text);
  const perHead = money.map((match) => PER_HEAD.exec(text.slice(match.index! + match[0].length, match.index! + match[0].length + 60))?.[1].toLowerCase().replace(/\s+/g, " "));
  const units = new Set(perHead.filter(Boolean)), headed = perHead.findIndex(Boolean);
  if (only(amounts) && units.size === 1 && !free && !amounts.some((amount) => NOT_ENTRY.test(amount.evidence) || BESIDE_ENTRY.test(amount.evidence)) && !money.some((match) => NOT_ONE_PRICE.test(before(match.index!)) || BOARD_BEFORE.test(before(match.index!)))) {
    facts.priceText = { value: `${amounts[headed].value} ${perHead[headed]}`, evidence: amounts[headed].evidence };
    facts.isFree = { value: false, evidence: amounts[headed].evidence };
  } else if (price && !free && !amounts.some((amount) => OTHER_MONEY.test(amount.evidence)) && !money.some((match) => NOT_ONE_PRICE.test(before(match.index!)))) {
    facts.priceText = price;
    facts.isFree = { value: false, evidence: price.evidence };
  }
  // Free entry and a sum in one text: the sum is for something, and we cannot tell what.
  if (free && !amounts.length && !NOT_FREE.test(text)) {
    const evidence = sentence(text, free.index);
    if (!PARTLY_FREE.test(evidence) && !FREE_FOR_SOME.test(before(free.index)) && !PAID_ELSEWHERE.test(text)) facts.isFree = { value: true, evidence };
  }

  const links = [...text.matchAll(URL_IN_TEXT)].flatMap((match) => {
    const value = safeHttpUrlOrUndefined(match[0].replace(/[.,;:!?]+$/, ""));
    return value ? [{ value, evidence: sentence(text, match.index!), tickets: /ulaznic\p{L}*[^.,;\n]{0,30}$/iu.test(before(match.index!)) }] : [];
  });
  const isTicket = (fact: Fact) => { try { return TICKET_HOSTS.test(new URL(fact.value).hostname); } catch { return false; } };
  const ticket = only(links.filter((fact) => isTicket(fact) || fact.tickets));
  if (ticket) facts.ticketUrl = { value: ticket.value, evidence: ticket.evidence };
  const link = only(links.filter((fact) => fact.value !== ticket?.value && !isTicket(fact)));
  if (link) facts.link = { value: link.value, evidence: link.evidence };

  const labels = [...text.matchAll(PLACE_LABEL)].map((match) => ({ value: match[1].split(/\s[|•·]\s|(?:\s{2,})|[🕐-🕧⏰📅🎟]/u)[0].replace(/[.\s]+$/, "").replace(/^([^()]*)\)$/, "$1").trim(), evidence: match[0].trim() })).filter((fact) => fact.value.length > 2 && !NO_PLACE_YET.test(fact.value));
  const label = only(labels, (value) => value.toLowerCase());
  if (label) {
    const parts = label.value.split(",").map((part) => part.trim()).filter(Boolean);
    const streetAt = parts.findIndex((part) => streetOf(part));
    if (streetAt >= 0) facts.address = { value: parts[streetAt], evidence: label.evidence };
    const name = parts.find((_part, index) => index !== streetAt);
    // A sentence is not a name.
    if (name && name.split(/\s+/).length <= 7) facts.venueName = { value: name, evidence: label.evidence };
  }
  return facts;
}
