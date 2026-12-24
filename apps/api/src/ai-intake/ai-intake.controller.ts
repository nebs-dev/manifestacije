import { Body, Controller, Get, Header, Param, ParseIntPipe, Post, StreamableFile, UploadedFile, UseGuards, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { UserRole } from "@prisma/client";
import { CurrentUser, Roles } from "../auth/auth.decorators";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { AuthUser } from "../auth/auth.types";
import { requireOrganizerId } from "../organizers/organizer.controller";
import { TrackWorkflow } from "../observability/workflow-events";
import { adminChannel, organizerChannel } from "../observability/workflow-descriptions";
import { AiIntakeService, IntakeActor } from "./ai-intake.service";
import { AdminIntakeSubmitDto, IgnoreIntakeCandidatesDto, LinkManualEventDto, OrganizerIntakeSubmitDto, SharedFieldsDto, StartIntakeDto } from "./ai-intake.dto";
import { PDF_LIMITS } from "./pdf-document";

/**
 * Multipart limits: the PDF itself, and the text fields (screenshots travel
 * as a JSON field, up to four resized images). Anything larger is refused by
 * multer before it reaches the service.
 */
const UPLOAD = FileInterceptor("document", { limits: { fileSize: PDF_LIMITS.maxBytes, fieldSize: 9 * 1024 * 1024, files: 1, fields: 10 } });

type UploadedPdf = { buffer: Buffer; mimetype?: string; size?: number } | undefined;

function intakeDescription(req: { body?: Record<string, unknown>; file?: { size?: number } }) {
  const body = req.body ?? {};
  const shots = typeof body.screenshots === "string" ? (body.screenshots.match(/"base64"/g) ?? []).length : Array.isArray(body.screenshots) ? body.screenshots.length : 0;
  return { image_count: shots, has_pdf: Boolean(req.file), file_bytes: req.file?.size, has_url: typeof body.sourceUrl === "string" && body.sourceUrl.length > 0, has_text: typeof body.text === "string" && body.text.length > 0 };
}

/** The stored original, shown inline to its owner only; never cached by a shared cache. */
function fileResponse(file: { bytes: Buffer; mediaType: string }, name: string) {
  return new StreamableFile(file.bytes, { type: file.mediaType, disposition: `inline; filename="${name}"`, length: file.bytes.length });
}

@Controller("organizer/ai-intake")
@UseGuards(JwtAuthGuard)
@Roles(UserRole.ORGANIZER)
export class OrganizerAiIntakeController {
  constructor(private readonly intake: AiIntakeService) {}

  private actor(user: AuthUser): Extract<IntakeActor, { channel: "organizer" }> {
    return { channel: "organizer", organizerId: requireOrganizerId(user), userId: user.id, email: user.email };
  }

  @Get()
  list(@CurrentUser() user: AuthUser) { return this.intake.listOpen(this.actor(user)); }

  @Get("quota")
  quota(@CurrentUser() user: AuthUser) { return this.intake.quota(this.actor(user)); }

  @Post()
  @UseInterceptors(UPLOAD)
  @TrackWorkflow("ai_intake_requested", { describe: (req) => ({ ...organizerChannel(), ...intakeDescription(req as never) }) })
  start(@CurrentUser() user: AuthUser, @Body() dto: StartIntakeDto, @UploadedFile() file: UploadedPdf) {
    return this.intake.start(this.actor(user), dto, file);
  }

  @Get(":id")
  read(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number) { return this.intake.read(this.actor(user), id); }

  @Post(":id/retry")
  @TrackWorkflow("ai_intake_retry_requested", { describe: organizerChannel })
  retry(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number) { return this.intake.retry(this.actor(user), id); }

  @Post(":id/submit")
  @TrackWorkflow("ai_intake_submit_requested", { describe: (req) => ({ ...organizerChannel(), items: Array.isArray(req.body?.items) ? req.body.items.length : undefined }) })
  submit(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number, @Body() dto: OrganizerIntakeSubmitDto) {
    return this.intake.submitOrganizer(this.actor(user), id, dto.items);
  }

  @Post(":id/ignore")
  ignore(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number, @Body() dto: IgnoreIntakeCandidatesDto) {
    return this.intake.ignore(this.actor(user), id, dto.candidateIndexes);
  }

  @Post(":id/manual")
  manual(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number, @Body() body: { reason?: unknown }) {
    return this.intake.recordManualFallback(this.actor(user), id, typeof body?.reason === "string" ? body.reason : "other");
  }

  @Post(":id/manual-event")
  @TrackWorkflow("ai_intake_manual_event_linked", { describe: organizerChannel })
  linkManualEvent(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number, @Body() dto: LinkManualEventDto) {
    return this.intake.linkManualEvent(this.actor(user), id, dto.eventId);
  }

  @Get(":id/document")
  @Header("Cache-Control", "private, no-store")
  @Header("X-Content-Type-Options", "nosniff")
  async document(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number) {
    return fileResponse(await this.intake.documentFile(this.actor(user), id), `izvor-${id}.pdf`);
  }

  @Get(":id/images/:n")
  @Header("Cache-Control", "private, no-store")
  @Header("X-Content-Type-Options", "nosniff")
  async image(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number, @Param("n", ParseIntPipe) n: number) {
    return fileResponse(await this.intake.inlineImage(this.actor(user), id, n), `izvor-${id}-${n}`);
  }

  @Post(":id/images/:n/keep")
  @TrackWorkflow("ai_intake_image_keep_requested", { describe: organizerChannel })
  keepImage(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number, @Param("n", ParseIntPipe) n: number) {
    return this.intake.keepImage(this.actor(user), id, n);
  }
}

@Controller("admin/ai-intake")
@UseGuards(JwtAuthGuard)
@Roles(UserRole.ADMIN)
export class AdminAiIntakeController {
  constructor(private readonly intake: AiIntakeService) {}

  private actor(user: AuthUser): IntakeActor {
    return { channel: "admin", userId: user.id };
  }

  @Post()
  @UseInterceptors(UPLOAD)
  @TrackWorkflow("ai_intake_requested", { describe: (req) => ({ ...adminChannel(), ...intakeDescription(req as never) }) })
  start(@CurrentUser() user: AuthUser, @Body() dto: StartIntakeDto, @UploadedFile() file: UploadedPdf) {
    return this.intake.start(this.actor(user), dto, file);
  }

  @Get(":id")
  read(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number) { return this.intake.read(this.actor(user), id); }

  @Post(":id/retry")
  @TrackWorkflow("ai_intake_retry_requested", { describe: adminChannel })
  retry(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number) { return this.intake.retry(this.actor(user), id); }

  @Get(":id/document")
  @Header("Cache-Control", "private, no-store")
  @Header("X-Content-Type-Options", "nosniff")
  async document(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number) {
    return fileResponse(await this.intake.documentFile(this.actor(user), id), `izvor-${id}.pdf`);
  }

  @Get(":id/images/:n")
  @Header("Cache-Control", "private, no-store")
  @Header("X-Content-Type-Options", "nosniff")
  async image(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number, @Param("n", ParseIntPipe) n: number) {
    return fileResponse(await this.intake.inlineImage(this.actor(user), id, n), `izvor-${id}-${n}`);
  }

  @Post(":id/images/:n/keep")
  @TrackWorkflow("ai_intake_image_keep_requested", { describe: adminChannel })
  keepImage(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number, @Param("n", ParseIntPipe) n: number) {
    return this.intake.keepImage(this.actor(user), id, n);
  }

  @Post(":id/manual-event")
  @TrackWorkflow("ai_intake_manual_event_linked", { describe: adminChannel })
  linkManualEvent(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number, @Body() dto: LinkManualEventDto) {
    return this.intake.linkManualEvent(this.actor(user), id, dto.eventId);
  }
}

/**
 * Batch import from any source in the admin review (AI-first or not): the
 * selected candidates, with an optional organizer and publish choice.
 */
@Controller("admin/event-sources")
@UseGuards(JwtAuthGuard)
@Roles(UserRole.ADMIN)
export class AdminSourceBatchController {
  constructor(private readonly intake: AiIntakeService) {}

  @Post(":id/create-events")
  @TrackWorkflow("source_batch_created", { describe: (req) => ({ ...adminChannel(), items: Array.isArray(req.body?.items) ? req.body.items.length : undefined, publish: req.body?.publish === true }) })
  createEvents(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number, @Body() dto: AdminIntakeSubmitDto) {
    return this.intake.submitAdmin(user.id, id, dto);
  }

  @Post(":id/shared-fields")
  @TrackWorkflow("source_shared_fields_requested", { describe: (req) => ({ ...adminChannel(), selected: Array.isArray(req.body?.candidateIndexes) ? req.body.candidateIndexes.length : undefined, overwrite: req.body?.overwrite === true }) })
  sharedFields(@CurrentUser() user: AuthUser, @Param("id", ParseIntPipe) id: number, @Body() dto: SharedFieldsDto) {
    return this.intake.applySharedFields(user.id, id, dto);
  }
}
