import { Test } from "@nestjs/testing";
import { HealthController } from "../src/app.module";
import { PrismaService } from "../src/prisma/prisma.service";
import * as Sentry from "@sentry/nestjs";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { initLangfuse, resetLangfuseForTests } from "../src/observability/langfuse";
import { initSentry } from "../src/observability/sentry";
import { initPosthog, resetPosthogForTests } from "../src/observability/posthog";

describe("HealthController", () => {
  let controller: HealthController;
  let prisma: { $queryRaw: jest.Mock };

  beforeEach(async () => {
    prisma = { $queryRaw: jest.fn().mockResolvedValue([{ "?column?": 1, ready: true, count: 3 }]) };
    const module = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [{ provide: PrismaService, useValue: prisma }],
    }).compile();
    controller = module.get(HealthController);
  });

  it("returns ok when db is reachable", async () => {
    const result = await controller.health();
    expect(result.ok).toBe(true);
    expect(result.db).toBe("ok");
    expect(result.eventRevisions).toBe("ready");
    expect(result.notifications).toBe("ready");
    expect(typeof result.uptime).toBe("number");
    expect(result.timestamp).toMatch(/^\d{4}-/);
  });

  it("reports an incomplete revision migration", async () => {
    prisma.$queryRaw.mockResolvedValueOnce([{}]).mockRejectedValueOnce(new Error("missing table"));
    expect(await controller.health()).toMatchObject({ ok: false, db: "ok", eventRevisions: "unavailable" });
  });

  it("reports missing notification migration or disabled capture triggers", async () => {
    prisma.$queryRaw.mockResolvedValueOnce([{}]).mockResolvedValueOnce([]).mockResolvedValueOnce([{ ready: true }]).mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([{ count: 2 }]);
    expect(await controller.health()).toMatchObject({ ok: false, db: "ok", notifications: "unavailable" });
  });

  it("returns ok=false when db is down", async () => {
    prisma.$queryRaw.mockRejectedValueOnce(new Error("connection refused"));
    const result = await controller.health();
    expect(result.ok).toBe(false);
    expect(result.db).toBe("error");
  });

  describe("observability", () => {
    const keys = ["SENTRY_DSN", "LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY", "LANGFUSE_BASE_URL", "LANGFUSE_CAPTURE_CONTENT", "POSTHOG_PROJECT_API_KEY", "POSTHOG_HOST"] as const;
    const saved: Partial<Record<(typeof keys)[number], string | undefined>> = {};
    beforeEach(() => { for (const key of keys) { saved[key] = process.env[key]; delete process.env[key]; } });
    afterEach(async () => {
      jest.restoreAllMocks();
      resetLangfuseForTests();
      await resetPosthogForTests();
      await Sentry.close(0);
      for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    });

    it("reports both integrations off, and content capture off, when nothing is configured", async () => {
      initSentry();
      initLangfuse(new InMemorySpanExporter());
      initPosthog();
      expect((await controller.health()).observability).toEqual({ errorTracking: "off", aiTracing: "off", aiContentCapture: false, productAnalytics: "off" });
    });

    it("reports both integrations on without exposing any key, DSN or host", async () => {
      process.env.SENTRY_DSN = "https://publickey@127.0.0.1:9/1";
      process.env.LANGFUSE_PUBLIC_KEY = "pk-lf-health-test";
      process.env.LANGFUSE_SECRET_KEY = "sk-lf-health-test";
      process.env.POSTHOG_PROJECT_API_KEY = "phc_health_test";
      process.env.POSTHOG_HOST = "http://127.0.0.1:9";
      initSentry();
      initLangfuse(new InMemorySpanExporter());
      initPosthog();
      const result = await controller.health();
      expect(result.observability).toEqual({ errorTracking: "on", aiTracing: "on", aiContentCapture: false, productAnalytics: "on" });
      expect(JSON.stringify(result)).not.toMatch(/publickey|127\.0\.0\.1|pk-lf|sk-lf|phc_/);
    });

    it("reports a Langfuse configured with only one of its two keys as misconfigured, not silently off", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      process.env.LANGFUSE_PUBLIC_KEY = "pk-lf-health-test";
      expect(initLangfuse(new InMemorySpanExporter())).toBe(false);
      expect((await controller.health()).observability.aiTracing).toBe("misconfigured");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("LANGFUSE_SECRET_KEY"));
      expect(JSON.stringify(warn.mock.calls)).not.toContain("pk-lf-health-test");
    });

    it("reports a Langfuse whose start-up failed as misconfigured, not silently off", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      process.env.LANGFUSE_PUBLIC_KEY = "pk-lf-health-test";
      process.env.LANGFUSE_SECRET_KEY = "sk-lf-health-test";
      process.env.LANGFUSE_BASE_URL = "not a url";
      // No test exporter: the real OTLP exporter is what refuses the URL, in its constructor.
      expect(initLangfuse()).toBe(false);
      expect((await controller.health()).observability.aiTracing).toBe("misconfigured");
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/pk-lf|sk-lf/);
    });

    it("reports a malformed SENTRY_DSN, with which the SDK cannot send anything, as misconfigured", async () => {
      jest.spyOn(console, "error").mockImplementation(() => undefined);
      jest.spyOn(console, "warn").mockImplementation(() => undefined);
      process.env.SENTRY_DSN = "not-a-dsn";
      initSentry();
      expect((await controller.health()).observability.errorTracking).toBe("misconfigured");
    });

    it("reports content capture only when LANGFUSE_CAPTURE_CONTENT is exactly true", async () => {
      process.env.LANGFUSE_CAPTURE_CONTENT = "true";
      expect((await controller.health()).observability.aiContentCapture).toBe(true);
      process.env.LANGFUSE_CAPTURE_CONTENT = "1";
      expect((await controller.health()).observability.aiContentCapture).toBe(false);
    });
  });

  it("reports an email tracking migration that is not ready without reading records", async () => {
    prisma.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) => {
      if (sql.join("").includes('FROM "EmailDelivery"')) throw new Error("missing table");
      return [{ ready: true, count: 3 }];
    });
    expect(await controller.health()).toMatchObject({ ok: false, db: "ok", emailTracking: "unavailable" });
  });
});
