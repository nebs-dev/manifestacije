import { Transform, Type } from "class-transformer";
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsInt, IsOptional, IsString, MaxLength, Min, ValidateNested } from "class-validator";
import { MAX_SCREENSHOTS_PER_REQUEST, ScreenshotInputDto } from "../ai-parser/screenshot.dto";
import { CandidateOverrideDto } from "../admin/admin.dto";
import { IsSafeHttpUrl } from "../common/safe-url";
import { OrganizerEventDto } from "../organizers/organizer.dto";

/** Multipart fields arrive as strings; a JSON array of screenshots is parsed here, anything else is left for validation to refuse. */
function parseJsonArray({ value }: { value: unknown }) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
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
  @IsOptional() @Transform(parseJsonArray) @IsArray()
  @ArrayMaxSize(MAX_SCREENSHOTS_PER_REQUEST, { message: "Najviše 4 slike po zahtjevu." })
  @ValidateNested({ each: true }) @Type(() => ScreenshotInputDto)
  screenshots?: ScreenshotInputDto[];
}

export class OrganizerIntakeItemDto {
  @Type(() => Number) @IsInt() @Min(0) candidateIndex!: number;
  @ValidateNested() @Type(() => OrganizerEventDto) event!: OrganizerEventDto;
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
