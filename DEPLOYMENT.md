# Deployment

Staging target: Railway Postgres + Railway API + Vercel web.

## Required Env Vars

API service:

```text
NODE_ENV=production
PORT=3001
DATABASE_URL=<Railway Postgres connection string>
JWT_SECRET=<long random secret>
PUBLIC_WEB_URL=https://manifestacije.hr
WEB_URL=https://manifestacije.hr
REVALIDATE_SECRET=<long random secret, must match web service>
CORS_ALLOWED_ORIGINS=https://<vercel-preview>.vercel.app
SEED_ADMIN_EMAIL=admin@manifestacije.test
SEED_ADMIN_PASSWORD=<staging admin password>
SEED_DEMO_DATA=true
OPENAI_API_KEY=
CLOUDINARY_CLOUD_NAME=<cloudinary cloud name>
CLOUDINARY_API_KEY=<cloudinary api key>
CLOUDINARY_API_SECRET=<cloudinary api secret>
CLOUDINARY_UPLOAD_FOLDER=manifestacije/events
RESEND_API_KEY=<resend api key>
EMAIL_PROVIDER=resend
EMAIL_DELIVERY_MODE=resend
EMAIL_FROM_NAME=Manifestacije.hr
EMAIL_FROM_ADDRESS=info@manifestacije.hr
EMAIL_REPLY_TO=info@manifestacije.hr
ADMIN_NOTIFICATION_EMAIL=info@manifestacije.hr
PASSWORD_RESET_TOKEN_TTL_MINUTES=30
PASSWORD_RESET_URL=https://manifestacije.hr/reset-password
ORGANIZER_CLAIM_TOKEN_TTL_MINUTES=10080
ORGANIZER_CLAIM_URL=https://manifestacije.hr/preuzmi-profil
RESEND_WEBHOOK_SECRET=<resend webhook signing secret>
```

Web service:

```text
NEXT_PUBLIC_API_URL=https://<railway-api-domain>
NEXT_PUBLIC_WEB_URL=https://manifestacije.hr
REVALIDATE_SECRET=<long random secret, must match API service>
```

`NEXT_PUBLIC_API_URL` must be API origin only, without `/api`.

`REVALIDATE_SECRET` guards `POST /api/revalidate`, which the API calls after
event/partner writes to bust the ISR cache immediately. Without it set on
both services (same value), admin changes silently sit stale until the
tag's cache TTL expires (up to 1 hour).

Optional, for automated event discovery (`docs/source-discovery.md`):
`DISCOVERY_AI_DAILY_USD` (default 0.5; 0 switches the model off for sources),
`DISCOVERY_AI_CHECK_USD` (per source and day, default 0.25), `DISCOVERY_AI_MODEL` (default
`claude-haiku-4-5`) and `POLITE_FETCH_GAP_MS` (default
1000). The defaults apply when they are unset.

## Railway Postgres And API

1. Create Railway project.
2. Add PostgreSQL service.
3. Add API service from this repo.
4. Set API root directory to repo root.
5. Set API env vars above. Use Railway `DATABASE_URL`.
6. Build command:

```bash
pnpm install --frozen-lockfile
pnpm --filter api build
```

7. Start command:

```bash
pnpm --filter api start
```

8. Run migrations after deploy:

```bash
pnpm --filter api prisma:migrate
```

This uses `prisma migrate deploy`, not dev migration.

9. Seed staging DB:

```bash
pnpm --filter api prisma:seed
```

For production, set `SEED_DEMO_DATA=false` before seed if demo events should not be created.

Railway pre-deploy command can run all three root scripts:

```bash
pnpm prisma:migrate && pnpm prisma:seed && pnpm locations:repair
```

`locations:repair` self-heals any City stuck on a bad/placeholder region
(from an old failed geocode or an older version of the resolution logic) by
re-geocoding it — see "Event Location & Region Resolution" below. It's
idempotent and fast when nothing's broken, so it's safe to run on every
deploy. New events also self-heal the city they use the moment it's
referenced again, independent of this — this pre-deploy run is a sweep for
cities nothing has touched since the last fix.

## Vercel Web

1. Import repo in Vercel.
2. Set project root to `apps/web`.
3. Set env vars:

```text
NEXT_PUBLIC_API_URL=https://<railway-api-domain>
NEXT_PUBLIC_WEB_URL=https://manifestacije.hr
```

4. Build command:

```bash
pnpm build
```

5. Output is standard Next.js.

## Error Monitoring (Sentry)

Errors on both apps, plus sampled performance tracing on the API only, on the
free Developer plan. Profiling and session replay are off, and the web app does
not trace. With no DSN set, nothing is initialised and nothing is sent.

API tracing (`sampleTrace` in `apps/api/src/observability/sentry.ts`):
- **Traced in full:** every editor's write, meaning POST, PUT, PATCH and
  DELETE under `/api/admin/` and `/api/organizer/`, when the request carries a
  session token this API signed. The duplicate check that fires while a form
  is edited is excluded.
- **Sampled** at `SENTRY_TRACES_SAMPLE_RATE` (default `0.05`): every other
  request, including such a write without a valid token. The sampler runs
  before the guard, so an unauthenticated write cannot spend the span quota.
- **Never traced:** `/api/health`, `/api/auth/*`, preflights, and outgoing
  calls made outside a request.

The sampler draws its own random number and hands the SDK a decided 0 or 1.
A caller's `sentry-trace` header and `baggage` (`sentry-sample_rand`) are
therefore ignored, and no client can raise the rate.

Each trace shows where a request spent its time: the handler, each Prisma
query, and each outgoing call (Resend, geocoding, cache revalidation). An
incoming request is named by its route template (`GET /api/public/events/:slug`,
set by `RouteTemplateInterceptor`), never by its raw path, because an event's
slug can carry a name.

`scrubSpan`:
- drops every raw URL path (`url.path`, `url.full`, `http.target`, `http.url`): an incoming request keeps its route template, an outgoing call its host;
- cuts every query string;
- drops SQL text, headers, bodies, the user agent and the client address;
- redacts every remaining string, as error events are.

What is reported:

- API: every HTTP 5xx and unexpected exception, once, from
  `apps/api/src/observability/http.ts`; monitored-source cron and check
  failures from `monitored-sources.service.ts`. Expected 4xx (validation,
  auth, not found, throttling) is never reported.
- Each report carries `request_id` (the same ID the editor sees as
  "Referentni broj" and the API returns in `X-Request-Id`; on Railway it is the
  edge request ID, so it also finds the line in Railway's HTTP logs), `route`,
  `http_status`, `pipeline_phase` (`ai_extraction`, `ai_output_parse`,
  `persist`), the release (commit SHA) and the user ID — never the request
  body, headers, cookies, screenshots or local variables.
- Web: browser errors, Next.js server errors and the error boundaries. Failed
  API calls leave a breadcrumb with the backend request ID.

API service (Railway):

```text
SENTRY_DSN=<DSN of the Sentry project "manifestacije-api">
SENTRY_ENVIRONMENT=production
SENTRY_TRACES_SAMPLE_RATE=0.05   # optional: share of reads and non-editor writes traced, 0 to 1
```

Web service (Vercel, Production and Preview):

```text
NEXT_PUBLIC_SENTRY_DSN=<DSN of the Sentry project "manifestacije-web">
NEXT_PUBLIC_SENTRY_ENVIRONMENT=production   # "preview" on Preview
SENTRY_ORG=<org slug>
SENTRY_PROJECT=manifestacije-web
SENTRY_AUTH_TOKEN=<organization auth token, scope org:ci>  # Production only; mark Sensitive
```

Source maps are uploaded only when `SENTRY_AUTH_TOKEN` is present in the
build, and the client maps are deleted from the build output afterwards, so
they are never served to browsers. Without the token the build is unchanged
and stack traces stay minified.

If Sentry is unreachable or the monthly quota is used up, events are dropped
by the SDK in the background; requests are answered exactly as before. To
keep an outage from using up the quota, the API sends the same failure at most
once per 10 minutes, and a monitored source that keeps failing is reported on
the first failure of its streak only.

The reference ID is generated by the API, or taken from Railway's edge
(`X-Railway-Request-Id`). A client-sent `X-Request-Id` is ignored.

Not reported yet: the `apps/api/src/scripts/*` one-off scripts (they do not
load `instrument.ts`), e-mail delivery failures (tracked in `EmailDelivery`
and the admin e-mail page instead), and the advisory duplicate detection that
runs after an event is saved.

### Setup (once)

1. In the existing Sentry organisation (or a new free one: choose the **EU**
   data region at sign-up; it cannot be changed later, and an EU DSN has the
   host `…ingest.de.sentry.io`), create two projects: `manifestacije-api`
   (platform Node.js / NestJS) and `manifestacije-web` (Next.js). They must
   not be shared with any other application, so issues and alerts stay
   separate. Stay on **Developer** (free). The error quota belongs to the
   organisation, not the project: in an organisation another application also
   reports to, the 5,000 errors a month are shared.
2. Copy each project's DSN (Project settings → Client Keys). A DSN is not a
   secret, but it is per project: never reuse another application's.
3. Organisation settings → Auth Tokens → create an organisation token (scopes
   `org:ci`) for source maps. Vercel Production only, marked Sensitive.
4. Set the variables above, then redeploy both services.

### Checking it is configured, then that it delivers

`GET /api/health` reports whether each integration started, never a DSN, key
or host:

```json
"observability": { "errorTracking": "on", "aiTracing": "on", "aiContentCapture": false, "aiContentPurge": "ok" }
```

- `on` means the SDK started with a usable configuration. It is **not** proof
  that anything reached Sentry or Langfuse: a revoked DSN key or wrong
  Langfuse keys still show `on`, and only fail when sending.
- `misconfigured`: `SENTRY_DSN` is set but the SDK rejected it, or only one
  of the two Langfuse keys is set, or Langfuse refused its keys or
  `LANGFUSE_BASE_URL` (the API logs which, by variable name only).
- `aiContentCapture` is the `LANGFUSE_CAPTURE_CONTENT` flag. It stays
  `false` in production until content capture is approved.
- `aiContentPurge`: `ok` when an hourly deletion run of old captured text
  found nothing overdue within the last three hours; `stale` holds capture
  back (even with the flag on) until one does; `off` without Langfuse.

The same response carries the monitored-source scheduler, aggregates only:

```json
"scheduler": { "monitoredSources": { "lastTickAt": "2026-12-21T07:05:00.012Z", "active": 1, "nextCheckAt": "2026-12-21T15:50:00.000Z" } }
```

`lastTickAt` is when the five-minute cron last fired in this process (`null`
until the first tick after a start). The cron logs only when a source is due,
so a `lastTickAt` more than five minutes old is the only sign of a stopped
scheduler. A `nextCheckAt` in the past only means work is due: the next tick
(within five minutes) picks it up, and a check already running keeps its
source's `nextCheckAt` until it finishes. Only when `nextCheckAt` is still in
the past after a later tick, more than ten minutes on, was a due source
missed.

Delivery is proven only by an event arriving:

- API: the first unexpected 5xx appears as an issue in `manifestacije-api`
  with a `request_id` tag matching the "Referentni broj" the editor saw.
- Web: the first browser or server error appears in `manifestacije-web`.
  Browser events go straight to the DSN host (no tunnel route), so an ad
  blocker can hide them: test from a browser without one.
- Langfuse: the trace from step 4 of its setup below.

## AI Observability (Langfuse)

Every model call of the event extractor (screenshot and text sources, URL
parsing, re-parse, event supplements, monitored sources, enrichment and
organizer submissions) becomes one Langfuse trace: operation, model, prompt
version (it changes with the prompt or the output schema), the candidates'
structured values, parse mode (strict / repaired / salvaged), the provider's
stop reason, token usage, estimated cost (Haiku 4.5 list prices, read
2026-12-15), lengths, counts and errors. A failed extraction's Sentry event
carries the `langfuse_trace_id` tag. No extra model call is made for this.

**Free plan:** Langfuse Cloud **Hobby**, EU region (`https://cloud.langfuse.com`).
Off unless both keys are set. Set them on **Railway only**:

| Variable | Value |
| --- | --- |
| `LANGFUSE_PUBLIC_KEY` | `pk-lf-…` from the project's API keys |
| `LANGFUSE_SECRET_KEY` | `sk-lf-…`, Railway only: never on Vercel or in `NEXT_PUBLIC_*` |
| `LANGFUSE_BASE_URL` | `https://cloud.langfuse.com` (EU; the default when empty) |
| `LANGFUSE_TRACING_ENVIRONMENT` | optional, e.g. `production` (defaults to the Railway environment name) |
| `LANGFUSE_CAPTURE_CONTENT` | leave unset. `true` adds free text, see below |
| `LANGFUSE_CAPTURE_CONTENT_USER_IDS` | leave unset. Which approved operators' own parsing may carry text, as user IDs (`30,32,33`). Only IDs in `APPROVED_CONTENT_CAPTURE_USER_IDS` (`apps/api/src/observability/langfuse.ts`) count; any other ID is ignored |

**By default no free text is sent.** A trace carries the input's length and
the source's site (origin only, no path), the image type and approximate
size, and of each candidate only values with a fixed shape: start and end
times, all-day flag, occurrences, city, category slug, confidence, missing
fields, and counts (warnings; whether a title, venue, address and date quote
were found; whether the evidence check threw out a start the model gave,
also counted per call as `validation.startsRejected`). Not sent: the submitted text, the model's raw reply, and the
candidate's title, description, venue, address, quotes and warning texts.

`LANGFUSE_CAPTURE_CONTENT=true` adds that free text, redacted. The redaction
removes API keys, authorization headers, cookies, e-mail addresses, phone
numbers, contact lines such as `Kontakt osoba: …` and URL query strings, but
**a person's name elsewhere in the text is not detected** (it cannot be told
from a performer's name).

**Where the text goes, and when it is deleted.** The text is never put on the
model call's own trace. It goes into a separate *content trace* (one
`event-extraction-content` observation, named `<operation>.content`), linked
both ways by ID (`contentTraceId` on the call, `extractionTraceId` on the
content). The call's own trace, with the editors' scores and the quality
metrics, is never deleted.

Langfuse's free plan has no retention setting (its 30-day window hides older
data, it does not delete it), so the API deletes content traces itself:

- **Ledger first.** Each content trace is recorded in the `LangfuseContentTrace`
  table (ID and time only) before any text is put on it; if that write fails,
  the trace carries no text and nothing (a correction included) refers to it. What to delete therefore never depends on what
  Langfuse still lists (on Hobby the API may only reach the last 30 days).
- **Hourly runs** (`LangfuseContentRetentionService`, also at start-up) send
  deletion for every ledger row older than seven days (`CONTENT_RETENTION_DAYS`,
  fixed in code because the privacy page promises seven; there is no setting),
  plus any content trace Langfuse lists that the ledger lacks
  (`DELETE /api/public/traces`, at most two batches of 1000 a run: 48 a day
  against Hobby's 50).
- **Confirmed, not assumed.** Langfuse accepts a deletion and completes it
  later (usually within 15 minutes), without confirmation. A row is removed
  only when a run at least 30 minutes after its deletion was sent read the
  whole listing and no longer found the trace; until then it is sent again
  each run, the never-sent first and then the least recently sent, so rows
  that can no longer be confirmed never hold newer ones back.
- **Timing, while runs and deletions succeed:** text lives at most the
  retention period plus about two and a half hours. During a failure (no
  delete permission, Langfuse down, a backlog) it can stay longer: capture
  stops, but text already sent stays until deletion works again.

Capture fails closed: with the flag on, text is sent only while a ledger is
registered and a run found nothing overdue within the last three hours.
Overdue means a trace still not confirmed deleted 150 minutes after it fell
due, a run that could not send everything due, or a trace too old for the
listing to confirm (29 days). A failed or overdue run stops capture at once
and is reported to Sentry as `langfuse.content_purge`. With capture on and nothing due, a run deletes an ID
no trace has, which proves the key may still delete. Runs continue with the
flag off, so text captured before it was turned off is still deleted.
`LANGFUSE_SECRET_KEY` must therefore belong to a key that may delete traces
("Full access"). The key on Railway on 2026-12-20 could list but not delete
(`403 traces:delete`); with it, capture would never start.

Even with the flag on, a model call carries text only when all of these hold:
- the signed-in user is an approved operator: their ID is in
  `APPROVED_CONTENT_CAPTURE_USER_IDS` (users 30, 32 and 33, the two
  editorial operators the privacy page describes; checked against production on
  2026-12-22) **and** on `LANGFUSE_CAPTURE_CONTENT_USER_IDS`. Configuration
  can only narrow the code's list; adding a person is a code change that
  updates the privacy page with it. `JwtAuthGuard` records the user's ID and
  role from the database row it loads, once the request passed its role
  check; no header can set it. Anything that is not a positive whole number
  is ignored.
- their role is `ADMIN` or `ORGANIZER` (any other role: never). No role is
  changed or raised for capture: user 30 parses as an admin, users 32 and 33
  through their organizer accounts, and the same rules apply to both roles.
- the text is what that user explicitly submitted for parsing in this
  request: every call to the model states `contentOrigin` on its telemetry,
  and only `request_input` can be captured. That is an admin's manual source
  (pasted text, screenshots or a poster; the bulk poster upload sends each
  poster through it, `admin.manual_source`) and an organizer submission
  without a URL (`organizer.submission`). Nothing is fetched for either.
  `third_party` (a page fetched from a URL, by an admin's URL parse or an
  organizer submission with a URL), `stored_source` (a re-parse, a
  supplement to an existing event, which reads the event's stored details)
  and `automated` (monitored sources, including an admin's "Run now", and
  scripts) are never captured, whoever triggers them. TypeScript requires
  `contentOrigin` whenever a call
  passes telemetry; a call without telemetry, or without `contentOrigin`, is
  never captured.

What the operation is called plays no part, so a renamed or new operation
cannot widen capture. To revoke one person, remove their ID and redeploy. Each candidate remembers
whether its call was captured (`_ai.contentCaptured`, `_ai.contentTraceId`).
The corrections dataset never holds free text, captured or not, because
deleting a trace does not delete dataset items: an example from a captured call
points at its content trace, readable until it is deleted.

Never sent, whatever the setting: screenshots and their base64 (media upload
is off), API keys, authorization headers and cookies.

Export is batched in the background with a 5-second timeout. If Langfuse is
down, slow or over the Hobby quota, traces are dropped and extraction carries
on unchanged. Traces still buffered when the process is replaced on redeploy
(at most about 5 seconds' worth) are lost.

### Editor feedback

No extra step for editors. When a parsed candidate is approved (with or
without edits) or rejected, the API compares the model's values with the
approved event: title, date, year, start and end time, venue, city,
category, number of occurrences, and, for text sources, whether a value
appears in the source at all. Each field gets a verdict (`correct`,
`missing`, `extraction_error`, `editorial`, `uncertain`, `fabricated`).

The source text compared is what the model read: the pasted text or the
fetched page, plus any editor supplements. A source with a screenshot or a
supplement image has no text to compare.

An editor's change is never counted as an AI error on its own. It is an
error only when the source text proves it: the source states the editor's
date, time or term and not the model's (`extraction_error`), states a value
the model left empty (`missing`), or does not contain the model's value at
all (`fabricated`). A value the source never gave is `editorial`. Everything
the text cannot decide is `uncertain`: a date the source states both ways (a
rescheduled event), a canonicalised city, a category, and every change on a
screenshot source or on a value a detail page supplied, where no text is at
hand. `uncertain` is scored but never filed as an example. The
result is stored on the candidate (`parsedJson.candidates[i]._feedback`) and,
after the decision is committed, sent as scores on the candidate's trace
(`editor_decision`, `confirmed_extraction_errors`, `field_<name>`).

A candidate with a confirmed error (`extraction_error`, `missing`,
`fabricated`) is filed in the dataset `manifestacije-extraction-corrections`
with the editor's values as the expected output, ready for evaluations.
The example holds the structured values and verdicts; the title and venue
wording and the source text only from a trace that captured content (above).
Otherwise read the source locally by the `eventSourceId` it carries.
Screenshot sources never yield a confirmed error (see above).
Nothing here changes a prompt: that stays a human decision.

Known limits of the comparison:

- It runs when the candidate is imported. Edits made later in the event
  editor (e.g. before publishing a `PENDING_REVIEW` event) are not compared.
- A value filled in by a monitored source's detail-page call is marked
  `fromEnrichment` and scored on that call's trace, not the listing's.
- "Fabricated" is judged on text sources only, word by word with Croatian
  inflection allowed, and on the venue's name only (addresses are geocoded).
- A rejection records the decision only: "the model invented this event" and
  "not an event we want" look the same.
- Whether the SDK retried a call is not recorded (only its retry setting).

### Evaluations

- **CI (free):** `apps/api/test/extraction-eval.spec.ts` replays recorded
  model replies from `apps/api/test/fixtures/extraction-eval/cases.json`
  (synthetic cases shaped on real incidents) through the real extractor and
  scores them deterministically. Catches regressions in parsing and
  normalisation, not prompt quality.
- **Live (costs money, run by hand only):**
  `pnpm --filter api eval:extraction -- --live --max-usd 0.20 --out a.json`
  refuses to start without both flags, stops before any call that could pass
  the limit, and sends no telemetry. It asks for 2048 output tokens (the
  synthetic cases need at most two events), not production's 16384, through
  an eval-only option; production `max_tokens` is unchanged, and all nine
  cases fit under $0.20 at the worst case. Each case logs its stop reason and
  whether structured outputs were used; a case that ran without the schema,
  or hit the 2048 limit, counts as not passed. It needs a valid
  `ANTHROPIC_API_KEY` in the local `.env`. Run it on two prompt versions and
  `pnpm --filter api eval:extraction -- --compare a.json b.json`.
  No model grades another model.

### Setup (once)

1. Sign up at https://cloud.langfuse.com (choose the **EU** region), create
   an organisation and a project, e.g. `manifestacije`. Stay on **Hobby**;
   no card is needed.
2. Project settings → API keys → create. Copy the public and secret key.
3. Railway → service `manifestacije` → Variables: add the variables above,
   then redeploy.
4. Check: `GET /api/health` shows `"aiTracing": "on"` and
   `"aiContentCapture": false` (configured, not yet delivered). Then create a
   source from text in the admin; the trace appearing under Tracing within a
   minute, named `admin.manual_source`, is the proof of delivery.

## Product diagnostics (PostHog)

PostHog is here to answer one question: **what went wrong for an editor?**
Not marketing. It gets three kinds of record, all in one PostHog project on
**PostHog Cloud EU**:

- **Editor workflow events from the API**, under legitimate interest
  (GDPR Art. 6(1)(f)): event created, edited, submitted, approved, rejected,
  published, archived, deleted; image uploaded; source parsed or re-parsed;
  candidate turned into an event; revision approved or rejected; each
  monitored-source check (`ingestion_check`). Each carries the outcome
  (`success` / `failure`), duration, route, internal IDs (`target_id`,
  `result_id`, `ingestion_job_id`…), counts, the failing field names of a
  validation error, the HTTP status and error class — never a title, a
  description, submitted text, an e-mail address or a file. The person is
  `user:<internal id>` with only their role as a property.
- **Server errors** (`$exception`) through the same `reportError` sink that
  feeds Sentry, rate-limited the same way: class, stack frames, a system error
  code when there is one (`error_code`, e.g. `ECONNREFUSED`) and the request
  and session IDs — never the message, which can quote submitted text. Frames
  are read only from the run of frames directly below the stack's
  `name: message` header, so a message line shaped like a frame, or a section
  appended below the frames, is not sent; an error whose stack no longer
  starts with its current header is sent without frames. Not covered: a
  message cut short at a line break after the stack was written, whose cut-off
  part then reads as frames (nothing in the API rewrites a message). The
  redacted message goes to Sentry only (none for Prisma); `request_id` links
  the two.
- **Browser analytics, errors and session replay — only after consent**, from
  the banner (`mf_privacy_consent` in localStorage). Replay is a separate
  choice. Pageview URLs, and the addresses a replay holds (the page's, a
  request's, and each link's and form target's `href`/`action`/`formaction`
  and image's `src`/`srcset` in the recorded page), lose their query string
  and fragment; an image optimizer address (a `/_next/image` path) keeps its
  `w` and `q` and its source address without the source's query, so the
  recorded image can load (the source's path, a file name in it included,
  stays). Addresses in inline
  styles, iframes and video posters are not rewritten; the site renders none
  that carry a query. Browser errors keep their type (a class name, else `Error`) and frames,
  not their message; nothing at all
  is sent from password-reset or claim pages; replay masks every input, leaves
  out file inputs and local image previews (recorded as empty boxes), runs all
  other text, text attributes such as `aria-label`, `alt` and `title`
  included, through the same redaction as Sentry, and masks all of it on pages
  that list people (users, organizers, claims, e-mail deliveries) and inside
  anything marked `data-ph-sensitive` (the names of chosen files, which show
  as asterisks). Withdrawal stops the SDK, turns its persistence off
  (`opt_out_persistence_by_default`: whatever it does afterwards is not stored)
  and deletes what it stored.

**Correlation.** After consent, the browser adds `X-POSTHOG-SESSION-ID` to
calls to the API (`tracing_headers`). The API validates it as a UUID and puts
it on that request's PostHog events, on the Sentry tag `posthog_session_id`
and on the Langfuse trace's metadata; each PostHog event also carries
`request_id` and, for AI work, `langfuse_trace_id`. So one replay leads to the
server events, the error and the AI trace of the same moment. A header never
decides who the user is: `user:<id>` comes from the verified JWT only, and a
signed-out request is linked to the browser's anonymous ID, nothing more.

**Off unless configured**, and the site works the same without it. If
PostHog is down, events are dropped after one retry with a 5-second timeout;
requests are never slowed or failed by it.

| Where | Variable | Value |
| --- | --- | --- |
| Railway | `POSTHOG_PROJECT_API_KEY` | the project API key, `phc_…`. A personal API key (`phx_…`) is refused and must never be set anywhere |
| Railway | `POSTHOG_HOST` | `https://eu.i.posthog.com` (the default when empty) |
| Railway | `POSTHOG_ENVIRONMENT` | optional, e.g. `production` (defaults to the Railway environment name) |
| Vercel | `NEXT_PUBLIC_POSTHOG_KEY` | the same `phc_…` key; public by design |
| Vercel | `POSTHOG_PROXY_INGEST_HOST`, `POSTHOG_PROXY_ASSETS_HOST` | leave unset: the `/ingest` rewrite defaults to the EU hosts |

The browser talks to PostHog through `/ingest` on the site's own origin
(`apps/web/next.config.js`), so ad blockers do not silently break the
diagnosis of an editor's problem. `NEXT_PUBLIC_POSTHOG_KEY` is read at build
time: change it, then redeploy the web app.

### Setup (once)

These settings are what the privacy and cookie pages promise. If one of them
differs, change the setting or the page — not neither.

1. Sign up at https://eu.posthog.com and create a project **in the EU
   region**. Copy the project API key (`phc_…`).
2. Project settings → **IP data capture: discard client IP data** on.
   The API already sends `disableGeoip`; browser events reach PostHog with an
   address unless this switch is on.
3. Project settings → Session replay: **enable recordings**. Leave console
   log and network capture off (the code also turns them off). Recording
   starts only for visitors who chose "Snimanje sesija".
4. **Retention** must be within the policy (`/pravila-privatnosti`, section
   6): recordings **at most 30 days**, events **at most 12 months**. Check the
   plan's defaults in the PostHog billing/settings page and lower them if they
   are longer.
5. Autocapture, heatmaps, surveys, web experiments: the browser config already
   masks all text and attributes and turns surveys, tours and experiments off.
   Nothing to enable.
6. Railway: set the API variables above, redeploy. Vercel: set
   `NEXT_PUBLIC_POSTHOG_KEY`, redeploy.
7. Check: `GET /api/health` shows `"productAnalytics": "on"` (configured, not
   yet delivered). Approve an event in the admin; an `event_approved` event
   appearing in Activity within a minute is the proof of delivery. Then, in a
   private window, accept analytics in the banner and confirm a `$pageview`
   arrives with no query string.

## Transactional Email (Resend)

Resend handles outbound transactional email only — organizer welcome, event
submitted/published/rejected, and admin new-submission notifications. It does
not send newsletters/broadcasts and does not receive mail.

- **PrivateEmail** remains the real inbox for `info@manifestacije.hr` and
  handles all incoming mail. Nothing about incoming mail changes.
- **Resend** only sends outbound transactional email from
  `info@manifestacije.hr` on the verified `manifestacije.hr` domain. Domain
  verification (SPF/DKIM) authorizes sending from any address on the domain
  regardless of which mailbox provider receives replies to it. Inbound
  receiving on Resend must stay disabled — do not add MX records for Resend.
- Marketing campaigns/broadcasts are **not** built into the app. They're
  managed manually in the Resend dashboard if/when needed later.

Required Railway variables (API service):

```text
RESEND_API_KEY=<resend api key>
EMAIL_PROVIDER=resend
EMAIL_DELIVERY_MODE=resend
EMAIL_FROM_NAME=Manifestacije.hr
EMAIL_FROM_ADDRESS=info@manifestacije.hr
EMAIL_REPLY_TO=info@manifestacije.hr
ADMIN_NOTIFICATION_EMAIL=info@manifestacije.hr
PUBLIC_WEB_URL=https://manifestacije.hr
```

In production (`NODE_ENV=production`) with `EMAIL_DELIVERY_MODE=resend`, the
API refuses to boot if `RESEND_API_KEY`, `EMAIL_FROM_ADDRESS`, or
`PUBLIC_WEB_URL` are missing — see `apps/api/src/email/email.config.ts`.

**Local development**: leave `EMAIL_DELIVERY_MODE=log` (the default). No real
email is sent — intended email metadata (template, masked recipient, provider)
is logged instead via `LogEmailProvider`. `RESEND_API_KEY` can still be set
locally without risk; it's only used when `EMAIL_DELIVERY_MODE=resend`.

The Resend API key is backend-only — `apps/web` never sees it and never calls
Resend directly.

## Password Reset

Admins and organizers can request a password reset at `/forgot-password`.
PrivateEmail still handles all incoming mail; Resend sends the reset email
the same way it sends other transactional email above.

```text
PASSWORD_RESET_TOKEN_TTL_MINUTES=30
PASSWORD_RESET_URL=https://manifestacije.hr/reset-password
```

- If `PASSWORD_RESET_URL` is unset, the API falls back to
  `${PUBLIC_WEB_URL}/reset-password`. Set `PUBLIC_WEB_URL` correctly in every
  environment — it must never resolve to a Vercel preview URL.
- Reset tokens are stored as a SHA-256 hash only; the raw token exists only
  in the emailed link and is never logged or persisted.
- Links expire after `PASSWORD_RESET_TOKEN_TTL_MINUTES` and are single-use.
  Requesting a new reset invalidates any previous unused token for that user.
- Completing a reset increments the user's `authVersion`, which invalidates
  every JWT issued before the reset — all existing sessions are signed out.
- The forgot-password endpoint always returns the same generic response
  whether or not the email belongs to an account, so it never reveals
  account existence.

## Organizer Onboarding & Resend Contacts

Organizer email addresses enter Resend Contacts automatically — nobody ever
enters a contact into Resend by hand. PrivateEmail still handles all inbound
mail; Resend handles outbound transactional mail (above) plus the Contacts /
Broadcasts list used for organizer marketing.

**An email becomes an active Resend Contact only when the person performs a
direct action:**

- successful organizer registration
- successful authenticated event submission
- successful authenticated source (URL/raw content) submission
- a completed organizer profile claim

It is deliberately **not** added when: an admin creates an Organizer record,
the parser discovers an Organizer, an imported event is attributed to an
Organizer, someone logs in, someone requests/resets a password, or a claim
request/invitation is merely sent but not completed. See
`apps/api/src/contacts/resend-contacts.service.ts` for the sync logic and
`apps/api/test/resend-contacts.service.spec.ts` for the behavior contract.

Once Resend reports a contact as globally unsubscribed, nothing in this app
— registration, login, submission, profile update, backfill, or claim sync —
ever resubscribes them. Only an explicit Resend-side change (mirrored via the
webhook below) can do that.

### Organizer Profile Claims

Existing Organizer records (created by admins or the parser while importing
events) start `UNCLAIMED`. An organizer can take ownership at
`/organizatori/<slug>/preuzmi`:

- if the submitted email exactly matches the stored `Organizer.email`, a
  single-use, SHA-256-hashed claim link (valid for
  `ORGANIZER_CLAIM_TOKEN_TTL_MINUTES`, 7 days by default — longer than the
  password-reset TTL since this is an invite people check at their own pace)
  is emailed automatically
- otherwise the request is queued for admin review at
  `/admin/organizer-claims` — the admin can approve (re-sends the same kind
  of link to the submitted address) or reject
- completing the link sets `Organizer.status=CLAIMED`, attaches the User,
  and is the only point in this flow that syncs a Resend Contact
- claim tokens are a separate table/token from password-reset tokens and are
  never interchangeable

Admins can also proactively invite one UNCLAIMED organizer with a known email
from `/admin/organizers` ("send claim invite"), or bulk-invite from the CLI
(see below). Neither adds anyone to Resend — only a completed claim does.

### CLI Commands (run manually, never during deploy/seed)

```bash
pnpm --filter api contacts:retry-failed
pnpm --filter api contacts:backfill-engaged-organizers [--dry-run]
pnpm --filter api claims:invite-unclaimed-organizers [--dry-run] [--limit=N]
```

- `contacts:retry-failed` re-attempts every `EmailContact` row stuck at
  `syncStatus=FAILED`. Safe to run repeatedly.
- `contacts:backfill-engaged-organizers` syncs pre-existing organizers that
  already show real engagement — a linked `ORGANIZER`-role User, or
  `CLAIMED`/`VERIFIED`/`TRUSTED` status. Organizers that merely exist, have
  events, have an email, or were admin/parser-created are skipped. Idempotent
  and safe to run repeatedly; always run `--dry-run` first.
- `claims:invite-unclaimed-organizers` bulk-sends claim invites to `UNCLAIMED`
  organizers with a usable email and no already-active invite (default cap 50
  per run). Never wired into deploy or seed — deliberate manual execution only.

### Resend Webhook (unsubscribe sync)

`POST /api/webhooks/resend` keeps `EmailContact.isUnsubscribed` in sync with
Resend's own state (`contact.updated` / `contact.deleted`). Requests are
verified against `RESEND_WEBHOOK_SECRET` using Resend's Svix-style HMAC
signature (`svix-id` / `svix-timestamp` / `svix-signature` headers) — see
`apps/api/src/webhooks/verify-resend-signature.ts`. Requests without a valid
signature get a 401; without `RESEND_WEBHOOK_SECRET` set, the endpoint always
401s.

Setup: in the Resend dashboard, add a webhook pointing at
`https://<railway-api-domain>/api/webhooks/resend`, subscribe to contact
events, and put its signing secret in `RESEND_WEBHOOK_SECRET`.

Every marketing Broadcast sent from Resend must include an unsubscribe link
(Resend adds this by default) — that's what ultimately fires this webhook.

## Admin Seed Credentials

Staging admin login comes from:

```text
SEED_ADMIN_EMAIL
SEED_ADMIN_PASSWORD
```

Default local dev values:

```text
admin@manifestacije.test
admin1234
```

Production must set `SEED_ADMIN_PASSWORD` to a real secret before running seed.

## Add An Admin User

Use the dedicated command to add a second staff administrator. Do **not** use
`prisma:seed` for this: seed updates its configured bootstrap admin and also
upserts reference data.

1. Deploy the API version that contains `users:create-admin`.
2. From a local terminal authenticated to Railway, run the command against the
   production API service. Railway supplies that service's `DATABASE_URL`:

   ```bash
   railway run --service <api-service> pnpm --filter api users:create-admin -- --email <person@example.com> --name <full-name>
   ```

   The command requires an interactive TTY and prompts twice for a password;
   it never accepts, prints, or stores a plaintext password in command history.
   It creates exactly one `ADMIN`-role `User`, with a bcrypt password hash. It
   normalizes the email and fails without changes if that email already exists.
3. Verify the command prints the new user's id, normalized email, and name,
   then have the user log in at `https://manifestacije.hr/admin/login`.
   Confirm `/admin/users` shows their `ADMIN` role.
4. To roll back, sign in as a *different* administrator, open `/admin/users`,
   and delete the new account. Its JWT is rejected on the next protected API
   request because the guard can no longer find the user.

For a non-Railway production environment, run the same command from the API
service directory with that environment's `DATABASE_URL` set in the process.
Never put a password, hash, JWT, or database credential on the command line.

## Seed Safety

The Prisma seed is safe for Railway staging:

- regions, counties, cities, categories use `upsert`
- admin user is created or updated from `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`
- demo organizers/events run only when `SEED_DEMO_DATA=true`
- demo records use stable slugs and `upsert`, so reruns do not duplicate them
- seed does not delete existing data

## Event Location & Region Resolution

A City's county/region is resolved **once**, the first time that city name
is saved (either the AI parser/admin gives an explicit county/region, or the
app live-geocodes the city name via Google Places, falling back to
Nominatim). That result is cached on the `City` row — a venue address typed
for a *later* event under the same city always geocodes fine (it's a
separate, per-request lookup for the pin's coordinates), but it does **not**
retroactively fix a city that got stuck with a bad county/region from an
earlier failed or outdated lookup. Symptom: the event detail page shows
"Nepoznata regija" even though the venue address/map pin is correct.

Two things guard against this:

- **On-demand self-heal**: `findOrCreateCity` (`apps/api/src/common/city-resolver.ts`)
  checks the existing city's cached region on every use — if it's not one of
  the app's known regions, it re-geocodes and fixes it on the spot before
  returning. So the next time *any* event references a broken city, that
  city fixes itself automatically.
- **Deploy-time sweep**: `pnpm locations:repair` (wired into the Railway
  pre-deploy command above) re-geocodes any city nothing has touched since
  it broke, and fixes affected events' cached county/region to match.

Run it manually against any environment:

```bash
pnpm --filter api locations:repair            # dry run — prints what it would change
pnpm --filter api locations:repair -- --apply # writes the changes
```

Needs that environment's `DATABASE_URL` (e.g. via `railway run` for
production — see Railway's docs for running one-off commands against a
service's environment).

## Smoke Test Checklist

API:

```bash
curl https://<railway-api-domain>/api/health
curl https://<railway-api-domain>/api/public/events
```

Expected health response (abridged):

```json
{"ok":true,"db":"ok","observability":{"errorTracking":"on","aiTracing":"on","aiContentCapture":false}}
```

Web:

1. Open `https://manifestacije.hr`.
2. Open `/eventi`.
3. Open one event detail page.
4. Open `/admin`.
5. Login with staging admin credentials.
6. Open `/admin/events`.
7. Open `/admin/sources`.
8. Verify browser console has no CORS errors.

Transactional email (with `EMAIL_DELIVERY_MODE=resend` in production):

1. Register a test organizer — confirm the welcome email arrives.
2. Submit a test event (manual or URL) — confirm the organizer receipt email
   arrives and the admin notification arrives at `ADMIN_NOTIFICATION_EMAIL`.
3. Publish the event from `/admin` — confirm the organizer published email
   arrives with a working public event link.
4. Reject a different test event — confirm the rejection email arrives.
5. Reply to any of the above — confirm the reply lands at `info@manifestacije.hr`.
6. Re-publish an already-published event — confirm no duplicate email is sent
   (only real status transitions trigger a send).

## Local Verification

Before deploy:

```bash
pnpm test
pnpm build
```
