# Automated code review on GitHub

Two layers review a change here, in this order:

1. **The local, pre-PR `mattpocock-skills:code-review`, described in
   CLAUDE.md.** It runs before anything leaves the machine, together with the
   local gate (**Finishing a change** in CLAUDE.md). This is the review that
   decides whether a change is ready.
2. **CodeRabbit**, configured by `.coderabbit.yaml` at the repository root,
   comments on each pull request after it is pushed. It is an independent
   second reviewer: it never replaces the local review or the local gate, and
   nothing is pushed only to get its opinion.

On GitHub, CI runs only the deterministic checks: `.github/workflows/ci.yml`
(ESLint for web — `apps/api` has no ESLint configuration, its `lint` script is
`tsc` — the api / web / e2e typechecks, Vitest, Jest, the Chromium E2E suite
and the production build) and CodeQL from GitHub's own default setup.

## CodeRabbit

Configured on 2026-12-18, reversing the earlier decision to run no AI reviewer on
GitHub (the history of that decision is below).

**What it does.** Reviews every non-draft pull request against `main`, and
again on each push to it, with the `assertive` profile. Automatic review does
not pause after a number of reviewed pushes (`auto_pause_after_reviewed_commits:
0`; the default pauses after five, which would leave later fixes unreviewed).
A manual pause or CodeRabbit's own rate limits can still hold a review back. It reads `CLAUDE.md`,
`docs/agents/*.md` and `e2e/README.md` as code guidelines, and
`.coderabbit.yaml` gives it this repository's risk areas: path instructions
for SSRF, authorization, telemetry and consent, legal pages, Zagreb dates, AI
cost, cache invalidation, migrations, E2E rules and workflows. Generated
`docs/project/**` and the lockfile are excluded.

**What it does not do.** It comments only. Automatic approval is off, every
finishing touch that would write or push code (autofix, CI fixes, generated
tests, docstrings, merge-conflict resolution, simplification) is off, and it
is not a required status check. A review that errors reports a failed
`CodeRabbit` commit status rather than a quiet green one: the lesson of the
removed workflow below.

**How its findings are handled.** As CLAUDE.md says: each finding is weighed
against the code on its merits; accepted ones are batched into one fix, which
goes through the whole local gate and is pushed only with the user's approval;
a rejected one gets a one-line reason in the reply.

**Setup (once, by the repository owner).** Install the CodeRabbit GitHub App
on this repository only, from https://github.com/apps/coderabbitai. No
secret, workflow or token is added to the repository. Until the App is
installed, `.coderabbit.yaml` does nothing.

**Checking the config.** It is validated against CodeRabbit's published schema
(`https://coderabbit.ai/integrations/schema.v2.json`, JSON Schema draft
2020-12); the first line of `.coderabbit.yaml` points editors at it. After a
change, validate it before pushing, for example with Ajv's 2020 build and
`js-yaml`, both already in the pnpm store: a misspelt key is otherwise found
only on GitHub, if at all.

## The Claude review workflow that was removed

There was a workflow — `.github/workflows/claude-code-review.yml`, which ran
`anthropics/claude-code-action` on every PR and posted a single comment
grouped into Critical / Important / Informational. It was removed on
2026-11-26. This section exists so nobody builds it again from scratch without
knowing what happened.

### Why it was removed

**It never once posted a review.** Not one, from the first run on 2026-11-18
to the last on 2026-11-26. Two of those runs do report `success` on GitHub —
2026-11-26T12:04:09Z and 12:06:06Z — and that is the point of the table below,
not a counterexample: `continue-on-error` on the step swallowed the failure, so
the check went green while no review happened. Every run died on turn one, about two
seconds after the model initialized:

```
"subtype": "success", "is_error": true, "num_turns": 1,
"api_error_status": 401, "api_error_type": "authentication_error",
"result": "Failed to authenticate. API Error: 401 OAuth access token is invalid."
```

Two causes were found, and only the first was ours:

1. **The secret held a truncated token.** `claude setup-token` prints the
   token wrapped across two terminal lines, so copying it by hand took the
   first line only (anthropics/claude-code#54738). The stored value was 55
   characters where the token is 130 — right `sk-ant-oat01-` prefix, no stray
   whitespace, so it looked correct. Piping the token instead of copying it
   fixed the value.
2. **The full token is rejected too.** A run with the complete
   130-character token returns the same 401. That is
   anthropics/claude-code-action#1614 (and #1613), open, where upstream has
   ruled out the action version — a known-good pinned SHA fails identically —
   the token, across repeated fresh mints, and the subscription plan, with the
   same signature reported on Pro, Max and Team. The same account and token
   authenticate fine in the local CLI. Nothing in this repository fixes it.

Three states were possible, and all three were tried or considered:

| | review happens | what the PR shows | cost |
| --- | --- | --- | --- |
| OAuth token | no | a red check | none |
| OAuth + `continue-on-error` on the step | no | **a green check, which is a lie** | none |
| `anthropic_api_key` | yes | the truth | metered — **estimated** $0.35–$1.00 per review (not measured: `claude-sonnet-5-5` list price $2 / $10 per MTok, against a guessed 150–400k input and 10–20k output for a two-axis review with sub-agents) |

The middle state is the worst of the three, and `aa591939` is the commit that
shipped it; `df5863f5` before it put the flag at job level, which is why the
08:27 and 08:29 runs that day still reported `failure`. Neither ever reached
`main` — both existed only on the branch that then removed the workflow. Paying for the third was considered and declined: for a
repository with a single committer, where the local two-axis review is already
run and acted on, an automated PR review was not worth metered spend for
something that had never yet delivered a review.

### What it would take to bring it back

1. **anthropics/claude-code-action#1614 has to close**, or the job needs
   `anthropic_api_key` instead — which moves the review off the Claude
   subscription and onto Claude API billing. That is a spending decision, not
   a configuration detail.
2. **Mint the credential without copying it by hand**, or it will be
   truncated again:

   ```bash
   claude setup-token > "${TMPDIR:-/tmp}/ccot.txt"
   tr -d '[:space:]' < "${TMPDIR:-/tmp}/ccot.txt" \
     | grep -oE 'sk-ant-oat01-[A-Za-z0-9_-]+' \
     | gh secret set CLAUDE_CODE_OAUTH_TOKEN
   rm -f "${TMPDIR:-/tmp}/ccot.txt"
   ```

3. **Set `show_full_output: true` on the action.** Without it the action trims
   `result` and `api_error_status` out of the log, and a run that dies on turn
   one reports nothing but `is_error:true`. Debug mode does not help — the
   output is withheld by that input, not by the log level.
4. **Do not reach for `continue-on-error`.** On the job it spares only the
   workflow run while the check on the pull request still reports failure; on
   the step it makes the check report success whether or not a review
   happened. Either way it cannot be a required status check, and a review
   that cannot run should be visible, not hidden.
5. **Forks still cannot be reviewed.** GitHub withholds secrets from runs
   triggered by a fork PR. The workaround is `pull_request_target`, which runs
   with repository secrets in the context of untrusted code, and it was
   deliberately not used. A required check would therefore block every
   external contribution.
6. **No GitHub App install is needed.** Pass
   `github_token: ${{ secrets.GITHUB_TOKEN }}`; the job's own token already
   carries `pull-requests: write`, which is all a review comment needs.
   Without it the action authenticates as the Claude GitHub App and fails with
   `401 Unauthorized - Claude Code is not installed on this repository`.

The workflow as it last stood, prompt and all, is in git history: `git show
aa591939:.github/workflows/claude-code-review.yml`.
