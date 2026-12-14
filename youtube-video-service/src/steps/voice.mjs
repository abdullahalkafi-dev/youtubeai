// Step 3: the voice for every unit, then the voice timeline (when each unit starts and ends, pauses included).
// Providers: "piper" (free stand-in on our CPU, for testing timing only) and later "elevenlabs" (the client's clone).
import fs from 'node:fs';
import path from 'node:path';
import { CFG, sh, writeJson, rel } from '../lib.mjs';

export const GAP = { unit: 0.25, section: 0.9 }; // silence between units / before a new section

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
    .replace(/,\s*([.?!])/g, '$1')
    .trim();
}

/** Lay units, pauses and section gaps on one timeline. durations: Map(id -> seconds). */
export function voiceTimeline(parsed, durations) {
  const out = []; let t = 0;
  for (const s of parsed.sections) {
    if (out.length) t += GAP.section;
    out.push({ t: 'section', n: s.n, title: s.title, at: +t.toFixed(3) });
    let prevSay = false;
    for (const it of s.items) {
      if (it.t === 'say') {
        if (prevSay) t += GAP.unit;
        const d = durations.get(it.id);
        if (d == null) throw new Error(`no audio for ${it.id}`);
        out.push({ t: 'say', id: it.id, start: +t.toFixed(3), end: +(t + d).toFixed(3) });
        t += d; prevSay = true;
      } else if (it.t === 'pause') {
        t += it.seconds; prevSay = false;
        out.push({ t: 'pause', seconds: it.seconds, at: +t.toFixed(3) });
      }
    }
  }
  return { items: out, total: +t.toFixed(3) };
}

async function piper(job, units, dir) {
  const model = process.env.PIPER_MODEL || '/models/piper/en_US-ryan-high.onnx';
  const list = path.join(dir, 'units.jsonl');
  fs.writeFileSync(list, units.map((u) => JSON.stringify({ id: u.id, text: speakable(u.text), slow: u.delivery === 'drop' })).join('\n') + '\n');
  const r = await sh('nice', ['-n', '19', 'python3', '/app/voice/piper_batch.py', model, list, dir], { timeoutMs: 60 * 60_000 });
  if (r.code !== 0) throw new Error('piper failed: ' + r.err.slice(-600));
  const durations = new Map(r.out.split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((x) => [x.id, x.seconds]));
  return { durations, usd: 0 };
}

export async function makeVoice(job, parsed) {
  const provider = CFG.voice;
  const dir = job.sub('audio');
  const units = parsed.sections.flatMap((s) => s.items.filter((i) => i.t === 'say'));
  job.progress(`voice for ${units.length} units (${provider})`);
  let res;
  if (provider === 'piper') res = await piper(job, units, dir);
  else throw new Error(`voice provider "${provider}" not built yet (ElevenLabs comes when the key is bought)`);
  const timeline = voiceTimeline(parsed, res.durations);
  const files = Object.fromEntries(units.map((u) => [u.id, rel(job.dir, path.join(dir, u.id + '.wav'))]));
  job.log(`voice: ${units.length} units, ${Math.round(timeline.total)} s (${(timeline.total / 60).toFixed(1)} min), provider ${provider}`);
  const out = { provider, stand_in: provider === 'piper', files, timeline, funnel: { units: units.length, seconds: Math.round(timeline.total), provider } };
  writeJson(path.join(dir, 'timeline.json'), timeline);
  return out;
}
