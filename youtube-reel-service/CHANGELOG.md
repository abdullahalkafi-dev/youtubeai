# Reel service: change log and audit trail

Newest first. Each entry says what changed, why (with the number that showed it), where in the code, how to check it on the
server, and how to undo it. Times are New York unless noted. Server: `ssh root@2.24.105.72`, repo `/var/www/youtubeai`, reel stack
`docker compose -f docker-compose.reels.yml up -d --build` (project `youtubeai-reels`).

---

## 2027-01-01: story score (live)

- **Posts per video:** his own true stories from a video under 15 days old may give 5 posts in 14 days instead of 2-4 (`sourcePostCap`). On 86 own-story reels, later ones from the same video did as well as the first; only talk got worse. The first run had held back its strongest reel (story 71) because of the old limit.
- **Undo:** `REEL_STORY_MODE=false` in `youtube-reel-service/.env.prod`, then recreate the reel stack. Everything ranks and gates as before.
- **Check:** worker log lines `Story score: ...` (daily refit) and `Story facts: ...` (labelling); `reel_settings` keys `story-model:<channel>` and `story-health:<channel>`. Judge after 14 days (Jan 15): share of reels that are his own stories 70%+, Instagram skip under 32%, Facebook 10 s hold over 65%, hits 20%+ (December: 35%, 60%, 12%).
- **Also:** a day whose run was skipped or failed (full disk, error) now still posts, from the stock of finished reels, after the 7 AM lock (`auto-publish.service.ts` stockOnly; a run the client paused stays silent). A reel up to 2 s under the minimum length is accepted (`assembly.ts`).

- **Why:** none of the scores the system gave had any relation to views (209 posted reels, rank match, 1 = perfect): critic overall -0.08, hook -0.06, retention -0.09, miner standalone 0.01, intensity 0.05. They still decided a lot: in December the critic threw away 141 of 218 ideas, mostly for a low "hook", many of them true prison stories.
- **What:** a model no longer gives an opinion, it records FACTS (did it happen to him, is there a place, is it advice, ...: `prompts/facts.prompt.ts`), and the points for those facts are learned from real views on YouTube, Facebook and Instagram (`publishing/story-score.ts`). Fitted on older reels it ranked newer, unseen reels at +0.23 (60/40 split) to +0.30 (Oct-Nov, tested on December; about 1 in 100 by chance).
- **Where it is used:** (1) which moments count as strong, so which video is picked (`lanes.service.ts` countStories); (2) which moments the director sees first (`composer.service.ts`); (3) the gate: the host's own story only has to be clear, whole and safe (`passesStoryGate`), everything else keeps the old bar; (4) the posting order (`auto-plan.ts` appeal) and the one-a-day limit for talk; (5) the extra Facebook and Instagram reel.
- **Learning and self-check:** points are refit once a day; a fit that does not rank unseen reels (MIN_RHO 0.1) is refused. `reel_settings story-health:<channel>` keeps the match of the story score and of the critic score; the developer report warns when the story score stops matching views.
- **New numbers kept per post:** Instagram `skipPct` (left in 3 s), Facebook `hold10Pct` (still there at 10 s), `follows`, `shares`.
- **Fixed:** a working YouTube login kept its old error for weeks (`lastError: undefined` is dropped by the database; now null), which looked like a dead login. Source videos could leave the server while their copy was still uploading (19 did on Dec 31): the clean-up now evicts first and copies after, and the "disk first" rule starts at 2x the cap instead of 1.5x.

## 2026-12-31 New York: source videos come from our own storage before YouTube

- **Why:** every service downloaded its own videos and deleted them later, so an older video had to come from YouTube again (login, blocks, daily cap). The server disk kept filling up.
- **What:** one shared storage (Cloudflare R2, `youtube-storage/README.md`). Order for a source video: this server, then the storage, then YouTube. Coming from storage needs no YouTube login and does not count for the daily download cap.
- **Leaving the server:** hourly clean-up copies new source videos to storage (`sources/youtube/v_<id>/hd.mp4`, up to 1080p, size checked, `reel_sources.archivedAt`). Over `REEL_SOURCE_CACHE_GB` the longest unused videos leave, but only when their copy is stored. The 5 most recently used always stay, and so does a video a waiting reel needs. If storage is down and the cache is 50% over the cap, videos leave anyway.
- **Server setting:** `REEL_SOURCE_CACHE_GB` 40 -> 20, `R2_*` added to .env.prod.
- **Code:** `storage/archive.service.ts`, `pipeline/source-cache.ts` (the rule, tested), `downloader.service.ts` `fromStorage`, `maintenance.service.ts` `archiveNew`.
- **Check:** worker log "taken from our storage in Ns", "Stored a copy of"; `/opt/r2-storage/bin/status.sh`.
- **Undo:** empty the `R2_*` lines in .env.prod and recreate reel-worker and reel-api: it works as before.

## 2026-12-19 11:30 New York: at most 1 commentary reel a day; `links:check` tool

- **Why:** views audit (VIEWS-AUDIT.md): commentary reels (outside explainer, legal talk, a named person discussed from outside) got a median 0.74x of normal views; first-person stories 1.36x.
- **What:** the daily plan keeps at most `REEL_COMMENTARY_PER_DAY` (default 1) commentary reels. If a slot would stay empty, the limit is lifted so nothing is lost. A reel counts as commentary when the opener is not first-person AND (legal topic, or a named person, or an explainer word in the title) - see `isCommentary` in appeal-model.ts. Ranking itself is unchanged (it was already story-first since Nov 13).
- **New read-only CLI:** `reel-cli links:check <channelId> [n]` - shows if the last n Facebook posts have the YouTube link comment and which links the Instagram bio has. Prints no tokens.
- **Check:** `ops:report 7`, look at the planned reels per day; about 1 in 5 reels is commentary, so most days nothing changes.
- **Undo:** set `REEL_COMMENTARY_PER_DAY=99` in .env.prod and recreate reel-worker.

## 2026-12-19 11:03 New York: no more classic look; reels with a non-studio shot use the new "wide" layout (commits 51cada7, ef0a79d, 0a9ad29, 3c87108, 1a41628)

**Why:** the views audit of Dec 19 (`VIEWS-AUDIT.md`) showed classic-look reels do worse (YouTube median 3-day views 1,379 vs 1,841 full-screen). Before this, ONE short non-studio shot (host alone, a full-screen clip, a card) made the whole reel fall back to classic: 17 of the 18 fallbacks since Nov 7 had that one reason ("not the two-person studio set-up"), 6 of the last 8 reels (Dec 12-19) were classic. The owner decided (views are their responsibility, no client approval needed): only two looks, studio full-screen, or the new layout.

**The rule (one look per reel, no mixing, owner's choice after seeing samples):**
| reel | look |
|---|---|
| every shot is the studio set-up (host one side, picture the other) | standard full-screen, unchanged |
| any shot is not the studio set-up | the WHOLE reel in the **wide layout**, studio shots included |
| a render error (last resort) | classic, as before; reported in the ops report |

**Wide layout** (`pipeline/fullscreen.ts` `wideFrame` / `wideSegmentChain`): same headline, gold lines, captions and bottom text; the middle is the source frame with the channel header and phone ticker cropped away (band 0.10-0.82 of the height), cropped to about 1080 x 830 around the main subject (horizontal centre found by one cached vision call per shot, `reel_layouts.subjects`; plain centre crop when unsure), top at y=400, over a blurred copy. Captions at y=1330 (studio reels stay at 1250). Reel keeps `look: 'fullscreen'` (so Facebook/Instagram accept it) and gets `lookNote` starting `wide layout:` plus `layoutShots[].kind = 'wide'`.
Tried and undone the same day: moving the "FULL STORY / BOOK A CALL" strip up to y=1480 (out of the phone's thumb zone). It covered the host's mouth in studio shots and it is one global caption line, so it stays at 1818-1902. An earlier version mixed studio and wide shots in one reel; the owner found it worse.

**Server changes (.env.prod, copy `.env.prod.bak-20261219`):** `REEL_WIDE_FALLBACK=true` (config default false), `SOCIAL_CLASSIC_SINCE=` (empty: a classic reel never goes to Facebook/Instagram again; this replaces the Dec 17 01:45 choice). The 5 To-do reels still in the classic look were re-made with `look:refresh --apply`; 7 To-do reels already full-screen were left alone. Posted reels are untouched.
**New CLI:** `reel-cli look:reel <reelId> <outDir>` re-makes ONE reel in the new rules into a folder and posts nothing (used for the samples). `look:test` also uses the wide layout.

**Check:** `reels` with `lookNote` matching `^wide layout` and `look: 'fullscreen'`; any `look: 'classic'` reel made after this time is a render error (`ops:report` shows "fell back to the classic look"). Cost: at most one extra cheap vision call per wide shot (first time a source moment is used).
**Undo:** remove `REEL_WIDE_FALLBACK=true` (back to classic fallback) and optionally restore `SOCIAL_CLASSIC_SINCE=2026-12-17T00:00:00-05:00`, then `docker compose -f docker-compose.reels.yml up -d reel-api reel-worker`.
**Recheck about Jan 2 (two weeks):** median 24 h and 3-day views of wide reels vs studio reels (`lookNote` prefix), per platform, against the Dec 19 baseline in `VIEWS-AUDIT.md` (YouTube 24 h median about 1,200-1,450); the share of reels that come out wide; any classic reels.

---

## 2026-12-17 01:50 New York: Instagram posts new reels only, like Facebook

**Why:** owner's choice: reels are made every day, so Instagram does not need the older ones.
**What:** server `.env.prod` `INSTAGRAM_NEW_PER_DAY=4`, `INSTAGRAM_BACKLOG_PER_DAY=0` (was 3 and 2); `backlogPool` of both lanes returns nothing when the backlog is 0, so the extra slot cannot fall back to old reels and the app shows none waiting. This replaces the 18:00 / 19:30 Instagram times of the entry below: those were backlog slots and no longer run. Instagram now posts with each YouTube reel (07:00, 11:00, 21:00) plus one extra at 16:30. A reel Instagram still refuses after every retry is not tried again later.
**Undo:** `INSTAGRAM_BACKLOG_PER_DAY=2`, remove `INSTAGRAM_NEW_PER_DAY`, restart the reel stack.

---

## 2026-12-17 01:45 New York: owner's choices on Facebook volume, old layout and posting times

**Why:** asked after the fix below; the owner answered. The client has made them responsible for views and they said to do what is best.

| choice | what was done | why |
|---|---|---|
| Send old-layout reels to Facebook and Instagram too | `SOCIAL_CLASSIC_SINCE` (default `2026-12-17T00:00:00-05:00`): classic reels **made from then on** are allowed; older classic ones still are not | about 1 in 3 reels since Dec 10 came out classic and reached YouTube only; "new only" keeps the old ones out |
| Facebook 3-4 a day, new reels only, no reposting the 11 older unposted reels | server `.env.prod`: `FACEBOOK_NEW_PER_DAY=4`, `FACEBOOK_BACKLOG_PER_DAY=0` (was 3 and 4); the extra slot no longer falls back to the backlog when the backlog is 0 | owner's choice |
| Move weak posting times | Facebook: a YouTube post from 19:00 on is copied to Facebook at 09:00 the next morning (`FACEBOOK_EVENING_HOLD_FROM_ET`, `FACEBOOK_EVENING_POST_AT_ET`). Instagram: `INSTAGRAM_BACKLOG_SLOTS_ET=18:00,19:30` (13:30 dropped) | median 3-day views by hour, Oct 20 - Dec 13. Facebook: 07h 6,243 (n 11), 11h 6,721 (6), 12h 6,074 (10), 15h 5,289 (8), 18h 2,400 (13), 21h 894 (5), 22h 319 (8). Instagram: 13h 1,215 (8), 16h 3,112 (9), 19h 2,633 (10). 18h is untried on Instagram |
| Phone alerts | not wanted; failures stay in the daily report only | owner's choice |

YouTube's times (07:00, 11:00, 21:00) are unchanged: no hour is clearly better there.
**Check:** `fb:preview`, `ig:preview`; `reel_posts` with `source: fb-mirror` made in the evening has `autoPlan.runAt` next day 09:00.
**Undo:** server `.env.prod` back to `FACEBOOK_BACKLOG_PER_DAY=4` (remove `FACEBOOK_NEW_PER_DAY`), `INSTAGRAM_BACKLOG_SLOTS_ET` removed; `FACEBOOK_EVENING_HOLD_FROM_ET=` (empty) and `SOCIAL_CLASSIC_SINCE=` (empty) switch the other two off. A copy of the file before the change is `.env.prod.bak-20261217`.
**Recheck around Dec 31:** Facebook views of the 09:00 posts, Instagram 18:00, and whether classic reels do worse than full-screen ones.

---

## 2026-12-17 01:35 New York: no reels for days; Instagram retry, stuck reels, 35-59 s (commit 23bce19)

**Report:** "no reels for 5 days" on the Facebook Page, Instagram failing, views to check. Read-only audit first, then these fixes.

**What was wrong (with the evidence):**
| problem | evidence |
|---|---|
| OpenAI account ran out of credits | 6 daily campaigns "No OpenAI credits available" on Dec 15 and 16; last quota error Dec 16 08:00 NY. Nobody was told: `ALERT_WEBHOOK_URL` is not set |
| Finished reels that could never post | the composer keeps daily reels from 60 (borderline tier 64), auto-publish needed 65: all 9 unposted reels scored exactly 64 |
| Whole runs resting | `REEL_FAIL_REST_DAYS=3` with few new videos: "Every moment ... they rest" on Dec 9, 13, 14, 15, 16 |
| Instagram rejections | `ProcessingFailedError: Request processing failed` (HTTP 400, "retriable": false), one try only. Reels over 60 s: 0 of 21 tries published; one 61 s reel was tried 12 times |
| Facebook empty | it mirrors new YouTube reels; its backlog (last 30 days) was used up and lane slots were "empty" every day since Dec 7 |
| Cookies | 31 days old |

**Instagram test (Dec 17, about 01:00-01:30, upload only, never published):** the same file is taken once and refused minutes later, so the rejection is
partly random: a published 39 s reel passed, then was refused; a 45 s cut passed while a 40 s file was refused. Re-encoding smaller did not help the
61 s reel. Every file of 50 s or more made in the test was refused, but with random refusals that is not proof of a hard limit; the 60 s line rests on the 0 of 21
history. **The 2026-11-26 note that extra upload headers caused "Request processing failed" was probably wrong** (same random error).

**Changed:**
- `publishing/instagram.publisher.ts`: a refused upload is retried in a **new** container, 3 per attempt (30 s, 90 s apart); then the publish service retries the post (up to 5 attempts). The error keeps Instagram's type; code `ig_upload_rejected` (it does not pause the lane).
- `publishing/instagram-lane.service.ts`: mirror, extra and backlog skip reels over `INSTAGRAM_API_MAX_SEC` (60, `pipeline/reel-length.ts`) and reels with 2 posts refused after all retries (old one-try failures do not count).
- `publishing/auto-plan.ts`: default `minScore` 65 -> 60, and the channel setting `autopublish:<channel>` set to 60 by hand (see below).
- `config/config.ts`: `REEL_FAIL_REST_DAYS` 3 -> 1 (window ends 4 h early so the next morning's run is free); `REEL_FINAL_MIN_SEC`/`MAX` 40/90 -> **35/59** (the director aims 40-45 s). Only campaigns created after the deploy get the new length.
- New YouTube cookies imported with `cookies:import` (tested against YouTube before saving).

**Why 35-59 s:** YouTube median 3-day views since Nov 17: under 35 s 2,058 (n 29), 35-44 s 2,860 (n 18), 45-69 s 1,796 (n 13), 70-99 s 984 (n 3), 100 s+ 1,890 (n 7). Facebook did well at any length; Instagram takes nothing over 60 s. Client: reels need not be long.

**Views at this date (median, 3 days):** Facebook 5,190 (week of Dec 7; 3,196 on Nov 23), Instagram 2,302 (3,086), YouTube 1,677 (best week 3,349, Nov 16). Personal prison stories with a concrete object or money lead; court and legal commentary trails.

**Check:** `ops:report 3` (reels made, no "rest" failures); `ig:preview <channel>`; `reel_posts` with `platform: instagram` and `errorCode: ig_upload_rejected`; new campaigns' `settings.finalMinSec/finalMaxSec` = 35/59.
**Undo:** `REEL_FAIL_REST_DAYS=3`, `REEL_FINAL_MIN_SEC=40`, `REEL_FINAL_MAX_SEC=90` in the reel `.env.prod` and restart; set the channel's `minScore` back to 65; `git revert 23bce19` for the Instagram part.
**Not changed (waiting for a decision):** posting times; the quality bar; old-layout reels still stay off Facebook/Instagram; no phone alerts; server disk (88% used, 25 GB free: the owner will handle it).

---

## 2026-12-09 Reels are 40-90 s, aiming for 45-60 s

**Why:** audit of YouTube Shorts views at 3 days (Nov 17-Dec 9): the 8 most-viewed reels ever were all 28-43 s (top 33k). Median by length: under 45 s ~2,600
(n 44), 45-70 s ~2,900 (n 4), 70-100 s ~1,000 (n 2), over 100 s ~1,900 (n 5). Daily median fell from ~2,600 to ~1,600 after the Dec 1 switch to 2-3 minutes.
Instagram refused every reel over ~60 s (12 of 12). Failed daily campaigns spent ~2.3M prompt tokens Dec 2-7, mostly long-format quality-bar misses.

**What:** `REEL_FINAL_MIN_SEC` 40, `REEL_FINAL_MAX_SEC` 90 (config defaults; the server `.env.prod` does not set them). `aimRange()` in
`pipeline/reel-length.ts` (40-90 -> 45-60) is told to the director (system + user message), critic and story miner as a soft target; only the range is
enforced. Only campaigns created after the deploy get the new length.

**Check:** `ops:report 3`; new campaigns' `settings.finalMinSec/finalMaxSec` = 40/90; reel `durationSec` mostly 45-60.
**Undo:** set `REEL_FINAL_MIN_SEC=60` and `REEL_FINAL_MAX_SEC=175` in the reel `.env.prod` and restart the stack.

---

## 2026-12-06 The story decides the length (60-175 s); failed footage rests 3 days; real rejection reasons

**Why (read-only audit of `reel_campaigns`, Nov 17 - Dec 6):** short era (Nov 17-30) 44 campaigns, 31 made reels (70%), 13 failed, 0.77M prompt tokens on failed ones (18% of spend); 2-3 minute era (Nov 30 - Dec 6) 27 campaigns, 11 made reels (41%), 16 failed, 2.39M tokens on failed ones (61% of spend, about 7x per day). Causes: (1) the 120 s floor made the director stitch passages (critic: "backward splice", "stalls", director: "totals only 131 s, cannot support 147-217 s"), 1.7 ideas per campaign against 2.5; three ideas were thrown out for being 1.5-3 s short; (2) the same footage came back every day (Yella Beezy Thanksgiving 4 days, Lil Durk bond 3, Sauce Walka 4 campaigns on the same 16 moments: about 1.4M of the 2.39M); (3) failure notes did not say why (the first critic note is sometimes praise). Also read: the critic's score does NOT predict views (score 65-74 averaged 4,473 YouTube views, 75+ averaged 3,013; n=81), so the quality bar itself is left as it is for now (see "Not changed").
**Changed:** (1) `REEL_FINAL_MIN_SEC` 120 -> 60 (max stays 175): the client said 80-90 s is fine when the story fits. `longDirector`/`buildDirectorUser`/`longCritic` say the story decides, never stitch or stretch, no "sweet spot" in the long format. Only campaigns created after the deploy get it. (2) `REEL_FAIL_REST_DAYS=3`: a DAILY campaign that ends with no reel stores `shownMomentIds`; `ComposerService.restedMoments` hides those moments from later daily campaigns for 3 days (manual campaigns never; 0 switches it off). Failures from before the deploy carry no list, so that footage is tried again under the new length rule. If every moment rests, the campaign fails at once with "no tokens spent". (3) the failure line and the critic-dropped reason now carry each idea's scores ("R1 overall 57, weakest hook 4: ..."). (4) frontend: a failed DAILY campaign is not listed in Reels Studio; a failed campaign the client started shows a grey "No reels made" (never red "Failed").
**Not changed (on purpose):** the quality bar (daily keep 60, every score 6+, safety 7+). Six ideas in six days scored 60-66 and failed only on one score of 5 (the long critic caps a "warm-up" opening at hook 5 while the bar needs 6): lowering it to 5 is the next step, to be decided after a week of the new length, watching views; borderline long reel d53c1 (overall 65, weakest 5) got 6.8K YouTube views, about twice the average. `momentsPerReelFor` (3) and mining version are unchanged.
**Check:** `docker exec youtubeai-reels-reel-worker-1 node dist/cli/reel-cli.js ops:report 3` (made/failed per lane, tokens on failed campaigns); campaign `stats.rounds`, `candidates[].durationSec` (finished lengths should now spread from about 60 s up); a campaign failing with "so they rest for now" means the rest worked. Success = at least 3 reels a day and tokens-on-failed well under 400K a day.
**Undo:** `REEL_FINAL_MIN_SEC=120` and/or `REEL_FAIL_REST_DAYS=0` in the reel `.env.prod`, restart the reel stack.

---

## 2026-12-01 Reels are 2 to 3 minutes (120-175 s), one file for every platform

**Client decision:** the 85 s reels were still too short for the stories. Facebook's Reels API accepted and published a real 163 s reel the same day (Meta reported 163.46 s, copyright check clean; https://www.facebook.com/reel/1028719552887116), so the ceiling is YouTube's own: a Short over 3:00 becomes a normal video. New reels finish at 120-175 s (the maximum stays 5 s under the smallest platform limit). Reels already made, rendered or scheduled keep their length (each campaign stores `settings.minSec/maxSec` footage seconds and `finalMinSec/finalMaxSec` finished seconds).
**One place:** `src/pipeline/reel-length.ts` now also holds the per-platform table `PLATFORM_LIMITS_SEC` (youtube 180, facebook 180, instagram 180; Facebook's documented 3-90 s is contradicted by the live test, 175 s itself untested), `LENGTH_SAFETY_SEC` (5), `contextSecFor`, `maxClipsFor` (8 clips over 120 s), `momentsPerReelFor` (3), `finishedRange`. `assertLengthConfig` refuses to start when `REEL_FINAL_MAX_SEC` is within 5 s of the smallest limit. Env: `REEL_FINAL_MIN_SEC` 120, `REEL_FINAL_MAX_SEC` 175, `REEL_LENGTH_MODE=short` still goes back to 30-60 s.
**Prompts follow the range:** `longDirector(min,max)`, `longCritic(min,max)`, `miningSystem({min,max})` are built from the campaign's range; `reel-length.spec.ts` fails if a length is typed into any prompt file. Mining version NOT bumped (stored moments stay usable).
**Pipeline:** director sees `0.4 x footage max` s of transcript each side of a story (87 s) and 24-36 stories a round (was 40-60); up to 8 clips; duplicate check reads 4,000 chars; NOMINAL_PAUSE_CUT 0.14 (storytelling stretches lose ~15% to pause cuts: four real plans of 146-162 s footage finished at 115-139 s); render concurrency 1 (a 170 s reel peaks near 4 GB of the worker's 6 GB; **the server `.env.prod` had `REEL_RENDER_CONCURRENCY=2` and must say 1**), worker `pids_limit` 512 -> 1024, pause cuts per reel 40 -> 60, Facebook link comment waits 5 min (was 2).
**Learning and ranking:** the Facebook/Instagram backlog ranks by YouTube "% watched" only for reels up to 90 s (it falls by itself with length, a long reel would always rank last); analytics length groups reach 180 s and every row has `avgWatchSec`; the weekly review gets seconds watched and is told not to compare % viewed across lengths; hot-video capacity counts 3 strong stories per long reel.
**Storage:** `REEL_VIDEO_KEEP_DAYS` (90): the video file of a posted reel older than that is deleted hourly (25 per pass, never while a post is queued/uploading); cover, captions, thumbnails and the record stay.
**Verified:** 613 tests; real director + critic on real footage (30 stories, 2 videos): 4 plans, 2 passed the length gate first time, cost $0.24; real renders of 163 s and 170 s (110 MB, audio/video 0.03 s apart). Not done: checking the studio layout BEFORE choosing a reel (one unreadable shot still turns a reel classic, and Facebook/Instagram skip classic reels).
**Undo:** `REEL_LENGTH_MODE=short` (or `REEL_FINAL_MIN_SEC=80 REEL_FINAL_MAX_SEC=88`) in the reel `.env.prod`, restart the reel stack. Nothing already made changes.
**Watch:** campaigns ending partial/failed with "finished reel would run only" (director cannot reach 120 s from that footage); `[RendererService] Reel would pass 175s`; worker memory (`docker stats`), `pids.events max`; views and average seconds watched of the 120-150 s and 150-180 s groups against the shorter ones.

---

## 2026-11-30 Reels are 80-88 seconds (one reel for every platform)

**Client decision:** the 30-45 s reels cut the stories short, so new reels are about 85 s, and ONE file goes to YouTube, Facebook and Instagram (Facebook's Reels API takes 3-90 s, so 90 is the ceiling; no per-platform versions). Reels already made, rendered or scheduled are not touched; each campaign stores its own length (`settings.minSec/maxSec` = footage seconds, `settings.finalMinSec/finalMaxSec` = finished seconds), and only campaigns created after the deploy get the new one.
**Where (one place):** `src/pipeline/reel-length.ts` (`campaignLength`, `expectedFinalSec`, `fitToCap`, `paceFromConfig`, `PLATFORM_REEL_MAX_SEC`). Environment: `REEL_LENGTH_MODE` (`long` default, `short` = the old 30-60 s), `REEL_FINAL_MIN_SEC` (80), `REEL_FINAL_MAX_SEC` (88; the service refuses to start at 90 or more). The four campaign creation sites (daily, lanes, API, CLI) and the Facebook/Instagram limits read it; `reel-length.spec.ts` fails if a typed-in length comes back.
**Three layers keep the file under the limit:** (1) planning: `assemble` builds the real pause-cut timeline of the picked clips and rejects a reel whose FINISHED length is outside 80-88 s (the director gets "cut about N s of footage" and revises); the estimate matched 60 real renders within about 1.5 s (mean +0.15 s) and assumes the ending sound at its 2.6 s maximum (real 1.4 s), so it errs long; (2) rendering: `fitToCap` speeds the reel up to 1.12x, then drops the ending sound, then refuses to render, if the real cuts would pass 88 s; (3) the existing preflight (Facebook/Instagram 90 s, YouTube 180 s).
**Also changed:** the director sees 40 s of transcript each side of a moment (was 4 lines) and has LONG_DIRECTOR / LONG_CRITIC addenda for the long format (complete story, no filler); the mining prompt asks for whole stories as one moment (MINING_VERSION NOT bumped, so the 2,317 stored moments stay usable); pause cuts per reel 30 -> 40 (sound and picture stay in step, tested); analytics length groups 60-75 s, 75-90 s, over 90 s; the "new campaign" form no longer asks for a length.
**Numbers behind it (read-only, Nov 30):** reels were 33 s median (29-42); mined moments median 49 s, 7% over 90 s; on 296 real 96 s stretches of 4 videos the finished length had a median of 83 s (p10 74.5, p90 89) and 55% passed the 80-88 gate first time (the rest go through the revision pass).
**Undo:** set `REEL_LENGTH_MODE=short` in the reel `.env.prod` and restart the reel stack (new campaigns go back to 30-60 s; nothing already made changes).
**Watch:** `[RendererService] Reel would pass 88s` (the guard acted), campaigns ending `partial`/`failed` with "finished reel would run" in their issues (the director cannot reach 80 s from that footage), render time (about 3x longer), views and watched % of the 75-90 s group in analytics against the 30-45 s group.

---

## 2026-11-28 Login audit trail for Meta (Facebook and Instagram)

On Nov 27 every Facebook and Instagram call began failing with error 190 ("permission(s) must be granted before impersonating a user's page") for both stored logins, while their stored expiry dates were still in 2027. Facebook gave no further reason and our log only said "rejected the login". Added: (1) the main backend now records, at every Meta login, the permissions granted and declined, the token type, issue and expiry dates (Facebook `debug_token`) in the log and on the connection (`meta_connections.loginAudit`, no tokens); (2) the reel service logs Facebook's own code, subcode and trace id whenever it gets an auth error (log name MetaAuth); (3) CLI `meta:check <channelId>` asks Facebook whether the stored Page tokens still work.

## 2026-11-27 Facebook and Instagram take only full-screen reels

The old (classic) layout and reels with no look recorded reached Facebook (6 posts) and Instagram (3) because the lanes never checked the layout (a reel falls back to classic when its footage is not the two-person studio set-up). Now `SOCIAL_LOOK_ONLY=fullscreen` (default; `any` turns it off): the mirror, the extra pool and the backlog pool of both lanes skip every reel whose `look` is not `fullscreen`; `createFacebookPost` refuses one; and `runUpload` cancels a queued lane post whose reel is no longer full-screen (post `errorCode: look_not_allowed`). YouTube is unaffected. Already published posts were left as they are.

## 2026-11-26: Instagram reels (publisher + lanes) and Facebook comment replies

### Instagram (commits 11508d8, afe44bd, 55a600a)
**Client decision:** the same reels go to Instagram as to Facebook: 5 a day, 3 new + 2 backlog, each posted at a random time within 2 minutes of its slot.
**What:** `instagram.publisher.ts` posts Reels to @uniquemeccaaudio through Meta's resumable upload (create container -> upload bytes to rupload.facebook.com/ig-api-upload ->
poll `status_code` until FINISHED -> `media_publish`), with the Page access token of the Page the account is linked to (`MetaTokenProvider.instagram`).
`instagram-lane.service.ts` runs the lanes (mirror a few minutes after each YouTube post, extra 16:30 ET, backlog 13:30 and 19:30 ET, same retention-ranked backlog as
Facebook, hard cap 5, pauses itself on login errors or 2 rejections). Posts have source `ig-mirror|ig-extra|ig-backlog` and platform `instagram`, invisible to every YouTube
guard. Caption (`instagram-caption.ts`): hook, one context line, "Full video on YouTube, link in bio.", up to 5 hashtags, no links, no long dashes.
Frontend: an Instagram tab (`instagram-panel.tsx`, `GET /channels/:id/instagram/overview`).
**Settings:** `INSTAGRAM_AUTO` (off by default; `on` in the server `.env.prod`, backup `/root/reel-env.prod.backup-before-instagram-20261126`), `INSTAGRAM_NEW_PER_DAY`,
`INSTAGRAM_BACKLOG_PER_DAY`, `INSTAGRAM_EXTRA_SLOT_ET`, `INSTAGRAM_BACKLOG_SLOTS_ET`, `INSTAGRAM_JITTER_MIN` (2), `INSTAGRAM_ACCOUNT_ID` (pin), `INSTAGRAM_AUTO_SINCE`.
**Found live:** the upload step must carry only `Authorization`, `offset` and `file_size`; adding `Content-Type`/`Content-Length` made Instagram answer "Request processing failed".
First post (manual): the Honey Buns reel, https://www.instagram.com/reel/DgNe43jBxPC/ (1,535 views, 31 likes, 5 saves after about 40 minutes; metric names `views`, `reach`, `saved`, `shares`, `ig_reels_avg_watch_time` confirmed).
**Check:** `docker exec youtubeai-reels-reel-worker-1 node dist/cli/reel-cli.js ig:preview 6a81e0e956c00363be7b404e`. **Undo:** `INSTAGRAM_AUTO=off`.
**Not done:** a first comment on Instagram posts (needs the `instagram_manage_comments` permission, error 10 without it).

### Facebook comment replies
Full description, rules, storage and audit queries: **`FACEBOOK-COMMENT-REPLIES.md`**. In short: every 10 minutes the lane reads the comments of recent Facebook reels, drops what the
rules forbid (abuse, slurs, spam, politics, threats, self-harm, anything already answered), lets a model write a short reply in the host's voice or skip, checks the text again,
and posts one reply at a time (2 to 6 minutes apart (checked every minute), any hour of the day, at most 35 a day). Every comment gets a row in `reel_comment_replies`.
**Settings:** `FACEBOOK_REPLY_AUTO=off|dry|on` (default `off`), `FACEBOOK_REPLY_DAILY_CAP`, `FACEBOOK_REPLY_REEL_DAYS`.
**State at deploy:** `FACEBOOK_REPLY_AUTO=dry` (backup of the env file `/root/reel-env.prod.backup-before-fbreply-20261126`): replies are written and stored, nothing is posted until it is set to `on`.
**Check:** `docker exec youtubeai-reels-reel-worker-1 node dist/cli/reel-cli.js fbreply:log 6a81e0e956c00363be7b404e`. **Undo:** `FACEBOOK_REPLY_AUTO=off`.

---

## 2026-10-31: full-screen look, found automatically; full-video link in the first comment

**Client decision:** the full-screen look is better than the old one; keep the old look available so switching back needs no rewrite.

### What a reel looks like now (`REEL_LOOK=fullscreen`, the default)
1080x1920: headline on top (Anton 140, two lines, second line yellow) | story picture (680 px, cropped from the studio frame) |
gold line | host cropped big at the bottom over a blurred fill | captions over the host | "FULL VIDEO LINK IN FIRST COMMENT" and
"BOOK A CALL 1-917-680-9091" at the bottom. Pace, voice, word alignment, loudness, ending sound, slots, ranking and thumbnails are
unchanged. The classic punch-in / flash / progress-bar effects are not used in this look. No AI images.

### How the crops are found (nothing is set by hand)
The studio set has two orientations that the editor swaps with a short slide: host left / picture right (`host_left`) and the
reverse (`host_right`). The host stands in front of one end of the story panel, so his body is no divider; his **head** is.
Per reel (`pipeline/layout.service.ts`, pure rules in `pipeline/layout.ts`):
1. **Shots:** for every clip, ffmpeg scene detection (`REEL_LAYOUT_SCENE_THRESHOLD`, default 0.12, low on purpose: the swap
   is a 0.4 s slide that scores 0.13 to 0.24) gives the cut times; cuts under 0.6 s apart are one shot.
2. **Looks:** one still frame in the middle of a short shot, two (at 25% and 75%) in a shot of 3 s or more, sent to the vision
   model (`prompts/layout.prompt.ts`, up to 8 frames per call, model = `OPENAI_REEL_FAST_MODEL`; `REEL_LAYOUT_MODEL` or task key
   `layout` in `OPENAI_REEL_TASK_MODELS` overrides). It answers `host_left` / `host_right` / `other`, a confidence, a **head box** and a
   **panel box** (fractions of the frame).
3. **Crops** (`checkSample`): host crop = frame edge to just past the head (+0.4% of the width), from the head top to 82% of the
   height; picture crop = divider to the panel's far edge inside its gold frame, never lower than 77% of the height (the ticker
   overlaps the panel's lower edge); nothing above 5.5% (channel header). Checked against the crops set by hand for the approved
   samples: overlap (IoU) above 0.85 for the Diddy video and above 0.8 for the Durk video (`layout.spec.ts`).
4. **Stored per source video** in Mongo collection `reel_layouts` (`youtubeId`, `version`, `samples[]` with time, kind,
   confidence, head/host/picture boxes and `why` when rejected). A sample inside a shot is reused by every later reel cut from the
   same video, so each video is looked at once. When a video has two or more samples of an orientation, their median boxes are used
   so every reel from it crops alike, unless a shot's own boxes differ clearly (IoU under 0.8, e.g. a zoomed camera).
   Bump `LAYOUT_VERSION` (`layout.ts`) to make all stored samples be ignored and looked at again.
5. **Split:** a clip is split where the orientation changes (neighbouring shots that crop the same are merged). Each piece carries its
   own crop into `renderGraph` (`look: 'fullscreen'`, `fullscreenSegmentChain` in `pipeline/fullscreen.ts`).
6. **Fallback, never a failed reel:** if any shot is `other`, below `REEL_LAYOUT_MIN_CONF` (0.7), has looks that disagree inside one
   shot, or anything throws, the whole reel is rendered in the **classic** look and `reel.lookNote` says why.

Audit trail on every reel: `reel.look` (`fullscreen` | `classic`), `reel.lookNote` (why classic), `reel.layoutShots[]` (source video,
from/to seconds, orientation, host and picture boxes). Layout checks cost about 1 to 3 cents per source video (a few frames; cached).

### Switching back to the classic look
- **Setting:** set `REEL_LOOK=classic` in the reel stack's environment and restart (`docker compose -f docker-compose.reels.yml up -d`).
  New renders use the classic look at once; re-make reels already in stock with `node dist/cli/reel-cli.js look:refresh --apply`.
- **Code:** the classic path is untouched (`renderGraph` without `look`, template canvas in MinIO bucket `reel-templates`).
  The commit before this work is tagged **`reels-classic-look`** (`git checkout reels-classic-look` to see that exact version).

### Operator commands (inside `youtubeai-reels-reel-worker-1`, `node dist/cli/reel-cli.js ...`)
- `look:test <youtubeId> <start> <duration> <outDir> ["<headline>"] [video.mp4]`: one moment in the new look; stores its layout; posts nothing.
- `look:refresh [--apply]`: re-make the To-do reels in the current look; skips reels that already have it, reels whose post is queued
  or uploading (the video must not change under an upload) and the imported `fullscreen-v1-test` reels. Dry run without `--apply`.

### Check on the server
`db.reel_layouts.find({youtubeId})` (samples and `why`); worker log lines `[layout:<id>] [...]` (the model's raw answer) and
`Reel <id>: classic look (<reason>)`; `db.reels.aggregate([{$group:{_id:'$look',n:{$sum:1}}}])` for the split between looks.

### Checks applied to the model's answer (`checkSample`, all in `LAYOUT_RULES`)
Head 8-42% of the frame width and 15-75% of its height; panel 30-85% wide, shape 0.8-2.4, running to the far edge of the frame
(`pictureFarEdge` 0.9: a picture box that stops short is a different layout, e.g. a small inset over a dark background);
head and panel on opposite sides as claimed; resulting crops at least 20% (host) and 30% (picture) of the width. Anything else is
`other` and the stored sample keeps the reason in `why`.

### Result on the stock (2026-10-31)
All 24 To-do reels were re-made with `look:refresh --apply` (two reels with a waiting post were left alone): **16 full-screen, 6 classic**
(footage whose studio set-up is different: host large with a small inset picture, or a full-frame background), 0 failed. One reel failed
its first full-screen render (a 640x360 source with 16 segments: ffmpeg could not configure a scale filter); that is why a failed
full-screen render is now **retried in the classic look automatically** (`lookNote` starts with "full-screen render failed"). Watch the
share of `classic` over the coming days; if it stays high, look at `reel_layouts.samples[].why` for the footage that falls back.

### Known limits
- A shot where the studio is not in one of the two set-ups (host alone full-frame, full-screen clip, intro card) makes the reel classic.
- If a slide transition is gentler than the cut threshold the shot is refused (classic), never mis-cropped.
- The host crop shows a thin slice of the picture graphic at its divider when the graphic runs behind the host's head (as in the approved samples).

### First comment carries the link
`publishing/description.ts` `buildEngagementComment(question, link)`: the question, a blank line, `🎥 Full video: <link>` (the link
jumps to the second the reel was cut from, `?t=`). The link is read back from the description's first line (`fullVideoLinkOf`); with no
link yet the comment says the video is in the description. The description keeps its first-line link too. The API cannot pin comments.
`publish.service.ts` `applyComment` posts it once per post right after upload. The on-screen text of the **classic** look is part of the
template image and still says "CHECK DESCRIPTION" until a new template is uploaded; the new look says "FULL VIDEO LINK IN FIRST COMMENT".

---

## 2026-10-31: AI images removed from reels

**Client decision:** drop the AI pictures from reels. The video look and structure stay as they were (host video in the template
window, captions, pace, ending sound).

**Removed**
- `pipeline/visuals.service.ts` (plan + generate + replace/remove), `prompts/beats.prompt.ts` and its spec, `pipeline/card.ts`
  (the picture card).
- In `pipeline/filtergraph.ts`: `RenderImageInput`, `imageInputArgs` and the picture overlay in `renderGraph`.
- In `pipeline/renderer.service.ts`: the image step before the render, the picture times in word realignment, the picture inputs
  (the ending-sound input index is now `clips.length + 1`).
- API: `POST reels/:id/visuals/:vid/replace|remove`, the `visuals` field of a reel, the `beat-*` media route, the `images`
  breakdown (`analytics.service.ts`, `learning.service.ts`, `api/dto.ts`).
- Settings `REEL_IMAGES_ENABLED`, `REEL_IMAGES_MAX`. Schema fields `reel.visuals`, `reel.visualsVersion`.
- Frontend: `components/reels/reel-images.tsx`, `changeVisual`, `ReelVisual`, the "Pictures" breakdown option.
- Publishing: `containsSyntheticMedia` now defaults to `false` (it was true when a reel had a ready picture of a real person).

**Kept on purpose**
- `ai/image-gen.service.ts`, `REEL_IMAGE_MODEL`, `REEL_IMAGE_QUALITY`: the **thumbnails** still draw an AI scene (with a real
  person's reference photo when we hold one). The client has not decided about thumbnails, so they are unchanged.
- `pipeline/people.service.ts` (new): `peopleWithPhotos` / `readPhoto` / `nameTokens` / `sameName`, moved out of the deleted
  visuals service because the thumbnails need them.
- Old reels keep `visuals[]` and their `beats/*.jpg` in MinIO. Nothing reads them. Safe to delete later to save space.

**Effect on already-rendered reels:** reels rendered before this deploy still have pictures baked into their `reel.mp4`. Only a
re-render ("Refresh look" in the app, or `rerender`) makes them picture-free. Reels already posted are not touched.

**Check:** a new render log no longer has `beats:` / `beat:` lines; `reel.visuals` stays empty on new reels; the reel detail
window has no "AI images" panel; the breakdown picker has no "Pictures" option and `by=images` is rejected by the API.

**Undo:** `git revert` the commit "remove AI images from reels", rebuild. Old data is intact.

---

## 2026-10-30/31: views audit and fixes (own videos first)

**Why.** Views per reel fell from about 1,300 (Oct 22) to about 250 (Oct 29) in every lane. Findings from the production DB:
the small video window on black; the same few source videos and the same look recycled; abstract "Topic: lesson" titles; the
paired slots (8/9 AM, 9/10 PM) get about half the views of a single slot; no retention signal in ranking; 90% of reel views come
from the Shorts feed (so the first seconds and the look decide everything); average watched about 47%.

### Commit `79263a2`: own-videos-first fixes
- **Stale "upcoming" flag no longer hides aired videos** (`pipeline/lanes.ts` `isSourceable`). A 108-minute, 15.8k-view video was
  skipped for 11 days because YouTube still said `liveBroadcastContent: 'upcoming'`. Now `upcoming` only excludes a video with
  fewer than 100 views or a future publish date; `live` is still excluded.
- **Zero-moment videos are re-mined once** (`lanes.service.ts`, `MAX_REMINES_PER_CHECK = 2`; `reel_sources.remined`). At most 4 new
  uploads are started per 45-minute check (`MAX_KICKS_PER_CHECK = 4`).
- **Explore lane off** (`REEL_EXPLORE_ENABLED=false`, `config.ts`; `daily.service.ts` gives the slot to main). The mix constant
  `DAILY_MIX = fresh 3, main 1, explore 1` is unchanged, so turning explore back on needs no code.
- **Ranking** (`publishing/auto-plan.ts` `appeal`):
  `0.35*score + 20 if a named person + 80*min(0.3, demand) + 3*ln(1+sourceVelocity) + 15*concreteness - 8*min(2, recentUsesOfSource)`.
  `concreteness(text)` (0..1): digit +0.25, first person +0.35, event words +0.4, abstract words -0.4.
- **One reel per source video per day** (`chooseReels`, `maxPerSource`; relaxes in steps only if the day cannot be filled).
- **Titles `packaging-v3`** (`prompts/packaging.prompt.ts`): "Person or case: specific thing", bans "discussion" and abstract lessons.
- **"% watched"** is computed from watch minutes when no retention figure exists (`youtube.publisher.ts` `watchedPct`). Daily stats
  lag about 3 days and have no retention column. It is recorded but **not yet used in ranking**.

### Commit `33962cb`: Whisper looping on the video title
`pipeline/transcript.ts` `transcriptLooping`: true when one normalised line is 6 or more repeats and 15% or more of the lines,
or fewer than 3 lines per minute on audio of 5 minutes or more. `analyzer.service.ts` re-transcribes with other prompts
(`Unique Mecca Audio. <title>.`, `Unique Mecca Audio.`, none) and fails the job if all loop. Cause: the Wack 100 video produced
53 copies of its own title, so 0 moments could be mined. After the fix: 322 lines, 7 moments.
Known leftover: video `hutytsxXDIw` ("Jamaican Gangs") is about 20% repeated; left alone.

### Commit `ad659b4`: random posting time inside +-30 minutes
`auto-plan.ts` `jitterRunAt`: each post goes out at a random second within 30 minutes either side of its slot (8:00 means
7:30 to 8:30), never earlier than now + `MIN_LEAD_MIN` (20), never within `MIN_GAP_MIN` (12) of another post that day. Seeded by
`channel:date:slot`, so a day's plan can be replayed. A slot stays usable until `slotTime + 30 min` has passed. The upload job is
queued to start 2 minutes before `runAt`. Slots themselves are the client's list and are unchanged: 08:00, 09:00, 20:00, 21:00, 22:00.
`auto-publish.service.ts` `plan()` assigns the times and saves them on the day record (`reel_autopublish_days`).

### Earlier in the same push (already live)
`6688fef` hit-video-first lane, appeal ranking, named-person rule, no channel-name titles; `d3328b8` descriptions in first person;
`3cbd4e5`, `c440cad` a views slump slows auto-publish to 3 a day for 3 days (`SLOW_POSTS`, `SLOW_DAYS`) instead of stopping it, and
the baseline compares 24-hour views on both sides. Slow mode (08:00, 20:00, 22:00 only) was active until 2026-11-01 15:50 UTC.

### Format test (not a pipeline change)
Three full-screen sample reels were imported as normal reels (campaign "Full-screen format test (3 reels)", reel
`templateName: fullscreen-v1-test`) and scheduled as the whole 2026-10-31 plan: 8 AM, 8 PM, 10 PM (random within +-30 min). Scripts
and layout notes: `scripts/samples/`. **How to judge:** 24-hour views against the recent norm of 250 to 900, and "% watched" about 3
days later. Three posts are a direction, not proof. Cancel a post in the app before its upload time to stop it.

---

## Open items

| Item | Waiting on | Notes |
|---|---|---|
| Full-screen look on more footage | Watching real reels | Built and live (see the first entry). Test it on more source videos: check `reel.look` / `reel.lookNote` and how many reels fall back to classic. Prototype notes in `scripts/samples/`. |
| Thumbnails with an AI scene | Client | Unchanged. Without the AI scene a thumbnail would be a reel frame under a second headline. Custom covers also do not show on the channel's Shorts tab. |
| Newer template (smaller phone number) | Client / user | In the repo only. The live template is the old one (window y=560, h=760) in MinIO bucket `reel-templates`. Uploading needs the CLI; conflicts with the full-screen decision, so ask first. |
| Use "% watched" in ranking | Data (about 3 days lag) | Value is recorded as `avgViewPct`. |
| Paired slots (8/9 AM, 9/10 PM) | Client | His own list, left unchanged. Pairs get about half the views of a single slot. |
