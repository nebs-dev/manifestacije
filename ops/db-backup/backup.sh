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
#   BACKUP_CRON_SCHEDULE   optional; the service's crontab schedule (UTC). When
#                          set, the in_progress check-in carries it, so Sentry
#                          creates or updates the monitor itself
#   BACKUP_PREFIX          object key prefix; default "postgres"
#   BACKUP_MIN_TABLES      fewest tables the dump must contain; default 10
#                          (production has 28), so a wrong database fails
#
# Objects, every run: <prefix>/daily/<stamp>.fingerprint.age (the restored
# copy's fingerprint, for an exact comparison during a restore), then
# <prefix>/daily/<stamp>.dump.age. The fingerprint is uploaded first, so a dump
# in the bucket always has its fingerprint. The first run of each calendar
# month that stores a monthly dump also stores both under <prefix>/monthly/. Deletion is not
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

schedule="${BACKUP_CRON_SCHEDULE:-}"
case "$schedule" in
  *[!0-9\ \*/,-]*) echo "BACKUP_CRON_SCHEDULE is not a crontab expression" >&2; exit 1 ;;
esac

checkin() { # checkin <status>: non-zero if the monitor did not accept it
  [ "$BACKUP_CHECKIN_URL" != "none" ] || return 0
  if [ "$1" = in_progress ] && [ -n "$schedule" ]; then
    # Sentry creates or updates the monitor from this payload (upsert), so the
    # monitor's schedule lives here, next to the cron schedule it must match.
    set -- "$1" -X POST -H 'Content-Type: application/json' --data "$(printf \
      '{"status":"in_progress","monitor_config":{"schedule":{"type":"crontab","value":"%s"},"checkin_margin":60,"max_runtime":30,"timezone":"UTC"}}' \
      "$schedule")" "$BACKUP_CHECKIN_URL"
  else
    set -- "$1" "${BACKUP_CHECKIN_URL}?status=$1"
  fi
  status="$1"; shift
  curl --silent --fail --max-time 10 --output /dev/null "$@" || {
    echo "check-in '$status' could not be sent" >&2
    return 1
  }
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
    checkin error || true
  fi
}
trap on_exit EXIT
trap 'exit 1' INT TERM

# A monitor that is down must not stop the backup; the final check-in decides.
checkin in_progress || true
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

upload "$work/fingerprint.age" "$prefix/daily/$stamp.fingerprint.age"
upload "$dump.age" "$prefix/daily/$stamp.dump.age"

# One monthly copy per calendar month: the first run of the month that stores
# a monthly dump. A run that failed half-way left at most a fingerprint, so a
# month counts as covered only once a dump is there.
month="${stamp%%-??T*}" # the stamp's own month, even if the run crosses midnight UTC at a month end
monthly="$(s3_list "$prefix/monthly/$month")"
if ! printf '%s\n' "$monthly" | grep -q '\.dump\.age$'; then
  upload "$work/fingerprint.age" "$prefix/monthly/$stamp.fingerprint.age"
  upload "$dump.age" "$prefix/monthly/$stamp.dump.age"
fi

# The backup is stored, but a run the monitor never heard about is a failed
# run: otherwise Sentry would raise a missed run while Railway shows success.
if ! checkin ok; then
  echo "backup $stamp is stored, but the ok check-in failed" >&2
  exit 1
fi
finished=1
echo "BACKUP OK $stamp ($tables tables, restore verified)"
