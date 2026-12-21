#!/bin/bash
# End-to-end test of the backup and restore scripts on this machine, with no
# production data and no network service outside Docker:
#   a source PostgreSQL 18 with every Prisma migration applied and synthetic
#   rows, Versity S3 Gateway standing in for the bucket, a stub receiving the check-ins,
#   and an empty target database for the restore.
# It checks that the stored objects are encrypted, that the job verifies its
# own dump by restoring it, that a restore reproduces the source's fingerprint
# exactly and checks it against the stored one, that one monthly copy is kept
# per month, that a restore over a non-empty database or with a mismatching
# fingerprint is refused, and that a failing backup uploads nothing and checks
# in "error". The Docker network is internal: nothing here reaches the internet.
# Everything it starts is removed on exit.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
id="mbk-test-$$"
net="$id-net"
img="manifestacije-db-backup:$id"
pass="test-only-password"
s3_env=(-e S3_ENDPOINT=http://s3:9000 -e S3_BUCKET=backups -e S3_REGION=us-east-1
        -e S3_URL_STYLE=path -e S3_ACCESS_KEY_ID=testaccess -e S3_SECRET_ACCESS_KEY=testsecret123)

cleanup() {
  docker rm -fv "$id-src" "$id-dst" "$id-s3" "$id-hook" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  docker image rm "$img" >/dev/null 2>&1 || true
}
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok - $*"; }

docker build --quiet --tag "$img" "$here" >/dev/null
docker network create --internal "$net" >/dev/null

for db in src dst; do
  docker run -d --name "$id-$db" --network "$net" --network-alias "$db" \
    -e POSTGRES_PASSWORD="$pass" postgres:18-alpine >/dev/null
done
docker run -d --name "$id-s3" --network "$net" --network-alias s3 versity/versitygw:latest \
  --access testaccess --secret testsecret123 --port :9000 posix /tmp >/dev/null
# Check-in stub: logs each request (and a POST's body), answers 200 (500 for
# paths under /broken).
docker run -d --name "$id-hook" --network "$net" --network-alias hook python:3-alpine \
  python -u -c 'import http.server as h
class R(h.BaseHTTPRequestHandler):
    def do_GET(s):
        print("CHECKIN", s.path); s.send_response(500 if s.path.startswith("/broken") else 200); s.end_headers()
    def do_POST(s):
        body = s.rfile.read(int(s.headers.get("Content-Length", 0))).decode()
        print("CHECKIN POST", s.path, body); s.send_response(500 if s.path.startswith("/broken") else 200); s.end_headers()
h.HTTPServer(("", 8000), R).serve_forever()' >/dev/null

wait_for() { # wait_for <what> <command...>: polls readiness, up to 60 tries
  for _ in $(seq 60); do "${@:2}" >/dev/null 2>&1 && return 0; sleep 1; done
  fail "$1 did not become ready"
}
for db in src dst; do wait_for "$db" docker exec "$id-$db" pg_isready -U postgres -h 127.0.0.1; done
run() { docker run --rm -i --network "$net" --entrypoint "$1" "$img" "${@:2}"; }
run_env() { docker run --rm --network "$net" "${@}"; }
wait_for s3 run curl -s -o /dev/null http://s3:9000/
wait_for hook run curl -sf http://hook:8000/ready

psql_src() { docker exec -i -e PGPASSWORD="$pass" "$id-src" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"; }

# Source: the real schema, Prisma's migration table, and synthetic rows with
# the kinds of values production holds (Croatian text, time zones, JSON).
psql_src -c 'CREATE TABLE "_prisma_migrations" (id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL, finished_at timestamptz, migration_name varchar(255) NOT NULL, logs text, rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0)'
n=0
for dir in "$repo"/apps/api/prisma/migrations/*/; do
  name="$(basename "$dir")"
  psql_src < "$dir/migration.sql"
  psql_src -c "INSERT INTO \"_prisma_migrations\" (id, checksum, finished_at, migration_name, applied_steps_count) VALUES (md5('$name'), md5('$name'), now(), '$name', 1)"
  n=$((n + 1))
done
psql_src <<'SQL'
CREATE TABLE backup_probe (id int PRIMARY KEY, title text, starts_at timestamptz, details jsonb, raw bytea);
INSERT INTO backup_probe
SELECT g, 'Događaj ' || g || ' — Šibenik, Čakovec, Đakovo',
       timestamptz '2026-03-28 10:00 Europe/Zagreb' + g * interval '1 hour',
       jsonb_build_object('n', g, 'tags', jsonb_build_array('koncert', 'izložba')),
       decode(md5(g::text), 'hex')
FROM generate_series(1, 5000) g;
SQL
ok "source seeded: $n migrations applied, 5000 synthetic rows"

keys="$(run age-keygen 2>/dev/null)"
recipient="$(sed -n 's/^# public key: //p' <<<"$keys")"
identity="$(grep '^AGE-SECRET-KEY-' <<<"$keys")"
[ -n "$recipient" ] && [ -n "$identity" ] || fail "no age key pair"

# Create the bucket.
printf 'user = "testaccess:testsecret123"\n' |
  run curl -sf -K - --aws-sigv4 "aws:amz:us-east-1:s3" -X PUT http://s3:9000/backups >/dev/null

src_url="postgresql://postgres:$pass@src:5432/postgres"
dst_url="postgresql://postgres:$pass@dst:5432/postgres"

# 0. Monitoring cannot be left out by accident.
if run_env "${s3_env[@]}" -e DATABASE_URL="$src_url" -e BACKUP_AGE_RECIPIENT="$recipient" "$img" >/dev/null 2>&1; then
  fail "a backup without BACKUP_CHECKIN_URL ran"
fi
ok "backup without BACKUP_CHECKIN_URL refused"

# 1. A backup that cannot meet its minimum uploads nothing and checks in error.
if run_env "${s3_env[@]}" -e DATABASE_URL="$src_url" -e BACKUP_AGE_RECIPIENT="$recipient" \
     -e BACKUP_MIN_TABLES=500 -e BACKUP_CHECKIN_URL=http://hook:8000/cron "$img" >/dev/null 2>&1; then
  fail "a backup below its table minimum succeeded"
fi
listing="$(run_env "${s3_env[@]}" --entrypoint sh "$img" -c '. /usr/local/bin/s3.sh; s3_list postgres/')"
[ -z "$listing" ] || fail "failed backup left an object: $listing"
grep -q 'status=error' <<<"$(docker logs "$id-hook" 2>/dev/null)" || fail "failed backup sent no error check-in"
ok "failing backup: non-zero exit, nothing uploaded, error check-in"

# 1b. A schedule that is not a crontab expression is refused before anything runs.
if run_env "${s3_env[@]}" -e DATABASE_URL="$src_url" -e BACKUP_AGE_RECIPIENT="$recipient" \
     -e BACKUP_CRON_SCHEDULE='0 3 * * *","x":"y' -e BACKUP_CHECKIN_URL=http://hook:8000/cron "$img" >/dev/null 2>&1; then
  fail "a backup with a malformed BACKUP_CRON_SCHEDULE ran"
fi
ok "malformed BACKUP_CRON_SCHEDULE refused"

# 2. A real backup; its in_progress check-in carries the monitor's schedule.
run_env "${s3_env[@]}" -e DATABASE_URL="$src_url" -e BACKUP_AGE_RECIPIENT="$recipient" \
  -e BACKUP_MIN_TABLES=3 -e BACKUP_CRON_SCHEDULE='30 2 * * *' \
  -e BACKUP_CHECKIN_URL=http://hook:8000/cron "$img" | tail -n 2
list() { run_env "${s3_env[@]}" --entrypoint sh "$img" -c ". /usr/local/bin/s3.sh; s3_list '$1'"; }
daily="$(list postgres/daily/)"
key="$(grep '\.dump\.age$' <<<"$daily" | tail -n 1)"
[ -n "$key" ] || fail "no dump after backup"
grep -qx "${key%.dump.age}.fingerprint.age" <<<"$daily" || fail "no fingerprint stored next to $key"
grep -q 'status=ok' <<<"$(docker logs "$id-hook" 2>/dev/null)" || fail "no ok check-in"
grep -qF 'CHECKIN POST /cron {"status":"in_progress","monitor_config":{"schedule":{"type":"crontab","value":"30 2 * * *"}' \
  <<<"$(docker logs "$id-hook" 2>/dev/null)" || fail "in_progress check-in did not carry the monitor schedule"
[ "$(list postgres/monthly/ | wc -l | tr -d ' ')" = 2 ] || fail "first backup of the month made no monthly copy"
ok "backup verified its restore, stored $key with its fingerprint, made the month's copy, upserted the monitor, checked in ok"

# 2b. A second backup in the same month adds a daily, not another monthly.
sleep 1
run_env "${s3_env[@]}" -e DATABASE_URL="$src_url" -e BACKUP_AGE_RECIPIENT="$recipient" \
  -e BACKUP_MIN_TABLES=3 -e BACKUP_CHECKIN_URL=http://hook:8000/cron "$img" >/dev/null
[ "$(list postgres/daily/ | grep -c '\.dump\.age$')" = 2 ] || fail "second backup stored no new daily dump"
[ "$(list postgres/monthly/ | wc -l | tr -d ' ')" = 2 ] || fail "second backup of the month made another monthly copy"
key="$(list postgres/daily/ | grep '\.dump\.age$' | tail -n 1)"
ok "second backup: new daily, monthly unchanged"

# 2c. A backup whose ok check-in is refused is a failed run, not a success.
if run_env "${s3_env[@]}" -e DATABASE_URL="$src_url" -e BACKUP_AGE_RECIPIENT="$recipient" \
     -e BACKUP_MIN_TABLES=3 -e BACKUP_CHECKIN_URL=http://hook:8000/broken "$img" >/dev/null 2>&1; then
  fail "a backup whose ok check-in failed exited 0"
fi
grep -q 'CHECKIN /broken?status=ok' <<<"$(docker logs "$id-hook" 2>/dev/null)" || fail "run stopped before its ok check-in"
[ "$(list postgres/daily/ | grep -c '\.dump\.age$')" = 3 ] || fail "run with a refused ok check-in stored no daily dump"
key="$(list postgres/daily/ | grep '\.dump\.age$' | tail -n 1)"
ok "refused ok check-in fails the run (after storing its dump)"

# 2d. A restore of a dump without a stored fingerprint is refused by default.
nofp="postgres/daily/0000-orphan.dump.age"
run_env "${s3_env[@]}" -e K="$key" -e N="$nofp" --entrypoint sh "$img" -c \
  '. /usr/local/bin/s3.sh; s3_get "$K" /tmp/d; s3_put /tmp/d "$N"' >/dev/null
if orphan="$(run_env "${s3_env[@]}" -e TARGET_DATABASE_URL="$dst_url" -e AGE_IDENTITY="$identity" \
     -e BACKUP_KEY="$nofp" --entrypoint restore.sh "$img" 2>&1)"; then
  fail "restore of a dump without a fingerprint succeeded"
fi
grep -q 'no stored fingerprint' <<<"$orphan" || fail "fingerprint-less restore failed for another reason: $(tail -n 2 <<<"$orphan")"
docker exec -e PGPASSWORD="$pass" "$id-dst" psql -X -q -U postgres -d postgres -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public' >/dev/null
ok "restore without a stored fingerprint refused"

# 3. The stored object is age ciphertext, not a readable dump.
head="$(run_env "${s3_env[@]}" --entrypoint sh "$img" -c ". /usr/local/bin/s3.sh; s3_get '$key' /tmp/o; head -c 21 /tmp/o")"
[ "$head" = "age-encryption.org/v1" ] || fail "object is not age-encrypted (starts with '$head')"
run_env "${s3_env[@]}" --entrypoint sh "$img" -c ". /usr/local/bin/s3.sh; s3_get '$key' /tmp/o; ! grep -aq PGDMP /tmp/o && ! grep -aq Šibenik /tmp/o" ||
  fail "plaintext found in the stored object"
ok "stored object is encrypted"

# 4. Restore into the empty target; fingerprints must match exactly.
expected="$(psql_src --tuples-only --no-align < "$here/fingerprint.sql")"
restore_out="$(run_env "${s3_env[@]}" -e TARGET_DATABASE_URL="$dst_url" -e AGE_IDENTITY="$identity" \
  --entrypoint restore.sh "$img")"
grep -q "^Restored $key\. FINGERPRINT MATCH\." <<<"$restore_out" || fail "restore did not confirm the stored fingerprint: $(head -n 3 <<<"$restore_out")"
restored="$(sed '1,/Fingerprint:/d' <<<"$restore_out")"
grep -q '^backup_probe|5000|' <<<"$expected" || fail "source fingerprint lacks the synthetic rows"
grep -q '^_prisma_migrations|[1-9]' <<<"$expected" || fail "source fingerprint lacks the migration history"
[ "$(wc -l <<<"$expected")" -ge 20 ] || fail "source fingerprint covers fewer than 20 tables"
if [ "$expected" != "$restored" ]; then
  diff <(echo "$expected") <(echo "$restored") | head -20
  fail "restored fingerprint differs from source"
fi
ok "restore matches the stored fingerprint and reproduces the source exactly ($(wc -l <<<"$expected" | tr -d ' ') tables, fingerprints identical)"

# 5. Restoring again, over the now non-empty target, is refused.
if run_env "${s3_env[@]}" -e TARGET_DATABASE_URL="$dst_url" -e AGE_IDENTITY="$identity" \
     --entrypoint restore.sh "$img" >/dev/null 2>&1; then
  fail "restore over a non-empty database was not refused"
fi
ok "restore over a non-empty database refused"

# 6. The wrong private key cannot decrypt.
other="$(run age-keygen 2>/dev/null | grep '^AGE-SECRET-KEY-')"
docker exec -e PGPASSWORD="$pass" "$id-dst" psql -X -q -U postgres -d postgres -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public' >/dev/null
if wrong="$(run_env "${s3_env[@]}" -e TARGET_DATABASE_URL="$dst_url" -e AGE_IDENTITY="$other" \
     --entrypoint restore.sh "$img" 2>&1)"; then
  fail "restore with the wrong private key succeeded"
fi
grep -q 'no identity matched' <<<"$wrong" || fail "wrong-key restore failed for another reason: $(tail -n 2 <<<"$wrong")"
ok "wrong private key cannot decrypt"

# 7. A restore whose data differs from the stored fingerprint fails.
run_env "${s3_env[@]}" -e R="$recipient" -e K="${key%.dump.age}.fingerprint.age" --entrypoint sh "$img" -c \
  '. /usr/local/bin/s3.sh; printf "tampered|1|x\n" | age -r "$R" -o /tmp/f; s3_put /tmp/f "$K"'
docker exec -e PGPASSWORD="$pass" "$id-dst" psql -X -q -U postgres -d postgres -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public' >/dev/null
if mismatch="$(run_env "${s3_env[@]}" -e TARGET_DATABASE_URL="$dst_url" -e AGE_IDENTITY="$identity" \
     --entrypoint restore.sh "$img" 2>&1)"; then
  fail "restore with a mismatching stored fingerprint succeeded"
fi
grep -q 'differs from the fingerprint' <<<"$mismatch" || fail "mismatch restore failed for another reason: $(tail -n 2 <<<"$mismatch")"
ok "fingerprint mismatch detected"

echo "ALL BACKUP TESTS PASSED"
