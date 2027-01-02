// Fetch footage of one person from YouTube into work/fetched, for tools/shots.mjs to cut. Only a few stretches of each video
// are taken, never the whole of a long one. The video step (steps/cover.mjs) does this by itself; this is for a hand run.
//   node src/tools/fetch.mjs "Yella Beezy" ["news" "interview" "music video" ...]
// YTDLP names the downloader when it is not on the path ("python -m yt_dlp" as "python|-m|yt_dlp"), see youtube.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { CFG, mkdir, pool } from '../lib.mjs';
import { isHost } from '../topics.mjs';
import { search, downloadPart } from '../youtube.mjs';

const FETCH = { results: 4, stretches: ['*20-50', '*90-115'], maxSeconds: 3600 };
const [person, ...kinds] = process.argv.slice(2);
if (!person || isHost(person)) { console.error('usage: fetch.mjs "<person>" [kind of video] ...'); process.exit(1); }
const dir = mkdir(path.join(CFG.root, 'work', 'fetched', person.toLowerCase().replace(/[^a-z0-9]+/g, '-')));

const found = new Map();
for (const kind of kinds.length ? kinds : ['news', 'interview', 'official music video']) {
  for (const v of await search(`${person} ${kind}`, FETCH.results)) {
    // the person must be in the title, and the narrator's own videos are never taken
    if (v.title.toLowerCase().includes(person.toLowerCase()) && !isHost(`${v.title} ${v.channel}`) && v.seconds >= 30 && v.seconds <= FETCH.maxSeconds) found.set(v.id, v);
  }
}
console.log(`${person}: ${found.size} videos`);

await pool([...found.values()], 3, async (v) => {
  for (const [i, part] of FETCH.stretches.entries()) {
    const stem = path.join(dir, `${v.id}.${i}`);
    if (fs.existsSync(stem + '.mp4') || Number(part.split('-')[0].slice(1)) >= v.seconds - 10) continue;
    const why = await downloadPart(v.id, part, stem);
    if (why) { console.log('not fetched', v.id, why); break; }
    fs.writeFileSync(stem + '.json', JSON.stringify({ videoId: v.id, title: v.title, channel: v.channel, person }));
  }
});
console.log(`${person}: ${fs.readdirSync(dir).filter((f) => f.endsWith('.mp4')).length} stretches held`);
