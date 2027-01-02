// Long footage -> short labelled single shots. Used by tools/shots.mjs (by hand) and steps/cover.mjs (automatic).
import fs from 'node:fs';
import path from 'node:path';
import { sha1, sh, pool } from './lib.mjs';
import { isHost } from './topics.mjs';
import { motionOf, shotsOf } from './motion.mjs';

export const PIECE = { min: 1.5, max: 3.5, perClip: 2, perVideo: 8, minWidth: 640, perSheet: 20, trim: 0.08 };

async function probe(file) {
  const r = await sh('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', file]);
  const j = JSON.parse(r.out || '{}');
  return { w: j.streams?.[0]?.width || 0, h: j.streams?.[0]?.height || 0, seconds: Number(j.format?.duration) || 0 };
}

async function cutsIn(file) {
  const r = await sh('ffmpeg', ['-hide_banner', '-nostdin', '-i', file, '-an', '-vf', "select='gt(scene,0.3)',showinfo", '-f', 'null', '-'], { timeoutMs: 300_000 });
  return [...r.err.matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1]));
}

const mean = (v) => (v?.length ? v.reduce((n, x) => n + x, 0) / v.length : 0);

/**
 * The liveliest single shots of one source clip, encoded into <dir>/clips. source: {file, videoId, title, channel, people,
 * shows, shots, perClip}; used counts the pieces taken per video, so one video never floods the library.
 */
export async function cutSource(s, dir, used = new Map()) {
  const info = await probe(s.file);
  if (!info.seconds || info.w < PIECE.minWidth || info.w < info.h) return [];
  fs.mkdirSync(path.join(dir, 'clips'), { recursive: true });
  const found = shotsOf(info.seconds, await cutsIn(s.file), s.shots || [], PIECE);
  for (const x of found) {
    const len = Math.min(PIECE.max, x.b - x.a); const motion = await motionOf(s.file, { from: x.a, seconds: x.b - x.a }) || [];
    // the liveliest stretch of a long shot
    const width = Math.round(len / 0.25); let at = 0, best = -1;
    for (let i = 0; i * 0.25 + len <= x.b - x.a + 0.01; i++) { const v = mean(motion.slice(i, i + width)); if (v > best) { best = v; at = i * 0.25; } }
    x.from = x.a + at; x.len = len; x.move = Math.max(0, best);
  }
  const out = [];
  for (const x of found.sort((p, q) => q.move - p.move).slice(0, s.perClip || PIECE.perClip)) {
    if ((used.get(s.videoId) || 0) >= PIECE.perVideo) break;
    used.set(s.videoId, (used.get(s.videoId) || 0) + 1);
    const id = `o-${sha1(`${s.file}@${x.from.toFixed(2)}`).slice(0, 8)}`;
    const c = x.look?.crop || {}; const cw = 1 - (c.left || 0) - (c.right || 0), ch = 1 - (c.top || 0) - (c.bottom || 0);
    const crop = cw < 0.999 || ch < 0.999 ? `crop=iw*${cw.toFixed(3)}:ih*${ch.toFixed(3)}:iw*${(c.left || 0).toFixed(3)}:ih*${(c.top || 0).toFixed(3)},` : '';
    const r = await sh('nice', ['-n', '19', 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-ss', x.from.toFixed(2), '-t', x.len.toFixed(2), '-i', s.file, '-an', '-vf', `${crop}scale=1280:720:force_original_aspect_ratio=increase:flags=lanczos,crop=1280:720,setsar=1,fps=30`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', path.join(dir, 'clips', id + '.mp4')]);
    if (r.code !== 0) continue;
    out.push({ id, file: `clips/${id}.mp4`, kind: 'clip', seconds: +x.len.toFixed(2), source_url: `https://www.youtube.com/watch?v=${s.videoId}`, source_title: s.title, channel: s.channel, hints: { people: s.people || [], shows: x.look?.shows || s.shows || '' } });
  }
  return out;
}

export const PROMPT = `You label short video pieces for a footage library. The library feeds videos of an American channel: a man who served 26 years
in federal prison talks about prison, street life, family, change, and people in the news. Each row of the picture shows TWO pieces; each piece is
three frames (start, middle, end) with its number on the first frame. Look at every piece.

keep=false for: a cartoon, game or AI-made picture; a title card, end screen, text graphic or slideshow of text; big burnt-in captions or subtitles
(look at the bottom of every frame); a person in an interview, facing the camera or an interviewer and speaking, unless they are the named person; a stock or
agency watermark across the picture; blurry or very dark; a movie or TV drama scene; clearly outside the United States; graphic violence, dead
bodies, a gun pointed at the camera; an UNNAMED person talking to the camera or into a microphone (a viewer would take them for our narrator);
a plain wall, sky or object with no clear meaning; anything where the picture changes to another shot inside the piece.

For a kept piece give:
- people: [{"name","proof"}] only when the named person is visible. proof = name-on-screen | court-or-news | known-face | title-only. A name that comes
  only from the video's title or the hint is "title-only". Never guess a name from looks alone. Unnamed people: [].
- tags: 2 to 5 of: money, jewelry, cars, police, arrest, handcuffs, court, judge, lawyer, prison, cell, cell-door, keys, officer, bunk, prison-yard,
  visit, phone, letter, food, neighborhood, street, porch, corner-store, barbershop, basketball, crew, brotherhood, party, new-year, fireworks,
  crowd, family, mother, father, children, funeral, cemetery, studio, stage, music-video, mirror, clock, calendar, sunrise, city, harlem,
  new-york, book, school, studying, graduation, work, job, home, house, argument, alone, thinking, phone-scrolling, social-media, tv-news,
  mugshot, headline, microphone, livestream (add a word if none fits).
- action: walking|rapping|performing|laughing|talking|driving|arresting|counting|hugging|sitting|none
- mood: celebration|sad|tense|neutral
- us: yes|unsure (unsure only for close-ups with no locale)
- place: a US city if the picture or title makes it certain, else null
- text_on_screen: true when a station banner, lower third or any caption is visible
- quality: 1-5 (sharp, clear subject, good light)
- desc: one sentence saying what is actually visible

Answer with JSON only: {"pieces":[{"n":"<number as shown>","keep":true,"people":[],"tags":[],"action":"","mood":"","us":"","place":null,"text_on_screen":false,"quality":3,"desc":""}]}
Rejected pieces: {"n":"<number>","keep":false}. One entry for every piece on the sheet.
`;

const LIST = `
The pieces on this sheet (number | source video title | earlier note):
`;

const font = () => {
  const d = process.env.FONTS_DIR || '/usr/share/fonts/truetype/dejavu';
  const f = fs.readdirSync(d).find((x) => /bold/i.test(x) && x.endsWith('.ttf')) || fs.readdirSync(d).find((x) => x.endsWith('.ttf'));
  return path.join(d, f).replace(/\\/g, '/').replace(/:/g, '\\:');
};

/** Contact sheets of the pieces, 20 to a picture. Returns [{name, jpg, ids, text}] (text: the question, with an optional extra rule). */
export async function makeSheets(dir, open, out = path.join(dir, 'q'), extra = '') {
  fs.mkdirSync(out, { recursive: true }); const rows = path.join(dir, 'rows'); fs.mkdirSync(rows, { recursive: true });
  const fontfile = font();
  // one thread for each decoder and few rows at once: the server's container runs out of threads otherwise, and ffmpeg then
  // fails or hangs
  await pool(open, 4, async (p) => {
    const row = path.join(rows, p.id + '.jpg'); if (fs.existsSync(row)) return;
    const input = []; for (const at of [0.05, p.seconds / 2, Math.max(0, p.seconds - 0.15)]) input.push('-threads', '1', '-ss', at.toFixed(2), '-i', path.join(dir, p.file));
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-filter_complex_threads', '1', ...input, '-filter_complex', `[0:v]scale=320:180,drawtext=fontfile='${fontfile}':text='${p.id.slice(2)}':fontsize=22:fontcolor=yellow:box=1:boxcolor=black[a];[1:v]scale=320:180[b];[2:v]scale=320:180,pad=326:180:0:0:magenta[c];[a][b][c]hstack=3`, '-frames:v', '1', '-threads', '1', row];
    for (let i = 0; i < 2; i++) { if ((await sh('ffmpeg', args, { timeoutMs: 60_000 })).code === 0) break; fs.rmSync(row, { force: true }); }
  });
  const sheets = [];
  for (let i = 0; i < open.length; i += PIECE.perSheet) {
    const part = open.slice(i, i + PIECE.perSheet).filter((p) => fs.existsSync(path.join(rows, p.id + '.jpg')));
    if (!part.length) continue;
    const name = `s-${sha1(part.map((p) => p.id).join()).slice(0, 10)}`; const jpg = path.join(out, name + '.jpg');
    const layout = part.map((_, k) => `${(k % 2) * 966}_${Math.floor(k / 2) * 184}`).join('|');
    const sheet = part.length === 1 ? ['-vf', 'null'] : ['-filter_complex', `xstack=inputs=${part.length}:layout=${layout}:fill=magenta`];
    const r = await sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...part.flatMap((p) => ['-i', path.join(rows, p.id + '.jpg')]), ...sheet, '-frames:v', '1', '-q:v', '3', jpg]);
    if (r.code !== 0) { console.log('sheet failed', r.err.slice(-200)); continue; }
    const list = part.map((p) => `${p.id.slice(2)} | ${p.source_title.slice(0, 90)} | ${[...(p.hints.people || []), p.hints.shows].filter(Boolean).join('; ').slice(0, 120)}`).join('\n');
    sheets.push({ name, jpg, ids: part.map((p) => p.id), text: `${PROMPT}${extra}${LIST}${list}\n` });
  }
  return sheets;
}

/** Catalog entries (the pack format) from the labels; answers: Map of piece number -> label. */
export function toCatalog(pieces, answers) {
  const out = []; let rejected = 0, open = 0;
  for (const p of pieces) {
    const a = answers.get(p.id.slice(2));
    if (!a) { open++; continue; }
    if (!a.keep || a.us === 'no' || !a.desc) { rejected++; continue; }
    const { hints, ...piece } = p;
    out.push({ ...piece, people: (a.people || []).filter((x) => x?.name && !isHost(x.name)), tags: a.tags || [], action: a.action || 'none', mood: a.mood || 'neutral', us: a.us || 'unsure', place: a.place || null, text_on_screen: !!a.text_on_screen, quality: Number(a.quality) || 3, desc: String(a.desc) });
  }
  return { catalog: out, rejected, open };
}
