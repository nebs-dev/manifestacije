import { EmailTrackingService } from "./email/email-tracking.service";
import { EmailTrackingController } from "./email/email-tracking.controller";
import { Controller, Get, Module } from "@nestjs/common";
import { ThrottlerModule } from "@nestjs/throttler";
import { ScheduleModule } from "@nestjs/schedule";
import { JwtModule } from "@nestjs/jwt";
import { EventPreviewService } from "./events/event-preview.service";
import { PrismaService } from "./prisma/prisma.service";
import { AuthController } from "./auth/auth.controller";
import { AuthService } from "./auth/auth.service";
import { PublicFeedController } from "./public-feed/public-feed.controller";
import { PublicFeedService } from "./public-feed/public-feed.service";
import { OrganizerController } from "./organizers/organizer.controller";
import { OrganizerService } from "./organizers/organizer.service";
import { AdminController } from "./admin/admin.controller";
import { AdminService } from "./admin/admin.service";
import { RevalidateService } from "./admin/revalidate.service";
import { AiEventParserService } from "./ai-parser/ai-event-parser.service";
import { DiscoveryReader } from "./ai-parser/discovery-reader";
import { AdminDuplicateCheckController, OrganizerDuplicateCheckController } from "./duplicates/duplicates.controller";
import { DuplicatesService } from "./duplicates/duplicates.service";
import { EventsService } from "./events/events.service";
import { Geocoder } from "./locations/geocoder";
import { LocationsService } from "./locations/locations.service";
import { EventRevisionsService } from "./event-revisions/event-revisions.service";
import { AdminEventRevisionsController, OrganizerEventRevisionsController } from "./event-revisions/event-revisions.controller";
import { UploadsService } from "./admin/uploads.service";
import { EmailService } from "./email/email.service";
import { ResendContactsService } from "./contacts/resend-contacts.service";
import { OrganizerClaimController } from "./organizer-claims/organizer-claim.controller";
import { OrganizerClaimService } from "./organizer-claims/organizer-claim.service";
import { ResendWebhookController } from "./webhooks/resend-webhook.controller";
import { MonitoredSourcesController } from "./monitored-sources/monitored-sources.controller";
import { MonitoredSourcesService, schedulerLastTick } from "./monitored-sources/monitored-sources.service";

import { NotificationsService } from "./admin/notifications.service";
import { NotificationsController } from "./admin/notifications.controller";
import { langfuseCapturesContent, langfuseState } from "./observability/langfuse";
import { LangfuseContentRetentionService, contentPurgeState } from "./observability/langfuse-content-retention";
import { sentryState } from "./observability/sentry";
import { posthogState } from "./observability/posthog";
import { WorkflowEventsInterceptor } from "./observability/workflow-events";
import { DEV_JWT_SECRET, jwtSecret as readJwtSecret } from "./auth/jwt-secret";
import { APP_INTERCEPTOR } from "@nestjs/core";
import { AdminContentQualityController } from "./content-quality/content-quality.controller";
import { EnrichmentService } from "./enrichment/enrichment.service";
import { ContentQualityService } from "./content-quality/content-quality.service";
import { AiIntakeService } from "./ai-intake/ai-intake.service";
import { SourceCleanupService } from "./source-cleanup/source-cleanup.service";
import { AdminSourceCleanupController } from "./source-cleanup/source-cleanup.controller";
import { AdminAiIntakeController, AdminSourceBatchController, OrganizerAiIntakeController } from "./ai-intake/ai-intake.controller";

const jwtSecret = readJwtSecret();
if (process.env.NODE_ENV === "production" && jwtSecret === DEV_JWT_SECRET) {
  throw new Error("JWT_SECRET must be set to a non-default value in production");
}

@Controller("health")
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async health() {
    let emailTracking: "ready" | "unavailable" = "unavailable";
    let db: "ok" | "error" = "ok";
    let notifications: "ready" | "unavailable" = "unavailable";
    let eventRevisions: "ready" | "unavailable" = "unavailable";
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      db = "error";
    }
    if (db === "ok") {
      try {
        await this.prisma.$queryRaw`SELECT "id", "version", "baseFingerprint", "original", "proposed", "reviewedAt" FROM "EventRevision" LIMIT 0`;
        const rows = await this.prisma.$queryRaw<{ ready: boolean }[]>`SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'EventRevision' AND indexname = 'EventRevision_one_pending_per_event') AS ready`;
        if (rows[0]?.ready) eventRevisions = "ready";
      } catch { /* Read-only readiness check; never expose database details. */ }
    }
    if (db === "ok") {
      try {
        await this.prisma.$queryRaw`SELECT "key", "kind", "entityId" FROM "ActiveAdminNotification" LIMIT 0`;
        await this.prisma.$queryRaw`SELECT "userId", "key", "readAt" FROM "AdminNotificationRead" LIMIT 0`;
        const [row] = await this.prisma.$queryRaw<{ count: number }[]>`SELECT COUNT(*)::int AS count FROM pg_trigger WHERE tgname IN ('admin_notification_user', 'admin_notification_event', 'admin_notification_source') AND NOT tgisinternal AND tgenabled <> 'D'`;
        if (row.count === 3) notifications = "ready";
      } catch { /* Additive schema readiness, no user data returned. */ }
    }
    if (db === "ok") {
      try {
        await this.prisma.$queryRaw`SELECT "id", "messageId", "status", "userId" FROM "EmailDelivery" LIMIT 0`;
        await this.prisma.$queryRaw`SELECT "id", "messageId", "occurredAt" FROM "EmailDeliveryEvent" LIMIT 0`;
        emailTracking = "ready";
      } catch { /* Schema-only probe; never reads email records. */ }
    }
    // Aggregates only: how many sources are active and when the next one is due.
    // Never a URL, name, error or ID; this endpoint is public.
    const monitoredSources: { lastTickAt: string | null; active: number | null; nextCheckAt: string | null } = {
      lastTickAt: schedulerLastTick()?.toISOString() ?? null, active: null, nextCheckAt: null,
    };
    if (db === "ok") {
      try {
        const [row] = await this.prisma.$queryRaw<{ active: number; nextCheckAt: Date | null }[]>`SELECT COUNT(*)::int AS active, MIN("nextCheckAt") AS "nextCheckAt" FROM "MonitoredSource" WHERE "isActive"`;
        monitoredSources.active = row?.active ?? null;
        monitoredSources.nextCheckAt = row?.nextCheckAt ? new Date(row.nextCheckAt).toISOString() : null;
      } catch { /* Diagnostic only; never fails the health check. */ }
    }
    let locationsWaiting: number | null = null;
    if (db === "ok") {
      try {
        const [row] = await this.prisma.$queryRaw<{ waiting: number }[]>`SELECT COUNT(*)::int AS waiting FROM "LocationResolution" WHERE "status" IN ('PENDING', 'PROVIDER_ERROR')`;
        locationsWaiting = row?.waiting ?? null;
      } catch { /* Diagnostic only; never fails the health check. */ }
    }
    return {
      emailTracking,
      notifications,
      ok: db === "ok" && eventRevisions === "ready" && notifications === "ready" && emailTracking === "ready",
      db,
      eventRevisions,
      uptime: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      env: process.env.NODE_ENV ?? "development",
      scheduler: { monitoredSources },
      // Which provider finds places on the map, and how many wait for it.
      locations: { provider: process.env.GOOGLE_PLACES_API_KEY ? "google" : "nominatim", waiting: locationsWaiting },
      // Whether monitoring is configured and started, readable without
      // access to the variables. States only: never a DSN, key or host.
      // "on" is not proof of delivery; only an event arriving in Sentry,
      // Langfuse or PostHog is.
      observability: {
        errorTracking: sentryState(),
        aiTracing: langfuseState(),
        aiContentCapture: langfuseCapturesContent(),
        // Whether old captured text is being deleted: "stale" holds capture back.
        aiContentPurge: contentPurgeState(),
        productAnalytics: posthogState(),
      },
    };
  }
}

@Module({
  imports: [
    ThrottlerModule.forRoot({
      throttlers: [{ ttl: 60_000, limit: 10 }],
      errorMessage: "Previše zahtjeva. Pričekajte minutu pa pokušajte ponovno.",
    }),
    ScheduleModule.forRoot(),
    JwtModule.register({
      global: true,
      secret: jwtSecret,
      signOptions: { expiresIn: "7d" }
    })
  ],
  controllers: [EmailTrackingController, NotificationsController, AdminDuplicateCheckController, OrganizerDuplicateCheckController, HealthController, AuthController, PublicFeedController, OrganizerController, AdminController, OrganizerClaimController, ResendWebhookController, MonitoredSourcesController, AdminEventRevisionsController, OrganizerEventRevisionsController, AdminContentQualityController, OrganizerAiIntakeController, AdminAiIntakeController, AdminSourceBatchController, AdminSourceCleanupController],
  providers: [
    // Editor workflow events (@TrackWorkflow) to PostHog; a no-op without a key.
    { provide: APP_INTERCEPTOR, useClass: WorkflowEventsInterceptor },
    PrismaService,
    AuthService,
    PublicFeedService,
    OrganizerService,
    AdminService,
    NotificationsService,
    RevalidateService,
    UploadsService,
    AiEventParserService,
    DiscoveryReader,
    DuplicatesService,
    Geocoder,
    LocationsService,
    EventsService,
    EventPreviewService,
    EventRevisionsService,
    EmailService,
    EmailTrackingService,
    ResendContactsService,
    OrganizerClaimService,
    MonitoredSourcesService,
    LangfuseContentRetentionService,
    ContentQualityService,
    EnrichmentService,
    AiIntakeService,
    SourceCleanupService
  ]
})
export class AppModule {}
