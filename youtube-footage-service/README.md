# Footage service

Finds, downloads, cuts and checks real footage for the client. He asks on the **Find Clips** page of the website
(`/clips`): he types or says what he needs, a job is queued here, and the clips show up under his ask a few minutes later
(he can leave the page). The chat can queue jobs too (the router marks a footage ask), but that is **off** for now
(`FOOTAGE_JOBS=off` in the backend) until the page is proven with his feedback.

The engine is the footage lab's v3 (`src/v3`, tested Dec 10-11, see `youtube-footage-lab-v2/docs/18-v3-live-test-dec11.md`).
`src/server.mjs` adds the queue, the client view, signed file links and cleanup.

## Ask types (decided by the engine from his words and the chat)

| type | what he gets | typical cost |
|---|---|---|
| words | clips of the people themselves saying it, grouped by the story's milestones | 60-80 credits, ~25 min |
| news | TV station reports, newest first, plus an honest line when no station covered the latest step | 25-35 credits, 3-8 min |
| broll | background shots of a person + one silent loop (about 3 min) | 20-25 credits, 10-15 min |
| visuals | background shots of a place or thing + one silent loop | 20-25 credits, 10-15 min |
| original | ranked links to the original upload of a pasted video | 4 credits, under 1 min |

Credits are TranscriptAPI credits (1 per search or transcript). Transcripts are kept forever in Mongo
`youtube_ai.footage_transcripts`, so each video's transcript is paid once. Searches are never reused (news changes hourly).
Model cost (GLM via OpenRouter) is about $0.002-0.05 per job.

## API (nginx: `/api/footage/` -> 127.0.0.1:5005)

- `POST /api/footage/internal/jobs` (header `x-footage-key`; backend only): `{ask, context, channelId, threadId}` -> `{jobId}`.
  The same ask in the same chat within 3 minutes returns the same job.
- `GET /api/footage/jobs?channelId=` (main app login; channel owner or admin): the Find Clips list, newest 100 asks
  (hidden ones left out; `id, ask, status, stepText, detail, type, shown, strong, createdAt, finishedAt`) + `enabled`.
- `POST /api/footage/jobs` `{channelId, ask, type?}` (same login; `type` = words|news|broll|visuals|original when he picked a button): a new ask from the Find Clips page (`source: clips-page`).
  The same ask on the same channel within 3 minutes returns the same job. 503 when `FOOTAGE_ENABLED=false`.
  No daily cap, on purpose (he sometimes needs several asks in a row).
- `GET /api/footage/jobs/:id` (main app login; channel owner or admin): `working` (+ step text and `detail`), `done` (clips) or `empty`, plus his `marks`.
- `DELETE /api/footage/jobs/:id`: takes the ask off his list (`hidden: true`; the data stays).
- `POST /api/footage/jobs/:id/marks` `{clipId, pick?, vote?: 'up'|'down'|null, reason?}`: star / thumbs. Stored in `footage_marks`
  (`userId, jobId, clipId, pick, vote, reason, type`): **this is the feedback to read when tuning the finder.**
- `GET /api/footage/picks?channelId=`: his starred clips across asks.
- `POST /api/footage/zip` `{items:[{jobId, clipId}]}` (up to 40, same login): one store-only zip streamed with a `sources.txt`
  (title, channel and YouTube link of each clip).
- `GET /api/footage/files/:id/<clips/x.mp4|clips/x_f1.jpg|loop/loop.mp4>?k=...[&dl=1]`: files, signed per job (video tags
  cannot send a login). Range requests work.
- `POST /api/footage/jobs/:id/more`: **Find more**. The same ask again; the engine skips the videos the first run used (`exclude.json` in
  the new job folder, chained across several "more" runs) and reads lists 1.6x wider. A new job with `moreOf` set.
- People page (Dec 12): `GET|POST /api/footage/people` (`?channelId=` / `{channelId,name}`), `DELETE /people/:id`,
  `POST /people/:id/ask {tab}` (tab = news | talking | background | court; each is a ready-made ask with the right type, see `TABS`
  in `server.mjs`), `POST /people/:id/photos {image: dataURL}` (the photo goes through `face.py ref` into `/lab/work/refs.json`;
  `cut.mjs refKeys` also reads that file, so the face check confirms shots of the person). Up to 8 photos; removing the person
  removes the photo faces again (`face.py unref`). Collection `footage_people`; their asks are jobs with `personId` + `tab`.
- `GET /api/footage/health`

## Where things are

- Queue and results: Mongo `youtube_ai.footage_jobs` (`status` queued/running/done/stopped/failed, `result`, `cost`,
  `error` and `stopped` for the developer only).
- Job folders: `/opt/footage-service/runs/v3/jobs/<id>/` (`events.log`, `run.out`, `calls.jsonl` = every paid call,
  step JSONs, `clips/`, `loop/`).
- Downloaded videos: `/opt/footage-service/work/cache/v_<id>/` (deleted after 3 days). Face reference photos:
  `/opt/footage-service/fixtures/refs/<person>/` + `work/refs.json`. The service's own cookies: `work/cookies.txt`
  (optional; never the reel service's).
- Secrets: `youtube-footage-service/.env.prod` on the server (not in git; master copy `/opt/footage-service/env.prod`):
  `TRANSCRIPT_API_KEY`, `OPENROUTER_API_KEY`, `JWT_SECRET` (same as the main app), `FOOTAGE_INTERNAL_KEY` (same value in
  the backend's `.env.prod`).

## Quality rules (Dec 12, doc 20)

- Person footage (`broll`): a **Best match** needs identity proof: a face match, or a name on screen / in the words.
  A clip that only matches the video's title is a "check this one" tagged "Matches the title only".
- Clips of one video are judged alike (`harmonize` in `judge.mjs`).
- Violence / abuse is tagged `sensitive` (judge tag or a violent title, `sensitive.mjs`) and kept out of the loop.
  "Safe footage only" rejects clips only when his own words ask for it.
- The page note says what is missing (loop shorter than asked, things no clip shows, how many clips go by the title only).
- Tests: `npm test` (run in the container: `cd /lab && node --test "test/*.test.mjs"`).

## Free search (Dec 12)

Searches (about 85% of the TranscriptAPI credits) now run with yt-dlp (`webSearch`, `webResolveChannel`, `webChannelSearch` in
`src/v3/lib.mjs`): 1-2 s each, 0 credits. YouTube gives no upload date in a search, so a "this week / this month" filter stands in for
it while ranking, and exact dates are looked up (3 s each, free) only for the videos on the reading list. A failed search falls back to
TranscriptAPI for that one search; 4 failures in a row switch the job to TranscriptAPI. `SEARCH_PROVIDER=tapi` turns it all off.
Transcripts are still TranscriptAPI (stored forever in Mongo).
Scan (person / place footage): sheets are read 4 at a time; a video longer than 15 min is sampled in three 5-minute windows;
a video over 2 hours downloads only its first 15 minutes (`head.mp4`; a download section from the middle of a stream stalls).

## Switches

- `FOOTAGE_ENABLED=false` (service): no new jobs; the page says finding clips is paused, the chat replies as before.
- `FOOTAGE_JOBS` (backend, default `off`): `on` lets the chat queue jobs for footage asks (clips card under the reply).
- `FOOTAGE_CONCURRENCY` (2; more asks wait in the queue), `FOOTAGE_KEEP_DAYS` (30: clip files, the links stay),
  `FOOTAGE_SOURCE_DAYS` (3: downloaded videos), `FOOTAGE_STALE_HOURS` (6), per-job caps `CAP_CREDITS` (160),
  `CAP_USD` (0.4), `CAP_MINUTES` (90), `CAP_DOWNLOADS` (40), `SCAN_MAX` (16 videos), `CUT_MAX` (32 shots), `SEARCH_PROVIDER` (yt | tapi).

## Operate

```
docker compose -f docker-compose.footage.yml up -d --build          # deploy / update (separate from deploy.sh)
docker compose -f docker-compose.footage.yml logs -f --tail=200 footage
docker exec youtubeai-mongodb-1 mongosh youtube_ai --quiet --eval 'db.footage_jobs.find({},{ask:0,context:0,result:0}).sort({createdAt:-1}).limit(10)'
```

A restart resumes interrupted jobs from their last finished step. A job that exits with an error is tried once more.
Out of TranscriptAPI credits shows as `stopped` with `credits_out` in the job document; the client only sees
"No usable clips were found for this one."
