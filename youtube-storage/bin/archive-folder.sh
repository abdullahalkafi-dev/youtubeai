#!/bin/bash
# Move a finished folder off the server into one file in R2: archive/<date>_<name>.tar.zst
#   archive-folder.sh /opt/footage-lab/runs footage-lab-results
# The stored file is read back completely and compared before the folder is removed. Paths inside are full paths, so
# bringing it back is:  rc cat r2:video-storage/archive/<file> | tar --zstd -xf - -C /
. "$(dirname "$0")/common.sh"
DIR=$(realpath "$1"); NAME=$2; KEY="$MEDIA/archive/$(date -u +%F)_$NAME.tar.zst"
case "$DIR" in /opt/footage-lab/?*|/opt/video-service/runs/?*|/opt/video-service/work/?*) ;; *) echo "not allowed: $DIR"; exit 1;; esac
[ -d "$DIR" ] || { echo "no folder $DIR"; exit 1; }
[ -z "$(rc lsf "$KEY" 2>/dev/null)" ] || { echo "already there: $KEY"; exit 1; }
N=$(find "$DIR" -type f | wc -l); SUM="$ROOT/tmp/$NAME.sha"
say "packing $DIR ($N files, $(du -sm "$DIR" | cut -f1) MB)"
nice -n 19 tar -C / --zstd -cf - "${DIR#/}" | tee >(sha256sum > "$SUM") | rc rcat "$KEY"
sleep 1; WANT=$(cut -d' ' -f1 "$SUM")
GOT=$(rc cat "$KEY" | tee >(tar --zstd -tf - | grep -vc '/$' > "$SUM.n") | sha256sum | cut -d' ' -f1); sleep 1
FILES=$(cat "$SUM.n"); rm -f "$SUM" "$SUM.n"
[ "$WANT" = "$GOT" ] && [ "$FILES" -ge "$N" ] || { say "NOT the same ($FILES of $N files), the folder stays"; exit 1; }
rm -rf -- "$DIR"; say "moved to ${KEY#r2:}: $FILES files checked"
