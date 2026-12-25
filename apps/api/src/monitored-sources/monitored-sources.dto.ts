import { IsBoolean, IsEnum, IsInt, IsOptional, IsString, IsUrl, MaxLength, Min, MinLength } from "class-validator";
import { MonitoredSourceType } from "@prisma/client";

export class CreateMonitoredSourceDto {
  @IsString() @MinLength(1) name!: string;
  @IsUrl({ protocols: ["http", "https"], require_protocol: true, require_tld: false }) @MaxLength(2000) url!: string;
  @IsEnum(MonitoredSourceType) sourceType!: MonitoredSourceType;
  @IsOptional() @IsInt() organizerId?: number;
  @IsOptional() @IsInt() @Min(15) checkIntervalMinutes?: number;
  @IsOptional() @IsBoolean() isActive?: boolean;
  /** The town and the hall of a source whose programme does not name them. */
  @IsOptional() @IsString() @MaxLength(120) cityName?: string | null;
  @IsOptional() @IsString() @MaxLength(300) venueName?: string | null;
}

export class UpdateMonitoredSourceDto {
  @IsOptional() @IsString() @MinLength(1) name?: string;
  @IsOptional() @IsUrl({ protocols: ["http", "https"], require_protocol: true, require_tld: false }) @MaxLength(2000) url?: string;
  @IsOptional() @IsEnum(MonitoredSourceType) sourceType?: MonitoredSourceType;
  @IsOptional() @IsInt() organizerId?: number | null;
  @IsOptional() @IsInt() @Min(15) checkIntervalMinutes?: number;
  @IsOptional() @IsBoolean() isActive?: boolean;
  /** The town and the hall of a source whose programme does not name them. */
  @IsOptional() @IsString() @MaxLength(120) cityName?: string | null;
  @IsOptional() @IsString() @MaxLength(300) venueName?: string | null;
}
