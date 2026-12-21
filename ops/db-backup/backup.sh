#!/bin/sh
# Daily encrypted logical backup of the production database.
#
#   pg_dump (custom format) -> check it is complete -> age-encrypt to a public
#   key -> upload to a private bucket -> confirm the stored size -> check in.
#
# Environment (besides the S3_* variables in s3.sh):
#   DATABASE_URL           the database to dump (Railway private network)
#   BACKUP_AGE_RECIPIENT   age public key (age1...); the private key is kept
#                          offline and is never given to this service
#   BACKUP_PREFIX          object key prefix; default "postgres"
#   BACKUP_CHECKIN_URL     optional Sentry cron check-in URL without ?status=;
#                          gets in_progress, then ok or error
#   BACKUP_MIN_TABLES      fewest tables the dump must contain; default 10
#                          (production has 29), so a wrong database fails
#
# Objects: <prefix>/daily/<stamp>.dump.age every run, and on the first day of
# each month also <prefix>/monthly/<stamp>.dump.age. Deletion is not this
# job's business: bucket lifecycle rules expire each prefix (README.md), and
# this script never deletes. (Railway's bucket credentials are read-write;
# there is no upload-only role. README.md covers that risk.)
set -eu

. /usr/local/bin/s3.sh

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${BACKUP_AGE_RECIPIENT:?BACKUP_AGE_RECIPIENT is required}"
case "$BACKUP_AGE_RECIPIENT" in age1*) ;; *) echo "BACKUP_AGE_RECIPIENT is not an age public key" >&2; exit 1 ;; esac
s3_require
prefix="${BACKUP_PREFIX:-postgres}"
min_tables="${BACKUP_MIN_TABLES:-10}"

checkin() {
  [ -n "${BACKUP_CHECKIN_URL:-}" ] || return 0
  curl --silent --max-time 10 --output /dev/null "${BACKUP_CHECKIN_URL}?status=$1" ||
    echo "check-in '$1' could not be sent" >&2
}

work="$(mktemp -d)"
finished=0
on_exit() {
  rm -rf "$work"
  if [ "$finished" -ne 1 ]; then
    echo "BACKUP FAILED" >&2
    checkin error
  fi
}
trap on_exit EXIT
trap 'exit 1' INT TERM

checkin in_progress
stamp="$(date -u +%Y-%m-%dT%H%M%SZ)"
dump="$work/db.dump"

echo "Dumping…"
pg_dump --format=custom --compress=9 --no-password --dbname="$DATABASE_URL" --file="$dump"

# A dump that pg_restore cannot list, or that has fewer tables than the real
# schema, is a failure, not a backup.
tables="$(pg_restore --list "$dump" | grep -c ' TABLE DATA ' || true)"
if [ "$tables" -lt "$min_tables" ]; then
  echo "dump lists only $tables tables (minimum $min_tables)" >&2
  exit 1
fi
pg_restore --list "$dump" | grep -q ' TABLE DATA public _prisma_migrations ' ||
  { echo "dump has no _prisma_migrations data" >&2; exit 1; }

age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" --output "$dump.age" "$dump"
rm -f "$dump"
size="$(wc -c < "$dump.age" | tr -d ' ')"

upload() {
  s3_put "$dump.age" "$1"
  stored="$(s3_size "$1")"
  if [ "$stored" != "$size" ]; then
    echo "stored size of $1 is '$stored', expected $size" >&2
    exit 1
  fi
  echo "Stored $1 ($size bytes, $tables tables)"
}

upload "$prefix/daily/$stamp.dump.age"
if [ "$(date -u +%d)" = "01" ]; then
  upload "$prefix/monthly/$stamp.dump.age"
fi

finished=1
checkin ok
echo "BACKUP OK $stamp"
