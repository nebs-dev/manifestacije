import { parseZagrebWallTime } from "../common/zagreb-time";
import { readDateField } from "./date-field";

/**
 * A cinema's programme: a day, and under it an hour and a film per line. Each
 * line is one screening; the day's programme as a whole is no event.
 */
export type Screening = { title: string; startsAt: string; minutes?: number; hall?: string };

const LINE = /^([01]?\d|2[0-3])[:.]([0-5]\d)\s*(?:h|sati)?\s*[-–—|]?\s*(\p{L}.{1,200}|\d.{2,200})$/u;
const LENGTH = /\s*\(\s*(\d{2,3})\s*min\.?\s*\)\s*$/i;
/** "SINK", "3D", "TITL": how it is shown, not what. */
const VERSION = /\s+(?:SINK(?:RONIZIRANO)?|TITL|2D|3D|4DX|IMAX)\.?$/;
const HALL = /^(kino klub|kino urania)\s*:\s*/i;
const SERIES = /^(?:dje[cč]ja matineja|filmski ponedjeljak|cinema4youth)\s*:\s*/i;

/** "Dina: Treći Dio- Dune: Part 3": the Croatian name stands before the original one. */
export function filmTitle(raw: string): string {
  let title = raw.trim();
  for (let before = ""; before !== title;) { before = title; title = title.replace(VERSION, "").trim(); }
  // "Harry Potter - Kamen mudraca" is one name; only what reads as an English original is cut off.
  const cut = /(?<=[\p{L}\d])-\s(?!.*[\p{L}\d]-\s)|\s[-–]\s(?!part|chapter|vol)(?=(?:.*\s)?(?:the|of|and|part|movie|chapter)(?:\s|$))/iu.exec(title);
  const own = cut && cut.index > 2 ? title.slice(0, cut.index) : title;
  return own.replace(/[\s–-]+$/, "").trim() || title;
}

/** `day` is given when the text is one day's programme and says so elsewhere. */
export function readSchedule(text: string, { day, now = new Date() }: { day?: string; now?: Date } = {}): Screening[] {
  let on = day;
  const found: Screening[] = [];
  for (const line of text.split("\n").map((part) => part.trim()).filter(Boolean)) {
    const heading = readDateField(line, now);
    if (heading) { on = heading.until || heading.time ? undefined : heading.day; continue; }
    const match = LINE.exec(line);
    if (!match || !on) continue;
    const minutes = Number(LENGTH.exec(match[3])?.[1]) || undefined;
    let rest = match[3].replace(LENGTH, "").trim();
    const hall = HALL.exec(rest)?.[1];
    rest = rest.replace(HALL, "").replace(SERIES, "");
    const startsAt = parseZagrebWallTime(on, `${match[1].padStart(2, "0")}:${match[2]}`);
    if (startsAt) found.push({ title: filmTitle(rest), startsAt, ...(minutes ? { minutes } : {}), ...(hall ? { hall } : {}) });
  }
  // A running length is what makes a list of hours a cinema's programme rather than a day's agenda.
  return found.length && found.filter((item) => item.minutes).length >= found.length / 2 ? found : [];
}

/** "REŽIJA: …, ŽANR: …, TRAJANJE FILMA: 98 min": what is told of a film. A play has a director, a genre and a length too, but no cinema and no genre of the screen. */
export function tellsOfFilm(text: string): boolean {
  return /trajanje filma\s*:/i.test(text) || [/(?<!\p{L})(?:film|kin[oaeu](?!\p{L})|projekcij|sinkroniz|titl|akcij|triler|horor|animira|fantastik)/iu, /(?<!\p{L})[zž]anr\s*:/iu, /(?<!\p{L})re[zž]ija\s*:/iu, /(?<!\p{L})trajanje\s*:\s*\d{2,3}\s*min/iu].every((said) => said.test(text));
}

/** What a page says beside its programme: its lines without the screenings, the days above them, the days it is closed and the span of it all. */
export function besideSchedule(lines: string[], now = new Date()): string[] {
  return lines.filter((line, index) => !LINE.test(line) && !(readDateField(line, now) && (LINE.test(lines[index + 1] ?? "") || /\bne radi\b/i.test(lines[index + 1] ?? "") || /program$/i.test(lines[index - 1] ?? ""))));
}

/** "Kino Urania – Subota, 26. prosinca 2026.", "CineStar Osijek [24.-30.12.2026.] [program]": the name of a cinema and a date, and no film. */
export function isCinemaProgramme(title: string): boolean {
  const notes = title.match(/\[[^\]]*\]|\([^)]*\)/g)?.join(" ") ?? "";
  const rest = title.replace(/\[[^\]]*\]|\([^)]*\)/g, " ").toLowerCase().replace(/^\s*(?:kino|cinestar|kinematografi|cineplexx)(?:\s+(?!klub)\p{L}+)?(?:\s*&\s*kino klub)?(?=$|[\s:–-])/u, "\u0000");
  if (!rest.startsWith("\u0000")) return false;
  const said = rest.slice(1).replace(/^[-–—:|,\s]+|[-–—:|,\s]+$/g, "");
  if (!said) return /program|\d/i.test(notes);
  return /^(?:tjedni\s+)?(?:program|raspored|repertoar)\p{L}*$/u.test(said) || readDateField(said) !== null;
}
