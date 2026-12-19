import { BadRequestException, Body, CanActivate, Controller, ExecutionContext, Injectable, Module, Param, Post, UseGuards, ValidationPipe } from "@nestjs/common";
import { APP_INTERCEPTOR } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { IsString } from "class-validator";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import { configureObservability } from "../src/observability/http";
import { flushPosthog, initPosthog, posthogState, resetPosthogForTests } from "../src/observability/posthog";
import { resetReportRateLimit } from "../src/observability/report";
import { TrackWorkflow, WORKFLOW_KEY, WorkflowEventsInterceptor } from "../src/observability/workflow-events";
import { imageUpload, sourceInput, sourceResult } from "../src/observability/workflow-descriptions";
import { AdminController } from "../src/admin/admin.controller";
import { OrganizerController } from "../src/organizers/organizer.controller";
import { AdminEventRevisionsController } from "../src/event-revisions/event-revisions.controller";
import { MonitoredSourcesController } from "../src/monitored-sources/monitored-sources.controller";

/**
 * Seam: a real Nest HTTP app wired the way main.ts and AppModule wire it,
 * with the real posthog-node SDK sending to a local stand-in for PostHog.
 * Nothing leaves the machine. Proves which editor actions reach PostHog,
 * what they are linked to (request ID, browser session, Langfuse trace),
 * and that no submitted content, token or personal data goes with them.
 */

const SECRET_TOKEN = "eyJhbGciOiJIUzI1NiJ9.synthetic-session-token.signature";
const SUBMITTED_TITLE = "Koncert kod Andrijane, 091 234 5678, andrijana@example.com";
/** Submitted text that spans lines, two of them shaped like stack frames. */
const FRAME_SHAPED_MESSAGE = `Uvoz nije uspio:\n    at KoncertKodAndrijane (/srv/andrijana-horvat-${SECRET_TOKEN}.js:1:1)\n    at Object.<anonymous> (/srv/091-234-5678.js:2:2)`;
const SCREENSHOT = "iVBORw0KGgo" + "A".repeat(4000);
const SESSION_ID = "01931c4f-2b6e-7c3a-9f00-0123456789ab";
const ANON_DISTINCT_ID = "01931c4f-2b6e-7c3a-9f00-ba9876543210";

class CreateDto { @IsString() title!: string }

/** Stands in for JwtAuthGuard: sets the user the way it does. */
@Injectable()
class FakeAuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    if (req.headers["x-test-user"]) req.user = { id: Number(req.headers["x-test-user"]), role: "ADMIN", email: "urednica@example.com" };
    return true;
  }
}

@Controller("probe")
@UseGuards(FakeAuthGuard)
class ProbeController {
  @Post("events")
  @TrackWorkflow("event_created", {
    describe: (req) => ({ image_count: Array.isArray(req.body?.screenshots) ? req.body.screenshots.length : 0 }),
  })
  create(@Body() body: CreateDto) {
    return { id: 7, status: "PENDING", title: body.title, organizer: { email: "organizer@example.com" } };
  }

  @Post("events/:id/approve")
  @TrackWorkflow("event_approved")
  approve(@Param("id") _id: string) {
    throw new BadRequestException(`Događaj "${SUBMITTED_TITLE}" nema datum.`);
  }

  @Post("events/:id/crash")
  @TrackWorkflow("event_updated")
  crash(@Param("id") _id: string) {
    throw new Error(`Spremanje nije uspjelo za ${SUBMITTED_TITLE}`);
  }

  @Post("events/:id/multiline")
  @TrackWorkflow("event_updated")
  multiline(@Param("id") _id: string) {
    throw new Error(FRAME_SHAPED_MESSAGE);
  }

  @Post("events/:id/reworded")
  @TrackWorkflow("event_updated")
  reworded(@Param("id") _id: string) {
    // The stack is written when first read; a message changed after that no
    // longer heads it, and the old one, frame-shaped lines and all, still does.
    const error = new Error(FRAME_SHAPED_MESSAGE);
    void error.stack;
    error.message = "Uvoz nije uspio";
    throw error;
  }

  @Post("events/:id/caused")
  @TrackWorkflow("event_updated")
  caused(@Param("id") _id: string) {
    const error = new Error("Uvoz nije uspio");
    error.stack += `\nCaused by: ${FRAME_SHAPED_MESSAGE}`;
    throw error;
  }

  @Post("events/:id/unreachable")
  @TrackWorkflow("event_updated")
  unreachable(@Param("id") _id: string) {
    throw Object.assign(new Error(`connect ECONNREFUSED for ${SUBMITTED_TITLE} token=${SECRET_TOKEN}`), { code: "ECONNREFUSED" });
  }

  @Post("untracked")
  untracked() { return { ok: true }; }
}

@Module({ controllers: [ProbeController], providers: [FakeAuthGuard, { provide: APP_INTERCEPTOR, useClass: WorkflowEventsInterceptor }] })
class ProbeModule {}

/** posthog-node lifts $session_id out of the properties into session_id on the wire. */
type Captured = { event: string; distinct_id: string; session_id?: string; options?: Record<string, unknown>; properties: Record<string, unknown> };

async function fakePosthog() {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const text = req.headers["content-encoding"] === "gzip" ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
      bodies.push(text);
      // The v1 capture lane's answer: no per-event result means accepted.
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ results: {} }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const events = (): Captured[] => bodies.flatMap((b) => {
    try { return (JSON.parse(b) as { batch?: Captured[] }).batch ?? []; } catch { return []; }
  });
  return { host: `http://127.0.0.1:${port}`, raw: () => bodies.join("\n"), events, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function boot() {
  const moduleRef = await Test.createTestingModule({ imports: [ProbeModule] }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
  configureObservability(app);
  app.useBodyParser("json", { limit: "10mb" });
  app.setGlobalPrefix("api");
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.listen(0, "127.0.0.1");
  const { port } = app.getHttpServer().address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}/api`,
    close: async () => {
      (app.getHttpServer() as { closeAllConnections?: () => void }).closeAllConnections?.();
      await app.close();
    },
  };
}

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("PostHog: editor workflow events", () => {
  const originalEnv = process.env;
  let posthog: Awaited<ReturnType<typeof fakePosthog>>;

  beforeEach(async () => {
    posthog = await fakePosthog();
    process.env = { ...originalEnv, POSTHOG_PROJECT_API_KEY: "phc_test_project_key", POSTHOG_HOST: posthog.host };
    initPosthog();
  });
  afterEach(async () => {
    await resetPosthogForTests();
    process.env = originalEnv;
    resetReportRateLimit();
    await posthog.close();
  });

  it("records a successful action under the editor's internal ID, linked to the request and the browser session, without content", async () => {
    const app = await boot();
    try {
      const res = await post(`${app.base}/probe/events`, { title: SUBMITTED_TITLE, screenshots: [SCREENSHOT, SCREENSHOT] }, {
        authorization: `Bearer ${SECRET_TOKEN}`,
        "x-test-user": "42",
        "x-posthog-session-id": SESSION_ID,
        "x-posthog-distinct-id": "user:42",
      });
      expect(res.status).toBe(201);
      await flushPosthog();

      const [event] = posthog.events().filter((e) => e.event === "event_created");
      expect(event).toBeDefined();
      expect(event.distinct_id).toBe("user:42");
      expect(event.session_id).toBe(SESSION_ID);
      expect(event.properties).toMatchObject({
        outcome: "success",
        request_id: res.headers.get("x-request-id"),
        route: "POST /api/probe/events",
        actor_role: "ADMIN",
        result_id: 7,
        result_status: "PENDING",
        image_count: 2,
        source: "api",
      });
      expect(typeof event.properties.duration_ms).toBe("number");

      const raw = posthog.raw();
      expect(raw).not.toContain("Andrijan");
      expect(raw).not.toContain("091 234 5678");
      expect(raw).not.toContain("example.com");
      expect(raw).not.toContain(SECRET_TOKEN);
      expect(raw).not.toContain("iVBORw0KGgo");
    } finally {
      await app.close();
    }
  });
  it("records a refused action with the status and the rejected field names, never the message or the values", async () => {
    const app = await boot();
    try {
      const invalid = await post(`${app.base}/probe/events`, { title: 12 }, { "x-test-user": "42" });
      const refused = await post(`${app.base}/probe/events/15/approve`, {}, { "x-test-user": "42" });
      expect(invalid.status).toBe(400);
      expect(refused.status).toBe(400);
      await flushPosthog();

      const created = posthog.events().find((e) => e.event === "event_created");
      expect(created?.properties).toMatchObject({ outcome: "failure", http_status: 400, error_class: "BadRequestException", invalid_fields: ["title"] });
      const approved = posthog.events().find((e) => e.event === "event_approved");
      expect(approved?.distinct_id).toBe("user:42");
      expect(approved?.properties).toMatchObject({ outcome: "failure", http_status: 400, target_id: 15, route: "POST /api/probe/events/:id/approve" });
      // A 4xx is the API answering as designed: no exception is recorded.
      expect(posthog.events().filter((e) => e.event === "$exception")).toHaveLength(0);
      expect(posthog.raw()).not.toContain("Andrijan");
      expect(posthog.raw()).not.toContain("nema datum");
    } finally {
      await app.close();
    }
  });

  it("records an unexpected failure as both a failed action and an exception, with the same request and session, scrubbed", async () => {
    const app = await boot();
    try {
      const res = await post(`${app.base}/probe/events/9/crash`, { title: SUBMITTED_TITLE }, { "x-test-user": "42", "x-posthog-session-id": SESSION_ID });
      const body = await res.json() as { requestId: string };
      expect(res.status).toBe(500);
      await flushPosthog();

      const failed = posthog.events().find((e) => e.event === "event_updated");
      expect(failed?.properties).toMatchObject({ outcome: "failure", http_status: 500, error_class: "Error", target_id: 9, request_id: body.requestId });
      const exceptions = posthog.events().filter((e) => e.event === "$exception");
      expect(exceptions).toHaveLength(1);
      expect(exceptions[0].distinct_id).toBe("user:42");
      expect(exceptions[0].session_id).toBe(SESSION_ID);
      expect(exceptions[0].properties).toMatchObject({ request_id: body.requestId, http_status: 500, route: "POST /api/probe/events/:id/crash", param_id: "9" });
      // The class and the stack frames identify the fault; the message is
      // withheld, because a message can quote whatever was submitted (here
      // a title) and no pattern can tell a title from any other text.
      const [exception] = (exceptions[0].properties.$exception_list as { type: string; value: string; stacktrace?: { frames?: unknown[] } }[]);
      expect(exception.type).toBe("Error");
      expect(exception.value).toMatch(/message withheld/);
      expect(exception.value).not.toContain("Spremanje");
      expect(exception.stacktrace?.frames?.length).toBeGreaterThan(0);
      const raw = posthog.raw();
      // posthog-node attaches the source lines around each frame; those are
      // code, which is why the raw body is searched for the value, not the
      // message's wording.
      expect(raw).not.toContain("Andrijan");
      expect(raw).not.toContain("091 234 5678");
      expect(raw).not.toContain("andrijana@example.com");
    } finally {
      await app.close();
    }
  });

  it("keeps only the frames under the message: a message line shaped like a frame is not a frame", async () => {
    const app = await boot();
    try {
      const res = await post(`${app.base}/probe/events/9/multiline`, {}, { "x-test-user": "42" });
      expect(res.status).toBe(500);
      await flushPosthog();
      const [exception] = posthog.events().filter((e) => e.event === "$exception");
      const [entry] = exception.properties.$exception_list as { stacktrace?: { frames?: { function?: string }[] } }[];
      // The real frames are still there; the quoted ones are not.
      expect(entry.stacktrace?.frames?.some((frame) => frame.function === "ProbeController.multiline")).toBe(true);
      const raw = posthog.raw();
      expect(raw).not.toContain("KoncertKodAndrijane");
      expect(raw).not.toContain("andrijana-horvat");
      expect(raw).not.toContain("091-234-5678");
      expect(raw).not.toContain(SECRET_TOKEN);
    } finally {
      await app.close();
    }
  });

  it("reads no frames from a stack its message no longer heads, and none past the first run of frames", async () => {
    const app = await boot();
    try {
      for (const route of ["reworded", "caused"]) {
        const res = await post(`${app.base}/probe/events/9/${route}`, {}, { "x-test-user": "42" });
        expect(res.status).toBe(500);
      }
      await flushPosthog();
      const exceptions = posthog.events().filter((e) => e.event === "$exception");
      expect(exceptions).toHaveLength(2);
      // The appended section goes; the error's own frames stay.
      const [, caused] = exceptions.map((e) => (e.properties.$exception_list as { stacktrace?: { frames?: { function?: string }[] } }[])[0]);
      expect(caused.stacktrace?.frames?.some((frame) => frame.function === "ProbeController.caused")).toBe(true);
      const raw = posthog.raw();
      expect(raw).not.toContain("KoncertKodAndrijane");
      expect(raw).not.toContain("andrijana-horvat");
      expect(raw).not.toContain(SECRET_TOKEN);
    } finally {
      await app.close();
    }
  });

  it("keeps a system error's code, which names the fault without quoting anything, and nothing of its message", async () => {
    const app = await boot();
    try {
      const res = await post(`${app.base}/probe/events/9/unreachable`, {}, { "x-test-user": "42" });
      expect(res.status).toBe(500);
      await flushPosthog();
      const [exception] = posthog.events().filter((e) => e.event === "$exception");
      expect(exception.properties).toMatchObject({ error_code: "ECONNREFUSED", http_status: 500 });
      const raw = posthog.raw();
      expect(raw).not.toContain("Andrijan");
      expect(raw).not.toContain(SECRET_TOKEN);
      expect(raw).not.toContain("synthetic-session-token");
    } finally {
      await app.close();
    }
  });

  it("ignores correlation headers that are not PostHog IDs, and records an anonymous browser without a person", async () => {
    const app = await boot();
    try {
      await post(`${app.base}/probe/events`, { title: "x" }, { "x-posthog-session-id": "<script>alert(1)</script>", "x-posthog-distinct-id": "user:1" });
      await post(`${app.base}/probe/events`, { title: "y" }, { "x-posthog-distinct-id": ANON_DISTINCT_ID });
      await flushPosthog();
      const [spoofed, anonymous] = posthog.events().filter((e) => e.event === "event_created");
      expect(spoofed.session_id).toBeUndefined();
      expect(spoofed.distinct_id).not.toBe("user:1");
      expect(spoofed.options?.process_person_profile).toBe(false);
      expect(anonymous.distinct_id).toBe(ANON_DISTINCT_ID);
      expect(posthog.raw()).not.toContain("<script>");
    } finally {
      await app.close();
    }
  });

  it("records nothing for an action that is not tracked", async () => {
    const app = await boot();
    try {
      await post(`${app.base}/probe/untracked`, {}, { "x-test-user": "42" });
      await flushPosthog();
      expect(posthog.events()).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
});

describe("PostHog: configuration and outages", () => {
  const originalEnv = process.env;
  afterEach(async () => { await resetPosthogForTests(); process.env = originalEnv; });

  it("is off without a key and refuses a personal API key", () => {
    process.env = { ...originalEnv, POSTHOG_PROJECT_API_KEY: "" };
    expect(initPosthog()).toBe(false);
    expect(posthogState()).toBe("off");
    process.env = { ...originalEnv, POSTHOG_PROJECT_API_KEY: "phx_personal_secret_key" };
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(initPosthog()).toBe(false);
    expect(posthogState()).toBe("misconfigured");
    expect(warn.mock.calls.flat().join(" ")).not.toContain("phx_personal_secret_key");
    warn.mockRestore();
  });

  it("answers exactly as before when PostHog is unreachable", async () => {
    process.env = { ...originalEnv, POSTHOG_PROJECT_API_KEY: "phc_test_project_key", POSTHOG_HOST: "http://127.0.0.1:9" };
    initPosthog();
    const app = await boot();
    try {
      const ok = await post(`${app.base}/probe/events`, { title: "x" }, { "x-test-user": "42" });
      const crash = await post(`${app.base}/probe/events/9/crash`, {}, { "x-test-user": "42" });
      expect(ok.status).toBe(201);
      expect(await ok.json()).toMatchObject({ id: 7 });
      expect(crash.status).toBe(500);
      await flushPosthog();
    } finally {
      await app.close();
    }
  });
});

describe("PostHog: which editor actions are tracked", () => {
  const tracked = (controller: { prototype: object }, method: string) =>
    (Reflect.getMetadata(WORKFLOW_KEY, (controller.prototype as Record<string, object>)[method]) as { event?: string } | undefined)?.event;

  it("tracks creating, editing, submitting, approving, publishing, uploading and AI parsing", () => {
    expect({
      adminCreate: tracked(AdminController, "createAdminEvent"),
      adminUpdate: tracked(AdminController, "updateEvent"),
      approve: tracked(AdminController, "approve"),
      publish: tracked(AdminController, "publish"),
      reject: tracked(AdminController, "reject"),
      bulkStatus: tracked(AdminController, "bulkStatus"),
      adminUpload: tracked(AdminController, "uploadEventImage"),
      manualSource: tracked(AdminController, "manualEmail"),
      parseUrl: tracked(AdminController, "parseUrl"),
      reparse: tracked(AdminController, "reparse"),
      fromCandidate: tracked(AdminController, "createEvent"),
      organizerSubmit: tracked(OrganizerController, "createEvent"),
      organizerUpdate: tracked(OrganizerController, "updateEvent"),
      organizerSource: tracked(OrganizerController, "submitSource"),
      organizerUpload: tracked(OrganizerController, "uploadEventImage"),
      revisionApprove: tracked(AdminEventRevisionsController, "approve"),
      runNow: tracked(MonitoredSourcesController, "runNow"),
      bulkShiftDates: tracked(AdminController, "bulkShiftDates"),
      sourceUpdate: tracked(AdminController, "updateEventSource"),
      sourceDelete: tracked(AdminController, "deleteEventSource"),
    }).toEqual({
      adminCreate: "event_created",
      adminUpdate: "event_updated",
      approve: "event_approved",
      publish: "event_published",
      reject: "event_rejected",
      bulkStatus: "events_bulk_status_changed",
      adminUpload: "image_uploaded",
      manualSource: "source_parsed",
      parseUrl: "source_parsed",
      reparse: "source_reparsed",
      fromCandidate: "event_created_from_candidate",
      organizerSubmit: "event_submitted",
      organizerUpdate: "event_updated",
      organizerSource: "source_submitted",
      organizerUpload: "image_uploaded",
      revisionApprove: "revision_approved",
      runNow: "monitored_source_run_requested",
      bulkShiftDates: "events_bulk_dates_shifted",
      sourceUpdate: "source_updated",
      sourceDelete: "source_deleted",
    });
  });

  it("tells ignoring a candidate apart from restoring one", () => {
    const spec = Reflect.getMetadata(WORKFLOW_KEY, (AdminController.prototype as unknown as Record<string, object>).ignoreCandidate) as { event: string; describe: (req: object) => Record<string, unknown> };
    expect(spec.event).toBe("candidates_ignored");
    expect(spec.describe({ body: { candidateIndex: 0, undo: true } })).toMatchObject({ undo: true });
    expect(spec.describe({ body: { candidateIndex: 0 } })).toMatchObject({ undo: false });
  });

  // A refused request still reaches `describe` (the failure is recorded too),
  // so a describe reads only values it has checked itself: the validation
  // pipe has not vouched for anything at that point.
  it("sends a bulk change's target status and day shift only when they are values the endpoint accepts", () => {
    const spec = (method: string) => Reflect.getMetadata(WORKFLOW_KEY, (AdminController.prototype as unknown as Record<string, object>)[method]) as { describe: (req: object) => Record<string, unknown> };
    expect(spec("bulkStatus").describe({ body: { eventIds: [1, 2], status: "PUBLISHED" } })).toMatchObject({ event_count: 2, to_status: "PUBLISHED" });
    for (const status of [SUBMITTED_TITLE, "published", 7, { $ne: 1 }, ["PUBLISHED"]]) {
      expect(spec("bulkStatus").describe({ body: { eventIds: [1], status } }).to_status).toBeUndefined();
    }
    expect(spec("bulkShiftDates").describe({ body: { eventIds: [1], days: -3 } })).toMatchObject({ days: -3 });
    for (const days of [1.5, "3", Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(spec("bulkShiftDates").describe({ body: { eventIds: [1], days } }).days).toBeUndefined();
    }
  });

  it("describes a parse request by its kinds of input and an upload by size and type, never by content", () => {
    expect(sourceInput({ body: { rawText: SUBMITTED_TITLE, sourceUrl: "https://example.org/x?token=1", screenshots: [{ base64: SCREENSHOT }], useLlm: true } }))
      .toEqual({ image_count: 1, has_text: true, has_url: true, has_context_hint: false, use_llm: true });
    expect(sourceResult({ id: 3, confidence: 0.8123, parsedJson: { candidates: [{ title: SUBMITTED_TITLE }, {}] } })).toEqual({ candidates_found: 2, confidence: 0.81 });
    expect(imageUpload({ file: { size: 1234, mimetype: "image/png", originalname: "andrijana.png" } as never })).toEqual({ file_bytes: 1234, file_type: "image/png" });
    // A refused upload is recorded too: its declared type goes out only when
    // it is one the upload accepts.
    for (const mimetype of ["image/svg+xml", "image/x-andrijana-kovac", "image/gif"]) {
      expect(imageUpload({ file: { size: 10, mimetype } as never }).file_type).toBeUndefined();
    }
  });
});
