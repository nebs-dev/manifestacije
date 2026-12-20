---
name: investigate-bug
description: "Investigate a Manifestacije production problem from its telemetry: a user or organizer report (\"the upload failed\", \"my event disappeared\"), a reference number (Referentni broj), a Sentry issue, an error spike or a failed AI parse. Reconstructs what happened across PostHog, Sentry, Langfuse and the Railway/Vercel logs, read-only, and reports evidence, cause and next step. Use whenever production behaviour is in question and no one should have to open a dashboard."
---

# Investigate a production bug

Reconstruct what really happened in production, from evidence, before anyone
guesses at a fix. Everything here is **read-only**: no writes to any service,
no synthetic errors, no test traffic. Read `docs/agents/observability.md`
first; it has the access map, identifiers, recipes and the rules about
credentials and personal data.

This skill finds and proves the cause. It does not fix it: a proven defect then
goes through `mattpocock-skills:diagnosing-bugs` and **Fixing a defect** in
`CLAUDE.md` (reproduce locally, failing test, fix), and only when asked.

## 1. Pin the incident

From the request, write down what is known: who (role, `user:<id>` if given),
what they tried, roughly when (convert to UTC; Croatia is UTC+1, UTC+2 in
summer), and any identifier. A **Referentni broj** is the `request_id`, the
best key there is.

`python3 scripts/observability/obs.py check` first; if a line is not `HTTP 200`,
say which source is unavailable and carry on with the rest.

## 2. Find the anchor event

Work outward from the strongest identifier you have:

1. `request_id` → PostHog server event (`properties.request_id`), Sentry
   (`query=request_id:<id>`), Langfuse (metadata `requestId` filter) and the
   Railway HTTP log line (`railway logs -s manifestacije --http --since <window>
   --json`, match `requestId`), which gives status and server-side duration.
2. `user:<id>` and a time window → PostHog events by `distinct_id`, then the
   sessions they belong to.
3. A Sentry issue → its latest event: tags, breadcrumbs, release, URL.
4. Only a description → the workflow's server events in the window
   (`event_submitted`, `image_uploaded`, `source_submitted`, …) with
   `outcome = 'failure'`, and Sentry issues first seen in the window.
5. A parse that "came out wrong" ("the poster from yesterday afternoon got
   the wrong date", "the event the parser read for source 412") → the
   generations in that window (`obs.py langfuse get
   "v2/observations?type=GENERATION&fromStartTime=<from>&toStartTime=<to>&fields=core,basic,metadata"`),
   narrowed by operation (`admin.manual_source` for a pasted text or poster,
   `admin.parse_url`, `admin.source_reparse`, `organizer.submission`,
   `monitored_source.*`) and by `event_source_id` when known; then
   `obs.py parser-trace <traceId>`. It gives the model call (prompt version,
   level, tokens, cost, validation counts), each candidate's structured values
   and evidence flags (`hasDateQuote`, `startRejected`), the editor's verdict
   per field, and the `requestId` and `posthogSessionId` to continue with.
   Without content capture there is no wording in Langfuse: compare the
   structured values with what the reporter says, and if the source text
   itself is needed, say so rather than guess it.

## 3. Reconstruct the timeline

Join on the identifiers the anchor gives you (`$session_id`, `request_id`,
`langfuse_trace_id`, `distinct_id`), and build one ordered timeline in UTC:
page views and interactions (PostHog), the API request and its duration
(PostHog `duration_ms`, Railway HTTP log), errors with stack and breadcrumbs
(Sentry), the AI call with operation, input kind, stop reason, latency, cost
and level (Langfuse). Replay metadata (`session_recordings`) adds active time,
clicks and console errors.

Exclude synthetic traffic as `docs/agents/observability.md` describes, and say
what you excluded.

## 4. Find the cause

Read the code on the path the timeline shows (the controller named in `route`,
its service, the web component). State the cause only as strongly as the
evidence allows:

- **Proven**: telemetry shows the failing step and the code shows why.
- **Probable**: evidence is consistent with it, one link is missing (name it).
- **Unknown**: say what data would settle it (for example a Sentry span, a
  source map, an event the code does not send yet).

## 5. Report

```
## Incident: <one line>
Window (UTC) · who (role, internal id) · workflows affected
### Timeline (UTC)          — each row names its source
### Evidence                — the queries run and what they returned (counts, ids, statuses)
### Cause                   — Proven / Probable / Unknown, with the code location (file:line)
### Impact                  — how many users/events, since when, still happening?
### Recommended fix         — smallest change; a regression test where it belongs
### Gaps                    — what could not be checked and why
```

No credentials, emails, names or user-typed text in the report; internal ids
and counts only. If a backlog exists for the week
(`docs/observability/reviews/`), say whether this incident is already on it.
