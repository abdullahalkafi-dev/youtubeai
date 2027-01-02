// Step 1 RESEARCH: messy request -> ask type -> who/what -> (case file) -> searches in lanes -> title screen -> reading list.
// Dec 11 (doc 17/18): one path per ask type. His real asks are mostly news updates, then shots of a person, topic visuals,
// their own words, and "find the original". Each type has its own searches, stop limits and lanes.
// - searches are free since Dec 12 (yt-dlp, lib.mjs webSearch); they are always fresh (never reused live); transcripts come from the store when we have them
// - names must be seen in real YouTube titles when the type needs a person
// - "this / that topic" asks are resolved from the conversation the website passes in (--context)
// - recency: "latest / today" ranks new uploads first; "old" footage is not penalised
import fs from 'node:fs';
import path from 'node:path';
import { askJson, tapi, captions, pool as runPool, webSearch, webResolveChannel, webChannelSearch, videoDates, FREE_SEARCH, mkdir, readJson, writeJson, Stop, norm, slug, mid, ageDays, secs, views, REPLAY, TYPES } from './lib.mjs';

const HOST = 'a YouTube commentary host who covers criminal cases, prison and rap stories. He talks live over background footage and needs real clips';
const OWN_CHANNEL = /unique mecca/i;
const SAFE_WORDS = /\b(safe|monetiz\w*|demonetiz\w*|advertiser\w*|family[- ]friendly|no violence|non[- ]?violent|nothing graphic|not graphic|avoid\w* (the )?(violen|graphic|gore|drug)|without (the )?(violen|graphic|gore|drugs?))/i;
const CASES = mkdir('/lab/runs/v3/cases');

// per type: stop limits (videos after scout / after lane searches / on the final list), lanes and their slots, what to build
export const PROFILES = {
  words: { scoutMin: 8, laneMin: 30, readMin: 10, caseFile: 'full', person: true,
    slots: { first_hand: 22, court_police: 10, news: 10, music: 5, other_podcast: 8, commentary: 5 } },
  news: { scoutMin: 3, laneMin: 4, readMin: 2, caseFile: 'latest', person: false,
    slots: { news: 10, court_police: 4, first_hand: 3, other_podcast: 2, music: 0, commentary: 0 } },
  broll: { scoutMin: 3, laneMin: 6, readMin: 3, caseFile: null, person: true,
    slots: { footage: 12, news: 7, court_police: 4, first_hand: 4, music: 4, commentary: 0 } },
  visuals: { scoutMin: 3, laneMin: 6, readMin: 3, caseFile: null, person: false,
    slots: { footage: 8, news: 6, documentary: 6, commentary: 0 } },
};
const LANE_HELP = {
  first_hand: 'a main person, family member or witness speaking themselves',
  court_police: 'court, police, jail, bodycam, dashcam or surveillance video',
  news: "a TV station or news outlet's own report",
  music: "the person's own song or music video",
  other_podcast: 'others discussing it but likely playing original clips',
  footage: 'raw or lightly edited video of the scene itself (arrivals, walking, red carpet, inside a place), little or no talking head',
  documentary: 'a documentary, tour or explainer that shows the place or thing on camera',
  commentary: 'reaction, recap, gossip, or a host talking to camera',
};
const row = (v) => `${v.videoId}|${v.title}|${v.channel}${v.verified ? ' (verified)' : ''}|${v.length}|${v.age}`;
const recencyBonus = (recency, d) => (recency !== 'latest' || d == null ? 0 : d <= 3 ? 2 : d <= 14 ? 1 : d > 730 ? -3 : d > 180 ? -2 : 0);
export const videoIdOf = (s) => (String(s || '').match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|live\/)|youtu\.be\/)([\w-]{11})/) || [])[1] || null;

export async function research(job) {
  const { L, ask } = job;
  const today = new Date().toISOString().slice(0, 10);

  // ---- 1. parse words (no facts): type, subject, recency
  job.progress('reading the request');
  const parse = await askJson(L, { stage: 'parse', effort: 'low', maxTokens: 2500,
    system: `You work for ${HOST}. His requests are dictated, messy, often one long paragraph that also asks for scripts, SEO or thumbnails; only the FOOTAGE part matters here. Names are often written the way they sounded ("yellow busy" = Yella Beezy, "mode 3" = MO3, "little dirt" = Lil Durk). Today is ${today}.
If he says "this", "that", "it" or "this topic", the subject comes from the CONVERSATION given.
Do NOT state facts about events. Only interpret the words.
type, pick ONE:
- "words": he wants the people themselves talking (interviews, their exchange, disses, tapes)
- "news": news reports / local news / video links explaining the latest development
- "broll": shots of a named person (arriving, in court, walking, in public) to play behind him, often several short clips or one long loop
- "visuals": what a place or thing looks like, no specific person (prison food tray, a kitchen, solitary cell)
- "original": find the original upload of a video link he pasted
One message can ask for TWO things: clips with sound (talking or news) AND a separate silent background video. Then type is "words" or "news" for the sound clips, and also_background is true. A request for one background video only is "broll" with also_background false.
recency: "latest" if he wants the newest/recent/today; "old" if he asks for old footage; else "any".
Return JSON {"type":"...","recency":"latest|old|any","subject":"who or what, plain words, resolved from the conversation if needed","names":[{"heard":"as written","likely":["best guesses of the real spelling"]}],"footage_wanted":"what he wants to see, plain words","safe_only":true|false (he asked to avoid violent or drug footage),"also_background":true|false,"loop_seconds":0 or the length of ONE combined background clip he asked for (for a range like 3 to 5 minutes give the longer one),"clip_count":0 or how many clips he asked for,"scout_queries":["5 or 6 SHORT YouTube searches (2-6 words) to find out what this is about; best spelling guesses"]}`,
    user: `REQUEST: ${ask}${job.context ? `\n\nCONVERSATION (newest last, for "this/that"):\n${job.context.slice(-3000)}` : ''}` });
  const type = TYPES.includes(job.forceType) ? job.forceType : TYPES.includes(parse.type) ? parse.type : 'news';
  parse.type = type;
  job.log('type:', type, '| recency:', parse.recency, '| subject:', parse.subject, '| names:', JSON.stringify(parse.names));
  if (type === 'original') return researchOriginal(job, parse);

  // a "find more" run skips what the earlier ask used and reads wider lists (the earlier lists were full: 200+ videos were dropped for room)
  const base = PROFILES[type];
  const P = job.more ? { ...base, readMin: 1, laneMin: 1, scoutMin: 1, slots: Object.fromEntries(Object.entries(base.slots).map(([k, n]) => [k, Math.round(n * 1.6)])) } : base;
  if (job.more) job.log(`find more: skipping ${job.exclude.size} videos the earlier ask used; lists 1.6x wider`);
  const pool = new Map(); const queries = []; const matchedChannels = new Set();
  const stats = { searches: 0, failed: 0, empty: 0 };
  const absorb = (results, via) => {
    let added = 0;
    for (const r of results || []) {
      if (!r.videoId || OWN_CHANNEL.test(r.channelTitle || '') || job.exclude.has(r.videoId)) continue;
      let v = pool.get(r.videoId);
      if (!v) { v = { videoId: r.videoId, title: r.title, channel: r.channelTitle, channelId: r.channelId, verified: !!r.channelVerified, length: r.lengthText || '', sec: secs(r.lengthText), age: r.publishedTimeText || '', ageDays: r.ageBound ?? ageDays(r.publishedTimeText), views: r.viewCountText || '', via: [] }; pool.set(r.videoId, v); added++; }
      else if (r.ageBound != null && (v.ageDays == null || r.ageBound < v.ageDays)) { v.ageDays = r.ageBound; v.age = r.publishedTimeText; } // seen in a narrower window
      v.via.push(via);
    }
    return added;
  };
  // recent = TranscriptAPI upload_date window (hour|today|week|month|year); used for 'latest' news asks
  // free search can afford two windows for a "latest" ask: this week first, then this month (narrower window = younger age)
  const reserved = new Set();
  const search = async (q, lane, recent = null) => {
    if (!norm(q)) return;
    for (const w of recent === 'month' && FREE_SEARCH ? ['week', 'month'] : [recent]) {
      const key = norm(q) + (w ? ' @' + w : ''); if (reserved.has(key)) continue; reserved.add(key);
      stats.searches++;
      const j = await webSearch(L, 'search', q, { recent: w });
      if (j?.error) { stats.failed++; job.warn(`search failed "${q}": ${j.error}`); }
      if (!j?.results?.length) stats.empty++;
      queries.push({ key, q: w ? q + ' [' + w + ']' : q, lane, results: j?.results?.length || 0, added: absorb(j?.results, `${lane}: ${q}`) });
    }
  };
  // a task that throws must not vanish: runPool keeps the error as a result, so report it
  const runAll = async (tasks) => { const out = await runPool(tasks, FREE_SEARCH ? 4 : 1, (t) => t()); for (const o of out) if (o?.error) job.warn('search task failed: ' + String(o.error).slice(0, 160)); };
  const channelSearch = async (name, q) => {
    const n = norm(name).replace(/ /g, '');
    // a channel we already saw in the results needs no lookup
    const seenCh = n.length >= 3 ? [...pool.values()].find((v) => v.channelId && norm(v.channel).replace(/ /g, '') === n) : null;
    const c = seenCh ? { results: [{ channelId: seenCh.channelId, title: seenCh.channel, handle: '', verified: seenCh.verified }] } : await webResolveChannel(L, name);
    const match = (c?.results || []).filter((x) => { const a = norm(x.title).replace(/ /g, ''), h = norm(x.handle).replace(/ /g, ''); return n && (a.includes(n) || n.includes(a) || h.includes(n)); }).sort((a, b) => (b.verified ? 1 : 0) - (a.verified ? 1 : 0))[0];
    if (!match) { job.warn(`no channel match for "${name}"`); return; }
    matchedChannels.add(match.channelId);
    const j = await webChannelSearch(L, match.channelId, q);
    queries.push({ key: norm(`${match.channelId} ${q}`), q: `[${match.title}] ${q}`, lane: 'channel', results: j?.results?.length || 0, added: absorb(j?.results, `channel ${match.title}: ${q}`) });
  };
  const healthy = (phase, minVideos) => {
    if (stats.searches && stats.failed / stats.searches > 0.3) throw new Stop('search_failed', `${stats.failed} of ${stats.searches} searches failed during ${phase}`);
    if (pool.size < minVideos) throw new Stop(REPLAY ? 'replay' : 'not_found', `only ${pool.size} videos after ${phase}${REPLAY ? ' (searches not saved; run online)' : ''}`);
  };

  // ---- 2. scout
  job.progress('first searches');
  await runAll((parse.scout_queries || []).slice(0, 6).map((q) => () => search(q, 'scout')));
  healthy('first searches', P.scoutMin);
  const scoutRows = () => [...pool.values()].map(row);

  // ---- 3. confirm people / story from real titles
  const confirm = await askJson(L, { stage: 'confirm', effort: 'medium', maxTokens: 3000,
    system: `Today is ${today}. You get a messy request and real YouTube search results (id|title|channel|length|age). Work out who and what he means. Trust the results over your memory.
If the results do not show the person or story he means, return "people":[] and say so in "problem". Never guess a story the results do not show. A request about a place or thing (no person) has "people":[] and problem null.
If there is more than one possible event, choose the most recent one unless his words point elsewhere.
Return JSON {"people":[{"name":"correct spelling seen in results","aliases":["spellings seen in his request or in the results"],"is_main":true|false}],"event_guess":"one sentence","place":"city/state if the story has one, else null","problem":null or "why the results do not match","web_question":"a SHORT web search question for the news and dates","news_video_ids":["up to 3 ids most likely factual news or a first-hand account of the LATEST development, 2 to 40 minutes long"]}`,
    user: `REQUEST: ${ask}\nHIS WORDS PARSED: ${JSON.stringify(parse)}\n\nRESULTS:\n${scoutRows().join('\n')}` });
  const allTitles = norm([...pool.values()].map((v) => v.title + ' ' + v.channel).join(' | '));
  const seen = (p) => [p.name, ...(p.aliases || [])].some((n) => { const k = norm(n); return k.length >= 3 && allTitles.includes(k); });
  const mainsAll = (confirm.people || []).filter((p) => p.is_main).slice(0, 3);
  const mains = mainsAll.filter(seen);
  for (const p of mainsAll.filter((p) => !seen(p))) job.warn(`"${p.name}" not seen in any title; kept as secondary`);
  if (P.person && !mains.length) throw new Stop('not_found', `could not identify who this is about from real results (${confirm.problem || 'no main person in titles'})`);
  if (!P.person && confirm.problem && !mains.length && type !== 'visuals') throw new Stop('not_found', `could not identify the story from real results (${confirm.problem})`);
  const names = mains.map((p) => p.name).join(' and ');
  const subject = names || parse.subject || confirm.event_guess;
  job.log('people:', names || '(none)', '|', confirm.event_guess);

  // ---- 4. case file (words: full history; news: latest only; broll/visuals: none)
  let caseFile = { title: subject, latest: confirm.event_guess, milestones: [], connected_people: [], people: confirm.people || [] };
  let prior = null, priorFile = null, known = [], newsRead = [], songs = [];
  const mainKeys = [...new Set(mains.map((p) => slug(p.name)))].sort();
  if (P.caseFile) {
    job.progress('building the case history');
    if (mainKeys.length) for (const f of fs.readdirSync(CASES).filter((f) => f.endsWith('.json'))) {
      const c = readJson(path.join(CASES, f)); const both = c.mainKeys.filter((k) => mainKeys.includes(k)).length;
      if (both && both / new Set([...c.mainKeys, ...mainKeys]).size >= 0.66) { prior = c; priorFile = f; }
    }
    const webAsk = async (question) => {
      try {
        const o = await askJson(L, { stage: 'web', effort: 'low', maxTokens: 6000, web: true,
          system: `Today is ${today}. Answer from the web results only. Reply with ONLY a JSON object {"facts":[{"date":"YYYY-MM-DD, YYYY-MM, YYYY or unknown","what":"...","url":"source url"}],"unconfirmed":["..."]}. Never give a date without a source url.`,
          user: question });
        return (o.facts || []).filter((f) => /^https?:\/\//.test(f.url || ''));
      } catch (e) { if (e.stop) throw e; job.warn('web research failed: ' + e.message.slice(0, 150)); return []; }
    };
    const facts = [];
    if (P.caseFile === 'full' && !prior) facts.push(...await webAsk(`${subject}: full case history timeline with dates: incidents, arrest, charges, bail hearings, jail transfers, court hearings, trial, verdict, sentencing, appeal, upcoming dates`));
    facts.push(...await webAsk(confirm.web_question || `${subject} latest news`));
    if (P.caseFile === 'full') facts.push(...await webAsk(`${subject} latest news this week`));
    known = [...(prior?.facts || []), ...facts];
    if (!known.length) job.warn('no web facts with sources; the story rests on video titles and transcripts only');
    let newsText = '';
    if (P.caseFile === 'full') for (const id of (confirm.news_video_ids || []).slice(0, 3)) {
      const v = pool.get(id); if (!v) continue;
      const caps = await captions(L, id, 'news_captions');
      const text = (caps || []).map((s) => s.text).join(' ').replace(/\s+/g, ' ').slice(0, 14000);
      newsRead.push({ id, title: v.title, chars: text.length });
      if (text) newsText += `\n\nTRANSCRIPT of "${v.title}" (${v.channel}, ${v.age}):\n${text}`;
    }
    const caseBuild = await askJson(L, { stage: 'case', effort: 'medium', maxTokens: 9000,
      system: `You keep the CASE FILE for ${HOST}. His stories are long running: he talks about the newest development AND how it got there. Today is ${today}.
Build the history from the evidence only (saved case file, web facts, transcripts, video titles). Keep every saved milestone unless evidence shows it is wrong. Each milestone lists the urls from the facts that support it; if only video titles support it, sources = [].
Milestone ids are "m1", "m2", ... in date order.
Return JSON {"title":"...","latest":"the newest development in one sentence",
"milestones":[{"id":"m1","date":"YYYY-MM-DD, YYYY-MM, YYYY or unknown","type":"incident|arrest|charge|hearing|bail|transfer|trial|testimony|verdict|sentence|appeal|release|statement|feud|upcoming|other","what":"one line","sources":["urls"],"queries":["1 or 2 short YouTube searches written like video titles"]}],
"connected_people":[{"name":"...","role":"family, lawyer, co-defendant, witness, victim, rival..."}],
"songs_or_posts":["short YouTube searches for songs, diss tracks or social videos by the main people that belong to this story"]}
At most ${P.caseFile === 'full' ? 14 : 6} milestones, oldest first.`,
      user: `REQUEST: ${ask}\nSUBJECT: ${subject}\nPEOPLE: ${JSON.stringify(confirm.people)}\nSAVED CASE FILE: ${prior ? JSON.stringify({ title: prior.title, milestones: prior.milestones, connected_people: prior.connected_people }) : 'none'}\nWEB FACTS: ${JSON.stringify(known)}\nVIDEO TITLES:\n${scoutRows().slice(0, 60).join('\n')}${newsText}` });
    const knownUrls = new Set(known.map((f) => f.url));
    const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return null; } };
    const milestones = (caseBuild.milestones || []).map((m, i) => ({ ...m, id: mid(m.id) || `m${i + 1}` }));
    for (const m of milestones) {
      m.sources = (m.sources || []).filter((u) => knownUrls.has(u));
      const hosts = new Set(m.sources.map(host).filter(Boolean)); const ym = String(m.date).slice(0, 7);
      const dateSeen = known.some((f) => m.sources.includes(f.url) && ym.length >= 4 && String(f.date).startsWith(ym));
      m.check = !m.sources.length ? 'no source' : !dateSeen ? 'date not backed' : hosts.size >= 2 ? 'two sources' : 'one source';
    }
    caseFile = { title: caseBuild.title || subject, latest: caseBuild.latest || confirm.event_guess, milestones, connected_people: caseBuild.connected_people || [], people: confirm.people || [] };
    songs = caseBuild.songs_or_posts || [];
  }

  // ---- 5. plan lanes
  job.progress('planning searches');
  const laneList = Object.entries(P.slots).filter(([, n]) => n > 0).map(([t]) => `${t} = ${LANE_HELP[t]}`).join('\n');
  const typeGuide = {
    words: 'He wants the people THEMSELVES talking. Two lanes, BOTH required: PERSON lane (what the main people said on camera, any year, incl. songs aimed at each other) and EVENT lane (footage of the event or case).',
    news: `He wants TV/news reports that explain the ${parse.recency === 'old' ? 'story' : 'LATEST development'}. Local TV stations of the place where it happened come first${confirm.place ? ` (${confirm.place})` : ''}, then national outlets and court/police video. Name real station call signs in queries when you know them (e.g. "WSB-TV", "FOX 5"). No commentary channels.`,
    broll: 'He wants SHOTS of the person to play silently behind him: arriving, leaving, walking into court, perp walk, red carpet, on stage, in public. Clean camera footage, not people talking about him. Short news clips and "arrives/leaves" videos are best.',
    visuals: 'He wants to SHOW what a place or thing looks like (no specific person). Look for news packages, tours, documentaries and inside footage that show it on camera. No talking-head commentary.',
  }[type];
  const plan = await askJson(L, { stage: 'plan', effort: 'medium', maxTokens: 6000,
    system: `You plan the footage hunt for ${HOST}. Today is ${today}. Use only the evidence given.
${typeGuide}
YouTube search matches titles, so write queries the way an uploader would title the video.
Lanes:\n${laneList}
Return JSON {"chosen_event":"...","line_for_client":"one short plain sentence saying what you are looking for",
"wants":[{"id":"w1","lane":"one of the lanes","what":"a kind of clip worth showing","queries":["2-3 short searches"]}],
"trusted_channels":[{"name":"exact channel name seen in evidence that publishes first-hand footage or reports on this","query":"short search inside that channel"}],
"unrelated_traps":["ONLY different people or cases with similar names; older moments of this story are NOT traps"]}`,
    user: `REQUEST: ${ask}\nTYPE: ${type} | RECENCY: ${parse.recency}\nFOOTAGE WANTED: ${parse.footage_wanted}\nSUBJECT: ${subject}\nPEOPLE: ${JSON.stringify(confirm.people)}\nCASE FILE: ${JSON.stringify(caseFile)}\n\nSEARCH RESULTS SO FAR:\n${scoutRows().join('\n')}` });
  job.log('event:', plan.chosen_event);

  // ---- 6. targeted searches (per type)
  job.progress('searching in lanes');
  // searches cost nothing now, so every lane gets more of them (more candidate videos is what more clips need)
  const tasks = [];
  if (type === 'words') for (const p of mains) for (const s of ['interview', 'full interview', 'podcast', 'official video']) tasks.push(() => search(`${p.name} ${s}`, 'person'));
  if (type === 'broll') for (const p of mains.slice(0, 2)) for (const s of FREE_SEARCH ? ['arrives', 'leaves court', 'b roll', 'walks', 'red carpet', 'paparazzi', 'exclusive footage', 'in public', 'airport', 'outside'] : ['arrives', 'leaves court', 'b roll', 'walks']) tasks.push(() => search(`${p.name} ${s}`, 'person'));
  const recentWin = type === 'news' && parse.recency === 'latest' ? 'month' : null;
  for (const w of (plan.wants || []).slice(0, type === 'words' ? 12 : FREE_SEARCH ? 10 : 8)) for (const [i, q] of (w.queries || []).slice(0, FREE_SEARCH ? 3 : 2).entries()) tasks.push(() => search(q, w.lane || 'want', i === 0 ? recentWin : null));
  if (type === 'words') {
    for (const m of caseFile.milestones.slice(0, 14)) for (const q of (m.queries || []).slice(0, 1)) tasks.push(() => search(q, 'history'));
    for (const q of songs.slice(0, 4)) tasks.push(() => search(q, 'songs'));
    for (const p of caseFile.connected_people.slice(0, 4)) tasks.push(() => search(`${p.name} ${mains[0].name} interview`, 'connected'));
  }
  await runAll(tasks);
  for (const c of (plan.trusted_channels || []).slice(0, FREE_SEARCH ? 6 : type === 'words' ? 5 : 3)) await channelSearch(c.name, c.query || subject);
  healthy('lane searches', P.laneMin);
  for (const v of prior?.videos || []) if (!pool.has(v.videoId) && !job.exclude.has(v.videoId)) pool.set(v.videoId, { ...v, via: ['saved case'] });
  if (mains.length) {
    const watch = [...mains, ...caseFile.connected_people.slice(0, 6)].map((p) => norm(p.name).split(' ').slice(-2).join(' '));
    for (const id of [...new Set([...matchedChannels, ...(prior?.channelIds || [])])].slice(0, 10)) {
      const j = await tapi(L, 'latest', 'channel/latest', { channel: id }); // free endpoint
      const hits = (j?.results || []).filter((r) => watch.some((n) => norm(r.title).includes(n)));
      absorb(hits.map((r) => ({ videoId: r.videoId, title: r.title, channelTitle: j.channel?.title || r.author, channelId: r.channelId, publishedTimeText: `${Math.max(0, Math.round((Date.now() - Date.parse(r.published)) / 864e5))} days ago` })), 'latest uploads');
    }
  }

  // ---- 7. title screen: every video scored against the REQUEST and its TYPE
  job.progress(`screening ${pool.size} titles`);
  const milestoneLine = caseFile.milestones.map((m) => `${m.id} ${m.date} ${m.what}`).join(' ; ');
  const laneTypes = Object.keys(P.slots);
  const scoreGuide = {
    words: 'Anything where a main person speaks on camera is valuable even if it is not about the latest event. A song or freestyle by a main person aimed at another main person (diss, response) scores 9; their other songs, not about this story, score at most 4. A title that only CLAIMS a diss or fight but is from a gossip/commentary channel is commentary.',
    news: `Real news reports about this story score high${parse.recency === 'latest' ? '; the newest development matters most, so a report on an older chapter scores lower' : ''}. Commentary channels score 2 or less even with news-style titles.`,
    broll: 'Score how likely the video SHOWS the main person on camera in clean shots (arriving, walking, in court, in public). Talk shows about him, commentary, slideshows and lyric videos score low.',
    visuals: 'Score how likely the video SHOWS the thing he wants on camera (the place, the food, the cell...). Someone only talking about it scores low.',
  }[type];
  const screen = async () => {
    for (let pass = 1; pass <= 3; pass++) {
      const left = [...pool.values()].filter((v) => !v.s && (v.sec >= 15 || !v.length));
      if (!left.length) return;
      const batches = []; for (let i = 0; i < left.length; i += 25) batches.push(left.slice(i, i + 25));
      for (let i = 0; i < batches.length; i += 4) await Promise.all(batches.slice(i, i + 4).map(async (batch) => {
        try {
          const o = await askJson(L, { stage: 'screen', effort: 'low', maxTokens: 5000,
            system: `You screen YouTube results for ${HOST}. Judge each video against HIS REQUEST (type: ${type}). Title, channel, length and age are all you have.
${scoreGuide}
type, one of: ${laneTypes.map((t) => `${t} = ${LANE_HELP[t]}`).join('; ')}.
score 0-10 = how likely this video contains footage he can use. Use the whole scale: 9-10 only when the title makes it near certain.
unrelated = true ONLY if it is about a different person or a matter that is not part of this story. m = id of the case milestone it shows ("m3"), or null.
Return JSON {"items":[{"id":"video id","score":0,"type":"...","unrelated":false,"m":null}]} with EXACTLY one item for EVERY id given (${batch.length} items).`,
            user: `REQUEST: ${ask}\nWANTED: ${parse.footage_wanted}\nSUBJECT: ${subject}\nLATEST: ${plan.chosen_event}\nCASE MILESTONES: ${milestoneLine || '-'}\nPEOPLE: ${JSON.stringify(confirm.people)}\nUNRELATED TRAPS: ${JSON.stringify(plan.unrelated_traps || [])}\n\nRESULTS (id|title|channel|length|age):\n${batch.map(row).join('\n')}` });
          for (const x of o.items || []) { const v = pool.get(x.id); if (v && batch.includes(v) && typeof x.score === 'number') v.s = { score: x.score, type: P.slots[x.type] !== undefined ? x.type : 'commentary', wrong: !!x.unrelated, m: mid(x.m) }; }
        } catch (e) { if (e.stop) throw e; job.warn('screen batch failed: ' + e.message.slice(0, 120)); }
      }));
    }
  };
  await screen();

  // ---- 8. selection in code; every drop has a reason
  // A news ask gets REAL outlets only: a station call sign / network / wire name, or a channel YouTube marks verified in any
  // result. Faceless "X News" channels with AI voices or cartoon anchors were scored as news (audit Dec 11, Lil Durk).
  const verifiedCh = new Set([...pool.values()].filter((v) => v.verified).map((v) => norm(v.channel)));
  const OUTLET = /\b([KW][A-Z]{2,3}(-TV|-DT)?|FOX|ABC\s?\d*|NBC\w*|CBS\w*|CNN|MSNBC|CW\d*|PIX ?11|WGN|KTLA|KCAL|Click2Houston|11Alive|Local ?10|News ?\d+|Law&Crime|Law & Crime|Court ?TV|AP|Associated Press|Reuters|USA TODAY|TMZ|BBC|Sky News|Inside Edition|PEOPLE|Guardian|New York Post|NY Post|Daily Mail|Washington Post|New York Times|Bloomberg|Al Jazeera|Global News|CBC|CTV|Telemundo|Univision|Spectrum News|Scripps|Gray|Nexstar)\b/;
  const isOutlet = (v) => verifiedCh.has(norm(v.channel)) || OUTLET.test(v.channel || '');
  const savedIds = new Set(prior?.readIds || []);
  const minLen = type === 'broll' || type === 'visuals' ? 8 : 15;
  const select = () => {
    const lanes = Object.fromEntries(Object.keys(P.slots).map((t) => [t, []])); const dropped = { unscored: 0, unrelated: 0, lowScore: 0, tooShort: 0, channelLimit: 0, laneFull: 0, laneClosed: 0 };
    for (const v of pool.values()) {
      v.drop = null;
      if (v.length && v.sec < minLen) { v.drop = 'too short'; dropped.tooShort++; } else if (!v.s) { v.drop = 'unscored'; dropped.unscored++; } else if (v.s.wrong) { v.drop = 'unrelated'; dropped.unrelated++; } else if (v.s.score < 4) { v.drop = 'low score'; dropped.lowScore++; } else if (type === 'news' && v.s.type === 'news' && !isOutlet(v)) { v.drop = 'not a real news outlet'; dropped.notOutlet = (dropped.notOutlet || 0) + 1; } else if (!P.slots[v.s.type]) { v.drop = 'lane closed for this type'; dropped.laneClosed++; } else { v.rank = v.s.score + recencyBonus(parse.recency, v.ageDays); lanes[v.s.type].push(v); }
    }
    for (const [t, list] of Object.entries(lanes)) {
      list.sort((a, b) => b.rank - a.rank || savedIds.has(b.videoId) - savedIds.has(a.videoId) || b.verified - a.verified || b.via.length - a.via.length || views(b.views) - views(a.views) || (a.ageDays ?? 1e9) - (b.ageDays ?? 1e9));
      const picked = [], per = {}, seenM = new Set(), perCh = type === 'news' ? 3 : 4;
      for (const v of list) if (v.s.m && !seenM.has(v.s.m) && picked.length < P.slots[t]) { seenM.add(v.s.m); picked.push(v); per[v.channel] = (per[v.channel] || 0) + 1; }
      for (const v of list) { if (picked.includes(v)) continue; if ((per[v.channel] || 0) >= perCh) { v.drop = 'channel limit'; dropped.channelLimit++; } else if (picked.length < P.slots[t]) { picked.push(v); per[v.channel] = (per[v.channel] || 0) + 1; } else { v.drop = 'lane full'; dropped.laneFull++; } }
      lanes[t] = picked;
    }
    return { lanes, dropped };
  };
  let sel = select();

  // ---- 9. one gap round
  const gap = await askJson(L, { stage: 'gap', effort: 'low', maxTokens: 3000,
    system: `Check a footage reading list against the wanted clips (ask type: ${type}). For each want with NO good video on the list that could supply it, write up to 2 NEW short YouTube searches using names, show names or wording learned from the list. Do not repeat earlier searches.
Return JSON {"missing":[{"want":"id","queries":["..."]}]}`,
    user: `WANTS: ${JSON.stringify(plan.wants)}\nEARLIER SEARCHES: ${queries.map((q) => q.q).join(' ; ')}\n\nREADING LIST:\n${Object.entries(sel.lanes).map(([t, l]) => `## ${t}\n${l.map(row).join('\n')}`).join('\n')}` });
  await runAll((gap.missing || []).slice(0, type === 'words' ? 5 : FREE_SEARCH ? 5 : 3).flatMap((m) => (m.queries || []).slice(0, 2).map((q) => () => search(q, 'gap'))));
  await screen(); sel = select();

  // exact upload dates for the videos that made the list (free; the filters above only gave a window)
  if (FREE_SEARCH) {
    const picked = Object.values(sel.lanes).flat();
    const dates = await videoDates(L, picked.map((v) => v.videoId));
    for (const v of picked) { const d = dates.get(v.videoId); if (d) { v.ageDays = d.ageDays; v.age = d.age; v.uploaded = d.date; } }
    job.log(`exact dates for ${dates.size} of ${picked.length} listed videos`);
    // a "latest" news ask has no use for a report more than a year old (the search could not tell; the exact date can)
    if (type === 'news' && parse.recency === 'latest') for (const [t, l] of Object.entries(sel.lanes)) sel.lanes[t] = l.filter((v) => { if (v.ageDays != null && v.ageDays > 365) { v.drop = 'too old for a latest ask'; return false; } return true; });
  }
  const slim = (v) => ({ videoId: v.videoId, title: v.title, channel: v.channel, verified: v.verified, length: v.length, sec: v.sec, age: v.age, ageDays: v.ageDays, uploaded: v.uploaded || null, views: v.views, score: v.s?.score ?? null, rank: v.rank ?? null, type: v.s?.type ?? null, m: v.s?.m ?? null, drop: v.drop, via: v.via.slice(0, 3) });
  const readList = Object.entries(sel.lanes).flatMap(([t, l]) => l.map((v) => ({ ...slim(v), lane: t })));
  if (readList.length < P.readMin) throw new Stop('not_found', `only ${readList.length} usable videos after screening (need ${P.readMin} for a ${type} ask)`);
  const coverage = caseFile.milestones.map((m) => ({ id: m.id, date: m.date, what: m.what, check: m.check, videos: readList.filter((v) => v.m === m.id).length }));

  // save the case only now (a healthy run about named people)
  if (P.caseFile && mainKeys.length) writeJson(path.join(CASES, priorFile || `${mainKeys.join('_')}.json`), { ...caseFile, mainKeys, updated: today, facts: known.slice(-80), channelIds: [...new Set([...matchedChannels, ...(prior?.channelIds || [])])], readIds: [...new Set([...savedIds, ...readList.map((v) => v.videoId)])], videos: [...pool.values()].filter((v) => !v.drop).map(({ s, drop, via, rank, ...v }) => v).slice(0, 200) });

  return {
    // "safe footage only" rejects clips, so it needs his own safety words (Dec 12: the model switched it on for a Diddy ask that never said so)
    type, recency: parse.recency, safeOnly: !!parse.safe_only && SAFE_WORDS.test(ask), loopSeconds: Number(parse.loop_seconds) || 0, clipCount: Number(parse.clip_count) || 0, subject,
    parse, confirm, plan: { chosen_event: plan.chosen_event, line_for_client: plan.line_for_client, wants: plan.wants, trusted_channels: plan.trusted_channels, unrelated_traps: plan.unrelated_traps },
    case: caseFile, reusedCase: priorFile, newsRead, queries: queries.map(({ key, ...q }) => q), readList, coverage, all: [...pool.values()].map(slim),
    funnel: { type, searches: stats.searches, failedSearches: stats.failed, found: pool.size, read: readList.length, dropped: sel.dropped, milestones: coverage.length, milestonesWithVideo: coverage.filter((c) => c.videos).length },
  };
}

/**
 * "Find the original": the pasted video -> searches on its title -> thumbnails of the best candidates checked side by side
 * (same footage? watermark/logo/overlay?) -> ranked links. No transcripts, no downloads.
 */
async function researchOriginal(job, parse) {
  const { L, ask } = job;
  const srcId = videoIdOf(ask) || videoIdOf(job.context);
  if (!srcId) throw new Stop('not_found', 'no YouTube link in the request to find the original of');
  let meta = {};
  try { const r = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${srcId}&format=json`, { signal: AbortSignal.timeout(15000) }); if (r.ok) meta = await r.json(); } catch {}
  job.log('source:', srcId, '|', meta.title, '|', meta.author_name);
  const seen = new Map(); const queries = [];
  const search = async (q) => {
    if (!q || queries.includes(norm(q))) return; queries.push(norm(q));
    const j = await webSearch(L, 'search', q);
    for (const r of j?.results || []) if (r.videoId && r.videoId !== srcId && !seen.has(r.videoId) && !OWN_CHANNEL.test(r.channelTitle || '')) seen.set(r.videoId, { videoId: r.videoId, title: r.title, channel: r.channelTitle, verified: !!r.channelVerified, length: r.lengthText || '', sec: secs(r.lengthText), age: r.publishedTimeText || '', ageDays: ageDays(r.publishedTimeText), views: r.viewCountText || '' });
  };
  const words = norm(meta.title || '').split(' ').filter((w) => w.length > 2 && !/^(the|and|for|with|video|full|new|watch|exclusive)$/.test(w));
  const q = await askJson(L, { stage: 'plan', effort: 'low', maxTokens: 1500,
    system: 'You find the ORIGINAL upload of a video that was re-uploaded with a watermark. Write 3 short YouTube searches (3-7 words) the original uploader (police department, news station, the artist, the event) would use as a title. Return JSON {"queries":["..."],"who_likely_filmed":"..."}',
    user: `HIS REQUEST: ${ask}\nPASTED VIDEO: "${meta.title || '?'}" by ${meta.author_name || '?'}\nNAMES: ${JSON.stringify(parse.names)}` });
  for (const s of [words.slice(0, 7).join(' '), ...(q.queries || []).slice(0, 3)]) await search(s);
  if (!seen.size) throw new Stop('not_found', 'no candidate uploads found for the pasted video');
  // Dec 11 fix: a candidate whose title copies the watermarked upload is almost always another re-upload, so title likeness
  // is NOT rewarded. Each title is judged for being the SOURCE (police/court release, news station, the artist's own channel,
  // the full unedited video) versus a re-upload, reaction or commentary; reaction channels are pushed down in code too.
  const REACT = /\b(react|reacts|reaction|reacting|reactz|live ?stream|breakdown|re-?upload)\b/i;
  const all = [...seen.values()];
  const src = await askJson(L, { stage: 'screen', effort: 'medium', maxTokens: 5000,
    system: `You find the ORIGINAL SOURCE of a video for ${HOST}. The pasted video is a re-upload with a watermark. FIRST check each result is about the SAME moment the pasted video shows (same event, same footage). A result about anything else (a music video when the pasted video is not one, an interview, a different arrest or a different day) is kind "unrelated" with source 0, however official its channel is. For the results about the same moment, decide how likely each is the original source: footage released by police, a court or an agency; a TV station or news outlet's own report that carries that footage; the artist's own channel; or the full unedited video. Re-uploads that copy the pasted title, reaction channels, commentary and compilations are NOT sources.
Return JSON {"items":[{"id":"video id","source":0,"kind":"police_or_court|news|artist|full_video|reupload|reaction|commentary|unrelated|other"}]} with one item for every id; source is 0-10.`,
    user: `PASTED: "${meta.title}" by ${meta.author_name}\nLIKELY FILMED BY: ${q.who_likely_filmed}\n\nRESULTS (id|title|channel|length|age):\n${all.map(row).join('\n')}` });
  for (const x of src.items || []) { const v = seen.get(x.id); if (v) Object.assign(v, { source: Number(x.source) || 0, kind: x.kind }); }
  const srcKey = norm(meta.title || '').replace(/ /g, '').slice(0, 40);
  for (const v of all) { v.react = REACT.test(`${v.title} ${v.channel}`); v.copiesTitle = !!srcKey && norm(v.title).replace(/ /g, '').includes(srcKey); }
  const pre = (v) => (v.source || 0) - (v.react ? 4 : 0) - (v.copiesTitle && !v.verified ? 2 : 0) + (v.verified ? 1 : 0);
  // Dec 11 (service tests): 8 thumbnails missed the bodycam uploads when the screen over-rated music videos, and 12 missed them
  // when it under-rated them (it calls clean bodycam channels "reuploads"): the title screen only orders; the thumbnails decide.
  // Check up to 30 (batches of 6, 3 at a time; about $0.0002 a batch), never the unrelated ones
  const cands = all.filter((v) => v.kind !== 'unrelated').sort((a, b) => pre(b) - pre(a) || (b.sec || 0) - (a.sec || 0)).slice(0, 30);
  if (!cands.length) throw new Stop('not_found', 'every result was about something else than the pasted video');
  const thumb = async (id) => { try { const r = await fetch(`https://i.ytimg.com/vi/${id}/hqdefault.jpg`, { signal: AbortSignal.timeout(15000) }); return r.ok ? Buffer.from(await r.arrayBuffer()) : null; } catch { return null; } };
  const srcThumb = await thumb(srcId);
  const imgs = [];
  await runPool(cands, 6, async (c) => { c.thumb = await thumb(c.videoId); });
  for (const c of cands) if (c.thumb) imgs.push(c);
  const batches = []; for (let b = 0; b < imgs.length; b += 6) batches.push(imgs.slice(b, b + 6));
  await runPool(batches, 3, async (batch) => {
    const check = await askJson(L, { stage: 'judge', effort: 'medium', maxTokens: 3000, images: [srcThumb, ...batch.map((c) => c.thumb)].filter(Boolean).map((data) => ({ data })),
      system: `Image 1 is the thumbnail of a video he pasted (it has a watermark). Images 2..N are thumbnails of candidate uploads, in the order listed. For each candidate say if it looks like the SAME footage: the same scene, place and camera view, not just the same person (a mugshot, a press photo or a different scene of the same person is "no"); and whether its picture has a channel watermark, logo bug, big text overlay or reaction box. Thumbnails can be custom; judge carefully and say "unsure" when unsure.
Return JSON {"items":[{"n":2,"same_footage":"yes|no|unsure","watermark_or_overlay":"yes|no|unsure","note":"<=15 words"}]}`,
      user: `PASTED: "${meta.title}" by ${meta.author_name}\nCANDIDATES:\n${batch.map((c, i) => `${i + 2}. ${c.title} | ${c.channel}${c.verified ? ' (verified)' : ''} | ${c.length} | ${c.age}`).join('\n')}` });
    for (const x of check.items || []) { const c = batch[x.n - 2]; if (c) Object.assign(c, { same: x.same_footage, overlay: x.watermark_or_overlay, note: x.note }); }
  });
  // "full video": the re-uploads tell us how long the full thing is (median length of title copies / reactions);
  // a much shorter candidate is a cut-down, a much older one can't hold footage that only just leaked (audit Dec 11).
  const copyLens = all.filter((v) => (v.copiesTitle || v.react) && v.sec).map((v) => v.sec).sort((a, b) => a - b);
  const refLen = copyLens.length ? copyLens[Math.floor(copyLens.length / 2)] : 0;
  const copyAges = all.filter((v) => v.copiesTitle && v.ageDays != null).map((v) => v.ageDays);
  const oldestCopyAge = copyAges.length ? Math.max(...copyAges) : null; // days since the first copy went up
  const wantsFull = /\bfull\b/i.test(ask);
  const lenPts = (c) => (!wantsFull || !refLen || !c.sec ? 0 : c.sec >= 0.8 * refLen ? 2 : c.sec < 0.5 * refLen ? -2 : 0);
  const agePts = (c) => (oldestCopyAge != null && c.ageDays != null && c.ageDays > oldestCopyAge * 3 + 60 ? -3 : 0);
  const pts = (c) => pre(c) + (c.same === 'yes' ? 3 : c.same === 'unsure' ? 0 : -4) + (c.overlay === 'no' ? 2 : c.overlay === 'yes' ? -3 : 0) + lenPts(c) + agePts(c);
  const ranked = cands.map(({ thumb, ...c }) => ({ ...c, points: +pts(c).toFixed(2) })).sort((a, b) => b.points - a.points);
  return { type: 'original', recency: parse.recency, parse, source: { videoId: srcId, title: meta.title, channel: meta.author_name }, whoFilmed: q.who_likely_filmed, queries, candidates: ranked, readList: [], case: { title: meta.title, milestones: [], people: [] },
    screened: all.map((v) => ({ id: v.videoId, title: v.title, channel: v.channel, kind: v.kind || null, source: v.source ?? null, pre: pre(v) })).sort((a, b) => b.pre - a.pre),
    funnel: { type: 'original', searches: queries.length, found: seen.size, checked: imgs.length, likelyOriginals: ranked.filter((c) => c.same === 'yes').length } };
}

/** Use a finished v2 search (search.json) as this job's research, so later steps can be tested offline. */
export function importV2(file) {
  const r = readJson(file);
  if (!r?.readList) throw new Error('not a finished v2 search: ' + file);
  return {
    type: 'words', recency: 'any', importedFrom: file, parse: r.parse, confirm: r.read1, plan: r.plan,
    case: { title: r.caseBuild?.title, latest: r.caseBuild?.latest, milestones: (r.caseBuild?.milestones || []).map((m, i) => ({ ...m, id: mid(m.id) || `m${i + 1}` })), connected_people: r.caseBuild?.connected_people || [], people: r.read1?.people || [] },
    readList: r.readList.map((v) => ({ ...v, sec: secs(v.length), ageDays: ageDays(v.age), m: mid(v.m) })), coverage: r.coverage, queries: r.queries,
    funnel: { imported: true, found: r.found, read: r.readList.length },
  };
}
