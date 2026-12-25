import { BadRequestException } from "@nestjs/common";
import { MonitoredSourcesService } from "../src/monitored-sources/monitored-sources.service";

jest.mock("../src/monitored-sources/source-fetch", () => ({
  ...jest.requireActual("../src/monitored-sources/source-fetch"),
  politeFetch: jest.fn(),
}));
jest.mock("../src/observability/report", () => ({
  ...jest.requireActual("../src/observability/report"),
  reportError: jest.fn(),
}));
jest.mock("../src/observability/posthog", () => ({
  ...jest.requireActual("../src/observability/posthog"),
  captureServerEvent: jest.fn(),
}));
import { politeFetch } from "../src/monitored-sources/source-fetch";
import { reportError } from "../src/observability/report";
import { captureServerEvent } from "../src/observability/posthog";

/**
 * Seam: a source check driven end to end with a fake database and fetch,
 * the model call failing. A broken source is retried every few minutes, so
 * only the first failure of a streak may reach Sentry.
 */
type Row = Record<string, unknown>;

function harness(consecutiveFailures: number, failure: Error, trigger?: "cron" | "manual") {
  const sourceRow: Row = {
    id: 7, url: "https://example.org/program", sourceType: "LISTING_PAGE", isActive: true, checkIntervalMinutes: 60,
    etag: null, lastModified: null, contentHash: null, contentFingerprint: null, lastFullParseAt: null,
    checkingSince: null, consecutiveFailures, organizerId: null,
  };
  const prisma = {
    $queryRaw: async () => [{ spent: 0 }],
    ingestionJob: { create: async () => ({ id: 42 }), update: async () => ({}) },
    monitoredSource: {
      findUniqueOrThrow: async () => ({ ...sourceRow }),
      update: async () => ({ ...sourceRow }),
    },
  };
  const parser = {
    extractEventSubLinks: () => [],
    extractAllPageLinks: () => [],
    extractEmbeddedEvents: () => null,
    extractJsonLdEvents: () => null,
    textForFingerprint: (html: string) => html,
    parseListingWithLlm: async () => { throw failure; },
  };
  (politeFetch as jest.Mock).mockResolvedValue({
    outcome: "ok", httpStatus: 200, body: "<html><body>Program: koncert 20. prosinca u 19:00, Osijek, dvorana.</body></html>", etag: null, lastModified: null, finalUrl: sourceRow.url,
  });
  const service = new MonitoredSourcesService(prisma as never, parser as never, null as never);
  return () => (service as never as { checkClaimedSource(s: Row, t?: string): Promise<void> }).checkClaimedSource({ ...sourceRow }, trigger);
}

describe("monitored source failures reaching Sentry", () => {
  beforeEach(() => (reportError as jest.Mock).mockReset());

  it("reports the first failure of a streak with the source and job IDs", async () => {
    await harness(0, new Error("model call broke"))();

    expect(reportError).toHaveBeenCalledTimes(1);
    expect((reportError as jest.Mock).mock.calls[0][1]).toMatchObject({
      operation: "monitored_source.check",
      ids: { monitored_source_id: 7, ingestion_job_id: 42 },
    });
  });

  it("does not report the same source again while it keeps failing", async () => {
    await harness(3, new Error("model call broke"))();

    expect(reportError).not.toHaveBeenCalled();
  });

  it("does not report an expected 4xx outcome", async () => {
    await harness(0, new BadRequestException("AI nije mogao obraditi sadržaj."))();

    expect(reportError).not.toHaveBeenCalled();
  });
});

describe("monitored source checks reaching PostHog", () => {
  beforeEach(() => { (reportError as jest.Mock).mockReset(); (captureServerEvent as jest.Mock).mockReset(); });

  it("records a failed check once, with its trigger, source, job and duration", async () => {
    await harness(3, new Error("model call broke"), "manual")();

    expect(captureServerEvent).toHaveBeenCalledTimes(1);
    const [event, properties] = (captureServerEvent as jest.Mock).mock.calls[0];
    expect(event).toBe("ingestion_check");
    expect(properties).toMatchObject({ outcome: "failed", trigger: "manual", monitored_source_id: 7, ingestion_job_id: 42, source_type: "LISTING_PAGE", failures_before_check: 3 });
    expect(typeof properties.duration_ms).toBe("number");
    expect(JSON.stringify(properties)).not.toContain("model call broke");
  });

  it("records an unchanged page as not modified, from the cron by default", async () => {
    (politeFetch as jest.Mock).mockReset();
    const check = harness(0, new Error("unused"));
    (politeFetch as jest.Mock).mockResolvedValue({ outcome: "not-modified", httpStatus: 304 });
    await check();

    expect((captureServerEvent as jest.Mock).mock.calls[0][1]).toMatchObject({ outcome: "not_modified", trigger: "cron", http_status: 304 });
  });
});
