# Production database backups

A daily, encrypted, logical backup of the production PostgreSQL database
into a private Railway Bucket in the EU, independent of the database volume.

**Status: not provisioned.** The scripts are tested locally (below). Nothing
runs in production until the owner approves provisioning.

## Design

```
Railway cron service "db-backup" (europe-west4, same project, daily 02:30 UTC)
  pg_dump --format=custom            over the private network, never public
  pg_restore --list                  the dump must be readable and complete
  restore into a throwaway cluster   inside the container, one transaction, stop on error
  fingerprint.sql on the restored copy                row count + md5 per table
  age --encrypt -r <public key>      the private key never reaches Railway
  PUT  bucket/postgres/daily/<stamp>.fingerprint.age, then <stamp>.dump.age
       (also under monthly/ on the first successful run of each month)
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
| Retention, cleanup | Bucket lifecycle rules: `postgres/daily/` deleted after 35 days, `postgres/monthly/` after 400 days. A monthly copy is made by the first run of the month that succeeds, so a failed run on the 1st does not lose the month |
| Failure detection | `BACKUP_CHECKIN_URL` (required; `none` disables it on purpose): Sentry cron monitor (in_progress, ok, error); a missed or failed run alerts by email. The cron run's own exit status shows in Railway |
| Tested restore | Every run restores its own dump into a throwaway cluster before uploading it, so a dump that cannot be restored fails the run and alerts. `restore.sh` restores only into an empty database and compares the result with the fingerprint stored next to the dump (exact, not "plausible"). `test-local.sh` covers both |
| No laptop copies | Dump, upload and restore all run on Railway; the local test uses synthetic data only |

**Recovery objectives.** RPO: up to 24 hours (one dump a day; writes after
the last dump are lost). With Railway's daily volume backups enabled as well
(step 5), a volume-level restore loses at most a day too, but is faster. RTO:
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
  in `error` only after `pg_dump` exits, or shows in Sentry as a missed run. Railway's own volume
backups (below) are a second, separate copy; an off-Railway copy (Backblaze B2
or AWS S3 with Object Lock, same script) is the next step if that risk matters.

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
2. a backup restores its own dump, uploads dump + fingerprint, makes the month's copy and checks in `ok`; a second run adds a daily but no second monthly; a refused `ok` check-in fails the run; restoring a dump without a stored fingerprint is refused (unless `ALLOW_NO_FINGERPRINT=1`);
3. the object is age ciphertext: no `PGDMP` header, no plaintext;
4. restoring it confirms the stored fingerprint and reproduces the source fingerprint exactly, table by table;
5. restoring over a non-empty database is refused;
6. the wrong private key cannot decrypt (age's own error);
7. a restore whose data differs from the stored fingerprint fails.

The Docker network is `--internal`: no container in the test reaches the
internet.

Not covered locally: Railway's virtual-hosted bucket URLs (`S3_URL_STYLE`
default `virtual`; the test uses `path`), Railway's cron runner, and the Sentry
check-in endpoint. The first production run is the check for those (step 6
below).

## Provisioning (after approval)

1. **Key pair (owner, offline):** `age-keygen -o manifestacije-backup.key`
   (`brew install age`). Keep the file in a password manager. Only the
   `age1…` public key goes to Railway.
2. **Bucket:** Railway project → Create → Bucket, region **EU West (ams)**,
   name `db-backups`. Add lifecycle rules: prefix `postgres/daily/` 35 days,
   `postgres/monthly/` 400 days. Create the second, read-only credential set
   for restores and checks.
3. **Sentry cron monitor:** Crons → Add monitor `db-backup`, schedule
   `30 2 * * *` UTC, margin 60 min, max runtime 30 min, alert by e-mail.
   Copy its check-in URL without `?status=`.
4. **Service:** New service from this repo, root directory `ops/db-backup`,
   Dockerfile builder, region europe-west4, watch paths `ops/db-backup/**`,
   cron schedule `30 2 * * *`, no public domain. Variables (add them to
   DEPLOYMENT.md's Railway section when the service exists):
   `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `BACKUP_AGE_RECIPIENT`,
   `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`,
   `S3_SECRET_ACCESS_KEY` (read-write set), `BACKUP_CHECKIN_URL`.
   Old buckets may need `S3_URL_STYLE=path` (Railway's docs).
5. **Volume backups (second layer):** Postgres → Backups → enable the daily
   schedule (Railway keeps daily backups 6 days). These die with the volume,
   so they are a quick-restore layer, not the backup. Availability on Hobby:
   the volume already holds a manual backup (2026-12-12), so backups work on
   this workspace; check that the schedule option is offered before relying
   on it.
6. **First run:** trigger the cron once; expect `BACKUP OK` in its log, one
   object under `postgres/daily/`, and an `ok` check-in in Sentry. Then do
   the restore drill below once.

Cost estimate: the database is 36 MB; a compressed dump is a few MB, so about
50 retained dumps (plus their small fingerprints) stay well under 1 GB: under
$0.02 a month at $0.015 per GB-month, plus about a minute of cron runtime a
day. Both count against the Hobby plan's included $5 usage. Sentry: the
organisation has no cron monitor yet; Sentry's pricing lists one monitor as
included, but confirm on the organisation's subscription page before step 3
that adding it changes no bill. If it would, skip step 3, set
`BACKUP_CHECKIN_URL=none` and rely on Railway's failed-run status instead
(weaker: a run that never starts raises nothing).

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
   start command `restore.sh`. Variables: `TARGET_DATABASE_URL=${{pg-restore.DATABASE_URL}}`,
   the read-only `S3_*` credentials, optional `BACKUP_KEY` (default: newest
   daily), and `AGE_IDENTITY` (contents of the private key file, as a sealed
   variable).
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
