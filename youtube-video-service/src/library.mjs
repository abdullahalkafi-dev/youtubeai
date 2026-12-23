// Our own library of checked mood footage (prison, courthouse, police, streets, phones, families ...), used for the lines
// that talk about life and not about one person. Files are copied, because search results are cleaned after 30 days.
//   node src/library.mjs seed        run the library's own searches (skips the ones already done), then add the clips
//   node src/library.mjs add <fj..>  add the good shots of finished visuals searches
//   node src/library.mjs list        what is in it
import fs from 'node:fs';
import path from 'node:path';
import { CFG, mkdir, readJson, writeJson, sha1, sh } from './lib.mjs';
import { Job } from './job.mjs';
import { footageClips, getFootage } from './steps/footage.mjs';
import { lookClips } from './steps/look.mjs';

// a building or a thing without a clear meaning (atrium, letters, flames) fits no line: it is not kept
export const LIB = { minQuality: 6, perVideo: 14, vague: ['building', 'other', 'studio', 'stage'] };
const dir = () => path.join(CFG.root, 'work', 'library');
const indexFile = () => path.join(dir(), 'index.json');

/** Library clips in the shape of search clips, with their look. */
export function libraryClips() {
  const idx = readJson(indexFile(), { clips: [] });
  return idx.clips.filter((c) => !c.off && fitsLibrary(c.look) && fs.existsSync(path.join(dir(), c.file))).map((c) => ({ key: `lib/${c.id}`, job: 'library', file: path.join(dir(), c.file), seconds: c.seconds, channel: c.channel, videoId: c.videoId, title: c.title, strong: true, need: 'library', needType: 'visuals', text: '', look: { ...c.look, shots: [{ a: 0, b: c.seconds, ...c.look }] } }));
}

/** Good for the library: sharp, no readable text, nobody recognisable, no talking heads. */
export const fitsLibrary = (look) => !!look && look.usable && look.quality >= LIB.minQuality && !LIB.vague.includes(look.setting) && look.text !== 'large' && look.people !== 'identifiable' && !look.talking && !look.studio && (look.crop?.left || 0) + (look.crop?.right || 0) < 0.1;

export async function addToLibrary(job, clips, looks) {
  mkdir(dir());
  const idx = readJson(indexFile(), { clips: [] });
  const have = new Set(idx.clips.map((c) => c.from)); const per = {};
  for (const c of idx.clips) per[c.videoId] = (per[c.videoId] || 0) + 1;
  let added = 0;
  for (const c of clips) for (const shot of looks[c.key]?.shots || []) {
    const { a, b, ...look } = shot;
    const from = `${c.videoId}@${Math.round((c.start + a) * 2) / 2}`;
    if (have.has(from) || !fitsLibrary(look) || (per[c.videoId] || 0) >= LIB.perVideo) continue;
    const id = sha1(from).slice(0, 10); const file = `${id}.mp4`;
    const r = await sh('nice', ['-n', '19', 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-ss', a.toFixed(2), '-t', (b - a).toFixed(2), '-i', c.file, '-an', '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p', path.join(dir(), file)]);
    if (r.code !== 0) { job.warn(`library copy failed ${c.key}`); continue; }
    idx.clips.push({ id, file, from, seconds: +(b - a).toFixed(2), channel: c.channel, videoId: c.videoId, title: c.title, look });
    have.add(from); per[c.videoId] = (per[c.videoId] || 0) + 1; added++;
  }
  writeJson(indexFile(), idx);
  job.log(`library: ${added} shots added, ${idx.clips.length} in total`);
  return added;
}

const SEEDS = [
  ['s1', 'Footage inside a prison housing unit: cell doors closing, tiers, corridors, officers walking with keys. Clean shots, no text.'],
  ['s2', 'Footage of prison phones and visiting rooms: an inmate phone on the wall, visiting booths, empty visiting tables.'],
  ['s3', 'Footage of a courtroom and courthouse: judge gavel, empty witness stand, jury box, courthouse steps, lawyers walking with files.'],
  ['s4', 'Cinematic night driving footage: headlights on a dark road, view from inside a car at night, city lights through a windshield.'],
  ['s5', 'Footage of a hand holding a phone in the dark, a phone lighting up at night, texting close up, a man awake in bed at night.'],
  ['s6', 'Footage of Christmas at home: family opening presents, a Christmas tree with lights, an empty chair at a dinner table, snowy street with lights.'],
  ['s7', 'Footage of police lights at night, handcuffs being put on, police cars, crime scene tape. No violence.'],
  ['s8', 'Footage of a prison exterior and razor wire fence, guard tower, prison gate opening, prison yard.'],
  ['s9', 'Cinematic footage of city streets at night in a Black neighborhood: corner store, street lights, apartment buildings, young men walking, no faces close up.'],
  ['s10', 'Footage of a father with his children, family hugging, a mother looking out of a window, old family photographs, a cemetery with flowers.'],
];

if (process.argv[1]?.endsWith('library.mjs')) {
  const [cmd, ...rest] = process.argv.slice(2);
  const job = new Job('library', { script: 'library', cap: 6 });
  const add = async (ids) => {
    const clips = ids.flatMap((id) => footageClips(id));
    if (clips.length) await addToLibrary(job, clips, await lookClips(job, clips));
  };
  if (cmd === 'seed') {
    const seeds = SEEDS.filter(([id]) => !rest.length || rest.includes(id));
    for (let i = 0; i < seeds.length; i += 2) {
      const part = seeds.slice(i, i + 2).map(([id, ask]) => ({ id, type: 'visuals', ask }));
      const r = await getFootage(job, part, null, { reuse: false });
      const clips = Object.values(r.pools).flat();
      if (clips.length) await addToLibrary(job, clips, await lookClips(job, clips));
    }
  } else if (cmd === 'add') await add(rest);
  else for (const c of readJson(indexFile(), { clips: [] }).clips) console.log(c.id, c.look.setting, c.look.quality, `${c.seconds}s`, c.look.shows);
  job.finish();
}
