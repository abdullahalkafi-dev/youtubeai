# Auto Video service

A script in the client's format -> a finished faceless video in his own (cloned) voice, with real footage. Plans, decisions
and session records are in the private docs folder `docs/auto-video/` (start with its README).

## Steps (each saves `<step>.json`; a re-run skips finished steps)
| Step | File | What |
|---|---|---|
| script | `steps/script.mjs` | Parser for every script format in the library; bullet sheets are refused |
| plan | `steps/plan.mjs` | What to see per line, and at most 7 footage searches |
| footage | `steps/footage.mjs` | Runs the searches through the footage service; reuses earlier searches about the same people |
| look | `steps/look.mjs` | Splits clips at hard cuts and describes every shot; shared cache `/vs/work/looks.json` |
| choose | `steps/choose.mjs` | Clips that play with their own sound: whole sentences, lead-in line, second check, risky ones held back |
| voice | `steps/voice.mjs` | ElevenLabs per section with word times, checked by listening; then the timeline |
| place | `steps/place.mjs` | A picture for every 2.5-6 s of speech, each one checked against the words; tags, facts, big lines |
| edit | `steps/edit.mjs` | The edit list: pictures, sound, captions, cards. Pure code |
| render | `steps/render.mjs` | Frame-exact pieces, proof frames with repair, sound mix, final encode |
| qa | `steps/qa.mjs` | Measures and listens to the finished file |
| deliver | `steps/deliver.mjs` | `out/<title>.mp4`, `.srt`, `.txt` (chapters, sources). Never with the stand-in voice |

`library.mjs` keeps our own checked mood footage (`/vs/work/library`). `server.mjs` is the queue and the API of the page
`/auto-video` (one video at a time). `voice/make_bed.py` makes the music bed (`/vs/work/music/bed.mp3`), `voice/piper_batch.py`
is the free stand-in voice for tests.

## Run
```
docker compose -f docker-compose.video.yml up -d --build
docker exec -d youtubeai-video-video-1 node src/run.mjs <jobId> --script-id <scripts._id> [--until plan] [--redo place]
docker exec youtubeai-video-video-1 node src/library.mjs list
npm test                                  # no paid calls
```
Job files: `/opt/video-service/runs/<jobId>/`. `events.log` reads like a diary, `calls.jsonl` has every paid call with its cost,
`report.json` the warnings. `CAP_USD` (default 6, voice included) stops a job at the cap.

## Switches
Names in `.env.prod.example`; values only in `.env.prod` on the server. `VIDEO_ENABLED=false` stops the queue.
