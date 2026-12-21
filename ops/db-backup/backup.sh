#!/bin/sh
# Daily encrypted logical backup of the production database.
#
#   pg_dump (custom format) -> check it is complete -> restore it into a
#   throwaway PostgreSQL inside this container and fingerprint the result ->
#   age-encrypt dump and fingerprint to a public key -> upload both to a
#   private bucket -> confirm the stored sizes -> check in.
#
# Environment (besides the S3_* variables in s3.sh):
#   DATABASE_URL           the database to dump (Railway private network)
#   BACKUP_AGE_RECIPIENT   age public key (age1...); the private key is kept
#                          offline and is never given to this service
#   BACKUP_CHECKIN_URL     Sentry cron check-in URL without ?status=; gets
#                          in_progress, then ok or error. Required: set it to
#                          "none" to run without monitoring on purpose
#   BACKUP_PREFIX          object key prefix; default "postgres"
#   BACKUP_MIN_TABLES      fewest tables the dump must contain; default 10
#                          (production has 29), so a wrong database fails
#
# Objects, every run: <prefix>/daily/<stamp>.dump.age and
# <prefix>/daily/<stamp>.fingerprint.age (the restored copy's fingerprint, for
# an exact comparison during a restore). The first successful run of each
# calendar month also stores both under <prefix>/monthly/. Deletion is not
# this job's business: bucket lifecycle rules expire each prefix (README.md),
# and this script never deletes. (Railway's bucket credentials are read-write;
# there is no upload-only role. README.md covers that risk.)
set -eu

. /usr/local/bin/s3.sh

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${BACKUP_AGE_RECIPIENT:?BACKUP_AGE_RECIPIENT is required}"
: "${BACKUP_CHECKIN_URL:?BACKUP_CHECKIN_URL is required (set it to none to disable monitoring)}"
case "$BACKUP_AGE_RECIPIENT" in age1*) ;; *) echo "BACKUP_AGE_RECIPIENT is not an age public key" >&2; exit 1 ;; esac
s3_require
prefix="${BACKUP_PREFIX:-postgres}"
min_tables="${BACKUP_MIN_TABLES:-10}"

checkin() {
  [ "$BACKUP_CHECKIN_URL" != "none" ] || return 0
  curl --silent --fail --max-time 10 --output /dev/null "${BACKUP_CHECKIN_URL}?status=$1" ||
    echo "check-in '$1' could not be sent" >&2
}

work="$(mktemp -d)"
finished=0
scratch_pg=""
on_exit() {
  if [ -n "$scratch_pg" ]; then
    pg_ctl --pgdata="$scratch_pg" --mode=immediate stop >/dev/null 2>&1 || true
  fi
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
listing="$(pg_restore --list "$dump")"
tables="$(printf '%s\n' "$listing" | grep -c ' TABLE DATA ' || true)"
if [ "$tables" -lt "$min_tables" ]; then
  echo "dump lists only $tables tables (minimum $min_tables)" >&2
  exit 1
fi
printf '%s\n' "$listing" | grep -q ' TABLE DATA public _prisma_migrations ' ||
  { echo "dump has no _prisma_migrations data" >&2; exit 1; }

# Prove the dump restores: load it into a throwaway cluster that listens only
# on a socket in the work directory, in one transaction that stops at the
# first error, then fingerprint what was restored.
echo "Verifying the dump restores…"
scratch_pg="$work/pg"
initdb --pgdata="$scratch_pg" --username=postgres --auth=trust --encoding=UTF8 \
  --locale=C.UTF-8 >/dev/null
mkdir "$work/sock"
pg_ctl --pgdata="$scratch_pg" --wait --silent \
  --options="-c listen_addresses='' -c unix_socket_directories='$work/sock' -c fsync=off" start
pg_restore --no-owner --no-acl --exit-on-error --single-transaction \
  --host="$work/sock" --username=postgres --dbname=postgres "$dump"
psql --no-psqlrc --quiet --tuples-only --no-align --set=ON_ERROR_STOP=1 \
  --host="$work/sock" --username=postgres --dbname=postgres \
  --file=/usr/local/bin/fingerprint.sql > "$work/fingerprint.txt"
pg_ctl --pgdata="$scratch_pg" --wait --silent --mode=fast stop
scratch_pg=""
restored_tables="$(grep -c '|' "$work/fingerprint.txt" || true)"
if [ "$restored_tables" -lt "$min_tables" ]; then
  echo "restored copy has only $restored_tables tables (minimum $min_tables)" >&2
  exit 1
fi

age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" --output "$dump.age" "$dump"
age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" --output "$work/fingerprint.age" "$work/fingerprint.txt"
rm -f "$dump" "$work/fingerprint.txt"

upload() { # upload <file> <key>
  size="$(wc -c < "$1" | tr -d ' ')"
  s3_put "$1" "$2"
  stored="$(s3_size "$2")"
  if [ "$stored" != "$size" ]; then
    echo "stored size of $2 is '$stored', expected $size" >&2
    exit 1
  fi
  echo "Stored $2 ($size bytes)"
}

upload "$dump.age" "$prefix/daily/$stamp.dump.age"
upload "$work/fingerprint.age" "$prefix/daily/$stamp.fingerprint.age"

# One monthly copy per calendar month: the first run of the month that
# succeeds, so a failed run on the 1st does not leave the month without one.
month="$(date -u +%Y-%m)"
existing_monthly="$(s3_list "$prefix/monthly/$month")"
if [ -z "$existing_monthly" ]; then
  upload "$dump.age" "$prefix/monthly/$stamp.dump.age"
  upload "$work/fingerprint.age" "$prefix/monthly/$stamp.fingerprint.age"
fi

finished=1
checkin ok
echo "BACKUP OK $stamp ($tables tables, restore verified)"
