// Step 11: deliver. The finished file with a readable name, captions, chapter times and the list of sources for the description.
import fs from 'node:fs';
import path from 'node:path';
import { fmtT, rel } from '../lib.mjs';
import { captionRows, star } from './edit.mjs';

const stamp = (s) => { const ms = Math.round(s * 1000); const p = (x, l = 2) => String(x).padStart(l, '0'); return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`; };
export const slug = (t) => String(t).normalize('NFKD').replace(/[—–:\/]/g, ' ').replace(/[^\w\s-]/g, '').trim().replace(/[\s-]+/g, '-').slice(0, 71).replace(/-[^-]*$/, (t, i, all) => (all.length > 70 ? '' : t)) || 'video';

export function srt(edit, voice) {
  const rows = [...voice.timeline.items.filter((i) => i.t === 'say').flatMap((i) => captionRows(i.words, 0)), ...edit.text.filter((t) => t.kind === 'caption')].sort((a, b) => a.start - b.start);
  return rows.map((r, i) => `${i + 1}\n${stamp(r.start)} --> ${stamp(r.end)}\n${star(r.text)}\n`).join('\n');
}

export async function deliver(job, parsed, edit, voice, meta, check) {
  if (voice.stand_in && !process.env.ALLOW_STAND_IN) throw new Error('made with the test voice: not delivered');
  const out = job.sub('out'); const name = slug(parsed.title);
  const video = path.join(out, `${name}.mp4`); fs.rmSync(video, { force: true }); fs.linkSync(path.join(job.dir, meta.file), video);
  fs.writeFileSync(path.join(out, `${name}.srt`), srt(edit, voice));
  const chapters = edit.sections.map((s, i) => `${fmtT(i ? s.at : 0)} ${s.title}`).join('\n');
  const sources = [...new Map(edit.shots.filter((s) => s.videoId).map((s) => [s.videoId, `${s.channel || s.title}: ${/^https?:/.test(s.videoId) ? s.videoId : 'https://youtu.be/' + s.videoId}`])).values()];
  fs.writeFileSync(path.join(out, `${name}.txt`), `${parsed.title}\n\nCHAPTERS\n${chapters}\n\nFOOTAGE SOURCES\n${sources.join('\n')}\n`);
  job.log(`delivered ${name}.mp4 (${meta.sizeMB} MB), ${check.issues.length} notes`);
  return { video: rel(job.dir, video), captions: rel(job.dir, path.join(out, `${name}.srt`)), notes: rel(job.dir, path.join(out, `${name}.txt`)), seconds: meta.seconds, sizeMB: meta.sizeMB, issues: check.issues, funnel: { sources: sources.length } };
}
