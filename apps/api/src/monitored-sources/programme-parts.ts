import { sourceDates } from "../ai-parser/date-evidence";
import { FRAGMENT_CHARS, type Fragment } from "../ai-parser/discovery-reader";
import { zagrebDateKey } from "../common/zagreb-time";

/**
 * A model names at most a dozen events of one text. A season's programme has
 * more, and half of them have been. So it is cut between its days, always at
 * the same ones: from its first evening on, whatever day it is read. A part
 * whose evenings have all been is not asked about, and from the others those
 * evenings are left out; the answer is kept under the whole part, so that
 * tomorrow, with one evening less, it still counts. A text that is short
 * enough stays letter for letter what it was, and with it the answer already
 * paid for.
 */
const DAYS_IN_PART = 8;
const weekOf = (day: string) => Math.floor(Date.parse(day) / (7 * 86_400_000));
/** How many days stand after a later one, or before an earlier one, whichever is fewer: a single misplaced line is one, wherever it stands. */
function outOfOrder(days: string[]): number {
  let latest = "", earliest = "9999", after = 0, before = 0;
  for (const day of days) { if (day < latest) after += 1; else latest = day; }
  for (const day of [...days].reverse()) { if (day > earliest) before += 1; else earliest = day; }
  return Math.min(after, before);
}
/** Weeks of the calendar that begin a part of their own, fewer where evenings are far apart, none where the list goes by plays and not by days. */
const stretchOf = (sections: Section[]) => (outOfOrder(sections.map(({ day }) => day)) * 5 > sections.length ? Infinity : weekOf(sections[sections.length - 1].day) - weekOf(sections[0].day) >= sections.length / 2 ? 8 : 2);
const PART_CHARS = FRAGMENT_CHARS - 200;
/** Parts of one text that one check asks about; the next check goes on with the others. */
export const MAX_PARTS = 5;
/** Two hundred evenings and more are no programme; what is past them stays unread, and the check says so. */
const MOST_PARTS = 25;
/** A programme names its days in short lines of their own, or row after row; a story has a few of them in its sentences. */
const PROGRAMME_LINE = 120, ROWS = 6;
const OPENING_CHARS = 400;

type Section = { lines: string[]; ahead: boolean; day: string };
const referenceOf = (fragment: Fragment, now: Date) => (fragment.published ? new Date(`${fragment.published}T12:00:00Z`) : now);

/** What stands before the first day, and then each line that names a day with everything under it. */
function sectionsOf(text: string, reference: Date, now: Date): { opening: string[]; sections: Section[] } {
  const today = zagrebDateKey(now), opening: string[] = [], sections: Section[] = [];
  for (const line of text.split("\n")) {
    const days = sourceDates(line, reference);
    if (days.length) sections.push({ lines: [line], ahead: days.some((day) => day >= today), day: days[0] });
    else (sections[sections.length - 1]?.lines ?? opening).push(line);
  }
  return { opening, sections };
}
const joined = (above: string, sections: Section[]) => [above, ...sections.flatMap((section) => section.lines)].filter(Boolean).join("\n");
const aboveAll = (opening: string[]) => opening.join("\n").slice(0, OPENING_CHARS).trim();

/** A long line as pieces, cut between words. */
function inPieces(line: string, most: number): string[] {
  const pieces: string[] = [];
  let rest = line;
  while (rest.length > most) { const space = rest.lastIndexOf(" ", most), at = space > most / 2 ? space : most; pieces.push(rest.slice(0, at)); rest = rest.slice(at).trimStart(); }
  return [...pieces, rest];
}

/** The sections as the parts of a programme, cut where they would be cut on any other day. */
function groupsOf(sections: Section[], room: number): Section[][] {
  // A day longer than one part goes on in the next, under its own first line.
  const pieces = sections.flatMap(({ lines, ahead, day }) => {
    const [first, ...others] = inPieces(lines[0], room), some: string[][] = [[first]];
    for (const line of [...others, ...lines.slice(1)].flatMap((one) => inPieces(one, room / 2))) {
      if (some[some.length - 1].join("\n").length + line.length + 1 > room) some.push([lines[0].slice(0, room / 2)]);
      some[some.length - 1].push(line);
    }
    return some.map((piece): Section => ({ lines: piece, ahead, day }));
  });
  // Two weeks begin anew wherever the list does, so a site that takes down yesterday's evening moves the next cuts, not all of them.
  const groups: Section[][] = [], weeks = stretchOf(sections);
  let chars = 0;
  for (const piece of pieces) {
    const length = piece.lines.join("\n").length + 1, group = groups[groups.length - 1];
    if (!group || group.length >= DAYS_IN_PART || chars + length > room || Math.floor(weekOf(group[group.length - 1].day) / weeks) !== Math.floor(weekOf(piece.day) / weeks)) { groups.push([piece]); chars = length; } else { group.push(piece); chars += length; }
  }
  return groups;
}
const isAhead = (group: Section[]) => group.some((section) => section.ahead);

/** A programme from the first part that has an evening still to come, under what stands above them all; null where the text is no programme. */
export function programmeAhead(text: string, { published, now = new Date() }: { published?: string; now?: Date } = {}): string | null {
  const { opening, sections } = sectionsOf(text, referenceOf({ text, published }, now), now);
  if ((sections.length < ROWS && sections.filter(({ lines }) => lines[0].length <= PROGRAMME_LINE).length < 3) || !isAhead(sections)) return null;
  const above = aboveAll(opening), groups = groupsOf(sections, PART_CHARS - above.length);
  return joined(above, groups.slice(groups.findIndex(isAhead)).flat());
}

/** One text as the texts to ask about, each with what stands above the whole programme. */
export function partsOf(fragment: Fragment, now = new Date()): { parts: Fragment[]; more: boolean } {
  const { opening, sections } = sectionsOf(fragment.text, referenceOf(fragment, now), now);
  if (sections.length < 2 || !isAhead(sections) || (sections.length <= DAYS_IN_PART && fragment.text.length <= FRAGMENT_CHARS)) return { parts: [fragment], more: false };
  const above = aboveAll(opening), groups = groupsOf(sections, PART_CHARS - above.length).filter(isAhead);
  return { parts: groups.slice(0, MOST_PARTS).map((group) => ({ ...fragment, ...withoutPast(joined(above, group), joined(above, group.filter((section) => section.ahead))) })), more: groups.length > MOST_PARTS };
}
const withoutPast = (passage: string, text: string): Pick<Fragment, "text" | "passage"> => ({ text, ...(passage !== text ? { passage } : {}) });

/** A text whose answer was full, as two: the second begins with the day its first line belongs to. */
export function halvesOf(fragment: Fragment, now = new Date()): Fragment[] {
  const { passage, ...rest } = fragment, lines = (passage ?? fragment.text).split("\n"), reference = referenceOf(fragment, now);
  if (lines.length < 4) return [];
  const middle = Math.ceil(lines.length / 2) + 1, dated = (line: string) => sourceDates(line, reference).length > 0;
  const heading = dated(lines[middle]) ? [] : lines.slice(0, middle).filter(dated).slice(-1);
  return [lines.slice(0, middle), [...heading, ...lines.slice(middle)]].flatMap((half) => {
    const text = half.join("\n");
    if (passage === undefined) return [{ ...rest, text }];
    const { opening, sections } = sectionsOf(text, reference, now), ahead = sections.filter((section) => section.ahead);
    return ahead.length ? [{ ...rest, ...withoutPast(text, joined(opening.join("\n"), ahead)) }] : [];
  });
}
