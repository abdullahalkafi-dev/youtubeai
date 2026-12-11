// Step 2 READ (words and news asks): transcripts of the reading list -> GLM finds moments -> code checks every quote is really
// in the transcript. Dec 11: every lane gets read slots (a fixed lane order + a cap left all songs unread, doc 16 #7),
// the match scale is calibrated (doc 16 #8), milestone ids are normalised, and videos whose title promised a lot but whose
// words gave nothing are listed (title-screen feedback, doc 16 #3).
import { askJson, captions, pool, norm, fmtT, mid } from './lib.mjs';

const CHUNK = 45000; // characters per reading part
const READ_SLOTS = {
  words: { first_hand: 16, court_police: 7, news: 5, music: 5, other_podcast: 6, commentary: 1 },
  news: { news: 7, court_police: 2, first_hand: 2, other_podcast: 1 },
};

/** True when most words of the quote appear in the transcript near the moment. */
export function quoteFound(caps, m) {
  const words = norm(m.quote).split(' ').filter((w) => w.length > 2);
  if (words.length < 3) return false;
  const near = new Set(norm(caps.filter((c) => c.t >= m.start - 20 && c.t <= m.end + 20).map((c) => c.text).join(' ')).split(' '));
  return words.filter((w) => near.has(w)).length / words.length >= 0.6;
}

/** Reading list with per-lane slots, best first inside each lane; unused slots go to the best videos left. */
export function readOrder(readList, type, max) {
  const slots = READ_SLOTS[type] || READ_SLOTS.words;
  const byLane = {};
  for (const v of [...readList].sort((a, b) => (b.rank ?? b.score ?? 0) - (a.rank ?? a.score ?? 0))) (byLane[v.lane] ??= []).push(v);
  const out = [];
  for (const [lane, n] of Object.entries(slots)) out.push(...(byLane[lane] || []).slice(0, n));
  const rest = readList.filter((v) => !out.includes(v)).sort((a, b) => (b.rank ?? b.score ?? 0) - (a.rank ?? a.score ?? 0));
  return [...out, ...rest].slice(0, max);
}

export async function read(job, research) {
  const { L, ask } = job;
  const type = research.type || 'words';
  const max = Number(process.env.READ_MAX || (type === 'news' ? 10 : 40));
  const c = research.case;
  const people = (c.people || []).map((p) => `${p.name}${p.is_main ? ' (MAIN)' : ''} aka ${(p.aliases || []).join(', ')}`).join('; ') || '-';
  const connected = (c.connected_people || []).map((p) => `${p.name} (${p.role})`).join('; ') || '-';
  const milestones = (c.milestones || []).map((m) => `${m.id} ${m.date} ${m.what}`).join('\n') || '-';
  const list = readOrder(research.readList, type, max);

  const want = type === 'news'
    ? `He wants NEWS REPORTS that explain the story${research.recency === 'latest' ? ', the latest development first' : ''}. A reporter or anchor explaining the facts, court or police video, and the people's own statements are all good. A YouTuber's opinion is not.`
    : 'He wants the PEOPLE THEMSELVES talking (or court/police/news footage of the case). A commentator retelling the story is NOT what he wants unless he is playing the original clip (then name the original speaker).';
  const system = `You read the transcript of ONE YouTube video for a commentary host who plays real clips behind him while he talks.
${want}
Auto-captions mangle names and slang ("mo three", "yellow b"), so judge by meaning.
Rules for a moment:
- 10 to 120 seconds, one continuous stretch, the times in brackets are seconds.
- Trim tight: start at the first word of the useful statement (skip an interviewer's long question unless the answer makes no sense without it), end when that thought ends. No intros, ads, "subscribe", or host chatter.
- The quote is copied word for word from the transcript (the key 10-30 words).
- speaker_is: main = a main person from the list speaking themselves; connected = a connected person (family, lawyer, witness...); reporter = news anchor or reporter; court = judge, lawyer or witness in a courtroom; event = bodycam, police, surveillance or phone video of the event itself; commentator = a YouTuber or host retelling or reacting; song = lyrics of a song; unclear.
- match 0-10 = how well it gives what HIS REQUEST asks for. Use the whole scale: 10 = exactly what he asked for, could not be better; 7-8 = good and on point; 5-6 = related but partial; below 5 = weak. Most moments are 5-8; give 9-10 to very few.
- standalone 0-10: would the clip make sense to a viewer with no extra context.
- milestone: a case milestone id like "m3", or null.
- If nothing fits, return an empty list. Do not stretch weak matches.
Return JSON {"moments":[{"start":0,"end":0,"speaker":"name or role","speaker_is":"main|connected|reporter|court|event|commentator|song|unclear","quote":"...","what":"<=20 words: what is said or shown","milestone":null,"match":0,"standalone":0}]}`;

  const stats = { videos: list.length, noCaptions: 0, offline: 0, parts: 0, moments: 0, quoteMissing: 0, tooShortOrLong: 0, fromStore: 0 };
  const titleMisses = [];
  let done = 0;
  const results = await pool(list, 4, async (v) => {
    const caps = await captions(L, v.videoId);
    if (caps === undefined) { stats.offline++; return { videoId: v.videoId, status: 'transcript not available' }; }
    if (!caps) { stats.noCaptions++; return { videoId: v.videoId, status: 'no captions' }; }
    const lines = caps.map((x) => `[${Math.round(x.t)}] ${x.text}`);
    const parts = []; let cur = '';
    for (const l of lines) { if (cur.length + l.length > CHUNK && cur) { parts.push(cur); cur = ''; } cur += l + '\n'; }
    if (cur) parts.push(cur);
    const found = [];
    for (const [i, text] of parts.entries()) {
      stats.parts++;
      try {
        const o = await askJson(L, { stage: 'read', effort: 'medium', maxTokens: 6000, system,
          user: `HIS REQUEST: ${ask}\nPEOPLE: ${people}\nCONNECTED: ${connected}\nCASE MILESTONES:\n${milestones}\n\nVIDEO: ${v.title} | ${v.channel} | ${v.length} | ${v.age}${parts.length > 1 ? ` | part ${i + 1} of ${parts.length}` : ''}\nTRANSCRIPT:\n${text}` });
        for (const m of o.moments || []) {
          const len = m.end - m.start;
          if (!(len >= 8 && len <= 150)) { stats.tooShortOrLong++; continue; }
          if (!quoteFound(caps, m)) { stats.quoteMissing++; continue; }
          found.push({ ...m, milestone: mid(m.milestone), videoId: v.videoId, title: v.title, channel: v.channel, verified: !!v.verified, age: v.age, ageDays: v.ageDays ?? null, lane: v.lane, videoScore: v.score });
        }
      } catch (e) { if (e.stop) throw e; job.warn(`read failed ${v.videoId} part ${i + 1}: ${e.message.slice(0, 100)}`); }
    }
    if ((v.score || 0) >= 8 && !found.some((m) => m.match >= 6)) titleMisses.push(`${v.videoId} "${v.title}" (${v.channel}) title ${v.score}, nothing usable inside`);
    stats.moments += found.length;
    job.progress(`read ${++done}/${list.length} videos, ${stats.moments} moments`);
    return { videoId: v.videoId, lane: v.lane, status: 'read', moments: found };
  });
  const moments = results.flatMap((r) => r?.moments || []);
  for (const t of titleMisses) job.log('title promised, words did not deliver:', t);
  const lanesRead = {}; for (const r of results) if (r?.status === 'read') lanesRead[r.lane] = (lanesRead[r.lane] || 0) + 1;
  job.log(`moments ${moments.length} from ${results.filter((r) => r?.status === 'read').length} videos | lanes read ${JSON.stringify(lanesRead)} | unavailable ${stats.offline} | no captions ${stats.noCaptions} | quote not found ${stats.quoteMissing}`);
  return { moments, videos: results.map((r) => ({ videoId: r?.videoId, lane: r?.lane, status: r?.status || r?.error, n: r?.moments?.length || 0 })), titleMisses, funnel: { ...stats, lanesRead, titleMisses: titleMisses.length }, sample: moments.slice(0, 3).map((m) => `${m.videoId} ${fmtT(m.start)} ${m.speaker}: ${m.quote}`) };
}
