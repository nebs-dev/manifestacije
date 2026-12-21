# Production database backups

A daily, encrypted, logical backup of the production PostgreSQL database
into a private Railway Bucket in the EU, independent of the database volume.

**Status: running in production since 2026-12-21** (owner-approved). What
exists, the first run and the restore drill: see Provisioning below.

## Design

```
Railway cron service "db-backup" (europe-west4, same project, daily 02:30 UTC)
  pg_dump --format=custom            over the private network, never public
  pg_restore --list                  the dump must be readable and complete
  restore into a throwaway cluster   inside the container, one transaction, stop on error
  fingerprint.sql on the restored copy                row count + md5 per table
  age --encrypt -r <public key>      the private key never reaches Railway
  PUT  bucket/postgres/daily/<stamp>.fingerprint.age, then <stamp>.dump.age
       (also under monthly/ by the first run of each month that stores a dump)
  HEAD each object: stored size == local size
  check-in ok | error                Sentry cron monitor alerts on error or a missed run;
                                     a refused ok check-in fails the run
```

| Requirement | How |
| --- | --- |
| Daily, automated | Railway cron schedule `30 2 * * *`; the container runs once and exits |
| Private EU storage | Railway Bucket, region `ams` (EU West); buckets are private, public buckets are not supported |
| Independent of the volume | A logical dump in object storage; deleting or wiping the Postgres volume does not touch it |
| Encryption, restricted access | age public-key encryption before upload; the bucket also encrypts at rest. The private key is kept offline by the owner and is set on Railway only for the duration of a restore |
| Retention, cleanup | Bucket lifecycle rules: `postgres/daily/` deleted after 35 days, `postgres/monthly/` after 400 days. The monthly copy comes from the first run of the month that stores a complete pair (fingerprint and dump), so a run that fails before storing on the 1st does not lose the month; a run that stored the pair but whose final check-in was refused still counts |
| Failure detection | `BACKUP_CHECKIN_URL` (required; `none` disables it on purpose): Sentry cron monitor (in_progress, ok, error); a missed or failed run alerts by email. The cron run's own exit status shows in Railway |
| Tested restore | Every run restores its own dump into a throwaway cluster before uploading it, so a dump that cannot be restored fails the run and alerts. `restore.sh` restores only into an empty database and compares the result with the fingerprint stored next to the dump (exact, not "plausible"). `test-local.sh` covers both |
| No laptop copies | Dump, upload and restore all run on Railway; the local test uses synthetic data only |

**Recovery objectives.** RPO: up to 24 hours (one dump a day; writes after
the last dump are lost). Railway's daily volume backups (Pro only, see
step 5) would add a faster volume-level restore with the same RPO. RTO:
about 30 minutes for a restore into a new database (create the database,
deploy the restore service, check, point the API at it); the dump itself
restores in seconds at today's size (36 MB). Both assume the owner can reach
the age private key.

**The private key is the single point of failure.** Lose it and every backup
is unreadable. Keep it in two places the owner controls (for example the
password manager and an offline copy), and test it in every restore drill.

Known limits:

- Railway bucket credentials are read-write (there is no upload-only role)
  and buckets have no object lock or versioning, so whoever holds the backup
  service's credentials could delete backups. The age encryption keeps them
  unreadable, not undeletable.
- The bucket lives in the same Railway account and project as the database.
  An account compromise, a billing suspension or deleting the project would
  take both. Only an off-Railway copy (below) covers that.
- The dump travels over Railway's private network; the upload to the bucket
  goes over the public network (buckets have no private endpoint). It is
  encrypted before it leaves the container and sent over HTTPS.
- `DATABASE_URL` is the Postgres superuser. A read-only role
  (`pg_read_all_data`) would be least privilege; creating it is a change to
  the production database, so it is a provisioning decision, not part of
  this change.
- The container's shell is PID 1: a run stopped by Railway (SIGTERM) checks
  in `error` only after `pg_dump` exits, or shows in Sentry as a missed run.
- There is one copy, in one bucket. Railway's volume backups (Pro only,
  Provisioning step 5) would be a second, separate copy; an off-Railway copy
  (Backblaze B2 or AWS S3 with Object Lock, same script) is the next step if
  the same-account risk matters.

## Files

| File | Purpose |
| --- | --- |
| `Dockerfile` | `postgres:18-alpine` (client matches the server's major version, 18) + `age` + `curl` |
| `backup.sh` | The daily job (entrypoint) |
| `restore.sh` | Restore one backup into an empty database and print its fingerprint |
| `s3.sh` | S3 calls via `curl --aws-sigv4`; credentials passed on stdin, not argv |
| `fingerprint.sql` | Row count and content md5 of every table, to compare two databases |
| `test-local.sh` | End-to-end test in Docker with synthetic data |

## Local test

```bash
ops/db-backup/test-local.sh
```

Starts PostgreSQL 18 (every Prisma migration applied, 5,000 synthetic rows
with Croatian text, time zones, JSON and bytea), an S3 stand-in (Versity S3
Gateway), a check-in stub and an empty target database; removes everything on
exit. Checks:

0. a backup without `BACKUP_CHECKIN_URL` refuses to run;
1. a backup below its table minimum exits non-zero, uploads nothing and checks in `error`;
1b. a `BACKUP_CRON_SCHEDULE` that is not a crontab expression is refused;
2. a backup restores its own dump, uploads dump + fingerprint, makes the month's copy, sends the monitor's schedule with its `in_progress` check-in and checks in `ok`; a second run adds a daily but no second monthly; a refused `ok` check-in fails the run; restoring a dump without a stored fingerprint is refused (unless `ALLOW_NO_FINGERPRINT=1`);
3. the object is age ciphertext: no `PGDMP` header, no plaintext;
4. restoring it confirms the stored fingerprint and reproduces the source fingerprint exactly, table by table;
5. restoring over a non-empty database is refused;
6. the wrong private key cannot decrypt (age's own error);
7. a restore whose data differs from the stored fingerprint fails.

The Docker network is `--internal`: no container in the test reaches the
internet.

Not covered locally: Railway's virtual-hosted bucket URLs (`S3_URL_STYLE`
default `virtual`; the test uses `path`), Railway's cron runner, and the Sentry
check-in endpoint. The first production run and the restore drill covered
those (Provisioning, steps 6 and 7).

## Provisioning (done 2026-12-21, owner-approved)

What exists in project `exquisite-wonder`, environment `production`:

1. **Key pair:** a post-quantum hybrid age key (`age-keygen`, age 1.4; the
   image's age is 1.4 too). The private key is in the owner's macOS Keychain
   (`manifestacije-backup-age-identity`; the public key is
   `manifestacije-backup-age-recipient`). The owner still has to put a second
   copy somewhere offline: losing it makes every backup unreadable. Only the
   public key is on Railway.
2. **Bucket `db-backups`**, region ams (EU West), created with
   `railway bucket create db-backups --region ams`. Lifecycle rules, set
   through the S3 API (`PUT ?lifecycle`) and read back: `postgres/daily/`
   35 days, `postgres/monthly/` 400 days. Only the read-write credential set
   exists; a read-only set can be added under the bucket's Credentials tab.
3. **Sentry cron monitor `db-backup`** (project manifestacije-api), created
   by the first run's `in_progress` check-in, which carries
   `BACKUP_CRON_SCHEDULE` as Sentry's `monitor_config` (upsert): schedule
   `30 2 * * *` UTC, margin 60 min, max runtime 30 min. It is the
   organisation's only cron monitor; every Sentry plan includes one.
4. **Service `db-backup`**: region europe-west4 (set before the first
   deploy; a new service defaults to a US region), cron `30 2 * * *`,
   restart policy never, Dockerfile builder, no public domain. Variables are
   references, so no secret was copied by hand:
   `DATABASE_URL=${{Postgres.DATABASE_URL}}`,
   `S3_ENDPOINT/S3_BUCKET/S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY=${{db-backups.ENDPOINT/BUCKET/ACCESS_KEY_ID/SECRET_ACCESS_KEY}}`,
   `S3_REGION=auto`, `S3_URL_STYLE=virtual`, `BACKUP_PREFIX=postgres`,
   `BACKUP_CRON_SCHEDULE=30 2 * * *`, `BACKUP_AGE_RECIPIENT`,
   `BACKUP_CHECKIN_URL` (built from the API's `SENTRY_DSN`:
   `https://<ingest host>/api/<project>/cron/db-backup/<public key>/`).
   The code is deployed from `main`, root `ops/db-backup`, watch paths
   `ops/db-backup/**`, so other changes do not rebuild it.
5. **Railway volume backups: not available.** The owner approved the cost on
   2026-12-22, but Railway refuses a schedule on this workspace:
   `volumeInstanceBackupScheduleUpdate` answers "Manual backups and backup
   schedules are only available for Pro workspaces" (Hobby plan). Pro costs
   at least $20 a month, so the bucket dump stays the only automatic backup.
   The one volume backup that exists is a manual one from 2026-12-12 (146 MB),
   expiring 2027-01-11.
6. **First run** (2026-12-21 22:29 UTC, triggered with `railway cron run`):
   `BACKUP OK 2026-12-21T222915Z (28 tables, restore verified)`, dump
   11,981,999 bytes encrypted, daily and monthly objects stored, Sentry
   check-in `ok` (11 s).
7. **Restore drill** (same evening): a temporary service from the same image
   restored the newest daily dump into a scratch cluster inside its own
   container and ended in `FINGERPRINT MATCH` (28 tables, row counts equal to
   production's 28 tables and 30 migrations). `AGE_IDENTITY` was set on that
   service for the drill only; the variable and the service were deleted
   right after.

Measured cost (Railway prices on 2026-12-21): storage $0.015 per GB-month,
billed in whole GB-months, so $0.015 a month until the retained dumps pass
1 GB (about 50 dumps of 12 MB are 0.6 GB); uploads count as public egress at
$0.05/GB, about 0.37 GB a month, so about $0.02; compute about 11 s a day,
under $0.005. Total about $0.04 a month. Sentry: $0 (the included monitor).
Railway volume backups would have added about $0.02 to $0.04 (the 148 MB
volume plus daily increments at $0.15 per GB-month), but need a Pro
workspace (step 5).

## Alternatives considered

| Option | Why not (alone) |
| --- | --- |
| Railway volume backups only | Die with the volume; no alerting; no exact restore check |
| Same job to Backblaze B2 / AWS S3 EU with Object Lock | Best protection (off-Railway, undeletable); a new vendor and account, so it needs the owner's approval. `s3.sh` works with it unchanged (`S3_ENDPOINT`, `S3_REGION`) |
| GitHub Actions dump | Needs a public database endpoint; runners are not EU-pinned |
| Keep `pg-move-copy` | A frozen copy from 2026-12-20, not a backup |

## `pg-move-copy`

The migration's safety copy stays until all of these hold, and then only with
the owner's explicit approval: the job has run green for 7 consecutive days,
Sentry shows its check-ins, and one restore drill (below) ended in
`FINGERPRINT MATCH`.

## Restore (runbook)

Never restore over the running production database. Restore into a new,
empty database, check it, and only then decide on a cut-over.

1. Railway → Create → Database → PostgreSQL, region europe-west4, name
   `pg-restore`.
2. New service from this repo (root `ops/db-backup`), **no cron**, custom
   start command `restore.sh`. Set its region to europe-west4 before the
   first deploy (a new service defaults to a US region). Variables:
   `TARGET_DATABASE_URL=${{pg-restore.DATABASE_URL}}`, the `S3_*` variables
   as on `db-backup` (the read-only set, if one was created), optional
   `BACKUP_KEY` (default: newest daily), and `AGE_IDENTITY` (the private
   key, as a sealed variable).
3. Deploy once. The log ends with `Restored <key>. FINGERPRINT MATCH.
   Fingerprint:` and one `table|rows|md5` line per table. Any difference
   between the restored data and the fingerprint stored with the backup ends
   the run with an error instead.
4. **Delete `AGE_IDENTITY`** and the restore service.
5. Check: the newest `_prisma_migrations` entry matches production. The
   fingerprint match in step 3 already proves the restored data is exactly
   what the job dumped; comparing with live production
   (`fingerprint.sql`, read-only via
   `PGOPTIONS=-cdefault_transaction_read_only=on`) matches only if nothing was
   written since.
6. Cut-over (disaster only): point the API's `DATABASE_URL` at `pg-restore`,
   redeploy, verify `/api/health`. Writes made after the backup are lost; say
   so to the editors.

Drill: repeat steps 1–4 monthly and record the result; delete `pg-restore`
afterwards. Nothing alerts on a skipped drill: put it in the calendar. The
daily in-container restore check is what proves each dump between drills.

**Drill without a new database.** To prove a backup restores without
creating `pg-restore`, give the temporary service this start command instead,
which restores into a scratch cluster inside its own container and exits:

```sh
sh -c 'set -e; d=$(mktemp -d); initdb --pgdata=$d/pg --username=postgres --auth=trust --encoding=UTF8 --locale=C.UTF-8 >/dev/null; mkdir $d/sock; pg_ctl --pgdata=$d/pg --options="-c listen_addresses= -c unix_socket_directories=$d/sock -c fsync=off" --wait start >/dev/null; TARGET_DATABASE_URL="postgresql://postgres@/postgres?host=$d/sock" /usr/local/bin/restore.sh'
```

Then delete `AGE_IDENTITY` and the service, as in step 4.
