# Auto Video service

A script in the client's format -> a finished faceless video: plan the visuals, make the voice, find footage (through
the footage service), clean every clip, edit, render, check. Plan, decisions and session records are in the private
docs folder `docs/auto-video/` (start with its README).

## Status
P0 (Dec 14 2026): steps `script` (parser), `plan` (Sol), `voice` (Piper stand-in) built and tested. Footage, clean,
edit, review, render, qa, deliver come in P1/P2. No HTTP API and no website page yet: nothing is visible to the client.

## Layout
| Path | What |
|---|---|
| `src/run.mjs` | Command line runner for one job (resumable) |
| `src/job.mjs` | Job folder, steps, status, report |
| `src/lib.mjs` | Config, shell, ledger with a hard cost cap, Sol JSON calls |
| `src/steps/script.mjs` | Parser for every script format in the library (teleprompter, plain, packages, bullet sheets) |
| `src/steps/plan.mjs` | Sol plans visuals per voice unit and the footage searches; code checks and repairs the answer |
| `src/steps/voice.mjs` | Voice per unit (provider interface) and the voice timeline |
| `voice/piper_batch.py` | Free stand-in voice (testing only) |
| `test/` | Unit tests (`npm test`, no paid calls) |

## Run
```
docker compose -f docker-compose.video.yml up -d --build
docker exec youtubeai-video-video-1 node src/run.mjs <jobId> --script-id <scripts._id> [--until plan]
docker exec youtubeai-video-video-1 sh -c 'node --test test/*.test.mjs'
```
Job files: `/opt/video-service/runs/<jobId>/` (request, script.txt, status, events.log, calls.jsonl, one JSON per step,
audio/, report). Every paid call is in `calls.jsonl` with its cost. `CAP_USD` (default 7) stops a job at the cap.

## Switches (env, `youtube-video-service/.env.prod` on the server only)
`OPENAI_API_KEY`, `VIDEO_MODEL` (gpt-6.1-sol), `MONGO_URI`, `CAP_USD`, `VOICE_PROVIDER` (piper now, elevenlabs later),
`FOOTAGE_URL`, `FOOTAGE_INTERNAL_KEY`.
