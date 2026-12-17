# Reading a production incident

Read the evidence yourself before asking the user to transcribe anything:
Sentry for the event, Railway and Vercel for what the servers saw around it.
These three, with the token below, are the whole toolkit: a wider token
scope or another service is the user's decision.

## Sentry (read-only)

- Organisation `loadiq-w0`, EU region: every API call goes to
  `https://de.sentry.io/api/0/…`.
- Projects: `manifestacije-api` (NestJS on Railway) and `manifestacije-web`
  (Next.js on Vercel, browser and server).
- Token: `~/.config/sentry-read-token`, scopes `event:read` and
  `project:read` only. Organisation-level listings (`/organizations/…/projects/`)
  answer `detail` without `org:read`; project-level and issue-level calls work.

The token stays in the file (the rules are in `CLAUDE.md`). Read it inline
in the header, so it stays out of the command line and every output; curl
runs silent, because `-v` and `--trace` print the header:

```bash
sentry() { curl -s -H "Authorization: Bearer $(cat ~/.config/sentry-read-token)" "https://de.sentry.io/api/0/$1"; }
```

| Need | Path |
| --- | --- |
| Open issues of a project | `projects/loadiq-w0/manifestacije-web/issues/?query=is:unresolved` |
| One issue: count, users, first/last seen | `organizations/loadiq-w0/issues/<numeric id>/` |
| Its events | `organizations/loadiq-w0/issues/<id>/events/` |
| The newest event, in full | `organizations/loadiq-w0/issues/<id>/events/latest/` |

The numeric issue ID is the last part of the issue URL
(`…sentry.io/issues/168749504/`), not the short ID (`MANIFESTACIJE-WEB-2`).

Save the event to the scratchpad, then read it with `jq`:

```bash
jq '[.tags[]|"\(.key)=\(.value)"]' event.json            # mechanism, handled, url, transaction, release
jq '.entries[]|select(.type=="exception")|.data.values[]|{type,value,mechanism,frames:[.stacktrace.frames[]|"\(.filename):\(.lineNo):\(.colNo) \(.function)"]}' event.json
jq '.entries[]|select(.type=="breadcrumbs")|.data.values[-15:][]|"\(.timestamp) \(.category) \(.message // "") \(.data|tojson)"' event.json
```

What the event will not tell you, and where to look instead:

- **No browser or OS.** `scrubEvent` keeps only the method and the URL
  without its query string, and headers are not collected, so the User-Agent
  never leaves.
- **Minified web frames** (no source maps without `SENTRY_AUTH_TOKEN`).
  Download the chunk the frame names from `https://manifestacije.hr/_next/static/chunks/…`
  and read the code at the frame's line and column.
- **An `AbortError` stack points to the `abort()` call, not to the unhandled
  promise.** The reason is created when `abort()` runs. Look for the code that
  chained onto the aborted `fetch` without handling it.
- **`count` understates occurrences.** The browser SDK drops an event
  identical to the one it sent just before, for as long as the tab lives; the
  API sends the same failure at most once per 10 minutes (`DEPLOYMENT.md`).
  Railway's HTTP logs give the real number.

## Railway and Vercel around the event

- API requests: `railway logs --service manifestacije --http --since <ISO> --until <ISO> --filter '@path:<path>' --json`.
  Status `499` means the client closed the request.
- It reads the linked project, so run it from the main checkout; a fresh
  worktree is unlinked (add `--project <id> --environment production`, the
  ID from `railway status` there).
- Without a deployment ID it reads the latest successful deployment. If a
  deploy happened after the incident, pass the older one from
  `railway deployment list --service manifestacije`.
- API application logs: the same command without `--http`.
- Web functions: the Vercel MCP `get_runtime_logs` / `get_runtime_errors`, project `manifestacije`, team `nebsdevs-projects`.

## Reproducing a browser error

Drive the live pages of `manifestacije.hr` with Playwright, with the API mocked by
`page.route` and the Sentry ingest intercepted with `route.fulfill`, so
nothing reaches the real API or Sentry. Admin pages need a JWT-shaped token
in `localStorage.adminToken` (with a future `exp`) and a mocked
`/api/auth/me` returning `role: "ADMIN"`. First run a positive control that
the loop can catch the symptom.

This is exploration. A fix still needs its regression test where the bug
lives (see **Fixing a defect** in `CLAUDE.md`).
