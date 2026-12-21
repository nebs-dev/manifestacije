---
name: analyze-ux
description: "Analyze how real people use Manifestacije in production: where organizers and admins struggle creating, editing, submitting and reviewing events, where image uploads or AI-assisted entry slow them down, which workflows are abandoned, and how public visitors move through the site. Read-only, from PostHog sessions, workflow events and replay metadata plus server timings. Use for questions like \"where do organizers get stuck\", \"is the admin flow slow\", \"why do visitors leave\"."
---

# Analyze UX from production behaviour

Answer a usability question with what people actually did, not with opinion.
Read-only, like every observability task: read `docs/agents/observability.md`
for access, the privacy rules and recipes.

## What the data can and cannot show

- PostHog only sees browsers that accepted analytics. Organizers who consented
  are visible end to end (browser and server events share `$session_id` and
  `distinct_id`); admins so far have not consented, so admin work shows up only
  as server events (outcome, duration). Say so whenever it limits a conclusion.
- Text and element attributes are masked. You get page order, interaction
  type (`click`, `change`, `submit`), element tag names, timings and counts —
  not what anyone typed or which label they tapped. Do not try to recover more.
- Dead clicks are not captured; rage clicks are (`$rageclick`).

## Method

1. **Frame the question** as a workflow with a start and a success event, for
   example organizer event creation: `/organizer/events/new` pageview →
   `image_uploaded` → `$autocapture` submit → `event_submitted` with
   `outcome = 'success'` → `/organizer/events`.
2. **Count real attempts.** Sessions that entered the workflow, excluding
   synthetic traffic, split by role and device.
3. **Measure each step:** time between steps, server `duration_ms` per action,
   `outcome = 'failure'` with `http_status` and `invalid_fields`, retries of
   the same action, interactions *after* a submit and before the response
   (people acting during a slow request), and sessions that end without the
   success event (abandonment) — with where they ended.
4. **Look for friction signals:** rage clicks, repeated submits, a page
   re-visited inside one session, a long gap on one form step, console errors
   in replay metadata, slow requests on the path (Railway HTTP log by
   `request_id`).
5. **Check the code** for every pattern you report (the page component and the
   API handler), so a recommendation names the file to change.
6. **Funnels and retention** via `obs.py posthog query` (`FunnelsQuery`,
   `RetentionQuery`) when there are enough sessions; with a handful, list them
   instead — a percentage of three sessions misleads.

## Report

```
## UX: <question>
Data: window, real sessions per role/device, what was excluded, consent caveat
### Findings (most harmful first)
  each: what happens · evidence (sessions/events/timings, counts) · who is affected
        · suspected cause with file:line · recommended change · confidence
### Workflows that look healthy
### What the data could not answer, and what telemetry would
```

Severity follows harm to the user's goal: a lost submission or lost edit
outranks a slow step, which outranks a cosmetic issue. No personal data or
user-typed text in the report.
