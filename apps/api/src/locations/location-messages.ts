import type { LocationResolution } from "@prisma/client";

/** Waits between tries after a provider failure. When they run out a person is told, and the place is still tried weekly. */
export const RETRY_MINUTES = [5, 30, 120, 360, 1440, 1440, 1440];
export const LATER_RETRY_MINUTES = 7 * 1440;

/** Why a place is not on the map, in the operator's words, and whether it is theirs to settle. */
export type LocationState = { status: "pending" | "retrying" | "ambiguous" | "not_found" | "not_searched" | "insufficient" | "failed"; automatic: boolean; message: string };

const REASONS: Record<string, string> = {
  other_town: "Pronađeno je samo istoimeno mjesto u drugom gradu. Provjerite grad i adresu.",
  name_differs: "Pronađeno je slično mjesto, ali se naziv ne podudara. Potvrdite lokaciju ili upišite točnu adresu.",
  several_places: "Više mjesta odgovara ovom nazivu. Odaberite pravo ili upišite ulicu i kućni broj.",
  address_differs: "Mjesto je pronađeno, ali na drugoj adresi od upisane. Provjerite adresu ili odaberite mjesto na karti.",
  no_house_number: "Ulica postoji, ali kućni broj nije pronađen. Provjerite broj ili odaberite mjesto na karti.",
  long_street: "Ulica je predugačka za točnu oznaku. Dodajte kućni broj ili naziv mjesta.",
  not_found: "Mjesto nije pronađeno. Upišite ulicu i kućni broj ili službeni naziv mjesta.",
  rolled_back: "Automatski upisana lokacija je povučena. Odaberite mjesto ručno.",
};

export function locationState(row: Pick<LocationResolution, "status" | "reason" | "attempts"> | null | undefined, locatable: boolean): LocationState {
  if (!locatable) return { status: "insufficient", automatic: false, message: "Nema dovoljno podataka: upišite grad te adresu ili naziv mjesta." };
  if (!row) return { status: "not_searched", automatic: false, message: "Lokacija još nije tražena. Otvorite događaj i spremite ga, pa će je sustav potražiti." };
  if (row.status === "AMBIGUOUS") return { status: "ambiguous", automatic: false, message: REASONS[row.reason ?? ""] ?? REASONS.name_differs };
  if (row.status === "NO_RESULT") return { status: "not_found", automatic: false, message: REASONS[row.reason ?? ""] ?? REASONS.not_found };
  if (row.status === "PROVIDER_ERROR") {
    return row.attempts <= RETRY_MINUTES.length
      ? { status: "retrying", automatic: true, message: "Karta trenutačno nije odgovorila. Sustav će pokušati ponovno; ne trebate ništa učiniti." }
      : { status: "failed", automatic: false, message: "Ni nakon više pokušaja karta nije odgovorila. Sustav pokušava i dalje, a mjesto možete odabrati i ručno." };
  }
  return { status: "pending", automatic: true, message: "Sustav upravo određuje lokaciju; ne trebate ništa učiniti." };
}
