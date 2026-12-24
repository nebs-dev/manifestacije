import { plainToInstance, Transform, Type } from "class-transformer";
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsInt, IsOptional, IsString, MaxLength, Min, ValidateNested } from "class-validator";
import { MAX_SCREENSHOTS_PER_REQUEST, ScreenshotInputDto } from "../ai-parser/screenshot.dto";
import { CandidateOverrideDto } from "../admin/admin.dto";
import { IsSafeHttpUrl } from "../common/safe-url";
import { OrganizerEventDto } from "../organizers/organizer.dto";

/**
 * Multipart fields arrive as strings; a JSON array of screenshots is parsed
 * here, anything else is left for validation to refuse. The items are made
 * class instances: @Type has already run on the string by now, and the global
 * whitelist strips every field of a plain object.
 */
function parseScreenshots({ value }: { value: unknown }) {
  if (typeof value !== "string") return value;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? plainToInstance(ScreenshotInputDto, parsed) : parsed;
  } catch { return value; }
}
const emptyToUndefined = ({ value }: { value: unknown }) => (typeof value === "string" && value.trim() === "" ? undefined : value);

/** Batches submitted at once. A programme beyond this is split by the person, never cut silently. */
export const MAX_BATCH_ITEMS = 60;

/**
 * Body of `POST …/ai-intake` (multipart/form-data; the PDF, if any, is the
 * `document` file). At least one of the inputs is required.
 */
export class StartIntakeDto {
  @IsOptional() @Transform(emptyToUndefined) @IsString() @IsSafeHttpUrl() @MaxLength(2000) sourceUrl?: string;
  @IsOptional() @Transform(emptyToUndefined) @IsString() @MaxLength(60_000, { message: "Tekst je predug (najviše 60.000 znakova). Pošaljite ga kao PDF." }) text?: string;
  @IsOptional() @Transform(emptyToUndefined) @IsString() @MaxLength(500) contextHint?: string;
  /** Admin only (ignored for an organizer): a forwarded e-mail's subject and sender, kept with the source as before. */
  @IsOptional() @Transform(emptyToUndefined) @IsString() @MaxLength(300) emailSubject?: string;
  @IsOptional() @Transform(emptyToUndefined) @IsString() @MaxLength(320) emailFrom?: string;
  @IsOptional() @Transform(parseScreenshots) @IsArray()
  @ArrayMaxSize(MAX_SCREENSHOTS_PER_REQUEST, { message: "Najviše 4 slike po zahtjevu." })
  @ValidateNested({ each: true }) @Type(() => ScreenshotInputDto)
  screenshots?: ScreenshotInputDto[];
}

export class OrganizerIntakeItemDto {
  @Type(() => Number) @IsInt() @Min(0) candidateIndex!: number;
  @ValidateNested() @Type(() => OrganizerEventDto) event!: OrganizerEventDto;
  /** The person ticked "Potvrđujem datum" for a date the source did not confirm. */
  @IsOptional() @IsBoolean() dateConfirmed?: boolean;
}

export class OrganizerIntakeSubmitDto {
  @IsArray() @ArrayMinSize(1, { message: "Odaberite barem jedan događaj." }) @ArrayMaxSize(MAX_BATCH_ITEMS)
  @ValidateNested({ each: true }) @Type(() => OrganizerIntakeItemDto)
  items!: OrganizerIntakeItemDto[];
}

export class AdminIntakeItemDto {
  @Type(() => Number) @IsInt() @Min(0) candidateIndex!: number;
  @IsOptional() @ValidateNested() @Type(() => CandidateOverrideDto) candidate?: CandidateOverrideDto;
}

export class AdminIntakeSubmitDto {
  @IsArray() @ArrayMinSize(1, { message: "Odaberite barem jedan događaj." }) @ArrayMaxSize(MAX_BATCH_ITEMS)
  @ValidateNested({ each: true }) @Type(() => AdminIntakeItemDto)
  items!: AdminIntakeItemDto[];
  /** Publish now; otherwise the events wait in review. */
  @IsOptional() @IsBoolean() publish?: boolean;
  /** The organizer the events are attributed to; the source's or the parsed organizer otherwise. */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) organizerId?: number;
}

export class IgnoreIntakeCandidatesDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(MAX_BATCH_ITEMS) @IsInt({ each: true }) @Min(0, { each: true }) @Type(() => Number)
  candidateIndexes!: number[];
}

/**
 * Body of `POST admin/event-sources/:id/shared-fields`: values shared by the
 * selected candidates. Blank values change nothing; `overwrite` replaces a
 * candidate's own different value, which is otherwise reported and kept.
 */
export class SharedFieldsDto {
  @IsArray() @ArrayMinSize(1, { message: "Odaberite barem jedan događaj." }) @ArrayMaxSize(200)
  @Type(() => Number) @IsInt({ each: true }) @Min(0, { each: true })
  candidateIndexes!: number[];
  @IsOptional() @IsString() @MaxLength(120) city?: string;
  @IsOptional() @IsString() @MaxLength(200) venueName?: string;
  @IsOptional() @IsString() @MaxLength(300) address?: string;
  @IsOptional() @IsString() @MaxLength(80) category?: string;
  @IsOptional() @IsBoolean() isFree?: boolean;
  @IsOptional() @IsString() @MaxLength(200) priceText?: string;
  @IsOptional() @Transform(emptyToUndefined) @IsString() @IsSafeHttpUrl() @MaxLength(2000) ticketUrl?: string;
  @IsOptional() @Transform(emptyToUndefined) @IsString() @IsSafeHttpUrl() @MaxLength(2000) sourceUrl?: string;
  @IsOptional() @IsBoolean() overwrite?: boolean;
}

/** The event a person completed by hand from an AI-first source. */
export class LinkManualEventDto {
  @Type(() => Number) @IsInt() @Min(1) eventId!: number;
}
