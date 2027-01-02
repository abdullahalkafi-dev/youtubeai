// Step 9: render, with a proof before the long final encode. Every shot becomes a 1080p30 piece with an exact number of frames,
// so picture and sound never drift. Proof: frames with the real text on them are checked by Sol; colliding text is moved or
// removed and a bad picture is swapped for its spare, then only the changed pieces are made again.
import fs from 'node:fs';
import path from 'node:path';
import { sh, readJson, writeJson, rel, pool, sha1, askJson } from '../lib.mjs';
import { buildAss } from '../render/ass.mjs';
import { layWav } from '../render/wav.mjs';
import { credits } from './edit.mjs';

export const FPS = 30;
// Our own beats and effects (tools/make-sounds.mjs). MUSIC_FILE = one track for the whole video instead.
const SOUNDS = process.env.SOUND_DIR || '/vs/work';
export const SFX_DB = { hit: -9, whoosh: -17, riser: -18, door: -17 };
// The bed's level under the voice, set by plain signal level (what is heard, deep bass included) and not by a loudness meter.
// The compressor closes the holes inside a track, so music is there the whole way. TRIM = a track that carries more in the voice's range.
const BED_DB = Number(process.env.MUSIC_DB || -16);
const BED_TRIM = { '4-aftermath': -4 };
const EVEN = 'acompressor=threshold=-32dB:ratio=4:attack=30:release=500';
const XFADE = 1;
const ff = (args, timeoutMs = 20 * 60_000) => sh('nice', ['-n', '19', 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', ...args], { timeoutMs });
// VIDEO_ENCODER=h264_nvenc: a graphics card does the encoding (a developer PC); the server uses libx264
const NVENC = process.env.VIDEO_ENCODER === 'h264_nvenc';
const PIECE_CODEC = NVENC ? ['-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'vbr', '-cq', '16', '-b:v', '0'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '15', '-threads', '2'];
const FINAL_CODEC = NVENC ? ['-c:v', 'h264_nvenc', '-preset', 'p6', '-rc', 'vbr', '-cq', '23', '-b:v', '0'] : ['-c:v', 'libx264', '-preset', 'medium', '-crf', '19'];
/** A path inside a filter: drive letters and backslashes would be read as filter syntax. */
const inFilter = (p) => p.replace(/\\/g, '/').replace(/:/g, '\\:');
const assFilter = (ass) => `ass='${inFilter(ass)}'` + (process.env.FONTS_DIR ? `:fontsdir='${inFilter(process.env.FONTS_DIR)}'` : '');

/** Narration (cleaned, compressed), each clip's own sound at the same loudness, and quiet music that fades out while a clip speaks. */
export function audioArgs(narration, sounds, seconds, music, out, effects = []) {
  const args = ['-i', narration];
  for (const s of sounds) args.push('-ss', s.in.toFixed(3), '-t', s.seconds.toFixed(3), '-i', s.file);
  if (music) args.push('-stream_loop', '-1', '-i', music);
  for (const e of effects) args.push('-i', e.file);
  const f = ['[0:a]highpass=f=70,acompressor=threshold=-20dB:ratio=2.5:attack=8:release=120,loudnorm=I=-15:TP=-2:LRA=11,aresample=48000,aformat=channel_layouts=stereo[n]'];
  const mix = ['[n]'];
  sounds.forEach((s, i) => {
    const ms = Math.max(0, Math.round(s.at * 1000));
    f.push(`[${i + 1}:a]aresample=48000,aformat=channel_layouts=stereo,highpass=f=80,loudnorm=I=-15:TP=-2:LRA=9,aresample=48000,afade=t=in:d=0.06,afade=t=out:st=${Math.max(0, s.seconds - 0.12).toFixed(3)}:d=0.12,adelay=${ms}|${ms}[s${i}]`);
    mix.push(`[s${i}]`);
  });
  if (music) {
    const dip = sounds.map((s) => `clip(min((t-${(s.at - 0.7).toFixed(2)})/0.7\\,(${(s.at + s.seconds + 0.9).toFixed(2)}-t)/0.9)\\,0\\,1)`).join('+');
    f.push(`[${sounds.length + 1}:a]aresample=48000,aformat=channel_layouts=stereo,volume='1-min(1\\,${dip || 0})':eval=frame,afade=t=in:d=1.5,afade=t=out:st=${Math.max(0, seconds - 2.5).toFixed(2)}:d=2.5[m]`);
    // MUSIC_DUCK (a ratio, e.g. 2): the bed sinks while the narrator talks and comes up again in the pauses
    const duck = Number(process.env.MUSIC_DUCK || 0);
    if (duck > 1) { f.push('[n]asplit=2[nv][key]', `[m][key]sidechaincompress=threshold=0.02:ratio=${duck}:attack=80:release=700[md]`); mix[0] = '[nv]'; mix.push('[md]'); } else mix.push('[m]');
  }
  effects.forEach((e, i) => {
    const ms = Math.max(0, Math.round(e.at * 1000));
    f.push(`[${sounds.length + (music ? 2 : 1) + i}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${e.db}dB,adelay=${ms}|${ms}[e${i}]`);
    mix.push(`[e${i}]`);
  });
  f.push(`${mix.join('')}amix=inputs=${mix.length}:duration=longest:normalize=0,alimiter=limit=0.95[a]`);
  return [...args, '-filter_complex', f.join(';'), '-map', '[a]', '-t', seconds.toFixed(3), '-ar', '48000', '-c:a', 'pcm_s16le', out];
}

/** Where the effects go: a hit to open, a whoosh into every new section, a rise into every jewel, a cell door the first time a
 *  section says one. Times in seconds on the finished video. */
export function sfxCues(timeline) {
  const cues = [{ name: 'hit', at: 0 }];
  for (const s of timeline.items.filter((i) => i.t === 'section').slice(1)) cues.push({ name: 'whoosh', at: s.at - 0.6 });
  const doors = new Set(); let jewel = false;
  for (const u of timeline.items.filter((i) => i.t === 'say')) {
    if (u.jewel && !jewel) cues.push({ name: 'riser', at: u.start - 1.8 }, { name: 'hit', at: u.start });
    jewel = !!u.jewel;
    const w = (u.words || []).find((x) => /^(doors?|cells?|locked)\W*$/i.test(x.w));
    if (w && !doors.has(u.section)) { doors.add(u.section); cues.push({ name: 'door', at: w.e }); }
  }
  return cues.map((c) => ({ ...c, at: +Math.max(0, c.at).toFixed(3) })).sort((a, b) => a.at - b.at);
}

/** Plain signal level of a 16-bit stereo wav, both channels mixed down, in dB under full scale. */
export function wavLevel(buf) {
  let at = 12;
  while (at + 8 <= buf.length && buf.toString('ascii', at, at + 4) !== 'data') at += 8 + buf.readUInt32LE(at + 4) + (buf.readUInt32LE(at + 4) % 2);
  const end = Math.min(buf.length, at + 8 + buf.readUInt32LE(at + 4));
  let sum = 0, n = 0;
  for (let i = at + 8; i + 4 <= end; i += 4) { const m = (buf.readInt16LE(i) + buf.readInt16LE(i + 2)) / 2; sum += m * m; n++; }
  return n && sum ? 10 * Math.log10(sum / n / (32768 * 32768)) : null;
}

/** One track made even and set to the bed level, so every part of the video carries the same amount of music. */
async function levelBed(file, out) {
  let r = await ff(['-i', file, '-af', EVEN, '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', out]);
  if (r.code !== 0) throw new Error('music level failed: ' + r.err.slice(-300));
  const level = wavLevel(fs.readFileSync(out));
  if (level === null) throw new Error('music file is silent: ' + file);
  const gain = BED_DB + (BED_TRIM[path.parse(file).name] || 0) - level;
  return { file: out, gain: +gain.toFixed(2) };
}

/** One music track for the whole video: the mood changes every two sections, one track crossing into the next. null = no music at all. */
export async function musicTrack(timeline, total, out, map = null) {
  const own = process.env.MUSIC_FILE;
  const dir = path.join(SOUNDS, 'music');
  const beds = own ? [own].filter((f) => fs.existsSync(f)) : fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.wav')).sort().map((f) => path.join(dir, f)) : [];
  if (!beds.length && !map) return null;
  // map (music.json of the job): { "main": "hurricanda.mp3", "sections": { "7": "4-aftermath.wav" } }, names inside the music folder
  const named = (n) => { const f = path.isAbsolute(n) ? n : path.join(dir, n); if (!fs.existsSync(f)) throw new Error('music file missing: ' + f); return f; };
  const marks = timeline.items.filter((i) => i.t === 'section'); const starts = marks.map((s) => s.at);
  const parts = [];
  starts.forEach((at, i) => { const bed = map ? named(map.sections?.[marks[i].n] || map.main) : beds[Math.floor(i / 2) % beds.length]; const from = i ? at : 0; if (parts.at(-1)?.bed === bed) return; if (parts.length) parts.at(-1).to = from; parts.push({ bed, from, to: total }); });
  if (!parts.length) parts.push({ bed: map ? named(map.main) : beds[0], from: 0, to: total });
  const ready = new Map();
  for (const bed of new Set(parts.map((p) => p.bed))) ready.set(bed, await levelBed(bed, `${out}.${ready.size}.wav`));
  const args = parts.flatMap((p, i) => ['-stream_loop', '-1', '-t', (p.to - p.from + (i < parts.length - 1 ? XFADE : 0)).toFixed(3), '-i', ready.get(p.bed).file]);
  const f = parts.map((p, i) => `[${i}:a]volume=${ready.get(p.bed).gain}dB[p${i}]`);
  let last = '[p0]';
  for (let i = 1; i < parts.length; i++) { f.push(`${last}[p${i}]acrossfade=d=${XFADE}:c1=qsin:c2=qsin[x${i}]`); last = `[x${i}]`; }
  f.push(`${last}alimiter=limit=0.9:level=false[a]`);
  const r = await ff([...args, '-filter_complex', f.join(';'), '-map', '[a]', '-c:a', 'pcm_s16le', out]);
  if (r.code !== 0) throw new Error('music track failed: ' + r.err.slice(-300));
  return out;
}

/** Filter for one shot. size = the source's {w,h}. A narrow picture sits on a blurred copy of itself instead of being cut apart. */
export function shotFilter(dur, { crop = null, size = { w: 1280, h: 720 }, still = false, sound = false, move = '' } = {}) {
  const c = { top: 0, bottom: 0, left: 0, right: 0, ...(crop || {}) };
  const w = size.w * (1 - c.left - c.right), h = size.h * (1 - c.top - c.bottom);
  const cut = c.top || c.bottom || c.left || c.right ? `crop=trunc(iw*${(1 - c.left - c.right).toFixed(3)}/2)*2:trunc(ih*${(1 - c.top - c.bottom).toFixed(3)}/2)*2:trunc(iw*${c.left}/2)*2:trunc(ih*${c.top}/2)*2,` : '';
  // one quiet look over footage from many sources; clips that speak keep their own colours
  const grade = sound ? '' : ',eq=contrast=1.04:saturation=0.93,vignette=angle=PI/9';
  const end = `${grade},setsar=1,fps=${FPS},tpad=stop_mode=clone:stop_duration=2,format=yuv420p`;
  if (w / h < 1.5) return `${cut}split[a][b];[a]scale=480:270:force_original_aspect_ratio=increase,crop=480:270,gblur=sigma=14,eq=brightness=-0.18,scale=1920:1080[bg];[b]scale=1920:1080:force_original_aspect_ratio=decrease:flags=lanczos[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2${end}`;
  const fill = `${cut}scale=1920:1080:force_original_aspect_ratio=increase:flags=lanczos,crop=1920:1080`;
  // a photo gets a slow push-in (made at double size, so it does not shake); real footage already moves
  const n = Math.max(1, Math.round(dur * FPS));
  // SHOT_MOVES: every muted shot gets a camera move of its own, so the screen is never at rest
  if (move && MOVES[move]) { const [z, x] = MOVES[move](n); return `${fill},fps=${FPS},scale=2880:1620,zoompan=z='${z}':x='${x}':y='ih/2-(ih/zoom/2)':d=1:s=1920x1080:fps=${FPS}${end}`; }
  if (still) return `${fill},fps=${FPS},scale=3840:2160,zoompan=z='1+0.07*on/${n}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1920x1080:fps=${FPS}${end}`;
  return fill + end;
}

const MID = 'iw/2-(iw/zoom/2)';
/** name -> [zoom, x] as zoompan expressions over n frames. "hit" lands hard on a name or a big word. */
export const MOVES = {
  push: (n) => [`1.01+0.08*on/${n}`, MID],
  pull: (n) => [`1.11-0.08*on/${n}`, MID],
  left: (n) => ['1.09', `(iw-iw/zoom)*(1-on/${n})`],
  right: (n) => ['1.09', `(iw-iw/zoom)*on/${n}`],
  hit: (n) => [`1.20-0.16*min(1,on/6)+0.04*on/${n}`, MID],
};
const CYCLE = ['push', 'right', 'pull', 'left'];
/** A hit where a tag or a big word lands on the shot, else the moves take turns. */
export function movesFor(shots, text = []) {
  return shots.map((s, i) => (s.sound ? '' : text.some((t) => (t.kind === 'tag' || t.kind === 'pop') && t.start >= s.start - 0.01 && t.start < s.end - 0.3) ? 'hit' : CYCLE[i % CYCLE.length]));
}

const sizes = new Map();
async function sizeOf(file) {
  if (!sizes.has(file)) { const r = await sh('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file]); const [w, h] = r.out.trim().split(',').map(Number); sizes.set(file, w && h ? { w, h } : { w: 1280, h: 720 }); }
  return sizes.get(file);
}

/** frame-exact plan: every shot's first frame and number of frames; they add up to the whole video. */
export function framePlan(shots, total) {
  const edge = shots.map((s) => Math.round(s.start * FPS)); edge[0] = 0; edge.push(Math.round(total * FPS));
  return shots.map((s, i) => ({ ...s, frames: Math.max(1, edge[i + 1] - edge[i]) }));
}

/**
 * A shot often starts or ends a few frames into the picture next to it: a flash of the wrong thing. edges = for each shot the time of a hard cut
 * close to its start (`first`) and close to its end (`last`, counted from the end). A muted shot moves past the cut; a clip that speaks keeps its
 * sound and hands those frames to the picture beside it.
 */
export function moveOffFlashes(shots, edges) {
  const out = shots.map((s) => ({ ...s })); let n = 0; const r3 = (x) => +x.toFixed(3);
  out.forEach((s, i) => {
    const { first, last } = edges[i] || {}; const a = first == null ? 0 : first + 0.04, b = last == null ? 0 : last + 0.04;
    if (a || b) n++;
    if (!s.sound) { if (a) s.in = r3(s.in + a); else if (b) s.in = r3(Math.max(0, s.in - b)); return; }
    if (a && i > 0) { out[i - 1].end = s.start = r3(s.start + a); s.in = r3(s.in + a); }
    if (b && out[i + 1]) { const nx = out[i + 1]; s.end = nx.start = r3(nx.start - b); if (nx.in >= b) nx.in = r3(nx.in - b); }
  });
  return { shots: out, moved: n };
}

const NEAR = 0.6;
/** Hard cuts in the first and the last moments of every shot. */
async function edgeCuts(shots) {
  const cuts = async (s, from) => {
    const r = await sh('nice', ['-n', '19', 'ffmpeg', '-hide_banner', '-nostats', '-ss', from.toFixed(3), '-t', String(NEAR), '-i', s.file, '-an', '-vf', "scale=160:-2,select='gt(scene,0.22)',showinfo", '-f', 'null', '-'], { timeoutMs: 120_000 });
    return [...r.err.matchAll(/pts_time:([\d.]+)/g)].map((m) => +m[1]);
  };
  return pool(shots, 2, async (s) => {
    const len = s.end - s.start; if (len < 2 * NEAR + 0.5) return {};
    const a = await cuts(s, s.in), b = await cuts(s, s.in + len - NEAR);
    return { first: a.length ? Math.max(...a) : null, last: b.length ? NEAR - Math.min(...b) : null };
  });
}

async function makePieces(job, shots, dir) {
  let done = 0;
  const res = await pool(shots, Number(process.env.RENDER_JOBS || 2), async (s, i) => {
    const out = path.join(dir, `p-${sha1(JSON.stringify([s.file, s.in, s.frames, s.crop || null, !!s.sound, s.move || '', NVENC ? 'n1' : 'v3']))}.mp4`);
    if (!fs.existsSync(out)) {
      const dur = s.frames / FPS;
      const fz = s.sound ? null : await sh('nice', ['-n', '19', 'ffmpeg', '-hide_banner', '-nostats', '-ss', String(s.in), '-t', dur.toFixed(3), '-i', s.file, '-an', '-vf', `scale=240:-2,freezedetect=n=0.002:d=${Math.max(0.8, dur * 0.7).toFixed(2)}`, '-f', 'null', '-'], { timeoutMs: 120_000 });
      const still = !!fz && /freeze_start/.test(fz.err);
      const r = await ff(['-ss', String(s.in), '-t', (dur + 0.1).toFixed(3), '-i', s.file, '-filter_complex', shotFilter(dur, { crop: s.crop, size: await sizeOf(s.file), still, sound: s.sound, move: s.move }), '-an', '-frames:v', String(s.frames), '-r', String(FPS), ...PIECE_CODEC, '-g', '30', '-video_track_timescale', '15360', out + '.tmp.mp4']);
      if (r.code !== 0) throw new Error(`piece ${i} failed: ${r.err.slice(-300)}`);
      fs.renameSync(out + '.tmp.mp4', out);
    }
    job.progress(`shots ${++done}/${shots.length}`);
    return out;
  });
  const bad = res.find((r) => r?.error); if (bad) throw new Error(bad.error);
  return res;
}

const PROOF = `You check frames of a finished YouTube video before it is published. Each frame has our own text on it (listed). Report only what a viewer
would notice: our text on top of other text or a face, text cut off or unreadable, a station banner behind our text, a very blurry, broken or black picture.
A small channel logo, a small "Source:" line and the video's normal content are fine. For each problem choose the fix:
"drop_text" (remove our tag, fact, name or big text), "caption_top" (move the captions of this clip to the top because the bottom is full), "swap_picture" (the picture itself is
bad), "none" (tiny). JSON only: {"issues":[{"k":"f1","problem":"...","fix":"drop_text|caption_top|swap_picture|none"}]}`;

export async function render(job, edit0, voice, place) {
  const edit = JSON.parse(JSON.stringify(edit0));
  const dir = job.sub('render'); const pieces = job.sub('render/pieces'); const t0 = Date.now();
  const video = path.join(dir, 'video.mp4'), ass = path.join(dir, 'text.ass');
  const join = async () => {
    const moves = process.env.SHOT_MOVES ? movesFor(edit.shots, edit.text) : [];
    const plan = framePlan(edit.shots, edit.total).map((s, i) => ({ ...s, move: moves[i] || '' })); const files = await makePieces(job, plan, pieces);
    const list = path.join(dir, 'pieces.txt'); fs.writeFileSync(list, files.map((f) => `file '${f}'`).join('\n') + '\n');
    const r = await ff(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', video]);
    if (r.code !== 0) throw new Error('joining failed: ' + r.err.slice(-300));
    fs.writeFileSync(ass, buildAss([...edit.text, ...credits(edit.shots)]));
  };
  const flash = moveOffFlashes(edit.shots, await edgeCuts(edit.shots)); edit.shots = flash.shots;
  if (flash.moved) job.log(`${flash.moved} shots moved off a flash of another picture`);
  job.log(`rendering ${edit.shots.length} shots, ${(edit.total / 60).toFixed(1)} min`);
  await join();
  job.log(`pieces ready after ${Math.round((Date.now() - t0) / 1000)} s`);

  // proof: one frame for every text and every clip with sound
  const fixes = []; let marks = [
    ...edit.text.filter((x) => ['tag', 'fact', 'big', 'chapter', 'jewel', 'name'].includes(x.kind)).map((x) => ({ at: x.start + Math.min(1.3, (x.end - x.start) * 0.6), what: `${x.kind}: ${x.text}${(x.lines || []).length ? ' / ' + x.lines.join(' / ') : ''}`, ref: x })),
    ...edit.sound.flatMap((s) => [0.3, 0.75].map((p) => ({ at: s.at + s.seconds * p, what: 'a real clip speaking, with captions', clip: s.n }))),
  ];
  for (let round = 1; round <= (process.env.AUDIT === 'manual' ? 0 : 2) && marks.length; round++) {
    const pdir = job.sub(`proof${round}`); job.progress(`checking ${marks.length} frames`);
    const shot = await pool(marks, 3, async (m, i) => { const f = path.join(pdir, `f${i + 1}.jpg`); await ff(['-ss', m.at.toFixed(3), '-copyts', '-i', video, '-vf', `${assFilter(ass)},scale=960:-2`, '-frames:v', '1', '-q:v', '4', f], 120_000); return fs.existsSync(f) ? { ...m, k: `f${i + 1}`, f } : null; });
    const have = shot.filter((x) => x?.f); const batches = []; for (let i = 0; i < have.length; i += 8) batches.push(have.slice(i, i + 8));
    const ans = (await pool(batches, 3, (b) => askJson(job.L, { stage: 'proof', effort: 'low', maxTokens: 6000, system: PROOF, user: b.map((m) => `${m.k} at ${m.at.toFixed(1)} s: ${m.what}`).join('\n') + '\nThe images follow in the same order.', images: b.map((m) => ({ path: m.f })) }))).flatMap((a) => a?.issues || []);
    const again = [];
    for (const x of ans) {
      const m = have.find((h) => h.k === x.k); if (!m) continue;
      job.log(`proof ${round}: at ${m.at.toFixed(1)} s ${x.problem} -> ${x.fix}`);
      const onShot = edit.shots.find((s) => s.start <= m.at && s.end > m.at);
      if (x.fix === 'drop_text' && m.ref && ['tag', 'fact', 'big', 'name'].includes(m.ref.kind)) edit.text = edit.text.filter((t) => !(t.kind === m.ref.kind && t.start === m.ref.start));
      else if (x.fix === 'drop_text' && m.clip) edit.text = edit.text.filter((t) => !(t.clip === m.clip && t.kind === 'caption')); // the clip's own graphics leave no room: it is heard anyway
      else if (x.fix === 'caption_top' && m.clip) { edit.text = edit.text.map((t) => (t.clip === m.clip && t.kind === 'caption' ? { ...t, top: true } : t)); again.push(m); }
      else if (x.fix === 'swap_picture' && onShot?.slot) {
        const slot = place.slots.find((s) => s.id === onShot.slot); const sp = slot?.spare?.shift(); if (!sp) { fixes.push({ at: m.at, problem: x.problem, fixed: false }); continue; }
        Object.assign(onShot, { file: sp.file, in: +(sp.a + Math.min(0.2, sp.len - (slot.end - slot.start))).toFixed(3), crop: sp.crop, channel: sp.channel, videoId: sp.videoId, title: sp.title }); again.push(m);
      } else { fixes.push({ at: m.at, problem: x.problem, fixed: false }); continue; }
      fixes.push({ at: m.at, problem: x.problem, fix: x.fix, fixed: true });
    }
    if (!fixes.some((f) => f.fixed)) break;
    await join(); marks = again;
  }

  // sound
  const narration = path.join(dir, 'voice.wav'), audio = path.join(dir, 'audio.wav');
  layWav(narration, voice.timeline.items.filter((i) => i.t === 'say').map((v) => ({ file: path.join(job.dir, voice.files[v.id]), at: v.start })), edit.total);
  // the job's music.json, else the channel's usual choice (music/default.json: {"main": "<track>"}), else the beds in turn
  const music = await musicTrack(voice.timeline, edit.total, path.join(dir, 'music.wav'), job.load('music') || readJson(path.join(SOUNDS, 'music', 'default.json')));
  const effects = sfxCues(voice.timeline).map((c) => ({ file: path.join(SOUNDS, 'sfx', `${c.name}.wav`), at: c.at, db: SFX_DB[c.name] })).filter((e) => fs.existsSync(e.file));
  let r = await ff(audioArgs(narration, edit.sound, edit.total, music, audio, effects));
  if (r.code !== 0) throw new Error('audio mix failed: ' + r.err.slice(-400));

  // the long encode can run on a faster machine: stop here and keep the joined picture, the mixed sound and the text
  if (process.env.NO_ENCODE) { writeJson(path.join(dir, 'encode.json'), { total: edit.total, edit }); throw new Error('stopped before the final encode (NO_ENCODE)'); }

  // final: text on top, -14 LUFS, YouTube-friendly encode; long videos get the time they need
  job.progress('final encode'); const t1 = Date.now();
  const final = path.join(job.sub('out'), 'final.mp4'); const loud = path.join(dir, 'final.wav'), picture = path.join(dir, 'picture.mp4');
  // three separate steps: loudness and picture in one process lost seconds of sound on one build of ffmpeg
  r = await ff(['-i', audio, '-af', 'loudnorm=I=-14:TP=-1:LRA=11,aresample=48000,aformat=channel_layouts=stereo', '-c:a', 'pcm_s16le', loud]);
  if (r.code !== 0) throw new Error('loudness step failed: ' + r.err.slice(-400));
  r = await ff(['-i', video, '-vf', assFilter(ass), '-an', ...FINAL_CODEC, '-maxrate', '10M', '-bufsize', '20M', '-pix_fmt', 'yuv420p', '-t', edit.total.toFixed(3), picture], Math.max(60 * 60_000, edit.total * 8000));
  if (r.code !== 0) throw new Error('final encode failed: ' + r.err.slice(-400));
  r = await ff(['-i', picture, '-i', loud, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-t', edit.total.toFixed(3), final + '.tmp.mp4']);
  if (r.code !== 0) throw new Error('joining picture and sound failed: ' + r.err.slice(-400));
  fs.rmSync(picture, { force: true }); fs.rmSync(loud, { force: true });
  fs.renameSync(final + '.tmp.mp4', final);
  // the pieces and working tracks are large and can be rebuilt: the server disk is small
  if (!process.env.KEEP_RENDER) for (const x of [pieces, video, audio, narration]) fs.rmSync(x, { recursive: true, force: true });
  const meta = { file: rel(job.dir, final), seconds: edit.total, shots: edit.shots.length, renderSeconds: Math.round((Date.now() - t0) / 1000), encodeSeconds: Math.round((Date.now() - t1) / 1000), sizeMB: +(fs.statSync(final).size / 1e6).toFixed(1), music: !!music, fixes, edit };
  job.log(`render: ${meta.seconds.toFixed(0)} s of video, ${meta.sizeMB} MB, took ${meta.renderSeconds} s (final encode ${meta.encodeSeconds} s), ${fixes.filter((f) => f.fixed).length} things repaired`);
  return { ...meta, funnel: { seconds: meta.seconds, repaired: fixes.filter((f) => f.fixed).length } };
}
