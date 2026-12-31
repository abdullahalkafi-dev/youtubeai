// Step 5: choose the clips that play WITH THEIR OWN SOUND, before the voice is made, so the narration can lead into them.
// Every speaking clip is transcribed with word times (from the full source video when we still have it, so a sentence that
// the search cut off can be completed). Sol picks whole sentences, writes the short line the host says before the clip, and
// a second, independent check throws out weak, unclear or risky picks.
import fs from 'node:fs';
import path from 'node:path';
import { estimateSeconds } from './voice.mjs';
import { sameStory } from './footage.mjs';
import { isHost, hostClip, subjectsOf } from '../topics.mjs';
import { askJson, transcribe, numbersIn, readJson, sh, sha1, pool, CFG, CapError } from '../lib.mjs';
import { r2Link, r2Size, sourceKey } from '../r2.mjs';

// AUDIT=manual: the developer reads the choice instead of a second paid check
const MANUAL = process.env.AUDIT === 'manual';
export const SOUND = { share: Number(process.env.CLIP_SHARE || 0.24), maxShare: 0.33, min: 4, max: 24, maxClips: 44, before: 7, after: 14, bridgeWords: 18, perVideo: 2 };

/** Join Whisper words into sentences, using the punctuation of the full text. A pause over 0.9 s also ends a sentence. */
export function sentences(tr) {
  const tokens = String(tr.text).split(/\s+/).filter(Boolean);
  const norm = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const out = []; let cur = null, t = 0;
  for (const [i, w] of tr.words.entries()) {
    let tok = w.w;
    for (let k = t; k < Math.min(tokens.length, t + 5); k++) if (norm(tokens[k]) === norm(w.w)) { tok = tokens[k]; t = k + 1; break; }
    if (!cur) cur = { words: [], s: w.s };
    const before = cur.words[cur.words.length - 1];
    if (/^S\b/.test(w.w) && before?.w === 'U') { before.w = 'U.S.'; before.e = w.e; continue; } // Whisper splits "U.S."
    cur.words.push({ w: tok, s: w.s, e: w.e });
    const gap = (tr.words[i + 1]?.s ?? 1e9) - w.e;
    if (/[.?!]["”’)]?$/.test(tok) || gap > 0.9) { out.push(cur); cur = null; }
  }
  if (cur) out.push(cur);
  return out.map((x, i) => ({ i: i + 1, s: x.words[0].s, e: x.words[x.words.length - 1].e, text: x.words.map((y) => y.w).join(' '), words: x.words }));
}

/** The widest piece of video we can use around a clip: the cached source when it is still there, else the clip's own file. */
export function sourceWindow(clip) {
  const src = ['src.mp4', 'hd.mp4'].map((f) => path.join(CFG.footageCache, `v_${clip.videoId}`, f)).find((f) => fs.existsSync(f));
  if (clip.end > clip.start && src) { const from = Math.max(0, clip.start - SOUND.before); return { file: src, from, len: clip.end - from + SOUND.after }; }
  return { file: clip.file, from: 0, len: clip.seconds };
}

/** Cut one piece out of a file or a storage link into its own small file. True when it worked. */
async function cutPiece(src, from, len, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const r = await sh('nice', ['-n', '19', 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-ss', from.toFixed(3), '-t', len.toFixed(3), '-i', src, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-f', 'mp4', `${file}.part`], { timeoutMs: 5 * 60_000 });
  if (r.code !== 0) { fs.rmSync(`${file}.part`, { force: true }); return false; }
  fs.renameSync(`${file}.part`, file); return true;
}

/** Like sourceWindow, but when the full video already left the server, the piece is read out of our storage (no full download). */
export async function storedWindow(clip) {
  const w = sourceWindow(clip);
  if (w.file !== clip.file || !(clip.end > clip.start) || !clip.videoId) return w;
  let key = null; for (const f of ['src.mp4', 'hd.mp4']) if (!key && await r2Size(sourceKey(clip.videoId, f))) key = sourceKey(clip.videoId, f);
  if (!key) return w;
  const from = Math.max(0, clip.start - SOUND.before), len = clip.end - from + SOUND.after;
  const file = path.join(CFG.root, 'work', 'windows', `${clip.videoId}_${Math.round(from * 10)}_${Math.round(len * 10)}.mp4`);
  if (!fs.existsSync(file) && !await cutPiece(r2Link(key), from, len, file)) return w;
  return { file, from: 0, len };
}

/** The chosen moments get their own small files in the job folder: full videos leave the server after a day, the video must still render later. */
export async function ownSound(job, sound) {
  for (const s of sound) {
    if (s.file.startsWith(job.dir)) continue;
    const from = Math.max(0, s.in - 2), file = path.join(job.dir, 'sound', `${sha1(`${s.file}#${s.in}`).slice(0, 12)}.mp4`);
    if (!fs.existsSync(file) && !await cutPiece(s.file, from, s.out - from + 2, file)) { job.warn(`the sound clip after ${s.after} stays in ${s.file} (own copy failed)`); continue; }
    Object.assign(s, { file, in: +(s.in - from).toFixed(3), out: +(s.out - from).toFixed(3) });
  }
}

async function hear(job, clip) {
  const w = await storedWindow(clip); const dir = job.sub('speech');
  const f = path.join(dir, clip.key.replace(/\W/g, '_') + '.m4a');
  const saved = f + '.json';
  if (fs.existsSync(saved)) return JSON.parse(fs.readFileSync(saved, 'utf8'));
  const r = await sh('nice', ['-n', '19', 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-ss', w.from.toFixed(2), '-t', w.len.toFixed(2), '-i', w.file, '-vn', '-ac', '1', '-c:a', 'aac', f], { timeoutMs: 5 * 60_000 });
  if (r.code !== 0) return null;
  // no hint: with the title as a hint Whisper often writes the title down and drops what is really said
  const tr = await transcribe(job.L, f, { stage: 'hear' });
  const out = { file: w.file, from: w.from, len: w.len, sentences: sentences(tr) };
  fs.writeFileSync(saved, JSON.stringify(out)); fs.rmSync(f, { force: true });
  return out;
}

const SYSTEM = `You are the senior editor of "Unique Mecca Audio", a documentary-style YouTube channel. The host (62, served 26 years
federal) narrates; his voice is a clone reading the script below. At chosen moments his voice STOPS and a real clip plays WITH
ITS OWN SOUND. You choose those moments and write the short line the host says to lead into each one.

You get the script as numbered units, and speaking clips with numbered sentences.

Choose clips ("sound"):
- Total about {TARGET} seconds, spread over the whole video; the first one within the first 3 or 4 units. {COUNT} clips is about right.
- Never a report about another holiday, date or event than the script talks about (a Thanksgiving report in a Christmas video is wrong).
- 6 to 20 seconds each. Give the first and last sentence number: start where a thought starts and end where it ends. It must be
  understandable without anything else. Skip rambling, crosstalk, half sentences, ads, song lyrics.
- Best: the main person's own words, a judge, lawyer, witness, officer or family member, a reporter stating the key fact, a former
  prisoner describing what the host is talking about. It must add something the narration does not already say word for word.
- It must follow naturally from the unit it is placed after ("after"). Never place one after a [JEWEL] unit, never two after the same unit
  and leave at least two units between clips.
- Fewer is right when the material is weak. Never pad.
Lead-in ("lead"): one line the host says right before the clip, at most ${SOUND.bridgeWords} words, plain spoken American English in his voice
("Listen to how the judge put it." / "Here's Fredo, in his own words."). It tells the viewer who is about to speak, or why to listen.
- Only facts you can see in the clip data. The title says who a video is ABOUT, not who talks: podcast hosts, lawyers and reporters talk about them. Name the speaker
  ONLY when the picture description names that person, or the words make it certain; otherwise say what they are ("a reporter
  on the case", "a man who lived it"). No new claims, no numbers, nothing about the host's own life.
"react" is optional and usually empty: at most 12 words the host says right after the clip, only when the next unit would feel abrupt.
"label": the name label on screen for the speaker, "" when not certain (e.g. "Fredo Bang" or "News report").
Clips marked THE MAIN PERSON THEMSELF come first: use every good one before any other voice.
Interviews where the main people talk are the most valuable clips: use them whenever they fit, also when the talk is about the case, the streets or the music.
The only clips to leave out: a person with a pending case clearly admits the very crime they are charged with, or the clip is about sex with minors. Set "risk" to "none", "low" or
"high"; high ones are not used.
"missing": only when good material is far short of the target: up to 2 more searches {"type":"words|news","ask":"..."} that would find real voices for this script.

Answer with JSON only: {"sound":[{"after":"u4","clip":"k3","from":2,"to":4,"lead":"...","react":"","label":"","risk":"none","why":"..."}],"missing":[]}`;

const CRITIC = `You are a strict second editor. For each planned moment you get what the host says before, his lead-in, the exact words of the clip,
and what he says after. Score 0-10 how good this moment is for the viewer: does the clip start and end on a complete thought, is it understandable, does it
really fit this point of the story, is the lead-in true for this clip? 7 = good, 5 = weak, below 5 = remove. "risk" high only when a person with an open case
clearly admits the very crime they are charged with, or the clip is about sex with minors.
A moment that mostly repeats the facts of an earlier moment scores below 5.
"fix": single words the captions got wrong, only when the script, the title or a well-known name makes the right spelling certain (one spelling per name in all moments).
If only the lead-in is wrong, give a corrected "lead" (at most ${SOUND.bridgeWords} words, no new facts). JSON only:
{"moments":[{"id":1,"score":0,"risk":"none|low|high","lead":"","fix":[{"from":"","to":""}],"why":""}]}`;

const words = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;

/** Keep only choices that hold up in code: known ids, whole sentences, lengths, spacing, share, grounded lead-ins. */
export function checkSound(units, cat, raw, narration) {
  const fixes = []; const order = new Map(units.map((u, i) => [u.id, i])); const byK = new Map(cat.map((x) => [x.k, x]));
  const budget = (narration * SOUND.maxShare) / (1 - SOUND.maxShare);
  const scriptNums = new Set(numbersIn(units.map((u) => u.text).join(' ')));
  const out = []; let total = 0; const used = new Set(); const perVideo = {};
  for (const s of [...(raw.sound || [])].sort((a, b) => (order.get(a.after) ?? 1e9) - (order.get(b.after) ?? 1e9))) {
    const x = byK.get(s.clip); let at = order.get(s.after);
    const no = (why) => fixes.push(`sound ${s.clip} after ${s.after}: ${why}`);
    if (!x || at == null) { no('unknown id'); continue; }
    if (s.risk === 'high') { no('held back, high risk: ' + (s.why || '')); continue; }
    if (units[at].jewel) at -= 1; // a jewel closes its section: the clip goes before it
    if (at < 0 || units[at].jewel) { no('no place beside a jewel'); continue; }
    const list = x.heard.sentences; const a = list.find((y) => y.i === Number(s.from)), b = list.find((y) => y.i === Number(s.to));
    if (!a || !b || b.i < a.i) { no('unknown sentences'); continue; }
    if (b.i === list.length && !/[.?!]["”’)]?$/.test(b.text)) { no('the last sentence is not complete in our copy'); continue; }
    const len = b.e - a.s;
    if (len < SOUND.min || len > SOUND.max) { no(`${len.toFixed(1)} s long`); continue; }
    const twice = raw.manual ? out.some((o) => o.key === x.clip.key && o.in < x.heard.from + b.e && o.out > x.heard.from + a.s) : used.has(x.clip.key) || (perVideo[x.clip.videoId] || 0) >= SOUND.perVideo;
    if (twice) { no('same clip or video again'); continue; }
    if (out.length && at - out[out.length - 1].at < 2) { no('too close to the clip before'); continue; }
    if (total + len > budget) { no('over the share of clips with sound'); continue; }
    const text = list.slice(a.i - 1, b.i).map((y) => y.text).join(' ');
    const clipNums = new Set(numbersIn(`${text} ${x.clip.title}`));
    const say = (t, max) => { const v = String(t || '').trim(); return v && words(v) <= max && numbersIn(v).every((n) => scriptNums.has(n) || clipNums.has(n) || Number(n) <= 2) ? v : ''; };
    // small air around the words, never into the neighbour's word
    const prev = list[a.i - 2]?.e ?? 0, next = list[b.i]?.s ?? x.heard.len;
    const inPt = Math.max(0, a.s - Math.min(0.18, Math.max(0.03, (a.s - prev) / 2))), outPt = Math.min(x.heard.len, b.e + Math.min(0.35, Math.max(0.05, (next - b.e) / 2)));
    used.add(x.clip.key); perVideo[x.clip.videoId] = (perVideo[x.clip.videoId] || 0) + 1; total += outPt - inPt;
    out.push({ after: units[at].id, at, key: x.clip.key, file: x.heard.file, in: +(x.heard.from + inPt).toFixed(3), out: +(x.heard.from + outPt).toFixed(3), seconds: +(outPt - inPt).toFixed(3), lead: say(s.lead, SOUND.bridgeWords + 4), react: say(s.react, 14), label: String(s.label || '').slice(0, 40), text, words: list.slice(a.i - 1, b.i).flatMap((y) => y.words).map((w) => ({ w: w.w, s: +(w.s - inPt).toFixed(2), e: +(w.e - inPt).toFixed(2) })), channel: x.clip.channel, title: x.clip.title, videoId: x.clip.videoId, risk: s.risk || 'none', why: String(s.why || '').slice(0, 200) });
  }
  return { sound: out, seconds: total, fixes };
}

/** SOUND_KEEP_VOICE=1: the voice is already recorded. Moments chosen before stay exactly as they were; new ones get no
 *  lead-in or reaction, so every recorded section still has the same text. */
export function keepRecorded(units, before, now, budget = Infinity) {
  const order = new Map(units.map((u, i) => [u.id, i]));
  const out = before.filter((s) => order.has(s.after)).map((s) => ({ ...s, at: order.get(s.after) }));
  let total = out.reduce((n, s) => n + s.seconds, 0);
  for (const s of now) {
    if (out.some((o) => Math.abs(o.at - s.at) < 2 || (o.key === s.key && o.in < s.out && o.out > s.in)) || total + s.seconds > budget) continue;
    out.push({ ...s, lead: '', react: '' }); total += s.seconds;
  }
  return out.sort((a, b) => a.at - b.at);
}

export async function chooseSound(job, parsed, plan, pools, looks, { last = false } = {}) {
  const units = parsed.sections.flatMap((s) => s.items.filter((i) => i.t === 'say').map((i) => ({ id: i.id, text: i.text, jewel: i.jewel, section: s.n })));
  const narration = estimateSeconds(parsed);
  // pick.json in the job folder = the developer's own choice: { "sound": [{ "after", "key", "from", "to", "lead", "label" }] }
  const pick = readJson(job.file('pick')); const picked = new Set((pick?.sound || []).map((s) => s.key));
  const subjects = subjectsOf(plan.story?.people);
  // the person the video is about, speaking for themself
  const own = (c) => c.who === 'main' && subjects.some((p) => sameStory(`${c.title} ${c.speaker}`, [p]));
  const all = [...new Map(Object.values(pools).flat().map((c) => [c.key, c])).values()]
    .filter((c) => ['words', 'news'].includes(c.needType) && looks[c.key] && looks[c.key].quality >= 4 && c.who !== 'commentator' && c.who !== 'song' && !hostClip(c, looks[c.key]))
    .filter((c) => !picked.size || picked.has(c.key))
    .sort((a, b) => Number(own(b)) - Number(own(a)) || Number(b.strong) - Number(a.strong)).slice(0, SOUND.maxClips);
  job.progress(`listening to ${all.length} speaking clips`);
  const heard = await pool(all, 4, (c) => hear(job, c));
  const capped = heard.find((h) => /cost cap/.test(h?.error || '')); if (capped) throw new CapError(capped.error);
  const cat = all.map((clip, i) => ({ k: `k${i + 1}`, clip, heard: heard[i] })).filter((x) => x.heard?.sentences?.length);
  if (!cat.length) { job.warn('no speaking clips at all: the video is narration only'); return { sound: [], missing: [], funnel: { sound: 0 } }; }
  const target = Math.round((narration * SOUND.share) / (1 - SOUND.share));
  const user = [`TITLE: ${parsed.title}`, `Narration is about ${narration} s.`, '', 'SCRIPT'];
  for (const s of parsed.sections) { user.push(`## ${s.n}. ${s.title}`); for (const u of units.filter((x) => x.section === s.n)) user.push(`${u.id}${u.jewel ? ' [JEWEL]' : ''}: ${u.text}`); }
  user.push('', 'SPEAKING CLIPS');
  for (const { k, clip: c, heard: h } of cat) {
    user.push(`${k} | video: "${c.title}" by ${c.channel || '?'} | speaker (from the search, may be wrong): ${c.speaker || '?'} | kind: ${c.who || '?'}${own(c) ? ' | THE MAIN PERSON THEMSELF' : ''} | picture: ${looks[c.key].shows} | note: ${c.note.slice(0, 160)}`);
    for (const x of h.sentences) user.push(`   ${x.i}. (${(x.e - x.s).toFixed(1)}s) ${x.text}`);
  }
  const system = SYSTEM.replace('{TARGET}', String(target)).replace('{COUNT}', `${Math.max(3, Math.round(target / 15))} to ${Math.max(4, Math.round(target / 11))}`);
  const kOf = new Map(cat.map((x) => [x.clip.key, x.k]));
  const raw = pick ? { manual: true, sound: pick.sound.map((s) => ({ ...s, clip: kOf.get(s.key) })) } : await askJson(job.L, { stage: 'choose', system, user: user.join('\n'), effort: 'high', maxTokens: 40000 });
  const first = checkSound(units, cat, raw, narration);
  for (const f of first.fixes) job.log('choose fix:', f);
  let sound = first.sound;
  const prev = process.env.SOUND_KEEP_VOICE === '1' && fs.existsSync(path.join(job.dir, 'audio')) ? readJson(job.file('choose')) || readJson(job.file('choose.prev')) : null;
  if (sound.length && !MANUAL) {
    const idx = new Map(units.map((u, i) => [u.id, i]));
    const ans = await askJson(job.L, { stage: 'critic', system: CRITIC, effort: 'medium', maxTokens: 12000, user: sound.map((s, i) => `MOMENT ${i + 1}\nHOST BEFORE: ${units[idx.get(s.after)].text}\nLEAD-IN: ${s.lead || '(none)'}\nCLIP (${s.seconds.toFixed(0)}s, "${s.title}" by ${s.channel}, label "${s.label}"): ${s.text}\nHOST AFTER: ${s.react ? s.react + ' ' : ''}${units[idx.get(s.after) + 1]?.text || '(end)'}`).join('\n\n') });
    sound = sound.filter((s, i) => {
      const m = (ans.moments || []).find((x) => Number(x.id) === i + 1); if (!m) return true;
      s.score = Number(m.score) || 0;
      if (m.lead && words(m.lead) <= SOUND.bridgeWords + 4 && !numbersIn(m.lead).some((n) => Number(n) > 2)) s.lead = String(m.lead).trim();
      for (const f of Array.isArray(m.fix) ? m.fix : []) if (/^[\p{L}'’.-]{3,}$/u.test(f?.from || '') && /^[\p{L}'’.-]{3,}$/u.test(f?.to || '')) for (const w of s.words) if (w.w.replace(/[^\p{L}'’-]/gu, '') === f.from) w.w = w.w.replace(f.from, f.to);
      if (m.risk === 'high' || s.score < 6) { job.log(`critic removed the clip after ${s.after}: score ${s.score}, risk ${m.risk}: ${m.why}`); return false; }
      return true;
    });
  }
  if (prev?.sound) {
    const kept = prev.sound.filter((s) => {
      const ok = fs.existsSync(s.file) && !isHost(`${s.title} ${s.channel} ${s.label}`);
      if (!ok) job.warn(`the recorded clip after ${s.after} cannot be kept (file gone or about the host): that section's voice may be made again`);
      return ok;
    });
    sound = keepRecorded(units, kept, sound, (narration * SOUND.maxShare) / (1 - SOUND.maxShare));
    job.log(`choose: voice already recorded, ${kept.length} earlier clips kept, ${sound.length - kept.length} new ones without a lead-in`);
  }
  await ownSound(job, sound);
  const seconds = sound.reduce((n, s) => n + s.seconds, 0); const share = +(seconds / (narration + seconds)).toFixed(3);
  const missing = !last && share < 0.17 ? (raw.missing || []).filter((m) => m?.ask && ['words', 'news'].includes(m.type) && !isHost(m.ask)).slice(0, 2).map((m, i) => ({ id: `x${i + 1}`, type: m.type, ask: String(m.ask) })) : [];
  job.log(`choose: ${sound.length} clips with sound, ${Math.round(seconds)} s (${Math.round(share * 100)}%)${missing.length ? `, searching for ${missing.length} more` : ''}`);
  for (const s of sound) job.log(`  after ${s.after} [${s.score}] ${s.seconds.toFixed(0)}s ${s.label || s.channel}: "${s.lead}" -> ${s.text.slice(0, 110)}`);
  if (last && share < 0.15) job.warn(`clips with sound are only ${Math.round(share * 100)}%`);
  return { sound, missing, share, funnel: { listened: cat.length, sound: sound.length, share } };
}
