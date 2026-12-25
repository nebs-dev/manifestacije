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
const ENTRY_WORD = /ulaz|cijen|kart[aeu]|kotizacij|upisnin/i;
const FREE = /(?:ulaz|sudjelovanje|prisustvovanje)\s+(?:je\s+|su\s+)?(?:slobod(?:an|no)|besplat(?:an|no))|(?:slobodan|besplatan)\s+ulaz|bez\s+naplate(?:\s+ulaza)?/i;
const PARTLY_FREE = /(?:besplat|slobod)\w*[^.\n]{0,30}\b(?:za|do(?!\s+popunj))\b/i;
const NOT_FREE = /\bnije\s+(?:slobod|besplat)/i;
const PLACE_LABEL = /(?:📍|\b(?:adresa|lokacija|mjesto(?: održavanja| odrzavanja)?)\s*:)\s*([^\n]{3,140})/giu;

const sentence = (text: string, index: number) => {
  const from = Math.max(text.lastIndexOf("\n", index), text.lastIndexOf(". ", index) + 1, -1) + 1;
  const ends = [text.indexOf("\n", index), text.indexOf(". ", index)].filter((at) => at > index);
  return text.slice(from, ends.length ? Math.min(...ends) + 1 : text.length).trim().slice(0, 200);
};
const only = <T>(facts: Fact<T>[], key: (value: T) => string = String): Fact<T> | undefined =>
  new Set(facts.map((fact) => key(fact.value))).size === 1 ? facts[0] : undefined;

export function factsIn(source: string | null | undefined): Facts {
  const text = plainText(source);
  if (!text) return {};
  const facts: Facts = {};

  const amounts = [...text.matchAll(MONEY)].map((match) => ({ value: `${match[1].replace(",", ".").replace(/\.0+$/, "").replace(".", ",")} €`, evidence: sentence(text, match.index!) }));
  const price = only(amounts);
  if (price && ENTRY_WORD.test(price.evidence)) {
    facts.priceText = price;
    facts.isFree = { value: false, evidence: price.evidence };
  }
  const free = FREE.exec(text);
  if (free && !amounts.length && !NOT_FREE.test(text)) {
    const evidence = sentence(text, free.index);
    if (!PARTLY_FREE.test(evidence)) facts.isFree = { value: true, evidence };
  }

  const links = [...text.matchAll(URL_IN_TEXT)].flatMap((match) => {
    const value = safeHttpUrlOrUndefined(match[0].replace(/[.,;:!?]+$/, ""));
    return value ? [{ value, evidence: sentence(text, match.index!) }] : [];
  });
  const isTicket = (fact: Fact) => { try { return TICKET_HOSTS.test(new URL(fact.value).hostname); } catch { return false; } };
  const ticket = only(links.filter((fact) => isTicket(fact) || /ulaznic|kart[aeu]\b/i.test(fact.evidence)));
  if (ticket) facts.ticketUrl = ticket;
  const link = only(links.filter((fact) => fact.value !== ticket?.value && !isTicket(fact)));
  if (link) facts.link = link;

  const labels = [...text.matchAll(PLACE_LABEL)].map((match) => ({ value: match[1].split(/\s[|•·]\s|(?:\s{2,})|[🕐-🕧⏰📅🎟]/u)[0].replace(/[.\s]+$/, "").trim(), evidence: match[0].trim() })).filter((fact) => fact.value.length > 2);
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
