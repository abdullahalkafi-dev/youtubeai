# Shared by every storage script. Reads the keys from r2.env and gives rclone one remote called "r2:".
set -euo pipefail
ROOT=/opt/r2-storage
set -a; . "$ROOT/r2.env"; set +a
export RCLONE_CONFIG_R2_TYPE=s3 RCLONE_CONFIG_R2_PROVIDER=Cloudflare RCLONE_CONFIG_R2_REGION=auto RCLONE_CONFIG_R2_ACL=private
export RCLONE_CONFIG_R2_ENDPOINT="$R2_ENDPOINT" RCLONE_CONFIG_R2_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY"
export RCLONE_CONFIG=/dev/null
MEDIA="r2:$R2_BUCKET_MEDIA"; BACKUPS="r2:$R2_BUCKET_BACKUPS"
rc() { nice -n 19 ionice -c3 "$ROOT/bin/rclone" --s3-no-check-bucket --s3-chunk-size 32M --retries 5 --low-level-retries 10 "$@"; }
say() { echo "$(date -u +%FT%TZ) $*"; }
# status <name> <ok|failed> <text>: the last result of a job, one small file each (status/<name>.json)
status() { printf '{"job":"%s","result":"%s","at":"%s","text":"%s"}\n' "$1" "$2" "$(date -u +%FT%TZ)" "${3//\"/}" > "$ROOT/status/$1.json"; [ "$2" = ok ] || alert "$1 failed: $3"; }
# alert <text>: a push message to the developer when ALERT_WEBHOOK_URL is set in r2.env (never to the client)
alert() { [ -n "${ALERT_WEBHOOK_URL:-}" ] || return 0; case "$ALERT_WEBHOOK_URL" in *ntfy*) curl -fsS -m 20 -H "Title: Storage alert" -d "$1" "$ALERT_WEBHOOK_URL" >/dev/null || true;; *) curl -fsS -m 20 -H 'Content-Type: application/json' -d "{\"text\":\"${1//\"/}\",\"content\":\"${1//\"/}\"}" "$ALERT_WEBHOOK_URL" >/dev/null || true;; esac; }
