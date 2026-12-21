# Daily logical backup of the production database, run as a Railway cron
# service in the same project and region as Postgres. The client tools match
# the server's major version (production runs PostgreSQL 18), because pg_dump
# refuses to dump a server newer than itself.
FROM postgres:18-alpine

# age encrypts the dump to a public key, so neither this service nor the bucket
# ever holds anything that can decrypt it. curl signs the S3 requests itself
# (--aws-sigv4), so no AWS CLI is needed.
RUN apk add --no-cache age curl

COPY backup.sh restore.sh s3.sh fingerprint.sql /usr/local/bin/
RUN chmod 0555 /usr/local/bin/backup.sh /usr/local/bin/restore.sh

# Never run as root; the job needs no privileges inside the container.
USER postgres
WORKDIR /tmp

# CMD, not ENTRYPOINT, so a service's start command (restore.sh) replaces it.
ENTRYPOINT []
CMD ["/usr/local/bin/backup.sh"]
