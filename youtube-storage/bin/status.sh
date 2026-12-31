#!/bin/bash
# One look: is everything running, what do we hold, how much space is left.
. "$(dirname "$0")/common.sh"
echo "--- last results"; cat "$ROOT"/status/*.json
echo "--- database backups"; rc lsl "$BACKUPS/mongodb" | awk '{printf "%s  %d MB\n", $4, $1/1000000}' | sort
echo "--- storage ($R2_BUCKET_MEDIA)"
rc lsjson -R --files-only --no-mimetype --no-modtime "$MEDIA" | python3 -I -c '
import json,sys,collections,time
n=collections.Counter(); b=collections.Counter()
for x in json.load(sys.stdin): k=x["Path"].split("/")[0]; n[k]+=1; b[k]+=x["Size"]
for k in sorted(b,key=b.get,reverse=True): print(f"{k:12} {n[k]:6} files {b[k]/1e9:7.1f} GB")
t=sum(b.values())/1e9; print("%-12s %6d files %7.1f GB  (plan 200, limit 300)  about $%.2f a month" % ("total",sum(n.values()),t,max(0,t-10)*(0.015 if time.strftime("%F")<"2027-03-15" else 0.0185)))'
echo "--- server"; df -h / | tail -1
