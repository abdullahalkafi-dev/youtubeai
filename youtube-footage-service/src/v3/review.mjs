// Step 6 REVIEW: a pack for a human (or Claude in the dev session) to label every clip, instead of a paid referee model.
// review.md lists each clip with its contact sheet, words and the judge's verdict. Labels go in labels.json:
//   {"c01":{"label":"keep|maybe|reject","note":"why"}, ...}
// `node src/v3/run.mjs <job> --score` compares the judge with the labels.
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson, fmtT } from './lib.mjs';

export function review(job, judged, research) {
  const order = { KEEP: 0, MAYBE: 1, REJECT: 2 };
  const clips = [...judged.clips].sort((a, b) => order[a.final] - order[b.final] || b.value - a.value);
  const md = [`# Review: ${job.id}`, '', `Request: ${job.ask}`, '', `Case: ${research.case?.title || ''} | latest: ${research.case?.latest || ''}`, '',
    'Label each clip in labels.json: keep (I would put it in his library), maybe, reject. One short note.', ''];
  for (const c of clips) {
    md.push(`## ${c.id} | judge ${c.final}${c.reasons?.length ? ' (' + c.reasons.join('; ') + ')' : ''}`,
      `- ${c.title} | ${c.channel} | ${c.age} | https://youtu.be/${c.videoId}?t=${Math.floor(c.start)} | ${fmtT(c.start)}-${fmtT(c.end)} (${c.seconds}s)`,
      `- reader: ${c.speaker} (${c.speaker_is}) match ${c.match} standalone ${c.standalone} milestone ${c.milestone || '-'} lane ${c.lane}`,
      `- judge: fits ${c.judge.fits_request} talking ${c.judge.who_is_talking} on screen ${c.judge.person_on_screen} standalone ${c.judge.standalone} picture ${c.judge.picture} problems ${(c.judge.problems || []).join(',') || '-'} | ${c.judge.reason}`,
      `- face: ${c.face ? JSON.stringify(c.face) : 'no refs'} | copies elsewhere: ${c.copies?.length || 0}`,
      `- sheet: ${path.join(job.dir, c.sheet)}`,
      `- words: ${(c.text || '').slice(0, 700)}`, '');
  }
  fs.writeFileSync(path.join(job.dir, 'review.md'), md.join('\n'));
  const lf = path.join(job.dir, 'labels.json');
  if (!fs.existsSync(lf)) writeJson(lf, Object.fromEntries(clips.map((c) => [c.id, { label: '', note: '' }])));
  return { file: 'review.md', labels: 'labels.json', funnel: { clips: clips.length } };
}

/** Judge vs labels. "Usable" = labelled keep. Pass mark (doc 14): at least 7 of the top 10 delivered clips usable. */
export function score(job) {
  const judged = readJson(job.file('judge')); const labels = readJson(path.join(job.dir, 'labels.json'), {});
  const rows = judged.clips.map((c) => ({ id: c.id, judge: c.final, label: labels[c.id]?.label || '', note: labels[c.id]?.note || '', value: c.value }));
  const labelled = rows.filter((r) => r.label);
  if (!labelled.length) return { error: 'no labels yet in labels.json' };
  const order = { KEEP: 0, MAYBE: 1, REJECT: 2 };
  const delivered = rows.filter((r) => r.judge !== 'REJECT').sort((a, b) => order[a.judge] - order[b.judge] || b.value - a.value);
  const top10 = delivered.slice(0, 10).filter((r) => r.label);
  const t = (j, l) => labelled.filter((r) => r.judge === j && r.label === l).length;
  return {
    labelled: labelled.length, usable: labelled.filter((r) => r.label === 'keep').length,
    top10Usable: `${top10.filter((r) => r.label === 'keep').length} of ${top10.length}`,
    judgeKeepRight: `${t('KEEP', 'keep')} of ${labelled.filter((r) => r.judge === 'KEEP').length}`,
    judgeRejectRight: `${t('REJECT', 'reject')} of ${labelled.filter((r) => r.judge === 'REJECT').length}`,
    goodClipsHidden: labelled.filter((r) => r.judge === 'REJECT' && r.label === 'keep').map((r) => r.id),
    badClipsShown: labelled.filter((r) => r.judge === 'KEEP' && r.label === 'reject').map((r) => `${r.id}: ${r.note}`),
    table: { KEEP: { keep: t('KEEP', 'keep'), maybe: t('KEEP', 'maybe'), reject: t('KEEP', 'reject') }, MAYBE: { keep: t('MAYBE', 'keep'), maybe: t('MAYBE', 'maybe'), reject: t('MAYBE', 'reject') }, REJECT: { keep: t('REJECT', 'keep'), maybe: t('REJECT', 'maybe'), reject: t('REJECT', 'reject') } },
  };
}
