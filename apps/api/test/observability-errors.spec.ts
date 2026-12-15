import { BadGatewayException, BadRequestException, Body, Controller, Get, Logger, Module, Param, Post, ValidationPipe } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Prisma } from "@prisma/client";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import { IsString } from "class-validator";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as Sentry from "@sentry/nestjs";
import { initSentry } from "../src/observability/sentry";
import { configureObservability } from "../src/observability/http";
import { resetReportRateLimit } from "../src/observability/report";
import Anthropic from "@anthropic-ai/sdk";
import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";

jest.mock("@anthropic-ai/sdk", () => ({ __esModule: true, default: jest.fn() }));

/**
 * Seam: a real Nest HTTP app wired the way main.ts wires it, with the real
 * Sentry SDK sending to a local stand-in for sentry.io. Nothing leaves the
 * machine. Proves what reaches Sentry, what the editor sees, and that an
 * unreachable Sentry changes neither.
 */

class CreateDto { @IsString() title!: string }

const SECRET_TOKEN = "eyJhbGciOiJIUzI1NiJ9.synthetic-session-token.signature";
const SUBMITTED_TEXT = "Privatni sadržaj urednice: Andrijana, 091 234 5678, andrijana@example.com";
const SCREENSHOT = "iVBORw0KGgo" + "A".repeat(4000);

@Controller("probe")
class ProbeController {
  @Post("crash")
  crash(@Body() body: { rawText?: string; screenshot?: string }) {
    const rawText = body.rawText;
    const screenshot = body.screenshot;
    void rawText; void screenshot;
    throw new Error("Simulirani kvar pri spremanju");
  }

  @Post("validate")
  validate(@Body() body: CreateDto) { return body; }

  @Get("bad-request")
  badRequest() { throw new BadRequestException("Naslov je obavezan."); }

  @Post("manual-source")
  manualSource(@Body() body: { rawText: string }) {
    return new AiEventParserService().parseBatchWithLlm({ rawText: body.rawText });
  }

  @Get("db/:sourceId")
  db(@Param("sourceId") _sourceId: string) {
    throw new Prisma.PrismaClientValidationError(`Invalid \`prisma.eventSource.create()\` invocation: { rawText: "${SUBMITTED_TEXT}" }`, { clientVersion: "6.19.0" });
  }

  @Get("ai-unreadable")
  aiUnreadable() { throw new BadGatewayException("AI nije vratio čitljiv rezultat. Pokušajte ponovno ili unesite događaj ručno."); }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

type Envelope = { raw: string; items: unknown[] };

async function fakeSentry() {
  const envelopes: Envelope[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      envelopes.push({ raw, items: raw.split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return line; } }) });
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { envelopes, dsn: `http://publickey@127.0.0.1:${port}/1`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function boot() {
  const moduleRef = await Test.createTestingModule({ imports: [ProbeModule] }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
  // Same order as main.ts: the request ID exists before the body is parsed,
  // so even a rejected body gets one.
  configureObservability(app);
  app.useBodyParser("json", { limit: "10kb" });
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

const events = (envelopes: Envelope[]) =>
  envelopes.flatMap((e) => e.items).filter((item): item is { exception?: unknown; tags?: Record<string, string> } =>
    typeof item === "object" && item !== null && "exception" in item);

describe("production error reporting", () => {
  const originalEnv = process.env;
  afterEach(async () => { process.env = originalEnv; resetReportRateLimit(); await Sentry.close(2000); });

  it("reports an unexpected error once, tagged with the request ID the editor is shown, and sends no submitted data", async () => {
    const sentry = await fakeSentry();
    process.env = { ...originalEnv, SENTRY_DSN: sentry.dsn, SENTRY_ENVIRONMENT: "test", SENTRY_RELEASE: "test-release" };
    initSentry();
    const app = await boot();
    try {
      const res = await fetch(`${app.base}/probe/crash`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${SECRET_TOKEN}`, cookie: `session=${SECRET_TOKEN}` },
        body: JSON.stringify({ rawText: SUBMITTED_TEXT, screenshot: SCREENSHOT }),
      });
      const body = await res.json() as { statusCode: number; message: string; requestId: string };
      await Sentry.flush(2000);

      expect(res.status).toBe(500);
      expect(body.requestId).toMatch(/^[A-Za-z0-9._:-]{6,128}$/);
      expect(res.headers.get("x-request-id")).toBe(body.requestId);
      expect(body.message).toContain("neočekivana greška");
      // The server cannot know whether the page kept the form; it does not claim so.
      expect(body.message).not.toContain("nisu izgubljeni");
      expect(body.message).toContain(body.requestId);
      expect(JSON.stringify(body)).not.toContain("Simulirani kvar");

      const reported = events(sentry.envelopes);
      expect(reported).toHaveLength(1);
      expect(reported[0].tags).toMatchObject({ request_id: body.requestId, http_status: "500", route: "POST /api/probe/crash" });
      const raw = sentry.envelopes.map((e) => e.raw).join("\n");
      expect(raw).toContain("Simulirani kvar pri spremanju");
      expect(raw).toContain("test-release");
      expect(raw).not.toContain(SECRET_TOKEN);
      expect(raw).not.toContain("Andrijana");
      expect(raw).not.toContain("091 234 5678");
      expect(raw).not.toContain("andrijana@example.com");
      expect(raw).not.toContain("iVBORw0KGgo");
      expect(raw.toLowerCase()).not.toContain("authorization");
    } finally {
      await app.close();
      await sentry.close();
    }
  });

  it("does not report expected 4xx validation errors, but still returns a request ID", async () => {
    const sentry = await fakeSentry();
    process.env = { ...originalEnv, SENTRY_DSN: sentry.dsn };
    initSentry();
    const app = await boot();
    try {
      const invalid = await fetch(`${app.base}/probe/validate`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const bad = await fetch(`${app.base}/probe/bad-request`);
      const badBody = await bad.json() as { message: string; requestId: string };
      await Sentry.flush(2000);

      expect(invalid.status).toBe(400);
      expect(bad.status).toBe(400);
      expect(badBody.message).toBe("Naslov je obavezan.");
      expect(badBody.requestId).toBeTruthy();
      expect(events(sentry.envelopes)).toHaveLength(0);
    } finally {
      await app.close();
      await sentry.close();
    }
  });

  it("reports a handled 5xx (unreadable AI output) and keeps its Croatian message for the editor", async () => {
    const sentry = await fakeSentry();
    process.env = { ...originalEnv, SENTRY_DSN: sentry.dsn };
    initSentry();
    const app = await boot();
    try {
      const res = await fetch(`${app.base}/probe/ai-unreadable`);
      const body = await res.json() as { message: string; requestId: string };
      await Sentry.flush(2000);

      expect(res.status).toBe(502);
      expect(body.message).toContain("AI nije vratio čitljiv rezultat");
      expect(body.requestId).toBeTruthy();
      expect(events(sentry.envelopes)).toHaveLength(1);
      expect(events(sentry.envelopes)[0].tags).toMatchObject({ request_id: body.requestId, http_status: "502" });
    } finally {
      await app.close();
      await sentry.close();
    }
  });

  it("names the AI pipeline phase that failed, without the model output or the editor's text", async () => {
    const sentry = await fakeSentry();
    process.env = { ...originalEnv, SENTRY_DSN: sentry.dsn, ANTHROPIC_API_KEY: "synthetic-credential-never-log" };
    const create = jest.fn().mockResolvedValue({ content: [{ type: "text", text: "Ne mogu ovo pročitati { nedovršeno" }] });
    (Anthropic as unknown as jest.Mock).mockImplementation(() => ({ messages: { create } }));
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    initSentry();
    const app = await boot();
    try {
      const res = await fetch(`${app.base}/probe/manual-source`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rawText: SUBMITTED_TEXT }),
      });
      await Sentry.flush(2000);

      expect(res.status).toBe(502);
      const reported = events(sentry.envelopes);
      expect(reported).toHaveLength(1);
      expect(reported[0].tags).toMatchObject({ pipeline_phase: "ai_output_parse", http_status: "502" });
      const raw = sentry.envelopes.map((e) => e.raw).join("\n");
      expect(raw).not.toContain("Andrijana");
      expect(raw).not.toContain("synthetic-credential-never-log");
    } finally {
      await app.close();
      await sentry.close();
    }
  });

  it("sends a database error without the query arguments it quotes, tagged with the route's internal ID", async () => {
    const sentry = await fakeSentry();
    process.env = { ...originalEnv, SENTRY_DSN: sentry.dsn };
    initSentry();
    const app = await boot();
    try {
      const res = await fetch(`${app.base}/probe/db/1136`);
      await Sentry.flush(2000);

      expect(res.status).toBe(500);
      const reported = events(sentry.envelopes);
      expect(reported).toHaveLength(1);
      expect(reported[0].tags).toMatchObject({ param_sourceId: "1136" });
      const raw = sentry.envelopes.map((e) => e.raw).join("\n");
      expect(raw).toContain("PrismaClientValidationError");
      expect(raw).not.toContain("Privatni sadržaj");
      expect(raw).not.toContain("Andrijana");
    } finally {
      await app.close();
      await sentry.close();
    }
  });

  it("answers a too-large body with 413, as Nest does, and does not report it", async () => {
    const sentry = await fakeSentry();
    process.env = { ...originalEnv, SENTRY_DSN: sentry.dsn };
    initSentry();
    const app = await boot();
    try {
      const res = await fetch(`${app.base}/probe/validate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "x".repeat(20_000) }) });
      const body = await res.json() as { message: string; requestId: string };
      await Sentry.flush(2000);

      expect(res.status).toBe(413);
      expect(body.message).toBe("Sadržaj je prevelik.");
      expect(body.requestId).toBeTruthy();
      expect(events(sentry.envelopes)).toHaveLength(0);
    } finally {
      await app.close();
      await sentry.close();
    }
  });

  it("sends a repeating failure once per window, so an outage cannot use up the quota", async () => {
    const sentry = await fakeSentry();
    process.env = { ...originalEnv, SENTRY_DSN: sentry.dsn };
    initSentry();
    const app = await boot();
    try {
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`${app.base}/probe/crash`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        expect(res.status).toBe(500);
      }
      await Sentry.flush(2000);
      expect(events(sentry.envelopes)).toHaveLength(1);
    } finally {
      await app.close();
      await sentry.close();
    }
  });

  it("keeps a request ID supplied by the platform edge so Railway HTTP logs and Sentry share it", async () => {
    process.env = { ...originalEnv };
    delete process.env.SENTRY_DSN;
    initSentry();
    const app = await boot();
    try {
      const fromEdge = await fetch(`${app.base}/probe/bad-request`, { headers: { "x-railway-request-id": "6BsUNmGCTBWdhSITnbOCzg" } });
      const forged = await fetch(`${app.base}/probe/bad-request`, { headers: { "x-request-id": "<script>alert(1)</script>" } });
      const reused = await fetch(`${app.base}/probe/bad-request`, { headers: { "x-request-id": "someone-elses-reference-id" } });

      expect(fromEdge.headers.get("x-request-id")).toBe("6BsUNmGCTBWdhSITnbOCzg");
      expect(forged.headers.get("x-request-id")).not.toContain("<");
      expect(forged.headers.get("x-request-id")).toMatch(/^[A-Za-z0-9._:-]{6,128}$/);
      // A client cannot pick its own reference ID.
      expect(reused.headers.get("x-request-id")).not.toBe("someone-elses-reference-id");
    } finally {
      await app.close();
    }
  });

  it("answers normally when Sentry is unreachable", async () => {
    // Port 9 (discard) on loopback: nothing listens, so every send fails.
    process.env = { ...originalEnv, SENTRY_DSN: "http://publickey@127.0.0.1:9/1" };
    initSentry();
    const app = await boot();
    try {
      const started = Date.now();
      const res = await fetch(`${app.base}/probe/crash`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const body = await res.json() as { requestId: string };

      expect(res.status).toBe(500);
      expect(body.requestId).toBeTruthy();
      expect(Date.now() - started).toBeLessThan(2000);
      await expect(Sentry.flush(500)).resolves.toBeDefined();
    } finally {
      await app.close();
    }
  });

  it("is a no-op without a DSN", async () => {
    process.env = { ...originalEnv };
    delete process.env.SENTRY_DSN;
    expect(initSentry()).toBe(false);
    const app = await boot();
    try {
      const res = await fetch(`${app.base}/probe/crash`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(res.status).toBe(500);
    } finally {
      await app.close();
    }
  });
});
