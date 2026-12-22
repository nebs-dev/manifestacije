import { Body, Controller, Get, Header, Post, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { Type } from "class-transformer";
import { IsInt, Min } from "class-validator";
import { Roles } from "../auth/auth.decorators";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { ContentQualityService } from "./content-quality.service";

export class DismissDuplicatePairDto {
  @IsInt() @Min(1) @Type(() => Number) eventAId!: number;
  @IsInt() @Min(1) @Type(() => Number) eventBId!: number;
}

@Controller("admin/content-quality")
@UseGuards(JwtAuthGuard)
@Roles(UserRole.ADMIN)
export class AdminContentQualityController {
  constructor(private readonly quality: ContentQualityService) {}

  @Get() @Header("Cache-Control", "private, no-store") report() { return this.quality.report(); }

  @Post("duplicates/dismiss") dismiss(@Body() dto: DismissDuplicatePairDto) { return this.quality.dismissPair(dto.eventAId, dto.eventBId); }
}
