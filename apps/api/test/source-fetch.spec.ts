import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { lookup } from "node:dns/promises";
import { safeFetch } from "../src/common/ssrf";
import { politeFetch } from "../src/monitored-sources/source-fetch";
import { forgetRobotsForTests } from "../src/monitored-sources/robots";

jest.mock("node:dns/promises", () => ({ lookup: jest.fn() }));

/**
 * politeFetch is the transport of every monitored-source check, and of every
 * sub-page and API URL those checks find in the pages they read — URLs that
 * whoever controls a monitored page chooses. Real sockets and a real local
 * server: what is under test is where the connection goes.
 */
describe("politeFetch", () => {
  const lookupSpy = lookup as unknown as jest.Mock;
  let server: Server;
  let port: number;
  let handler: (req: IncomingMessage, res: ServerResponse) => void;
  const seen: IncomingMessage[] = [];
  const noRobots = (res: ServerResponse) => { res.writeHead(404); res.end(); };
  let robots = noRobots;
  const originalNodeEnv = process.env.NODE_ENV;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/robots.txt") { robots(res); return; }
      seen.push(req);
      handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    seen.length = 0;
    robots = noRobots;
    forgetRobotsForTests();
    process.env.POLITE_FETCH_GAP_MS = "0";
    lookupSpy.mockReset();
    process.env.NODE_ENV = "test";
    // The local server stands in for a public site; only these names may be private.
    process.env.SSRF_ALLOW_PRIVATE_HOSTS = "127.0.0.1,feed.example.test";
  });

  afterEach(() => {
    delete process.env.SSRF_ALLOW_PRIVATE_HOSTS;
    process.env.NODE_ENV = originalNodeEnv;
    delete process.env.POLITE_FETCH_GAP_MS;
  });

  it("asks robots.txt first and leaves a closed page alone", async () => {
    robots = (res) => { res.writeHead(200); res.end("User-agent: *\nDisallow: /program"); };
    handler = (_req, res) => { res.writeHead(200); res.end("x"); };

    expect(await politeFetch(`http://127.0.0.1:${port}/program`)).toEqual({ outcome: "error", error: "robots.txt ne dopušta čitanje ove stranice", forbidden: true });
    expect(seen).toHaveLength(0);
    expect((await politeFetch(`http://127.0.0.1:${port}/dogadanja`)).outcome).toBe("ok");
  }, 15_000);

  it("does not read a site whose robots.txt answers with a server error", async () => {
    robots = (res) => { res.writeHead(503); res.end(); };
    expect(await politeFetch(`http://127.0.0.1:${port}/program`)).toMatchObject({ outcome: "error", error: expect.stringContaining("robots.txt") });
    expect(seen).toHaveLength(0);
  }, 15_000);

  it("keeps two reads of one site apart", async () => {
    process.env.POLITE_FETCH_GAP_MS = "300";
    const at: number[] = [];
    handler = (_req, res) => { at.push(performance.now()); res.writeHead(200); res.end("x"); };
    await Promise.all([politeFetch(`http://127.0.0.1:${port}/a`), politeFetch(`http://127.0.0.1:${port}/b`)]);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(250);
  }, 15_000);

  it("hands over a PDF as bytes", async () => {
    handler = (_req, res) => { res.writeHead(200, { "content-type": "application/pdf" }); res.end("%PDF-1.7 x"); };
    const file = await politeFetch(`http://127.0.0.1:${port}/program.pdf`);
    expect(file).toMatchObject({ outcome: "ok", body: "" });
    expect(file.outcome === "ok" && file.bytes?.toString()).toBe("%PDF-1.7 x");
  }, 15_000);

  // DNS rebinding: the guard resolved the name, then plain fetch resolved it
  // again when connecting, so a resolver answering differently the second
  // time chose the socket. "feed.example.test" can only ever resolve through
  // the guard's lookup (.test never exists in real DNS), so reaching the local
  // server proves the connection used the address the guard approved.
  it("connects to the address the guard approved instead of resolving the name again", async () => {
    lookupSpy.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    handler = (_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<h1>Program</h1>"); };

    const result = await politeFetch(`http://feed.example.test:${port}/program`);

    expect(result).toMatchObject({ outcome: "ok", httpStatus: 200, body: "<h1>Program</h1>" });
    expect(lookupSpy.mock.calls.map((call) => call[0])).toEqual(["feed.example.test", "feed.example.test"]); // robots.txt, then the page
  }, 15_000);

  it("sends the conditional headers and reports an unchanged page as not modified", async () => {
    handler = (req, res) => {
      if (req.headers["if-none-match"] === '"v1"') { res.writeHead(304); res.end(); return; }
      res.writeHead(200, { etag: '"v1"' }); res.end("x");
    };

    const result = await politeFetch(`http://127.0.0.1:${port}/`, { etag: '"v1"', lastModified: "Wed, 01 Jan 2099 00:00:00 GMT" });

    expect(result).toEqual({ outcome: "not-modified", httpStatus: 304 });
    expect(seen[0]?.headers).toMatchObject({ "if-none-match": '"v1"', "if-modified-since": "Wed, 01 Jan 2099 00:00:00 GMT" });
    expect(seen[0]?.headers["user-agent"]).toMatch(/^Manifestacije\/1\.0 event-ingestion-bot/);
  }, 15_000);

  it("follows a redirect, returns the page's own validators and reports the final URL", async () => {
    handler = (req, res) => {
      if (req.url === "/old") { res.writeHead(301, { location: "/new" }); res.end(); return; }
      res.writeHead(200, { etag: '"v2"', "last-modified": "Thu, 02 Jan 2099 00:00:00 GMT" }); res.end("moved here");
    };

    const result = await politeFetch(`http://127.0.0.1:${port}/old`);

    expect(result).toMatchObject({
      outcome: "ok", httpStatus: 200, body: "moved here", etag: '"v2"',
      lastModified: "Thu, 02 Jan 2099 00:00:00 GMT", finalUrl: `http://127.0.0.1:${port}/new`,
    });
  }, 15_000);

  it("refuses a redirect to an internal address without connecting to it", async () => {
    handler = (_req, res) => { res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }); res.end(); };

    const result = await politeFetch(`http://127.0.0.1:${port}/`);

    expect(result.outcome).toBe("error");
    expect(result).toMatchObject({ error: expect.stringContaining("169.254.169.254") });
    expect(seen).toHaveLength(1);
  }, 15_000);

  it("reports an error status and an oversized body as errors", async () => {
    handler = (req, res) => {
      if (req.url === "/gone") { res.writeHead(410); res.end(); return; }
      res.writeHead(200); res.end(Buffer.alloc(5 * 1024 * 1024 + 1, 97));
    };

    expect(await politeFetch(`http://127.0.0.1:${port}/gone`)).toEqual({ outcome: "error", error: "HTTP 410", httpStatus: 410 });
    // The status the page answered with is kept: it is what the source's
    // last-HTTP-status column records for the failed check.
    expect(await politeFetch(`http://127.0.0.1:${port}/huge`)).toEqual({ outcome: "error", error: `Response exceeded ${5 * 1024 * 1024} bytes`, httpStatus: 200 });
  }, 15_000);

  // The budget covers reading the body, not only waiting for headers: a page
  // that answers at once and then sends a byte every half second would
  // otherwise hold an unattended check for as long as it likes. The plain
  // fetch politeFetch used before had this through its abort signal.
  it("gives up on a body that arrives too slowly, within the time budget", async () => {
    let drip: NodeJS.Timeout | undefined;
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      let sent = 0;
      drip = setInterval(() => {
        res.write("x");
        sent += 1;
        if (sent === 12) { clearInterval(drip); res.end(); }
      }, 500);
    };

    const started = performance.now();
    await expect(safeFetch(`http://127.0.0.1:${port}/slow`, { timeoutMs: 800 })).rejects.toBeDefined();
    clearInterval(drip);
    expect(performance.now() - started).toBeLessThan(2_000);
  }, 15_000);
});
