#!/bin/bash
# Gives the four video services the storage keys (from r2.env, the one place to change them). Recreate the containers after.
. "$(dirname "$0")/common.sh"
for s in youtube-footage-service youtube-video-service youtube-reel-service youtube-podcast-service; do
  f=/var/www/youtubeai/$s/.env.prod; umask 077
  grep -v -E '^(R2_|# storage)' "$f" > "$f.new"; { echo "# storage (from /opt/r2-storage/r2.env)"; grep -E '^R2_(ENDPOINT|ACCESS_KEY_ID|SECRET_ACCESS_KEY|BUCKET_MEDIA)=' "$ROOT/r2.env"; } >> "$f.new"
  mv "$f.new" "$f"; say "$s: $(grep -c '^R2_' "$f") storage settings"
done
