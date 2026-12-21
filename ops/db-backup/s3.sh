# Minimal S3 client on curl --aws-sigv4, sourced by backup.sh and restore.sh.
#
# Environment:
#   S3_ENDPOINT            e.g. https://t3.storageapi.dev (Railway Buckets)
#   S3_BUCKET              bucket name
#   S3_REGION              signing region; default "auto"
#   S3_URL_STYLE           "virtual" (default, what Railway Buckets use) or "path"
#   S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY
#
# The credentials reach curl through a config file on stdin (-K -), never on
# its command line, where any process could read them from the process list.

s3_require() {
  : "${S3_ENDPOINT:?S3_ENDPOINT is required}"
  : "${S3_BUCKET:?S3_BUCKET is required}"
  : "${S3_ACCESS_KEY_ID:?S3_ACCESS_KEY_ID is required}"
  : "${S3_SECRET_ACCESS_KEY:?S3_SECRET_ACCESS_KEY is required}"
  case "$S3_ACCESS_KEY_ID$S3_SECRET_ACCESS_KEY" in
    *[\"\\]*) echo "S3 credentials contain a quote or backslash; refusing" >&2; return 1 ;;
  esac
}

# s3_url <key> -> full object URL (or bucket URL when key is empty)
s3_url() {
  scheme="${S3_ENDPOINT%%://*}"
  host="${S3_ENDPOINT#*://}"
  host="${host%/}"
  if [ "${S3_URL_STYLE:-virtual}" = "path" ]; then
    printf '%s://%s/%s/%s' "$scheme" "$host" "$S3_BUCKET" "$1"
  else
    printf '%s://%s.%s/%s' "$scheme" "$S3_BUCKET" "$host" "$1"
  fi
}

# s3_curl <curl args...>: a signed request; fails on any HTTP error.
s3_curl() {
  printf 'user = "%s:%s"\n' "$S3_ACCESS_KEY_ID" "$S3_SECRET_ACCESS_KEY" |
    curl --silent --show-error --fail --max-time 600 --retry 3 --retry-all-errors \
      --aws-sigv4 "aws:amz:${S3_REGION:-auto}:s3" -K - "$@"
}

# s3_put <file> <key>
s3_put() { s3_curl --upload-file "$1" "$(s3_url "$2")" -o /dev/null; }

# s3_get <key> <file>
s3_get() { s3_curl "$(s3_url "$1")" -o "$2"; }

# The two readers below capture curl's output before parsing it, so a failed
# request fails the function instead of looking like an empty answer (POSIX sh
# has no pipefail).

# s3_size <key> -> Content-Length of the stored object
s3_size() {
  s3_headers="$(s3_curl --head "$(s3_url "$1")")" || return 1
  printf '%s\n' "$s3_headers" | tr -d '\r' |
    awk 'tolower($1) == "content-length:" { print $2 }'
}

# s3_list <prefix> -> object keys under prefix, one per line (first 1000;
# lifecycle rules keep each prefix far below that)
s3_list() {
  s3_body="$(s3_curl --get --data-urlencode "list-type=2" --data-urlencode "prefix=$1" "$(s3_url "")")" ||
    return 1
  printf '%s\n' "$s3_body" | tr '<' '\n' | sed -n 's/^Key>//p'
}
