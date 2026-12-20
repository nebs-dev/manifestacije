#!/bin/bash
# headersHelper for the local-scope MCP servers posthog-eu and langfuse-eu
# (docs/agents/observability.md). Claude Code runs it and reads the JSON; its
# output contains a credential, so never run it yourself or print its output.
set -euo pipefail
kc() { security find-generic-password -s "manifestacije-obs-$1" -w 2>/dev/null || { echo "no $1 credential in the Keychain: run scripts/observability/store-key.sh" >&2; return 1; }; }
# Each credential is read into a variable first: an `exit` inside a command
# substitution leaves only the subshell, and the header would go out empty.
case "${1:-}" in
  posthog)
    key="$(kc posthog)" || exit 1
    printf '{"Authorization":"Bearer %s","x-posthog-read-only":"true"}' "$key" ;;
  langfuse)
    public="$(kc langfuse-public)" || exit 1
    secret="$(kc langfuse-secret)" || exit 1
    printf '{"Authorization":"Basic %s"}' "$(printf '%s:%s' "$public" "$secret" | base64 | tr -d '\n')" ;;
  *) echo "usage: mcp-headers.sh posthog|langfuse" >&2; exit 2 ;;
esac
