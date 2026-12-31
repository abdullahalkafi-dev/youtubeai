# Storage scripts

Daily MongoDB backup and hourly video sync to Cloudflare R2. Runs on the server from `/opt/r2-storage` by cron.

- `bin/db-backup.sh` dump, upload, check, keep the last 3 days
- `bin/db-restore-test.sh` restore the newest backup into a throwaway database and compare the counts
- `bin/media-sync.sh` copy new files to R2, free videos nobody used for a day (after a checksum check)
- `bin/status.sh` everything at a glance
- `bin/env-to-services.sh` hand the storage keys to the two video services
- `install.sh` install or update on the server

## One video, every service

Order when a service needs a full video: **this server, then R2, then YouTube.** Name: `sources/youtube/v_<YouTube id>/`

| File | Quality | Stored by | Used by |
|---|---|---|---|
| `src.mp4` | up to 720p | Find Clips (hourly sync) | Find Clips, Auto Video, podcast (sound) |
| `hd.mp4` | up to 1080p | reel service (hourly clean-up) | reels, and the others when there is no `src.mp4` |
| `head.mp4` | first part of a video over 2 hours | Find Clips | Find Clips |

Reels never take the 720p file, so they do not lose quality.

Keys are read from `/opt/r2-storage/r2.env` and are never in this folder.
