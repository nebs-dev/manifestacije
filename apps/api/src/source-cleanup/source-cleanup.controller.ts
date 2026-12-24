import { Controller, Get, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { Roles } from "../auth/auth.decorators";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { SourceCleanupService } from "./source-cleanup.service";
import { CLEANUP_LIMITS } from "./source-cleanup.rules";

/**
 * Read-only: what the source cleanup would do now, and what its passes did.
 * Nothing here changes data; the cleanup itself runs on its schedule, and
 * changes anything only with SOURCE_CLEANUP_MODE=apply.
 */
@Controller("admin/source-cleanup")
@UseGuards(JwtAuthGuard)
@Roles(UserRole.ADMIN)
export class AdminSourceCleanupController {
  constructor(private readonly cleanup: SourceCleanupService) {}

  @Get("preview")
  async preview() {
    return { mode: this.cleanup.mode(), limits: CLEANUP_LIMITS, report: await this.cleanup.preview() };
  }

  @Get("runs")
  async runs() {
    return { mode: this.cleanup.mode(), runs: await this.cleanup.runs() };
  }
}
