---
name: observability-review
description: "Produce a periodic Manifestacije production review across PostHog, Sentry, Langfuse and the Railway/Vercel logs: production errors, organizer/admin workflow health, UX friction, AI parser reliability and cost, performance and emerging patterns, ending in a prioritized backlog with evidence. Read-only. Use for \"weekly review\", \"what happened in production this week\", \"how is the AI parser doing\", and for the scheduled weekly report."
---

# Observability review

A periodic, evidence-first report on production. Read-only throughout; read
`docs/agents/observability.md` for access, identifiers, recipes and the rules on
credentials and personal data. For a single incident use `investigate-bug`;
for a usability question use `analyze-ux`. This skill applies both at the level
of the whole week.

## Window

Default: the last 7 days ending now, in UTC. Compare with the previous review
in `docs/observability/reviews/` (or `My Drive/AI Workspace/Manifestacije/
observability/latest.md` when running from the weekly job) to call out what is
new, what got worse and what was fixed.

## Collect

Run `python3 scripts/observability/obs.py check`; report any source that does
not answer and continue with the rest. Then gather, excluding synthetic traffic:

1. **Errors.** Sentry unresolved issues and new issues in the window for both
   Manifestacije projects (with count, users, release, first/last seen); PostHog
   `error_tracking/issues/`; Vercel runtime errors; Railway log lines at
   ERROR/WARN.
2. **Workflows.** Every PostHog server event in the window grouped by event,
   outcome, channel (organizer/admin) with p50/max `duration_ms`; each failure
   with `http_status`, `error_class`, `invalid_fields`.
3. **Organizer and admin UX.** The `analyze-ux` method applied to event
   creation and editing, image upload, link submission (`source_submitted`)
   and admin review: completion, abandonment, slow steps, actions during slow
   requests.
4. **AI parser.** Langfuse observations in the window: count by operation and
   input kind, `stopReason` (`max_tokens` = truncated), `level`/`statusMessage`
   errors, latency p50/p95, tokens and total cost, prompt version changes;
   parse requests in PostHog (`source_*` events) with their candidate counts;
   monitored-source runs (`ingestion_check`).
5. **Performance.** Railway HTTP log (`railway logs -s manifestacije --http
   --since 7d --lines 5000 --json`, more windows if capped): requests, p50/p95
   per route, 4xx/5xx and 499s, slowest routes. Aggregate with the `jq` recipe
   in `docs/agents/observability.md`: the scheduled job's shell allows only
   `obs.py`, `railway logs`, `jq` and `date`, so never reach for an inline
   Python script, and never reuse an earlier review's figures as this week's.
6. **Public traffic.** Real sessions, entry pages, referrers, depth,
   single-page sessions (consenting visitors only).

## Analyse

For each finding, state the evidence (query, counts, ids), how sure you are
(Proven / Probable / Unknown) and the code location involved. Look specifically
for patterns that emerge across days: a route getting slower, a failure class
that repeats, a parser operation whose cost or truncation rate climbs, an
organizer who retries.

## Write

```
# Manifestacije production review — <window>
Sources answered · synthetic traffic excluded · data caveats
## Summary (five lines max: what matters this week)
## Production errors
## Organizer and admin workflows
## UX friction
## AI parser reliability and cost
## Performance
## Public traffic
## Changes since the last review
## Backlog (prioritized)
| # | Severity | Finding | Evidence | Affected workflow | Suspected root cause | Recommended fix |
## Limitations and telemetry gaps
```

Severity: **critical** (data loss, a workflow broken for everyone, security);
**high** (a core organizer/admin workflow failing or badly degraded, an error
affecting many users); **medium** (friction or slowness with a workaround,
observability blind spots that hide real problems); **low** (noise, cosmetic).

Never implement fixes from a review. No credentials, emails, names or
user-typed text in the report. When asked to save the report, write it where
the request says (the weekly job names a Drive path); otherwise reply with it.
