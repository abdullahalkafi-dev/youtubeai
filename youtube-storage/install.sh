#!/bin/bash
# Run on the server from this folder: installs or updates the scripts and the schedule. The keys (r2.env) are not touched.
set -e; cd "$(dirname "$0")"; T=/opt/r2-storage; mkdir -p $T/{bin,log,status,tmp}; chmod 700 $T
install -m 755 bin/*.sh $T/bin/; install -m 644 cron/youtubeai-storage /etc/cron.d/youtubeai-storage; install -m 644 cron/logrotate /etc/logrotate.d/youtubeai-storage
[ -f $T/r2.env ] || echo "missing: $T/r2.env (keys)"; [ -x $T/bin/rclone ] || echo "missing: $T/bin/rclone"
echo "storage scripts installed"
