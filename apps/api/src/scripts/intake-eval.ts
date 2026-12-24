/**
 * Live eval of AI-first event creation: each fixture goes through the real
 * intake path (AiIntakeService.start: persist, PDF reading, the production
 * extractor, past-event filter, duplicate flagging, the review view), against
 * a disposable local database, with the real model. The answers are scored
 * field by field against values written by hand (test/fixtures/intake-eval).
 *
 *   pnpm --filter api eval:intake -- --live --max-usd 0.95 \
 *     --db postgresql://…@127.0.0.1:5442/intake_eval --out intake-eval.json [--only id,id]
 *
 * Spending: refuses to start without --live and --max-usd. Before every model
 * request it counts the request's input tokens (the free count endpoint) and
 * stops when that request's worst case — its input at the cache-write price
 * plus its whole output budget — could take the total over the limit. No
 * automatic retries beyond the SDK's own one on a failed connection.
 *
 * Isolation: the only credential read is ANTHROPIC_API_KEY, taken from the
 * repository's .env by name; every other key there is blanked before any
 * module loads, so Prisma's own .env loading cannot fill them in. No mail,
 * Cloudinary, Google, PostHog, Sentry or Langfuse; the database must be the
 * local 5442/intake_eval one.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

function arg(name: string) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const FIXTURES = join(__dirname, "../../test/fixtures/intake-eval");
/** The repository .env (a worktree has none of its own: pass --env). */
const ENV_FILE = arg("--env") ?? resolve(__dirname, "../../../../.env");

type Expected = {
  title: string; startsAt: string; acceptStartsAt?: string[]; endsAt?: string; occurrences?: string[];
  venueName?: string; acceptVenue?: string[]; address?: string; city?: string; organizer?: string;
  isFree?: boolean | null; price?: string; ticketUrl?: string; confirmDate?: boolean; duplicate?: boolean;
};
type EvalCase = { id: string; covers: string[]; input: { images?: string[]; pdf?: string; text?: string }; expected: Expected[]; allowedCounts?: number[]; optionalExtra?: string[] };
type FieldCheck = { field: string; expected: unknown; extracted: unknown; ok: boolean; kind?: "wrong" | "missing" | "invented" };

function isolateEnv(databaseUrl: string) {
  const lines = readFileSync(ENV_FILE, "utf8").split("\n");
  let key: string | undefined;
  for (const line of lines) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    if (match[1] === "ANTHROPIC_API_KEY") key = match[2].trim().replace(/^["']|["']$/g, "");
    else process.env[match[1]] = "";
  }
  for (const name of ["LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY", "SENTRY_DSN", "POSTHOG_API_KEY", "POSTHOG_PROJECT_API_KEY", "AI_CONTENT_CAPTURE"]) process.env[name] = "";
  process.env.EMAIL_DELIVERY_MODE = "disabled";
  process.env.DATABASE_URL = databaseUrl;
  if (!key) throw new Error("ANTHROPIC_API_KEY is not in .env");
  process.env.ANTHROPIC_API_KEY = key;
}

const norm = (value: unknown) => String(value ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const contains = (a: unknown, b: unknown) => { const x = norm(a); const y = norm(b); return Boolean(x && y && (x.includes(y) || y.includes(x))); };

/** Zagreb wall-clock "YYYY-MM-DDTHH:mm" of a stored instant, or "" when there is none. */
function zagreb(iso: unknown): string {
  if (typeof iso !== "string" || !iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zagreb", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

type Candidate = Record<string, unknown> & { title?: string; startsAt?: string; endsAt?: string | null; occurrences?: { startsAt: string }[]; venueName?: string; address?: string; city?: string; organizerName?: string; isFree?: boolean | null; priceText?: string; ticketUrl?: string; origins?: { confirmDate: boolean; yearAssumed: boolean; missing: string[] }; duplicates?: unknown[]; hiddenDuplicate?: boolean; _existingEventId?: number };

function score(expected: Expected, c: Candidate): FieldCheck[] {
  const checks: FieldCheck[] = [];
  const add = (field: string, exp: unknown, got: unknown, ok: boolean) => {
    const empty = got === "" || got === null || got === undefined;
    const expEmpty = exp === "" || exp === null || exp === undefined;
    checks.push({ field, expected: exp, extracted: got, ok, ...(ok ? {} : { kind: empty && !expEmpty ? "missing" as const : !empty && expEmpty ? "invented" as const : "wrong" as const }) });
  };
  add("title", expected.title, c.title, contains(c.title, expected.title));
  const start = zagreb(c.startsAt);
  add("startsAt", expected.startsAt, start, start === expected.startsAt || (expected.acceptStartsAt ?? []).includes(start));
  if (expected.endsAt !== undefined) add("endsAt", expected.endsAt, zagreb(c.endsAt), zagreb(c.endsAt) === expected.endsAt);
  if (expected.occurrences) {
    const got = (c.occurrences ?? []).map((o) => zagreb(o.startsAt)).sort();
    add("occurrences", expected.occurrences, got, JSON.stringify(got) === JSON.stringify([...expected.occurrences].sort()));
  }
  if (expected.venueName !== undefined) {
    add("venueName", expected.venueName, c.venueName ?? "", expected.venueName === "" ? !c.venueName : contains(c.venueName, expected.venueName) || (expected.acceptVenue ?? []).some((v) => contains(c.venueName, v)));
  }
  if (expected.address !== undefined) add("address", expected.address, c.address ?? "", contains(c.address, expected.address));
  if (expected.city !== undefined) add("city", expected.city, c.city ?? "", expected.city === "" ? !c.city : norm(c.city) === norm(expected.city));
  if (expected.organizer !== undefined) add("organizer", expected.organizer, c.organizerName ?? "", contains(c.organizerName, expected.organizer));
  if (expected.isFree !== undefined) add("isFree", expected.isFree, c.isFree ?? null, (c.isFree ?? null) === expected.isFree);
  if (expected.price !== undefined) {
    const text = String(c.priceText ?? "");
    add("price", expected.price, text, expected.price === "" ? text.trim() === "" : expected.price.split("|").some((p) => text.includes(p)));
  }
  if (expected.ticketUrl !== undefined) add("ticketUrl", expected.ticketUrl, c.ticketUrl ?? "", (c.ticketUrl ?? "").replace(/\/$/, "") === expected.ticketUrl.replace(/\/$/, ""));
  if (expected.confirmDate !== undefined) add("confirmDate", expected.confirmDate, c.origins?.confirmDate ?? false, (c.origins?.confirmDate ?? false) === expected.confirmDate);
  if (expected.duplicate !== undefined) {
    const flagged = Boolean(c._existingEventId) || (c.duplicates?.length ?? 0) > 0 || Boolean(c.hiddenDuplicate);
    add("duplicate", expected.duplicate, flagged, flagged === expected.duplicate);
  }
  return checks;
}

async function main() {
  const maxUsd = Number(arg("--max-usd"));
  const databaseUrl = arg("--db") ?? "";
  if (!process.argv.includes("--live") || !Number.isFinite(maxUsd) || maxUsd <= 0) {
    console.error("Refusing to run: this calls the paid model. Pass --live and --max-usd <dollars>.");
    process.exit(2);
  }
  const db = new URL(databaseUrl);
  if (db.hostname !== "127.0.0.1" || db.port !== "5442" || db.pathname !== "/intake_eval") {
    console.error("Refusing to run: --db must be the local 127.0.0.1:5442/intake_eval database.");
    process.exit(2);
  }
  isolateEnv(databaseUrl);

  // Modules load only now, with the environment above.
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const { PrismaClient } = await import("@prisma/client");
  const { AiEventParserService, EXTRACTION_MODEL } = await import("../ai-parser/ai-event-parser.service");
  const { DuplicatesService } = await import("../duplicates/duplicates.service");
  const { EventsService } = await import("../events/events.service");
  const { AdminService } = await import("../admin/admin.service");
  const { OrganizerService } = await import("../organizers/organizer.service");
  const { AiIntakeService } = await import("../ai-intake/ai-intake.service");
  const { estimateCostUsd, MODEL_PRICING_USD_PER_MTOK } = await import("../observability/ai-trace");

  // ---- budget, enforced before each request
  const price = MODEL_PRICING_USD_PER_MTOK[EXTRACTION_MODEL];
  let spent = 0;
  let requests = 0;
  let blocked = 0;
  let current: { input: number; output: number; cacheWrite: number; cacheRead: number; costUsd: number; calls: number } = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, costUsd: 0, calls: 0 };
  const messages = Object.getPrototypeOf(new Anthropic({ apiKey: "unused" }).messages) as { create: (...args: unknown[]) => Promise<unknown>; countTokens: (...args: unknown[]) => Promise<{ input_tokens: number }> };
  const originalCreate = messages.create;
  messages.create = async function (this: typeof messages, body: { model: string; max_tokens: number; system?: unknown; messages: unknown }, ...rest: unknown[]) {
    const counted = await this.countTokens({ model: body.model, system: body.system, messages: body.messages });
    // The structured-output format adds an undisclosed prompt; 1,500 tokens is generous.
    const worst = ((counted.input_tokens + 1500) * price.cacheWrite + body.max_tokens * price.output) / 1e6;
    if (spent + worst > maxUsd) {
      blocked += 1;
      throw new Error(`budget: this request could cost up to $${worst.toFixed(4)}; $${spent.toFixed(4)} spent of $${maxUsd}`);
    }
    requests += 1;
    const response = await originalCreate.call(this, body, ...rest) as { usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number } };
    const cost = estimateCostUsd(body.model, response.usage)?.total ?? worst;
    spent += cost;
    current = {
      input: current.input + (response.usage?.input_tokens ?? 0), output: current.output + (response.usage?.output_tokens ?? 0),
      cacheWrite: current.cacheWrite + (response.usage?.cache_creation_input_tokens ?? 0), cacheRead: current.cacheRead + (response.usage?.cache_read_input_tokens ?? 0),
      costUsd: current.costUsd + cost, calls: current.calls + 1,
    };
    return response;
  } as typeof messages.create;

  // ---- services, as the API wires them, with nothing that leaves the machine but the model call
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const cache = { revalidate: async () => true };
  const duplicates = new DuplicatesService(prisma as never);
  const events = new EventsService(prisma as never, duplicates as never, cache as never);
  const parser = new AiEventParserService();
  const email = { webUrl: "https://example.test", sendEventSubmitted: async () => undefined, sendEventPublished: async () => undefined, sendAdminNewSubmission: async () => undefined, sendAdminAutoPublished: async () => undefined };
  const admin = new AdminService(prisma as never, events, parser, duplicates, cache as never, email as never, {} as never);
  const organizers = new OrganizerService(prisma as never, events, parser, duplicates, email as never, { syncEventSubmitter: async () => undefined } as never, cache as never);
  const intake = new AiIntakeService(prisma as never, parser, duplicates, events, organizers, admin, cache as never, {} as never);

  const file = JSON.parse(readFileSync(join(FIXTURES, "cases.json"), "utf8")) as { seed: { title: string; startsAt: string; city: string; venueName: string }[]; cases: EvalCase[] };
  const only = arg("--only")?.split(",");
  const cases = only ? file.cases.filter((c) => only.includes(c.id)) : file.cases;

  // ---- a fresh disposable database: taxonomy, an admin, and the event the programme repeats
  await prisma.aiIntakeRun.deleteMany();
  await prisma.sourceDocument.deleteMany();
  await prisma.eventDuplicateCandidate.deleteMany();
  await prisma.eventSource.deleteMany();
  await prisma.eventOccurrence.deleteMany();
  await prisma.event.deleteMany();
  await prisma.user.deleteMany();
  const regionId = (await prisma.region.upsert({ where: { slug: "slavonija" }, update: {}, create: { name: "Slavonija", slug: "slavonija" } })).id;
  const countyId = (await prisma.county.upsert({ where: { slug: "eval-zupanija" }, update: {}, create: { name: "Eval županija", slug: "eval-zupanija", regionId } })).id;
  for (const [name, slug, lat, lng] of [["Osijek", "osijek", 45.55, 18.69], ["Vukovar", "vukovar", 45.35, 19.0], ["Đakovo", "dakovo", 45.31, 18.41], ["Vinkovci", "vinkovci", 45.29, 18.8], ["Našice", "nasice", 45.49, 18.09], ["Slavonski Brod", "slavonski-brod", 45.16, 18.01], ["Belišće", "belisce", 45.68, 18.4]] as const) {
    await prisma.city.upsert({ where: { slug }, update: {}, create: { name, slug, countyId, lat, lng } });
  }
  for (const [name, slug] of [["Glazba", "glazba"], ["Kultura", "kultura"], ["Sajmovi", "sajmovi"], ["Radionice", "radionice"], ["Film", "film"], ["Predstava", "predstava"], ["Predavanje", "predavanje"], ["Sport", "sport"], ["Ostalo", "ostalo"]] as const) {
    await prisma.category.upsert({ where: { slug }, update: {}, create: { name, slug } });
  }
  const adminUser = await prisma.user.create({ data: { email: "eval-admin@example.test", name: "Eval admin", passwordHash: "unused", role: "ADMIN" } });
  for (const seed of file.seed) {
    const startsAt = new Date(`${seed.startsAt}:00+01:00`).toISOString();
    await events.createFromDto({ title: seed.title, description: "Postojeći događaj (eval).", startsAt, cityName: seed.city, venueName: seed.venueName } as never, { status: "PUBLISHED", sourceType: "MANUAL", createdByUserId: adminUser.id } as never);
  }
  const actor = { channel: "admin" as const, userId: adminUser.id };

  const results: unknown[] = [];
  const fieldTotals: Record<string, { checked: number; correct: number }> = {};
  for (const testCase of cases) {
    current = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, costUsd: 0, calls: 0 };
    const started = Date.now();
    const screenshots = (testCase.input.images ?? []).map((name) => ({ base64: readFileSync(join(FIXTURES, name)).toString("base64"), mediaType: "image/jpeg" }));
    const pdf = testCase.input.pdf ? readFileSync(join(FIXTURES, testCase.input.pdf)) : undefined;
    let view: Awaited<ReturnType<typeof intake.read>> | undefined;
    let error: string | undefined;
    try {
      const started = await intake.start(actor, { text: testCase.input.text, screenshots: screenshots.length ? screenshots : undefined } as never, pdf ? { buffer: pdf, mimetype: "application/pdf", size: pdf.length } : undefined);
      await intake.settled(started.id);
      view = await intake.read(actor, started.id);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const durationMs = Date.now() - started;
    const source = view ? await prisma.eventSource.findUnique({ where: { id: view.id }, include: { document: { select: { readMode: true, pageCount: true } }, intakeRuns: true } }) : null;
    const stored = ((source?.parsedJson as { candidates?: Candidate[] } | null)?.candidates ?? []);
    const candidates: Candidate[] = (view?.candidates ?? []).map((c, i) => ({ ...(c as unknown as Candidate), organizerName: stored[i]?.organizerName, _existingEventId: stored[i]?._existingEventId }));

    // Match expected events to candidates by title, best first.
    const unmatched = [...candidates];
    const matched: { expected: string; extracted?: string; checks: FieldCheck[] }[] = [];
    for (const expected of testCase.expected) {
      const index = unmatched.findIndex((c) => contains(c.title, expected.title));
      if (index < 0) { matched.push({ expected: expected.title, checks: [] }); continue; }
      const [candidate] = unmatched.splice(index, 1);
      matched.push({ expected: expected.title, extracted: candidate.title, checks: score(expected, candidate) });
    }
    const extras = unmatched.filter((c) => !(testCase.optionalExtra ?? []).some((t) => contains(c.title, t))).map((c) => ({ title: c.title, startsAt: zagreb(c.startsAt), city: c.city }));
    const countOk = testCase.allowedCounts ? testCase.allowedCounts.includes(candidates.length) : candidates.length - (unmatched.length - extras.length) === testCase.expected.length;
    const missed = matched.filter((m) => !m.extracted && !(testCase.allowedCounts?.includes(0) && candidates.length === 0)).map((m) => m.expected);
    const errors = matched.flatMap((m) => m.checks.filter((c) => !c.ok).map((c) => ({ event: m.expected, ...c })));
    for (const m of matched) for (const c of m.checks) {
      const total = (fieldTotals[c.field] ??= { checked: 0, correct: 0 });
      total.checked += 1;
      if (c.ok) total.correct += 1;
    }
    const run = source?.intakeRuns.at(-1);
    const result = {
      id: testCase.id, covers: testCase.covers,
      inputKind: testCase.input.pdf ? `pdf (${source?.document?.readMode ?? "?"}, ${source?.document?.pageCount ?? "?"} p.)` : testCase.input.images ? `image x${testCase.input.images.length}` : "text",
      state: view?.state ?? "error", error: error ?? view?.error,
      expectedCount: testCase.allowedCounts ?? testCase.expected.length, extractedCount: candidates.length, countOk,
      missedEvents: missed, extraEvents: extras, fieldErrors: errors, matched,
      passed: !error && view?.state === "ready" && countOk && !missed.length && !extras.length && !errors.length,
      durationMs, run: run ? { status: run.status, errorCode: run.errorCode, modelCalls: run.modelCalls, durationMs: run.durationMs, costUsd: run.costUsd } : null,
      tokens: { input: current.input, output: current.output, cacheWrite: current.cacheWrite, cacheRead: current.cacheRead }, requests: current.calls, costUsd: Number(current.costUsd.toFixed(5)),
      sourceId: view?.id,
    };
    results.push(result);
    console.log(`${result.passed ? "PASS" : "FAIL"} ${testCase.id}: ${candidates.length} candidates, ${errors.length} field errors, ${missed.length} missed, ${extras.length} extra, ${durationMs} ms, $${result.costUsd} (total $${spent.toFixed(4)})${result.error ? ` — ${result.error}` : ""}`);
  }

  // The rest of the path, with no model call: a reviewed candidate becomes a draft event.
  let submitCheck: unknown;
  const jazz = (results as { id: string; sourceId?: number }[]).find((r) => r.id === "single-poster-price-ticket")?.sourceId;
  if (jazz) {
    try {
      const outcome = await intake.submitAdmin(adminUser.id, jazz, { items: [{ candidateIndex: 0 }], publish: false } as never);
      const event = outcome.results[0]?.eventId ? await prisma.event.findUnique({ where: { id: outcome.results[0].eventId }, include: { city: true, category: true } }) : null;
      const again = await intake.submitAdmin(adminUser.id, jazz, { items: [{ candidateIndex: 0 }], publish: false } as never);
      submitCheck = { first: outcome.results, repeat: again.results, event: event && { status: event.status, title: event.title, startsAt: zagreb(event.startsAt.toISOString()), city: event.city?.name, category: event.category?.slug, isFree: event.isFree, priceText: event.priceText, ticketUrl: event.ticketUrl } };
    } catch (e) {
      submitCheck = { error: e instanceof Error ? e.message : String(e) };
    }
  }

  const summary = {
    ranAt: new Date().toISOString(), model: EXTRACTION_MODEL, maxUsd, spentUsd: Number(spent.toFixed(5)), requests, requestsBlockedByBudget: blocked,
    cases: results.length, passedCases: (results as { passed: boolean }[]).filter((r) => r.passed).length,
    fieldAccuracy: Object.fromEntries(Object.entries(fieldTotals).map(([field, t]) => [field, `${t.correct}/${t.checked}`])),
    submitCheck, results,
  };
  const out = arg("--out") ?? `intake-eval-${Date.now()}.json`;
  writeFileSync(out, JSON.stringify(summary, null, 2));
  console.log(`${summary.passedCases}/${summary.cases} cases passed; ${requests} requests; ~$${summary.spentUsd} spent of $${maxUsd}. Written to ${out}.`);
  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
