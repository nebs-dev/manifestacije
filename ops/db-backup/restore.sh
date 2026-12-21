#!/bin/sh
# Restore one encrypted backup into an EMPTY database, then print its
# fingerprint. It never restores over a database that already has tables:
# an old backup must never overwrite newer production writes. Restore into a
# new Postgres service, verify, and only then point the API at it.
#
# Environment (besides the S3_* variables in s3.sh, read-only credentials do):
#   TARGET_DATABASE_URL    the new, empty database
#   AGE_IDENTITY           the age private key (AGE-SECRET-KEY-1...), set only
#                          for the duration of a restore and removed afterwards
#   BACKUP_KEY             object key to restore; default: the newest object
#                          under BACKUP_PREFIX/daily/
#   BACKUP_PREFIX          default "postgres"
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
  # Stamps sort chronologically, so the last key is the newest.
  key="$(s3_list "$prefix/daily/" | sort | tail -n 1)"
  [ -n "$key" ] || { echo "no backups under $prefix/daily/" >&2; exit 1; }
fi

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

echo "Restored $key. Fingerprint:"
psql --no-psqlrc --quiet --tuples-only --no-align --dbname="$TARGET_DATABASE_URL" \
  --file=/usr/local/bin/fingerprint.sql
