// Step 6: the voice, made after the clips with sound are chosen, then the timeline of the whole video.
// ElevenLabs reads one whole section per call (natural flow) and returns the time of every character; the audio is then cut
// into units, so a clip with sound can sit between two sentences. Whisper listens to every section and a section that was
// read wrong is made again. "piper" is a free stand-in for tests only: a video with it is never delivered.
import fs from 'node:fs';
import path from 'node:path';
import { CFG, sh, writeJson, readJson, rel, pool, transcribe, sleep, CapError } from '../lib.mjs';
import { readWav, wavHeader } from '../render/wav.mjs';

export const GAP = { min: 0.95, max: 1.1, unit: 0.95, section: 1.7, beforeClip: 0.6, afterClip: 0.7, open: 0.3 };
// How he breathes, measured on his own videos (sentence pause 0.35 s typical, 0.7-1.2 s when a line has to land), a little calmer for
// narration. The voice model alone leaves 0.08 s between sentences.
export const BREATH = { sentence: 0.62, land: 0.88, run: 0.42, comma: 0.26, jewel: 0.2 };
// The words a little slower, same pitch (eleven_v4 ignores its speed setting; stage directions in brackets made him sound less like himself).
export const TEMPO = Number(process.env.VOICE_TEMPO || 0.94);
const EL = { base: 'https://api.elevenlabs.io/v1', model: process.env.ELEVENLABS_MODEL || 'eleven_v4', voice: process.env.ELEVENLABS_VOICE_ID || '', creditUsd: 0.00018, maxWer: 0.1, tries: 2, perChar: 0.5, cap: Number(process.env.VOICE_CREDIT_CAP || 4000) };

/** Text as the voice should read it (emoji, dashes, symbols). The captions keep the script's own text. */
export function speakable(text) {
  return String(text)
    .replace(/💎/gu, 'diamond')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/…/g, '...')
    .replace(/&/g, ' and ')
    .replace(/(\d)\s*%/g, '$1 percent')
    .replace(/[\p{Extended_Pictographic}\u{FE0F}]/gu, '')
    .replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/,\s*([.?!,])/g, '$1')
    .trim();
}

/** Seconds of quiet after word i of a unit (0 = leave it as spoken): a question or a short line after a long one gets time to
 *  land; short lines in a row ("That same bunk. That same door.") belong together and get a quick breath. */
export function pauseAfter(words, i, jewel = false) {
  if (i >= words.length - 1) return 0;
  const w = words[i].w; const more = jewel ? BREATH.jewel : 0;
  const start = words.slice(0, i).findLastIndex((x) => /[.?!]["”’)]?$/.test(x.w)) + 1;
  if (/[.?!]["”’)]?$/.test(w)) {
    const len = i - start + 1; const nextLen = words.slice(i + 1).findIndex((x) => /[.?!]["”’)]?$/.test(x.w)) + 1;
    if (/\?/.test(w)) return BREATH.land + more;
    if (len <= 5 && nextLen > 0 && nextLen <= 5) return BREATH.run + more;
    return (len <= 5 ? BREATH.land : BREATH.sentence) + more;
  }
  // a comma is a breath only between two real parts, not inside "twenty, thirty" or "yeah, man"
  if (/[,;:]$/.test(w)) { const next = words.slice(i + 1).findIndex((x) => /[,;:.?!]["”’)]?$/.test(x.w)); if (i - start + 1 >= 3 && next >= 2) return BREATH.comma; }
  return 0;
}

/** Give a unit its breaths: quiet is added in the gap between two words, later words move with it. pcm = 16-bit mono. */
export function breathe(pcm, rate, words, jewel = false) {
  const tone = quietLevel(pcm, rate); const parts = []; const out = words.map((w) => ({ ...w })); let from = 0, moved = 0;
  for (let i = 0; i < words.length - 1; i++) {
    const add = pauseAfter(words, i, jewel) - (words[i + 1].s - words[i].e);
    if (add > 0.03 && pauseAfter(words, i, jewel) > 0) {
      const cut = quietest(pcm, rate, words[i].e - 0.06, words[i + 1].s + 0.06);
      const a = Buffer.from(pcm.subarray(from, cut)); fadeEdges(a, rate, from > 0, true); parts.push(a, roomTone(Math.round(add * rate), tone)); from = cut; moved += add;
    }
    out[i + 1].s = +(words[i + 1].s + moved).toFixed(3); out[i + 1].e = +(words[i + 1].e + moved).toFixed(3);
  }
  const last = Buffer.from(pcm.subarray(from)); fadeEdges(last, rate, from > 0, false); parts.push(last);
  return { pcm: Buffer.concat(parts), words: out };
}
const level = (pcm, at, n) => { let e = 0; for (let k = 0; k < n; k++) e += pcm.readInt16LE((at + k) * 2) ** 2; return Math.sqrt(e / n); };
/** The quietest 12 ms between two moments: a pause is opened there, so no syllable is cut. Byte offset. */
function quietest(pcm, rate, from, to) {
  const n = Math.max(1, Math.round(0.012 * rate)); const last = pcm.length / 2 - n; let best = null;
  for (let at = Math.max(0, Math.round(from * rate)); at <= Math.min(last, Math.round(to * rate)); at += Math.max(1, n >> 2)) { const v = level(pcm, at, n); if (!best || v < best.v) best = { v, at }; }
  return Math.min(pcm.length, ((best?.at ?? Math.round(((from + to) / 2) * rate)) + (n >> 1)) * 2);
}
/** Loudness of the room between his words (the quietest tenth of the unit), kept very low. */
function quietLevel(pcm, rate) {
  const n = Math.max(1, Math.round(0.02 * rate)); const v = []; for (let at = 0; at + n <= pcm.length / 2; at += n) v.push(level(pcm, at, n));
  v.sort((a, b) => a - b); return Math.min(40, v[Math.floor(v.length * 0.1)] || 0);
}
/** Soft room noise instead of dead silence. */
function roomTone(samples, rms) {
  const b = Buffer.alloc(samples * 2); let y = 0;
  for (let k = 0; k < samples; k++) { y = 0.9 * y + (Math.random() * 2 - 1); b.writeInt16LE(Math.round(y * rms * 0.75), k * 2); }
  return b;
}
function fadeEdges(b, rate, head, tail) {
  const n = Math.min(Math.round(0.008 * rate), b.length >> 2);
  for (let k = 0; k < n; k++) { const g = k / n; if (head) b.writeInt16LE(Math.round(b.readInt16LE(k * 2) * g), k * 2); if (tail) { const q = b.length - 2 - k * 2; b.writeInt16LE(Math.round(b.readInt16LE(q) * g), q); } }
}
/** Every sentence on its own line: the model then ends each one instead of running into the next. */
export const blocks = (say) => say.replace(/([.?!]["')]?)\s+(?=["'A-Z0-9])/g, '$1\n\n');

/** The order of the whole video: script units, lead-in and react lines around each clip, pauses, section starts. */
export function sequence(parsed, sound = []) {
  const after = new Map(sound.map((s, i) => [s.after, { ...s, n: i + 1 }]));
  const out = [];
  for (const s of parsed.sections) {
    out.push({ t: 'section', n: s.n, title: s.title });
    for (const it of s.items) {
      if (it.t === 'pause') { out.push({ t: 'pause', seconds: it.seconds }); continue; }
      if (it.t !== 'say') continue;
      out.push({ t: 'say', id: it.id, text: it.text, section: s.n, jewel: !!it.jewel });
      const c = after.get(it.id);
      if (!c) continue;
      if (c.lead) out.push({ t: 'say', id: `lead${c.n}`, text: c.lead, section: s.n, added: true });
      out.push({ t: 'clip', n: c.n, seconds: c.seconds, section: s.n });
      if (c.react) out.push({ t: 'say', id: `react${c.n}`, text: c.react, section: s.n, added: true });
    }
  }
  return out;
}

/** Put every item on the clock. units: Map(id -> { seconds, gap }) (gap = the voice's own silence after the unit). */
export function layTimeline(seq, units) {
  const out = []; let t = GAP.open; let prev = null; let pause = 0; let sectionBreak = false;
  for (const it of seq) {
    if (it.t === 'pause') { pause = Math.max(pause, it.seconds); continue; }
    if (it.t === 'section') { sectionBreak = !!prev; out.push({ ...it, at: null }); continue; }
    let gap = 0;
    if (prev) {
      if (sectionBreak) gap = GAP.section;
      else if (it.t === 'clip') gap = GAP.beforeClip;
      else if (prev.t === 'clip') gap = GAP.afterClip;
      else gap = Math.max(pause, Math.min(GAP.max, Math.max(GAP.min, units.get(prev.id)?.gap ?? GAP.unit)));
    }
    t += gap; pause = 0; sectionBreak = false;
    const len = it.t === 'clip' ? it.seconds : units.get(it.id)?.seconds;
    if (len == null) throw new Error(`no audio for ${it.id}`);
    for (const s of out) if (s.t === 'section' && s.at == null) s.at = +t.toFixed(3);
    out.push({ ...it, start: +t.toFixed(3), end: +(t + len).toFixed(3) });
    t += len; prev = it;
  }
  return { items: out, total: +(t + 0.8).toFixed(3) };
}

const normWords = (s) => speakable(s).toLowerCase().replace(/[^a-z0-9' ]/g, ' ').replace(/'/g, '').split(/\s+/).filter(Boolean);
/** Share of the script's words that the voice did not say (order kept). Numbers are written differently, so they are skipped. */
export function wordError(expected, got) {
  const skip = (w) => /\d/.test(w); const a = normWords(expected).filter((w) => !skip(w)), b = normWords(got).filter((w) => !skip(w));
  if (!a.length) return 0;
  let row = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) { const nx = [0]; for (let j = 1; j <= b.length; j++) nx[j] = a[i - 1] === b[j - 1] ? row[j - 1] + 1 : Math.max(row[j], nx[j - 1]); row = nx; }
  return +(1 - row[b.length] / a.length).toFixed(3);
}

/** ElevenLabs credits this job has used so far (from its own list of paid calls). */
export function creditsUsed(file) {
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).reduce((n, l) => { try { const e = JSON.parse(l); return n + (e.stage === 'voice' ? e.credits || 0 : 0); } catch { return n; } }, 0);
}

async function readAloud(job, text) {
  if (!process.env.ELEVENLABS_API_KEY || !EL.voice) throw new Error('ELEVENLABS_API_KEY or ELEVENLABS_VOICE_ID missing');
  let last;
  for (let i = 1; i <= 3; i++) {
    job.L.check();
    const used = creditsUsed(job.L.file), next = Math.ceil(text.length * EL.perChar);
    if (used + next > EL.cap) throw new CapError(`voice credit cap reached: cost cap ${EL.cap}, used ${used}, this part needs about ${next}`);
    try {
      const res = await fetch(`${EL.base}/text-to-speech/${EL.voice}/with-timestamps?output_format=mp3_44100_192`, { method: 'POST', headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ text, model_id: EL.model }), signal: AbortSignal.timeout(300_000) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`ElevenLabs HTTP ${res.status}: ${String(j?.detail?.message || j?.detail || '').slice(0, 200)}`);
      const credits = Number(res.headers.get('character-cost')) || Math.ceil(text.length / 2);
      job.L.write({ stage: 'voice', model: EL.model, characters: text.length, credits, usd: +(credits * EL.creditUsd).toFixed(5) });
      return { mp3: Buffer.from(j.audio_base64, 'base64'), chars: j.alignment.characters, starts: j.alignment.character_start_times_seconds, ends: j.alignment.character_end_times_seconds };
    } catch (e) { last = e; if (e instanceof CapError || !/HTTP (429|5\d\d)/.test(e.message)) throw e; // a lost answer may already be paid: only a clear refusal is tried again
      await sleep(4000 * i); }
  }
  throw last;
}

/** Where every unit starts and ends inside a section, with its words, from the character times. */
export function alignUnits(units, al) {
  const joined = al.chars.join(''); let from = 0; const out = [];
  for (const u of units) {
    const at = joined.indexOf(u.say, from);
    if (at < 0) throw new Error(`voice alignment lost at ${u.id}`);
    const words = [];
    for (const m of u.say.matchAll(/\S+/g)) words.push({ w: m[0], s: al.starts[at + m.index], e: al.ends[at + m.index + m[0].length - 1] });
    out.push({ id: u.id, s: words[0].s, e: words[words.length - 1].e, words });
    from = at + u.say.length;
  }
  return out;
}

async function eleven(job, seq, dir) {
  // only names as a hint: Whisper treats script lines in the hint as already heard and leaves them out
  const names = (job.load('plan')?.story?.people || []).map((p) => p.name).join(', ');
  const sections = [...new Set(seq.filter((x) => x.t === 'say').map((x) => x.section))];
  const units = new Map(); const files = {}; const checks = {};
  let done = 0;
  const res = await pool(sections, 2, async (n) => {
    const say = seq.filter((x) => x.t === 'say' && x.section === n).map((x) => ({ id: x.id, text: x.text, jewel: x.jewel, say: blocks(speakable(x.text)) }));
    const text = say.map((x) => x.say).join('\n\n');
    let best = null;
    for (let k = 1; k <= EL.tries; k++) {
      const base = path.join(dir, `s${n}-t${k}`);
      let al = readJson(base + '.json');
      if (!al || al.text !== text) {
        const r = await readAloud(job, text);
        fs.writeFileSync(base + '.mp3', r.mp3); al = { text, chars: r.chars, starts: r.starts, ends: r.ends };
        const heard = await transcribe(job.L, base + '.mp3', { stage: 'voice-check', prompt: names });
        al.wer = wordError(text, heard.text); al.heard = heard.text; writeJson(base + '.json', al);
      }
      if (!best || al.wer < best.al.wer) best = { al, base };
      if (al.wer <= EL.maxWer) break;
      job.log(`voice section ${n} take ${k}: ${Math.round(al.wer * 100)}% of the words differ, trying again`);
    }
    if (best.al.wer > EL.maxWer) job.warn(`voice section ${n}: best take still differs in ${Math.round(best.al.wer * 100)}% of the words`);
    checks[n] = best.al.wer;
    const wav = best.base + '.wav';
    const r = await sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', best.base + '.mp3', '-af', `atempo=${TEMPO}`, '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le', wav]);
    if (r.code !== 0) throw new Error('voice decode failed: ' + r.err.slice(-200));
    const w = readWav(wav); const total = w.data.length / 2 / w.rate; const slow = (list) => list.map((x) => x / TEMPO); const al = alignUnits(say, { ...best.al, starts: slow(best.al.starts), ends: slow(best.al.ends) });
    for (const [i, u] of al.entries()) {
      const prevEnd = al[i - 1]?.e ?? 0, nextStart = al[i + 1]?.s ?? total;
      const a = Math.max(0, u.s - Math.min(0.08, (u.s - prevEnd) / 2)), b = Math.min(total, u.e + Math.min(0.18, (nextStart - u.e) / 2));
      const from = Math.round(a * w.rate) * 2, to = Math.round(b * w.rate) * 2;
      const raw = Buffer.from(w.data.subarray(from, to)); fadeEdges(raw, w.rate, true, true);
      const { pcm, words } = breathe(raw, w.rate, u.words.map((x) => ({ w: x.w, s: x.s - a, e: x.e - a })), say[i].jewel);
      const f = path.join(dir, u.id + '.wav'); fs.writeFileSync(f, Buffer.concat([wavHeader(w.rate, 1, pcm.length), pcm]));
      files[u.id] = f;
      units.set(u.id, { seconds: pcm.length / 2 / w.rate, gap: Math.max(0, nextStart - u.e - 0.26), words: words.map((x) => ({ w: x.w, s: +x.s.toFixed(3), e: +x.e.toFixed(3) })) });
    }
    fs.rmSync(wav, { force: true });
    job.progress(`voice ${++done}/${sections.length} sections`);
  });
  const bad = res.find((r) => r?.error);
  if (bad) throw /cost cap/.test(bad.error) ? new CapError(bad.error) : new Error(bad.error);
  return { units, files, checks };
}

async function piper(job, seq, dir) {
  const say = seq.filter((x) => x.t === 'say'); const model = process.env.PIPER_MODEL || '/models/piper/en_US-ryan-high.onnx';
  const list = path.join(dir, 'units.jsonl');
  fs.writeFileSync(list, say.map((u) => JSON.stringify({ id: u.id, text: speakable(u.text) })).join('\n') + '\n');
  const r = await sh('nice', ['-n', '19', 'python3', '/app/voice/piper_batch.py', model, list, dir], { timeoutMs: 60 * 60_000 });
  if (r.code !== 0) throw new Error('piper failed: ' + r.err.slice(-600));
  const units = new Map(); const files = {};
  for (const x of r.out.split('\n').filter(Boolean).map((l) => JSON.parse(l))) {
    const ws = speakable(say.find((u) => u.id === x.id).text).split(/\s+/); const chars = ws.join('').length; let t = 0;
    units.set(x.id, { seconds: x.seconds, gap: GAP.unit, words: ws.map((w) => { const d = (x.seconds * w.length) / chars; const o = { w, s: +t.toFixed(3), e: +(t + d).toFixed(3) }; t += d; return o; }) });
    files[x.id] = path.join(dir, x.id + '.wav');
  }
  return { units, files, checks: {} };
}

export async function makeVoice(job, parsed, sound) {
  const provider = CFG.voice; const dir = job.sub('audio');
  const seq = sequence(parsed, sound);
  if (provider === 'elevenlabs') job.log(`voice budget: about ${Math.ceil(seq.filter((x) => x.t === 'say').reduce((n, x) => n + x.text.length, 0) * 0.46)} credits, limit ${EL.cap}, used ${creditsUsed(job.L.file)}`);
  job.progress(`voice (${provider})`);
  if (!['piper', 'elevenlabs'].includes(provider)) throw new Error('unknown voice provider ' + provider);
  const r = await (provider === 'piper' ? piper : eleven)(job, seq, dir);
  const timeline = layTimeline(seq, r.units);
  for (const it of timeline.items) if (it.t === 'say') it.words = r.units.get(it.id).words.map((w) => ({ w: w.w, s: +(it.start + w.s).toFixed(3), e: +(it.start + w.e).toFixed(3) }));
  const said = timeline.items.filter((i) => i.t === 'say');
  job.log(`voice: ${said.length} units, video ${(timeline.total / 60).toFixed(1)} min, provider ${provider}, word check ${JSON.stringify(r.checks)}`);
  return { provider, stand_in: provider === 'piper', files: Object.fromEntries(Object.entries(r.files).map(([k, f]) => [k, rel(job.dir, f)])), timeline, checks: r.checks, funnel: { units: said.length, seconds: Math.round(timeline.total), provider } };
}

/** Expected narration time in seconds, before any voice is made: his speaking speed plus the breaths. */
export function estimateSeconds(parsed) {
  let t = 0; let first = true;
  for (const x of sequence(parsed)) {
    if (x.t === 'section') { t += first ? 0 : GAP.section - GAP.unit; first = false; continue; }
    if (x.t !== 'say') continue;
    const words = speakable(x.text).split(/\s+/).map((w) => ({ w }));
    t += (words.length * 0.359) / TEMPO + GAP.unit; words.forEach((_, i) => { t += Math.max(0, pauseAfter(words, i, x.jewel) - 0.08); });
  }
  return Math.round(t);
}
