// Step 6: the voice, made after the clips with sound are chosen, then the timeline of the whole video.
// ElevenLabs reads one whole section per call (natural flow) and returns the time of every character; the audio is then cut
// into units, so a clip with sound can sit between two sentences. Whisper listens to every section and a section that was
// read wrong is made again. "piper" is a free stand-in for tests only: a video with it is never delivered.
import fs from 'node:fs';
import path from 'node:path';
import { CFG, sh, writeJson, readJson, rel, pool, transcribe, sleep, CapError } from '../lib.mjs';
import { readWav, wavHeader } from '../render/wav.mjs';

export const GAP = { min: 0.16, max: 0.75, unit: 0.28, section: 1.0, beforeClip: 0.3, afterClip: 0.35, open: 0.15 };
const EL = { base: 'https://api.elevenlabs.io/v1', model: process.env.ELEVENLABS_MODEL || 'eleven_v4', voice: process.env.ELEVENLABS_VOICE_ID || '', creditUsd: 0.00018, maxWer: 0.1, tries: 3 };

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

async function readAloud(job, text) {
  if (!process.env.ELEVENLABS_API_KEY || !EL.voice) throw new Error('ELEVENLABS_API_KEY or ELEVENLABS_VOICE_ID missing');
  let last;
  for (let i = 1; i <= 3; i++) {
    job.L.check();
    try {
      const res = await fetch(`${EL.base}/text-to-speech/${EL.voice}/with-timestamps?output_format=mp3_44100_192`, { method: 'POST', headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ text, model_id: EL.model }), signal: AbortSignal.timeout(300_000) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`ElevenLabs HTTP ${res.status}: ${String(j?.detail?.message || j?.detail || '').slice(0, 200)}`);
      const credits = Number(res.headers.get('character-cost')) || Math.ceil(text.length / 2);
      job.L.write({ stage: 'voice', model: EL.model, characters: text.length, credits, usd: +(credits * EL.creditUsd).toFixed(5) });
      return { mp3: Buffer.from(j.audio_base64, 'base64'), chars: j.alignment.characters, starts: j.alignment.character_start_times_seconds, ends: j.alignment.character_end_times_seconds };
    } catch (e) { last = e; if (e instanceof CapError || /HTTP 4(0[0-3]|22)/.test(e.message)) throw e; await sleep(4000 * i); }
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
    const say = seq.filter((x) => x.t === 'say' && x.section === n).map((x) => ({ id: x.id, text: x.text, say: speakable(x.text) }));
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
    const r = await sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', best.base + '.mp3', '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le', wav]);
    if (r.code !== 0) throw new Error('voice decode failed: ' + r.err.slice(-200));
    const w = readWav(wav); const total = w.data.length / 2 / w.rate; const al = alignUnits(say, best.al);
    for (const [i, u] of al.entries()) {
      const prevEnd = al[i - 1]?.e ?? 0, nextStart = al[i + 1]?.s ?? total;
      const a = Math.max(0, u.s - Math.min(0.08, (u.s - prevEnd) / 2)), b = Math.min(total, u.e + Math.min(0.18, (nextStart - u.e) / 2));
      const from = Math.round(a * w.rate) * 2, to = Math.round(b * w.rate) * 2;
      const pcm = Buffer.from(w.data.subarray(from, to)); const fade = Math.min(Math.round(0.008 * w.rate), pcm.length >> 2);
      for (let k = 0; k < fade; k++) { const g = k / fade; pcm.writeInt16LE(Math.round(pcm.readInt16LE(k * 2) * g), k * 2); const q = pcm.length - 2 - k * 2; pcm.writeInt16LE(Math.round(pcm.readInt16LE(q) * g), q); }
      const f = path.join(dir, u.id + '.wav'); fs.writeFileSync(f, Buffer.concat([wavHeader(w.rate, 1, pcm.length), pcm]));
      files[u.id] = f;
      units.set(u.id, { seconds: pcm.length / 2 / w.rate, gap: Math.max(0, nextStart - u.e - 0.26), words: u.words.map((x) => ({ w: x.w, s: +(x.s - a).toFixed(3), e: +(x.e - a).toFixed(3) })) });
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
  job.progress(`voice (${provider})`);
  if (!['piper', 'elevenlabs'].includes(provider)) throw new Error('unknown voice provider ' + provider);
  const r = await (provider === 'piper' ? piper : eleven)(job, seq, dir);
  const timeline = layTimeline(seq, r.units);
  for (const it of timeline.items) if (it.t === 'say') it.words = r.units.get(it.id).words.map((w) => ({ w: w.w, s: +(it.start + w.s).toFixed(3), e: +(it.start + w.e).toFixed(3) }));
  const said = timeline.items.filter((i) => i.t === 'say');
  job.log(`voice: ${said.length} units, video ${(timeline.total / 60).toFixed(1)} min, provider ${provider}, word check ${JSON.stringify(r.checks)}`);
  return { provider, stand_in: provider === 'piper', files: Object.fromEntries(Object.entries(r.files).map(([k, f]) => [k, rel(job.dir, f)])), timeline, checks: r.checks, funnel: { units: said.length, seconds: Math.round(timeline.total), provider } };
}
