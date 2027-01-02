#!/bin/bash
# Hourly. The server is the workstation, R2 is the storage room.
#   1. copies everything new to R2 (downloaded videos, our clip library, pictures, project data, sounds)
#   2. frees the server: a downloaded video that was not used for FRESH_HOURS leaves, only after its copy in R2 is verified
# Nothing is ever deleted from R2 here. A video that is needed again comes back from R2 (r2.mjs in the services), not YouTube.
. "$(dirname "$0")/common.sh"
exec 9>"$ROOT/tmp/media-sync.lock"; flock -n 9 || { say "a sync is already running"; exit 0; }
trap 'code=$?; [ $code -eq 0 ] || { say "FAILED (exit $code)"; status media-sync failed "exit $code, see log/media-sync.log"; }' EXIT
CACHE=/opt/footage-service/work/cache; VS=/opt/video-service
FRESH_HOURS=${FRESH_HOURS:-24}; LOW_GB=60 # room for one big video (docs/storage/README.md); the daily reel run is skipped under 20 GB free
UP=(--transfers 3 --checkers 8 --bwlimit 40M --stats 0 --log-level NOTICE)

# full videos: sources/youtube/v_<youtube id>/src.mp4 (head.mp4 = only the first part of a video over 2 hours,
# hd.mp4 = up to 1080p, stored by the reel service)
# the age is checked here with find: rclone's own --min-age asks R2 for the date of every stored file, one by one
LIST="$ROOT/tmp/sync-list.txt"
pick() { (cd "$CACHE" && find . -mindepth 2 -maxdepth 2 \( -path './v_*/src.mp4' -o -path './v_*/hd.mp4' -o -path './v_*/head.mp4' \) -mmin "+$1" | sed 's|^\./||') > "$LIST"; [ -s "$LIST" ]; }
if pick 15; then rc copy "$CACHE" "$MEDIA/sources/youtube" --files-from-raw "$LIST" --no-traverse --size-only "${UP[@]}"; fi
# our library (stays on the server too: small, and used for every video)
rc copy "$VS/work/clips" "$MEDIA/clips" --size-only --exclude "audit.json" --exclude "index.json" --exclude "*.tmp" "${UP[@]}"
rc copy "$VS/work/clips" "$MEDIA/clips" --include "/audit.json" --include "/index.json" --checksum "${UP[@]}"
rc copy "$VS/work/library" "$MEDIA/pictures" --exclude "*.tmp" --checksum "${UP[@]}"
# stretches taken from YouTube for names the library lacked: kept, so they can be cut again
[ -d "$VS/work/fetched" ] && rc copy "$VS/work/fetched" "$MEDIA/fetched" --size-only --exclude "*.tmp" --exclude "*.part" "${UP[@]}"
# the main footage library of the word-synced videos (docs/auto-video/14)
if [ -d "$VS/work/pack/main" ]; then
  rc copy "$VS/work/pack/main" "$MEDIA/pack/main" --size-only --exclude "*.json" --exclude "*.tmp" "${UP[@]}"
  rc copy "$VS/work/pack/main" "$MEDIA/pack/main" --include "/*.json" --checksum "${UP[@]}"
fi
for d in music sfx; do [ -d "$VS/work/$d" ] && rc copy "$VS/work/$d" "$MEDIA/sounds/$d" --size-only "${UP[@]}"; done
# project data: script, plan, voice, choices. Not the render pieces, they are made again from this
rc copy "$VS/runs" "$MEDIA/projects" --update --use-server-modtime --exclude "/*/render/**" --exclude "/*/frames/**" --exclude "/*/strips/**" --exclude "/*/match/**" --exclude "/*/speech/*.m4a" --exclude "*.tmp" "${UP[@]}"

free() { df --output=avail -BG / | tail -1 | tr -dc 0-9; }
BEFORE=$(free); [ "$BEFORE" -ge "$LOW_GB" ] || FRESH_HOURS=3
# move = compare size and checksum with the copy in R2, then remove the local one
if pick $((FRESH_HOURS * 60)); then rc move "$CACHE" "$MEDIA/sources/youtube" --files-from-raw "$LIST" --no-traverse --checksum "${UP[@]}"; fi
find "$CACHE" -mindepth 1 -maxdepth 1 -type d -name 'v_*' -empty -mmin +60 -delete

# the list of what we hold, readable by the services and by people
if docker exec youtubeai-video-video-1 test -f src/tools/catalog.mjs 2>/dev/null; then
  rc lsjson -R --files-only --no-mimetype --no-modtime "$MEDIA/sources/youtube" | docker exec -i youtubeai-video-video-1 node src/tools/catalog.mjs update > "$ROOT/tmp/catalog.json"
  [ -s "$ROOT/tmp/catalog.json" ] && rc copyto "$ROOT/tmp/catalog.json" "$MEDIA/catalog/sources.json" --checksum
fi
AFTER=$(free); [ "$AFTER" -ge 15 ] || status media-sync failed "only $AFTER GB free on the server"
[ "$AFTER" -lt 15 ] || status media-sync ok "free before $BEFORE GB, after $AFTER GB"
say "done, free $BEFORE -> $AFTER GB"
