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
4. **AI parser.** Start from `python3 scripts/observability/obs.py
   parser-quality 7`: per operation calls, levels, latency p50/p95, tokens,
   cost, candidates, candidates needing review, starts the evidence check
   rejected, missing fields, parse modes, stop reasons (`max_tokens` =
   truncated), calls without the schema, calls linked to a PostHog session;
   re-parses; editor decisions; per field and per group (date/time, location,
   title, category) how often editors kept the value, the confirmed error rate
   (`missing`, `extraction_error`, `fabricated`), the editorial rate and the
   uncertain rate; candidates still undecided after 72 hours. Add parse
   requests in PostHog (`source_*` events) and monitored-source runs
   (`ingestion_check`). Drill into any single call with `obs.py parser-trace
   <traceId>`.
5. **Performance.** Railway HTTP log (`railway logs -s manifestacije --http
   --since 7d --lines 5000 --json`, more windows if capped; `--since` covers
   only the current deployment, so query every deployment live at any point in
   the window, including the one active when it began, with IDs from
   `railway deployment list -s manifestacije --limit 1000 --json`; run the
   pipeline once per deployment, because a grouped `{ …; }` or `( … )`
   command is refused here, and report each deployment's figures with its
   `n` rather than merging percentiles): requests, p50/p95
   per route, 4xx/5xx and 499s, slowest routes. Cross-check with Sentry's
   sampled spans (the `dataset=spans` recipe). Aggregate with the `jq` recipe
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

### Reading parser quality

- An editor's change is not an AI error. Only the confirmed verdicts count as
  errors; `editorial` is a deliberate choice and `uncertain` cannot be told
  either way. Never report editorial or uncertain changes as error rates.
- With fewer than about 20 judged values in a field, give counts, not rates,
  and say the sample is small.
- `starts_rejected_by_evidence_check` > 0 means the model gave a start and the
  date check in `apps/api/src/ai-parser/date-evidence.ts` threw it out: look
  for a Croatian date or clock wording it does not read. `None` means the
  traces predate that field.
- A field that is `uncertain` for nearly every candidate is a measurement
  gap, not a model problem: say what would make it decidable.
- Undecided candidates after 72 hours may be unfinished editor work or
  abandoned submissions, but the count also includes candidates the API
  dropped as past after the trace was written (organizer submissions, URL
  parses, re-parses) and reopened ones. Check what happened to them (the
  source's stored candidates, by `event_source_id`) before naming a cause;
  name the operation, not the person.
- Recommend a prompt, schema or normalisation change only with the evidence
  that points at it (a field, a verdict count, a rejected-start count), and
  say it must pass `pnpm --filter api eval:extraction -- --compare` against
  the current prompt's run before it is accepted.

## Write

```
# Manifestacije production review — <window>
Sources answered · synthetic traffic excluded · data caveats
## Summary (five lines max: what matters this week)
## Production errors
## Organizer and admin workflows
## UX friction
## AI parser reliability and cost
## AI parser quality (field accuracy, rejected starts, undecided work, recommendations)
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
