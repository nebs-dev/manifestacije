#!/bin/sh
# Restore one encrypted backup into an EMPTY database, compare the result with
# the fingerprint the backup job stored next to it (exits non-zero on any
# difference), then print the fingerprint. It never restores over a database
# that already has tables:
# an old backup must never overwrite newer production writes. Restore into a
# new Postgres service, verify, and only then point the API at it.
#
# Environment (besides the S3_* variables in s3.sh, read-only credentials do):
#   TARGET_DATABASE_URL    the new, empty database
#   AGE_IDENTITY           the age private key (AGE-SECRET-KEY-1...), set only
#                          for the duration of a restore and removed afterwards
#   BACKUP_KEY             .dump.age object key to restore; default: the newest
#                          dump under BACKUP_PREFIX/daily/
#   BACKUP_PREFIX          default "postgres"
#   ALLOW_NO_FINGERPRINT   set to 1 to restore a backup that has no stored
#                          fingerprint (none older than this script exist)
set -eu

. /usr/local/bin/s3.sh

: "${TARGET_DATABASE_URL:?TARGET_DATABASE_URL is required}"
: "${AGE_IDENTITY:?AGE_IDENTITY is required}"
s3_require
prefix="${BACKUP_PREFIX:-postgres}"

existing="$(psql --no-psqlrc --tuples-only --no-align --dbname="$TARGET_DATABASE_URL" \
  -c "select count(*) from pg_tables where schemaname not in ('pg_catalog', 'information_schema')")"
if [ "$existing" != "0" ]; then
  echo "target database already has $existing tables; refusing to restore over it" >&2
  exit 1
fi

key="${BACKUP_KEY:-}"
if [ -z "$key" ]; then
  # Stamps sort chronologically, so the last dump key is the newest.
  keys="$(s3_list "$prefix/daily/")"
  key="$(printf '%s\n' "$keys" | grep '\.dump\.age$' | sort | tail -n 1 || true)"
  [ -n "$key" ] || { echo "no backups under $prefix/daily/" >&2; exit 1; }
fi
case "$key" in *.dump.age) ;; *) echo "BACKUP_KEY must name a .dump.age object" >&2; exit 1 ;; esac
fingerprint_key="${key%.dump.age}.fingerprint.age"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
trap 'exit 1' INT TERM
umask 077

echo "Restoring $key"
s3_get "$key" "$work/db.dump.age"
printf '%s\n' "$AGE_IDENTITY" > "$work/identity"
age --decrypt --identity "$work/identity" --output "$work/db.dump" "$work/db.dump.age"
rm -f "$work/identity" "$work/db.dump.age"

pg_restore --list "$work/db.dump" > /dev/null
pg_restore --no-owner --no-acl --exit-on-error --single-transaction \
  --dbname="$TARGET_DATABASE_URL" "$work/db.dump"

psql --no-psqlrc --quiet --tuples-only --no-align --set=ON_ERROR_STOP=1 \
  --dbname="$TARGET_DATABASE_URL" --file=/usr/local/bin/fingerprint.sql > "$work/restored.txt"

# Compare with the fingerprint the backup job took of its own test restore.
# Backups made before fingerprints existed have none; say so, do not fail.
fingerprint_found="$(s3_list "$fingerprint_key")"
if [ -n "$fingerprint_found" ]; then
  s3_get "$fingerprint_key" "$work/expected.age"
  printf '%s\n' "$AGE_IDENTITY" > "$work/identity"
  age --decrypt --identity "$work/identity" --output "$work/expected.txt" "$work/expected.age"
  rm -f "$work/identity"
  if cmp -s "$work/expected.txt" "$work/restored.txt"; then
    verdict="FINGERPRINT MATCH"
  else
    echo "restored data differs from the fingerprint stored with the backup:" >&2
    diff "$work/expected.txt" "$work/restored.txt" | cut -d'|' -f1-2 | head -n 20 >&2 || true
    exit 1
  fi
elif [ "${ALLOW_NO_FINGERPRINT:-}" = "1" ]; then
  verdict="no stored fingerprint for this backup (allowed); compare row counts by hand"
else
  echo "no stored fingerprint $fingerprint_key; set ALLOW_NO_FINGERPRINT=1 to restore without the check" >&2
  exit 1
fi

echo "Restored $key. $verdict. Fingerprint:"
cat "$work/restored.txt"
