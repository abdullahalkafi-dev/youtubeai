#!/bin/bash
# Proves the newest backup works: downloads it, restores it into a throwaway database and compares it with the live one.
# Never touches the live database (it is only counted).
. "$(dirname "$0")/common.sh"
T=r2-restore-test; F="$ROOT/tmp/restore-test.archive.gz"
trap 'docker rm -fv $T >/dev/null 2>&1; rm -f "$F"' EXIT
NEW=$(rc lsf --files-only "$BACKUPS/mongodb/" | grep '^mongodb-2' | sort | tail -1); say "testing $NEW"
rc copyto "$BACKUPS/mongodb/$NEW" "$F"
docker run -d --name $T --network none --memory 1500m --cpus 2 mongo:7 --wiredTigerCacheSizeGB 0.5 >/dev/null
for _ in $(seq 40); do docker exec $T mongosh --quiet --eval 'db.runCommand({ping:1}).ok' >/dev/null 2>&1 && break; sleep 1; done
docker exec -i $T mongorestore --quiet --gzip --archive --oplogReplay < "$F"
COUNT='const o={};db.getSiblingDB("youtube_ai").getCollectionInfos({type:"collection"}).forEach(c=>{o[c.name]=db.getSiblingDB("youtube_ai")[c.name].countDocuments()});print(JSON.stringify(o))'
A=$(docker exec youtubeai-mongodb-1 mongosh --quiet --eval "$COUNT"); B=$(docker exec $T mongosh --quiet --eval "$COUNT")
python3 -I - "$A" "$B" <<'PY'
import json,sys
a,b=map(json.loads,sys.argv[1:3]); miss=[k for k in a if k not in b]
diff={k:(a[k],b[k]) for k in a if k in b and a[k]!=b[k]}
print(f"live: {len(a)} collections, {sum(a.values())} records | restored: {len(b)} collections, {sum(b.values())} records")
print("missing collections:",miss or "none"); print("different counts (live, restored):",diff or "none")
sys.exit(1 if miss else 0)
PY
say "restore test passed"
