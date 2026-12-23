#!/bin/bash
# Stores a read-only Manifestacije observability credential in the macOS Keychain, taken from
# the CLIPBOARD so it never appears in a terminal, a log or a file. Usage:
#
#   store-key.sh posthog     then copy the phx_... personal API key
#   store-key.sh sentry      then copy the sntryu_... user auth token
#   store-key.sh langfuse    then copy the pk-lf-... public key, and after the
#                            prompt the sk-lf-... secret key (two captures)
#   store-key.sh google      copy the whole contents of the Google service-account key JSON
#                            (or an authorized_user JSON with refresh_token) FIRST, then run
#                            it: this one reads the clipboard at once and does not wait; it
#                            is validated, base64url-encoded and stored as one Keychain item
#   store-key.sh claude      then copy the sk-ant-oat01-... token that
#                            `claude setup-token` prints, for the weekly job
#
# Each capture takes a key already on the clipboard at once, otherwise watches
# the clipboard for up to 90 seconds. The clipboard is cleared after every
# capture. Only a key's name and length are ever printed, never its value.
set -euo pipefail

WAIT=90
PH='phx_[A-Za-z0-9]+'
SN='sntry[us]_[A-Za-z0-9+/=_-]+'
PK='pk-lf-[A-Za-z0-9-]+'
SK='sk-lf-[A-Za-z0-9-]+'
CT='sk-ant-oat01-[A-Za-z0-9_-]+'

match() { pbpaste | grep -oE "$1" | head -1 || true; }

# capture <regex> <what to copy>: sets $got to the first match on the clipboard.
capture() {
  got="$(match "$1")"
  if [ -z "$got" ]; then
    echo "→ Copy the $2 now. Waiting up to $WAIT s…" >&2
    for _ in $(seq "$WAIT"); do
      sleep 1
      got="$(match "$1")"
      [ -n "$got" ] && break
    done
  fi
  if [ -z "$got" ]; then
    echo "✗ No $2 appeared on the clipboard within $WAIT s. Nothing stored. Run again." >&2
    exit 1
  fi
  printf '' | pbcopy
}

put() {
  # The secret goes to `security -i` on stdin, never on a command line, where
  # any local process could read it from the process list while it runs. The
  # capture patterns above admit only [A-Za-z0-9_-], so it needs no quoting.
  case "$2" in *[!A-Za-z0-9_-]*) echo "✗ unexpected characters in $1; nothing stored" >&2; exit 1 ;; esac
  printf 'add-generic-password -U -s manifestacije-obs-%s -a %s -w %s\n' "$1" "$USER" "$2" | security -i >/dev/null
  security find-generic-password -s "manifestacije-obs-$1" >/dev/null 2>&1 || { echo "✗ storing $1 failed" >&2; exit 1; }
  echo "✓ stored $1 (${#2} chars) in Keychain; clipboard cleared"
}

case "${1:-}" in
  posthog)
    capture "$PH" "PostHog personal API key (phx_…)"; put posthog "$got" ;;
  sentry)
    capture "$SN" "Sentry user auth token (sntryu_…)"; put sentry "$got" ;;
  google)
    # The JSON has spaces and newlines, so it cannot use capture's token regex. Take the
    # clipboard whole, check it is the right kind of credential, and store only its base64url.
    enc="$(pbpaste | python3 -I -c '
import base64, json, sys
try: c = json.load(sys.stdin)
except ValueError: sys.exit(1)
ok = (c.get("type") == "service_account" and c.get("private_key") and c.get("client_email")) or \
     (c.get("type") == "authorized_user" and c.get("refresh_token") and c.get("client_id") and c.get("client_secret"))
if not ok: sys.exit(1)
print(base64.urlsafe_b64encode(json.dumps(c).encode()).decode().rstrip("="))
' 2>/dev/null || true)"
    if [ -z "$enc" ]; then
      echo "✗ The clipboard does not hold a service_account key JSON or an authorized_user JSON. Nothing stored." >&2; exit 1
    fi
    printf '' | pbcopy
    put google-credentials "$enc" ;;
  claude)
    capture "$CT" "Claude Code token from claude setup-token (sk-ant-oat01-…)"; put claude-token "$got" ;;
  langfuse)
    if [ -n "$(match "$PK")" ] && [ -n "$(match "$SK")" ]; then
      pk="$(match "$PK")"; sk="$(match "$SK")"; printf '' | pbcopy
      put langfuse-public "$pk"; put langfuse-secret "$sk"
    else
      echo "Langfuse: two captures. Step 1 of 2 is the PUBLIC key (pk-lf-…)." >&2
      capture "$PK" "Langfuse PUBLIC key (pk-lf-…)"; put langfuse-public "$got"
      echo "Step 2 of 2 is the SECRET key (sk-lf-…)." >&2
      capture "$SK" "Langfuse SECRET key (sk-lf-…)"; put langfuse-secret "$got"
    fi ;;
  *)
    echo "usage: store-key.sh posthog|sentry|langfuse|google|claude" >&2; exit 2 ;;
esac
