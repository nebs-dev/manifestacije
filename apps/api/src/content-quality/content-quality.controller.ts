import { Body, Controller, Get, Header, Param, ParseIntPipe, Post, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { Type } from "class-transformer";
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, MaxLength, Min, ValidateNested } from "class-validator";
import { CurrentUser, Roles } from "../auth/auth.decorators";
import { AuthUser } from "../auth/auth.types";
import { TrackWorkflow } from "../observability/workflow-events";
import { adminChannel } from "../observability/workflow-descriptions";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { EnrichmentService, offeredBy } from "../enrichment/enrichment.service";
import { ContentQualityService } from "./content-quality.service";

export class DismissDuplicatePairDto {
  @IsInt() @Min(1) @Type(() => Number) eventAId!: number;
  @IsInt() @Min(1) @Type(() => Number) eventBId!: number;
}

export class ArchiveDuplicateDto {
  @IsInt() @Min(1) @Type(() => Number) keepId!: number;
  @IsInt() @Min(1) @Type(() => Number) archiveId!: number;
}

export class DismissIssueDto {
  @IsInt() @Min(1) @Type(() => Number) eventId!: number;
  @IsString() @MaxLength(40) code!: string;
  @IsString() @MaxLength(64) fingerprint!: string;
}

export class FixIssueDto {
  @IsInt() @Min(1) @Type(() => Number) eventId!: number;
  @IsIn(["placeholder_slug", "exhibition_timed"]) code!: string;
}

/** What a person was about to enter as a new event, offered to the one that exists. */
export class FillEventDto {
  @IsOptional() @IsString() @MaxLength(20_000) description?: string;
  @IsOptional() @IsBoolean() isFree?: boolean;
  @IsOptional() @IsString() @MaxLength(500) priceText?: string;
  @IsOptional() @IsString() @MaxLength(2000) ticketUrl?: string;
  @IsOptional() @IsString() @MaxLength(2000) sourceUrl?: string;
  @IsOptional() @IsString() @MaxLength(2000) imageUrl?: string;
  @IsOptional() @IsString() @MaxLength(300) venueName?: string;
  @IsOptional() @IsString() @MaxLength(300) address?: string;
}

export class FillFromCandidateDto {
  @IsInt() @Min(1) @Type(() => Number) sourceId!: number;
  @IsInt() @Min(0) @Type(() => Number) candidateIndex!: number;
  /** The card as the editor left it, which outranks what was read. */
  @IsOptional() @ValidateNested() @Type(() => FillEventDto) candidate?: FillEventDto;
}

@Controller("admin/content-quality")
@UseGuards(JwtAuthGuard)
@Roles(UserRole.ADMIN)
export class AdminContentQualityController {
  constructor(private readonly quality: ContentQualityService, private readonly enrichment: EnrichmentService) {}

  @Get() @Header("Cache-Control", "private, no-store") report() { return this.quality.report(); }

  @Post("duplicates/dismiss") dismiss(@Body() dto: DismissDuplicatePairDto) { return this.quality.dismissPair(dto.eventAId, dto.eventBId); }

  @Post("duplicates/archive") @TrackWorkflow("duplicate_archived", { describe: adminChannel })
  archive(@CurrentUser() user: AuthUser, @Body() dto: ArchiveDuplicateDto) { return this.quality.archiveDuplicate(dto, user.id); }

  @Post("issues/dismiss") @TrackWorkflow("quality_issue_dismissed", { describe: adminChannel }) dismissIssue(@CurrentUser() user: AuthUser, @Body() dto: DismissIssueDto) { return this.enrichment.dismissIssue(dto.eventId, dto.code, dto.fingerprint, user.id); }

  @Post("issues/fix") @TrackWorkflow("quality_issue_fixed", { describe: adminChannel }) fixIssue(@CurrentUser() user: AuthUser, @Body() dto: FixIssueDto) { return this.enrichment.fix(dto.eventId, dto.code, user.id); }

  @Post("suggestions/:id/accept") @TrackWorkflow("quality_suggestion_accepted", { describe: adminChannel }) accept(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number) { return this.enrichment.accept(id, user.id); }

  @Post("suggestions/:id/refuse") @TrackWorkflow("quality_suggestion_refused", { describe: adminChannel }) refuse(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number) { return this.enrichment.refuse(id, user.id); }

  @Post("events/:id/fill") @TrackWorkflow("event_completed", { describe: adminChannel }) fill(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number, @Body() dto: FillEventDto) {
    return this.enrichment.fill(id, offeredBy(dto), { source: "entry", userId: user.id });
  }

  @Post("events/:id/fill-from-candidate") @TrackWorkflow("event_completed", { describe: adminChannel }) fillFromCandidate(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number, @Body() dto: FillFromCandidateDto) {
    return this.enrichment.fillFromCandidate(dto.sourceId, dto.candidateIndex, id, user.id, dto.candidate);
  }
}
