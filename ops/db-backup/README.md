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
  age --encrypt -r <public key>      the private key never reaches Railway
  PUT  bucket/postgres/daily/<stamp>.dump.age      (and monthly/ on day 1)
  HEAD the object: stored size == local size
  check-in ok | error                Sentry cron monitor alerts on error or a missed run
```

| Requirement | How |
| --- | --- |
| Daily, automated | Railway cron schedule `30 2 * * *`; the container runs once and exits |
| Private EU storage | Railway Bucket, region `ams` (EU West); buckets are private, public buckets are not supported |
| Independent of the volume | A logical dump in object storage; deleting or wiping the Postgres volume does not touch it |
| Encryption, restricted access | age public-key encryption before upload; the bucket also encrypts at rest. The private key is kept offline by the owner and is set on Railway only for the duration of a restore |
| Retention, cleanup | Bucket lifecycle rules: `postgres/daily/` deleted after 35 days, `postgres/monthly/` after 400 days |
| Failure detection | `BACKUP_CHECKIN_URL`: Sentry cron monitor (in_progress, ok, error); a missed or failed run alerts by email. The cron run's own exit status shows in Railway |
| Tested restore | `restore.sh` + `test-local.sh` below; restores only into an empty database |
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

Known limits: Railway bucket credentials are read-write (there is no
upload-only role) and buckets have no object lock or versioning, so whoever
holds the backup service's credentials could delete backups. The age
encryption keeps them unreadable, not undeletable. Railway's own volume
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

1. a backup below its table minimum exits non-zero, uploads nothing and checks in `error`;
2. a backup uploads one object and checks in `ok`;
3. the object is age ciphertext: no `PGDMP` header, no plaintext;
4. restoring it reproduces the source fingerprint exactly, table by table;
5. restoring over a non-empty database is refused;
6. the wrong private key cannot decrypt.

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
   cron schedule `30 2 * * *`, no public domain. Variables:
   `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `BACKUP_AGE_RECIPIENT`,
   `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`,
   `S3_SECRET_ACCESS_KEY` (read-write set), `BACKUP_CHECKIN_URL`.
5. **Volume backups (second layer):** Postgres → Backups → enable the daily
   schedule (Railway keeps daily backups 6 days). These die with the volume,
   so they are a quick-restore layer, not the backup.
6. **First run:** trigger the cron once; expect `BACKUP OK` in its log, one
   object under `postgres/daily/`, and an `ok` check-in in Sentry. Then do
   the restore drill below once.

Cost estimate: the database is 36 MB; a compressed dump is a few MB, so about
50 retained objects stay well under 1 GB: under $0.02 a month at $0.015 per
GB-month, plus about a minute of cron runtime a day. Both count against the
Hobby plan's included $5 usage.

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
3. Deploy once. The log ends with `Restored <key>. Fingerprint:` and one
   `table|rows|md5` line per table.
4. **Delete `AGE_IDENTITY`** and the restore service.
5. Check: the newest `_prisma_migrations` entry matches production; row counts
   are plausible for the backup's date. For an exact check, run
   `fingerprint.sql` read-only on both databases
   (`PGOPTIONS=-cdefault_transaction_read_only=on`); they match only if no
   writes happened since the backup.
6. Cut-over (disaster only): point the API's `DATABASE_URL` at `pg-restore`,
   redeploy, verify `/api/health`. Writes made after the backup are lost; say
   so to the editors.

Drill: repeat steps 1–4 monthly and record the result; delete `pg-restore`
afterwards.
