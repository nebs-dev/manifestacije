# Production observability (read-only)

How an agent reads Manifestacije's production telemetry in PostHog, Sentry and
Langfuse without anyone opening a dashboard or handling a credential. Three
skills sit on top of this page:

| Ask in plain words | Skill |
| --- | --- |
| "Organizer X says the image upload failed", "why did this error spike", a reference number (Referentni broj) | `investigate-bug` |
| "Where do organizers get stuck", "is the admin review flow slow" | `analyze-ux` |
| "Weekly review", "what changed in production", "how reliable is the AI parser" | `observability-review` |

Logs from Railway (API) and Vercel (web) complement these three services; see
`docs/agents/production-incidents.md` when that page exists (PR #18).

## Rules that never bend

- **Read-only.** Every credential below is read-only, and nothing here may
  change production data, settings, sampling or capture. No synthetic errors,
  no test events, no test users. A finding that needs more telemetry becomes a
  backlog item for a human to decide, never a change you make.
- **Credentials stay in the macOS Keychain.** Never print one, echo one, pass
  one on a command line you show, write one to a file, or run
  `scripts/observability/mcp-headers.sh` yourself (its output is a credential).
- **Personal data stays out of reports.** Text in replays and autocapture is
  masked by design (`apps/web/src/lib/posthog/privacy.ts`); do not try to
  recover it. Refer to people by internal id (`user:42`), never by name or
  email, and quote no free text a user typed.

## Access map

| Service | Region / host | Credential (Keychain service) | Scope | Use |
| --- | --- | --- | --- | --- |
| PostHog | EU, `eu.posthog.com`, project resolved as `@current` | `manifestacije-obs-posthog` (`phx_…` personal key, restricted to the Manifestacije project) | read scopes only; no `project:read`, `element:read`, `event_definition:read`, `property_definition:read`, `person:read`, `feature_flag:read` | `obs.py posthog …`, MCP `posthog-eu` (read-only mode) |
| Sentry | EU, `de.sentry.io`, org `loadiq-w0` | `manifestacije-obs-sentry` (`sntryu_…` user token) | `org:read`, `project:read`, `event:read` (no `member:read`: 403) | `obs.py sentry get …` only |
| Langfuse | EU, `cloud.langfuse.com`, project "Manifestacije" | `manifestacije-obs-langfuse-public` + `-secret` | Viewer key: a write is refused with 403 "scores:save permission is required" | `obs.py langfuse get …`, MCP `langfuse-eu` |

The Sentry organisation also holds another product's projects (`loadiq-*`).
**Always filter Sentry queries by the Manifestacije project ids**
`4512612461903952` (`manifestacije-api`) and `4512612456202320`
(`manifestacije-web`); `obs.py` has them as `SENTRY_PROJECTS`. Sentry's hosted
MCP is deliberately not used: it signs in with OAuth and asks for write scopes.

### The client

```bash
python3 scripts/observability/obs.py check                       # all three answer?
python3 scripts/observability/obs.py posthog sql "SELECT …"       # HogQL, SELECT/WITH only
python3 scripts/observability/obs.py posthog query '{"kind":"FunnelsQuery",…}'
python3 scripts/observability/obs.py posthog get "session_recordings/?limit=20"
python3 scripts/observability/obs.py sentry get "organizations/loadiq-w0/issues/?…&project=…"
python3 scripts/observability/obs.py langfuse get "v2/observations?…"
python3 scripts/observability/obs.py parser-quality 7            # AI parser quality, last 7 days
python3 scripts/observability/obs.py parser-trace <traceId>      # one model call, its candidates and verdicts
```

`parser-quality` and `parser-trace` read Langfuse only. `parser-quality`
returns structure and counts, never candidate wording. `parser-trace` prints
each candidate as the trace stores it: structure only while
`LANGFUSE_CAPTURE_CONTENT` is off (production), but redacted titles, venues and
addresses for a call that captured content, so treat its output like the
trace itself and keep it out of reports. The undecided count is an
approximation: candidates the API dropped as past after the trace was written
(organizer submissions, URL parses, re-parses) count as undecided. `parser-quality` counts an editor's change as
an error only for the confirmed verdicts (`missing`, `extraction_error`,
`fabricated`); `editorial` and `uncertain` are reported apart. Its aggregation
is checked offline by `python3 -I scripts/observability/test_obs.py`.

The service commands (`posthog …`, `sentry get`, `langfuse get`) print
`{"status": …, "body": …}` and exit non-zero on a non-200. The others print
their own JSON with no envelope:

- `check` prints one line per probe and exits 1 if any probe failed. A missing
  credential or a network error fails only that probe, so the report still
  shows which sources work.
- `parser-quality` prints the metrics at the top level (`.operations`,
  `.field_groups`, `.undecided_candidates`).
- `parser-trace` prints the call, its candidates and its scores.

Both parser commands exit non-zero, printing the failed request's status and
body, if Langfuse refuses a request. They also exit if a list runs past their
page limit, rather than report a partial window. Pipe into `python3 -c` or
`jq` to keep only the fields you need: a full Sentry event is tens of
kilobytes.

### Setting up a new machine

1. Create the three read-only credentials (PostHog personal API key restricted
   to the project with the read scopes above; Sentry user token with
   `org:read project:read event:read`; Langfuse key with the **Viewer** preset).
2. For each: `scripts/observability/store-key.sh posthog|sentry|langfuse`, then
   copy the key (Langfuse asks for the public key, then the secret key). It
   reads the clipboard, stores the key in the Keychain and clears the clipboard.
3. Register the two MCP servers for this project only (local scope, kept in
   `~/.claude.json`, nothing in the repo):

   ```bash
   R="$PWD/scripts/observability"
   claude mcp add-json -s local posthog-eu "{\"type\":\"http\",\"url\":\"https://mcp.posthog.com/mcp?readonly=true&resources=none\",\"headersHelper\":\"$R/mcp-headers.sh posthog\"}"
   claude mcp add-json -s local langfuse-eu "{\"type\":\"http\",\"url\":\"https://cloud.langfuse.com/api/public/mcp\",\"headersHelper\":\"$R/mcp-headers.sh langfuse\"}"
   ```
4. `python3 scripts/observability/obs.py check` must print `HTTP 200` for every line.

Removing access: `claude mcp remove posthog-eu -s local`, the same for
`langfuse-eu`, and `security delete-generic-password -s manifestacije-obs-<name>`
for `posthog`, `sentry`, `langfuse-public`, `langfuse-secret`; then revoke the
key in each service.

## Identifiers and how they join

| Identifier | Where it is set | PostHog | Sentry | Langfuse |
| --- | --- | --- | --- | --- |
| `request_id` (22 chars, the "Referentni broj" a user sees; a `cron-<uuid>` for scheduled work) | `apps/api/src/observability/request-context.ts` | `properties.request_id` on every server event | tag `request_id` | trace `sessionId`, metadata `requestId` |
| PostHog session id | browser, sent as `X-POSTHOG-SESSION-ID` **only after analytics consent** | `$session_id` on browser and server events | tag `posthog_session_id` | metadata `posthogSessionId` |
| User | API auth | `distinct_id = user:<id>` (browser after login and server) | `user.id` | `userId` not set |
| Langfuse trace id | `apps/api/src/observability/ai-trace.ts` | — | tag `langfuse_trace_id` | trace id |

What was verified against production data, and what is still only what the
code says (as of 2026-12-20):

- **Verified:** PostHog server events (`event_submitted`, `image_uploaded`,
  `event_updated`) carry a 22-character `request_id`. Organizer server events
  join their browser session on both `$session_id` and `distinct_id`
  (`user:42`, three sessions, three submissions). Admin server events carry no
  session id (no analytics consent on the admin's browser), so admin UI
  behaviour is not observable in PostHog.
- **Verified:** Langfuse observations carry metadata `requestId`, `operation`,
  `inputKind`, `promptVersion`, `stopReason`, usage and cost, and can be
  filtered by `requestId` (below). Content is not captured
  (`contentCaptured: false`), so prompts and outputs are never visible.
- **Not yet verifiable:** the Sentry tags `request_id`, `posthog_session_id`,
  `langfuse_trace_id` and `user.id`, and the Langfuse trace `sessionId`. All
  shipped in release `6b40cb35` (2026-12-19), and no Sentry error and no AI
  call has happened since. The first one will prove or disprove the join.

## Telling real traffic from synthetic

Exclude, and say in the report that you excluded:

- sessions whose events have `properties.$raw_user_agent ILIKE '%headless%'`
  (the production smoke test of 2026-12-19, 19:51–19:57 UTC, was seven such
  sessions);
- Sentry issues titled "… Sentry delivery test (safe to resolve)" and events
  tagged `delivery_test`;
- anything an agent's own production smoke test produced, when the report of
  that test names its time window.

An organizer or admin account used by the owner for testing cannot be told
apart from a real user by telemetry alone: report it as real and note the
uncertainty rather than guessing.

## Recipes

All verified against production on 2026-12-20.

PostHog: what server workflows did, with outcome and duration.

```sql
SELECT timestamp, event, distinct_id, properties.outcome, properties.duration_ms,
       properties.http_status, properties.error_class, properties.invalid_fields,
       properties.route, properties.result_status, properties.channel, $session_id
FROM events
WHERE timestamp > now() - INTERVAL 7 DAY AND event NOT LIKE '$%'
ORDER BY timestamp
```

The server events (`apps/api/src/observability/workflow-events.ts`, plus
`ingestion_check` in `monitored-sources.service.ts`) include `event_submitted`,
`event_updated`, `image_uploaded`, `source_submitted`, `source_parsed`,
`source_reparsed`, `event_created_from_candidate`, `revision_approved`,
`event_published` and others: `grep -rn '@TrackWorkflow(' apps/api/src`.
AI-first creation (`apps/api/src/ai-intake/ai-intake.service.ts`) adds
`ai_intake_started`, `ai_intake_processed`, `ai_intake_submitted`,
`ai_intake_manual_fallback`, `ai_intake_retried`, `ai_intake_candidates_removed`,
`ai_intake_image_kept`, `source_shared_fields_applied` and
`ai_intake_limit_reached` (counts and codes only, no content); the controller's
`@TrackWorkflow` adds the matching `*_requested` events. The source cleanup
(`apps/api/src/source-cleanup/`) sends `source_cleanup_run` with counts only
and records each pass in `SourceCleanupRun`. Each place looked up for the map
(`apps/api/src/locations/locations.service.ts`) sends `location_resolved` with
its status, reason, provider and attempt, never the place. AI-first model
calls are Langfuse traces named `organizer.ai_intake` / `admin.ai_intake`. Each
processing is also a row in `AiIntakeRun` (status, error code, duration, model
calls, cost), which is what the per-organizer daily limit counts.

PostHog: sessions with their shape, synthetic marker included.

```sql
SELECT $session_id, min(timestamp) AS t0, max(timestamp) AS t1, count() AS n,
       any(properties.$browser), any(properties.$device_type),
       countIf(properties.$raw_user_agent ILIKE '%headless%') AS headless,
       uniq(distinct_id) AS ids, groupUniqArray(event) AS events
FROM events WHERE timestamp > now() - INTERVAL 7 DAY AND $session_id != ''
GROUP BY $session_id ORDER BY t0
```

PostHog: a session's timeline (page and interaction order; element text and
attributes are masked, tag names are not).

```sql
SELECT timestamp, event, properties.$pathname, properties.$event_type, elements_chain_elements
FROM events WHERE $session_id = '<id>' ORDER BY timestamp
```

PostHog, other sources:

- replay metadata (durations, clicks, keypresses, console errors):
  `obs.py posthog get "session_recordings/?limit=50&date_from=-7d"`
- rage clicks: `event = '$rageclick'` (autocapture is on);
- dead clicks: not captured (`capture_dead_clicks` is unset);
- funnels and retention: `obs.py posthog query` with `FunnelsQuery` /
  `RetentionQuery`;
- error tracking: `obs.py posthog get "error_tracking/issues/?limit=20"`.

Sentry: unresolved Manifestacije issues, then the latest event of one.

```bash
python3 scripts/observability/obs.py sentry get "organizations/loadiq-w0/issues/?query=is%3Aunresolved&statsPeriod=14d&project=4512612461903952&project=4512612456202320"
python3 scripts/observability/obs.py sentry get "organizations/loadiq-w0/issues/<issue id>/events/latest/"
```

Sentry: find events by tag (URL-encode the query; `request_id:<id>` once
production has such events).

```bash
python3 scripts/observability/obs.py sentry get "organizations/loadiq-w0/events/?dataset=errors&field=id&field=issue&field=timestamp&field=release&query=transaction%3A%2Fadmin%2Fsources%2F%3Aid&statsPeriod=30d&project=4512612461903952&project=4512612456202320"
```

Sentry: API latency per route. The `transactions`, `discover` and `events`
datasets now answer HTTP 410; ask the `spans` dataset for transaction spans
instead. The API samples traces (about 5 %), so these are sampled numbers;
the Railway HTTP log below is unsampled. The web project sends no
transactions.

```bash
python3 scripts/observability/obs.py sentry get "organizations/loadiq-w0/events/?dataset=spans&field=transaction&field=count()&field=p50(span.duration)&field=p95(span.duration)&query=is_transaction%3Atrue&statsPeriod=24h&project=4512612461903952&sort=-count()&per_page=20"
```

Langfuse: the v1 `traces` and `sessions` endpoints were removed (HTTP 410);
use v2 observations. Ask for the field groups you need, and filter by time or
by metadata (the filter is URL-encoded JSON).

```bash
python3 scripts/observability/obs.py langfuse get "v2/observations?limit=100&fields=core,basic,time,usage,metrics,model,metadata&fromStartTime=2026-12-13T00:00:00Z&toStartTime=2026-12-20T00:00:00Z"
# by request id: filter=[{"type":"stringObject","column":"metadata","key":"requestId","operator":"=","value":"<request id>"}]
```

Useful observation fields: `metadata.operation` (`admin.manual_source`,
`monitored_source.listing`, `monitored_source.enrich`, …), `metadata.inputKind`
(`text`, `screenshot`, `html`), `metadata.stopReason` (`end_turn`; `max_tokens`
means a truncated extraction), `metadata.structuredOutput`, `latency`,
`usageDetails`, `totalCost`, `level` and `statusMessage` (errors).

Railway: per-route latency and server errors from the HTTP log (the CLI
returns at most 5,000 lines per call; narrow `--since` / `--until` and repeat
for a longer window). `requestId` in this log is the same value as PostHog's
`request_id`. **`--since` reads only the current deployment:** a window that
crosses a redeploy silently misses the older ones. List them with
`railway deployment list -s manifestacije --limit 1000 --json` (the default
is the newest 20) and query **every deployment that was live at any point in
the window**: the one active when the window began, every one created during
it, and the current one. Pass each ID as the positional argument and feed all
of their records to one `jq -s` run (never merge per-deployment
percentiles). Always pass `-s manifestacije`: a checkout may be linked to
another service in the project (Postgres, `pg-move-copy`).

In an interactive session, group the deployments into one run as below. The
scheduled job cannot: Claude Code refuses a `{ …; }` group or a `( … )`
subshell before it runs ("can't be checked before it runs", tested
2026-12-21), so the job runs the pipeline once per deployment
(`railway logs -s manifestacije <id> … | jq -s -r '…'`), reports each
deployment's figures with its `n`, and takes the whole-window view from
Sentry's sampled spans above.

```bash
{ railway logs -s manifestacije <deploymentId1> --http --since 7d --lines 5000 --json;
  railway logs -s manifestacije <deploymentId2> --http --since 7d --lines 5000 --json; } | jq -s -r '
  [.[] | select(.path) | {k: (.method + " " + (.path | sub("\\?.*";"") | gsub("/[0-9]+(?=/|$)";"/:id")
      | sub("^/api/public/(?<r>events|organizers|seo)/[^/]+$";"/api/public/\(.r)/:slug"))),
    d: .totalDuration, s: .httpStatus}]
  | group_by(.k) | map({route: .[0].k, n: length, p50: (map(.d)|sort|.[length/2|floor]),
      p95: (map(.d)|sort|.[(length*0.95)|floor]), max: (map(.d)|max), e5xx: (map(select(.s>=500))|length)})
  | sort_by(-.p95) | .[:15][] | "\(.route)\tn=\(.n)\tp50=\(.p50)\tp95=\(.p95)\tmax=\(.max)\t5xx=\(.e5xx)"'
```

## Google Analytics 4 and Search Console (read-only; credential not yet stored)

`obs.py ga4 <numeric property id> '<runReport JSON>'` and
`obs.py gsc <sc-domain:host | https://host/> '<searchAnalytics.query JSON>'`
call the two read-only endpoints with a short-lived token minted from one
Keychain item, `manifestacije-obs-google-credentials`
(`scripts/observability/store-key.sh google`, from the clipboard). The item is
either a service-account key or an `authorized_user` JSON (OAuth client id and
secret plus a refresh token); the scopes are `analytics.readonly` and
`webmasters.readonly` only. `obs.py check` probes it only once it exists.
Signing uses the system `openssl`, with the key passed through a pipe. Offline
tests: `python3 -I scripts/observability/test_obs.py`; nothing here has run
against Google yet, because no credential is stored (2026-12-22). A property or
site must grant the identity Viewer (GA4) or Restricted (Search Console) access
before either command can answer 200.

## Known gaps (2026-12-21)

- **Web stack traces are minified.** Vercel builds log "No auth token
  provided. Will not create release": `SENTRY_ORG` and `SENTRY_PROJECT` are
  set on the Vercel project, but `SENTRY_AUTH_TOKEN` is not, so no source maps
  are uploaded (`apps/web/next.config.js`). API stack traces are readable.
- **Performance spans are API-only and sampled.** The API sends about 5 % of
  transactions with their child spans (database, outgoing HTTP); the web app
  does not trace.
- **Dead clicks** are not captured; **heatmap** availability depends on a
  PostHog project setting the key cannot read (`project:read` missing).
- **Admin UI** is invisible in PostHog unless the admin consents to analytics.
- PostHog data starts at the 2026-12-19 19:51 UTC deploy; Langfuse at 2026-12-16.

## Weekly report

A launchd agent on the owner's Mac runs the `observability-review` skill
headlessly every Monday at 07:00 local time and writes the report to Google
Drive: `My Drive/AI Workspace/Manifestacije/observability/weekly/<date>.md`
and `…/observability/latest.md`.

- It runs in its own worktree, `manifestacije-observability` beside the main
  checkout, detached at `origin/main`, so whatever branch the main checkout is
  on, `obs.py` and the skills are there. Create it with
  `git worktree add --detach ../manifestacije-observability origin/main`
  from the main checkout. Before each run the job fetches `main` and checks
  out `origin/main` in that worktree, so merged tooling changes apply on the
  next run; if the fetch fails it runs on the code it has.
- Railway: the worktree is linked to the API service
  (`railway link --project <id> --environment production --service manifestacije`,
  run inside it), so `railway logs` reads the API.
- Vercel: the job may call three read-only Vercel MCP tools
  (`get_runtime_errors`, `get_runtime_logs`, `list_deployments`); its prompt
  carries the team and project IDs.
- Job: `~/Library/LaunchAgents/hr.manifestacije.observability-weekly.plist`
  (label `hr.manifestacije.observability-weekly`), log
  `~/Library/Logs/manifestacije-observability-weekly.log`.
- Run it now: `launchctl kickstart -k gui/$(id -u)/hr.manifestacije.observability-weekly`
- Stop it: `launchctl bootout gui/$(id -u)/hr.manifestacije.observability-weekly`
- It only runs while the Mac is awake and logged in (the Keychain must be
  unlocked); a Monday missed while asleep runs at the next wake.
- Its tools are granted on its own command line (`--allowedTools`): the skill,
  read-only file tools, `obs.py`, `railway logs`, `railway deployment list`,
  `jq`, `date`, the three
  Vercel tools above, and file
  writes only under the Drive `observability/` folder (an `Edit(//…/**)` rule:
  a `Write(…)` path rule is not honoured for file permissions). It sets
  `AIW_DISABLE=1` so the session report hook leaves `claude/latest-report.md`
  alone.
- Sign-in: it uses the Mac's Claude Code login, which expires. For an
  unattended job, run `claude setup-token` once, copy the `sk-ant-oat01-…`
  token it prints and run `scripts/observability/store-key.sh claude`; the job
  reads it from the Keychain (`manifestacije-obs-claude-token`) at run time and
  exports it as `CLAUDE_CODE_OAUTH_TOKEN`. The plist itself holds no secret.

## Discovery week by week

What discovery did and what it cost is in the database itself: every source
check leaves an `IngestionJob` with its counts, tokens and estimated cost. One
read-only query adds up the last seven days, per source and in all:

```bash
B=$(base64 < scripts/observability/discovery-week.sql | tr -d '\n')
railway ssh -s Postgres -- "echo $B | base64 -d | psql -U postgres -d railway -X -q -P pager=off"
```

It runs inside a `READ ONLY` transaction and returns no personal data. The
columns that are not plain from their names:

- `unchanged`: checks that stopped at the page's fingerprint, before any model
  call. `ai_cached`: texts whose stored answer was used instead of a new call.
- `usd`: cost at list price, with what is still reserved for a request that
  never reported back. The provider's invoice is the authority.
- `by_rule`: entries read without the model. `new`: cards for an editor, as the
  checks counted them; `queued`: the same cards as they stand in the inbox.
- `matched`: events we already had. `duplicates`: the same event from another
  source. `irrelevant`: outside the region, permanent, or no event at all.
- `accepted`, `rejected`: what editors decided about the cards queued in the
  window. `usd_per_useful`: cost per queued card that was not rejected.

The second table counts the places looked up at the map provider in the window.
A source check looks up none, so they come from editors saving events.
`lookups_ever` counts every lookup of those places since they are known, and
one lookup may take several requests: the provider's own console is the
authority on requests.

To check the cost against the provider's own token counts, take the same
window from Langfuse: `obs.py parser-quality 7`, operations
`monitored_source.*`.
