#!/bin/bash
# Daily copy of the whole MongoDB server to R2. Keeps the last 3 days, one file a day.
#   file: r2:database-backups/mongodb/mongodb-2026-12-31_0815-UTC.archive.gz
# The oldest is removed only after the new one is uploaded and its size is checked, so a failed day never costs a good copy.
. "$(dirname "$0")/common.sh"
exec 9>"$ROOT/tmp/db-backup.lock"; flock -n 9 || { say "a backup is already running"; exit 0; }
KEEP=3; BOX=youtubeai-mongodb-1
NAME="mongodb-$(date -u +%F_%H%M)-UTC.archive.gz"; FILE="$ROOT/tmp/$NAME"
trap 'code=$?; rm -f "$FILE"; if [ $code -ne 0 ]; then say "FAILED (exit $code)"; status db-backup failed "exit $code, see log/db-backup.log"; fi' EXIT

say "dump $NAME"
umask 077
nice -n 19 docker exec "$BOX" mongodump --quiet --oplog --gzip --archive > "$FILE"
SIZE=$(stat -c %s "$FILE"); [ "$SIZE" -gt 1000000 ] || { say "dump is only $SIZE bytes"; exit 1; }
docker exec -i "$BOX" mongorestore --quiet --dryRun --gzip --archive < "$FILE"

rc copyto "$FILE" "$BACKUPS/mongodb/$NAME"
UP=$(rc size --json "$BACKUPS/mongodb/$NAME" | tr -dc '0-9,' | cut -d, -f2)
[ "$UP" = "$SIZE" ] || { say "size in R2 is $UP, expected $SIZE"; exit 1; }
say "uploaded and checked: $((SIZE / 1000000)) MB"

# one per day: the newest file of each of the last 3 days stays (a second run on the same day replaces that day's file)
rc lsf --files-only "$BACKUPS/mongodb/" | grep -E '^mongodb-[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{4}-UTC\.archive\.gz$' | sort -r | awk -v keep=$KEEP '{day = substr($0, 9, 10); if (!(day in seen) && days < keep) { seen[day] = 1; days++ } else print }' | while read -r old; do
  rc deletefile "$BACKUPS/mongodb/$old"; say "removed: $old"
done
status db-backup ok "$NAME, $((SIZE / 1000000)) MB"
say "done"
