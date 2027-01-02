// What the website shows for a finished job: the same choices as the lab page (src/v3/page.mjs), as data.
//   words     clips grouped by the case's milestones (story order), strong ones first
//   news      newest station reports first, plus an honest line when no recent report exists
//   broll     the background loop on top, then every shot
//   visuals   same as broll
//   original  ranked links to the likely original uploads
// Rejected clips are never shown. File paths are relative to the job folder; the server signs them.
import fs from 'node:fs';
import path from 'node:path';
import { isSensitive } from './v3/sensitive.mjs';

const readJson = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null);
/** The judge's one-liner for the client, without any face-check or score talk (older jobs mention them). */
function why(reason) {
  if (!reason) return null;
  const parts = String(reason).split(/;|, but | but |, though | though | despite |, although /i).map((x) => x.trim()).filter(Boolean);
  const clean = parts.filter((x) => !/face[- ]?(check|match)|\d+\s?%|\bscore\b/i.test(x));
  const out = (clean.length ? clean : []).join('; ');
  return out ? out.charAt(0).toUpperCase() + out.slice(1).replace(/[.,;]+$/, '') : null;
}
const strongFirst = (a, b) => (a.final === b.final ? (b.value || 0) - (a.value || 0) : a.final === 'KEEP' ? -1 : 1);

function clipView(dir, c) {
  const poster = ['_f1.jpg', '_f0.jpg'].map((s) => `clips/${c.id}${s}`).find((p) => fs.existsSync(path.join(dir, p))) || null;
  return {
    id: c.id,
    file: c.file,
    poster,
    videoId: c.videoId,
    start: Math.max(0, Math.floor(c.start || 0)),
    end: Math.round(c.end || 0),
    seconds: Math.round((c.end || 0) - (c.start || 0)),
    title: c.title || '',
    channel: c.channel || '',
    age: c.age || '',
    quote: c.quote ? String(c.quote).slice(0, 240) : null,
    speaker: c.quote ? c.speaker || null : null,
    what: c.quote ? null : c.what || null,
    why: c.quote ? null : why(c.judge?.reason),
    strength: c.final === 'KEEP' ? 'strong' : 'maybe',
    /** broll only: how we know it is him: face = face match, caption = name on screen / in the words, title = only the video's title says so */
    identity: c.identity || null,
    logo: (c.judge?.problems || []).includes('big_logo'),
    copies: c.copies?.length || 0,
    sensitive: isSensitive(c),
  };
}

export function buildResult(dir) {
  const research = readJson(path.join(dir, 'research.json'));
  if (!research) return null;
  const type = research.type || 'words';
  const out = { type, lead: research.plan?.line_for_client || research.case?.title || '', subject: research.subject || '', people: (research.case?.people || []).filter((p) => p.is_main).map((p) => p.name).slice(0, 3), note: null, loop: null, sections: [], source: null, originals: [], shown: 0, strong: 0 };

  if (type === 'original') {
    const src = research.source;
    if (src) out.source = { videoId: src.videoId, title: src.title || '', channel: src.channel || '' };
    for (const c of (research.candidates || []).filter((c) => c.same !== 'no').slice(0, 6)) {
      out.originals.push({ videoId: c.videoId, title: c.title || '', channel: c.channel || '', verified: !!c.verified, length: c.length || '', age: c.age || '', same: c.same === 'yes' ? 'yes' : 'maybe', overlay: c.overlay || 'unsure', note: c.note || null });
      if (c.same === 'yes' && c.overlay !== 'yes') out.strong++;
    }
    out.shown = out.originals.length;
    return out;
  }

  const judged = readJson(path.join(dir, 'judge.json'));
  if (!judged) return out;
  const clips = (judged.clips || []).filter((c) => c.final === 'KEEP' || c.final === 'MAYBE').filter((c) => c.file && fs.existsSync(path.join(dir, c.file)));
  out.shown = clips.length;
  out.strong = clips.filter((c) => c.final === 'KEEP').length;

  // broll / visuals: the silent background loop; words / news: every clip joined into one video, with sound
  const lp = readJson(path.join(dir, (type === 'words' || type === 'news') ? 'merge.json' : 'loop.json'));
  if (lp?.file && fs.existsSync(path.join(dir, lp.file))) {
    const f = lp.funnel || {};
    out.loop = { file: lp.file, seconds: Math.round(f.seconds || 0), shots: f.shots || 0, videos: f.videos || 0, target: f.target || 0, short: !!(f.target && f.seconds < f.target * 0.8), sound: !!lp.sound };
  }

  // honest notes (never ops talk): what is missing, what is uncertain
  const notes = [];
  if (!out.shown && judged.clips?.length) {
    const poor = judged.clips.filter((c) => (c.reasons || []).some((r) => /picture/.test(r))).length;
    notes.push(`We checked ${judged.clips.length} clips and none was good enough: ${poor * 2 > judged.clips.length ? 'most had a poor picture or a box over it' : 'they did not show what you asked for'}. Try naming the interview or event, or paste a video link.`);
  }
  if (research.parse?.also_background && (type === 'words' || type === 'news')) notes.push('The background video you asked for is made as a separate request: look for it in your list.');
  if (out.loop?.short) notes.push(`The background loop is ${out.loop.seconds} seconds, not the ${out.loop.target} you asked for: this is all the usable footage we found.`);
  const missing = (judged.coverage?.missing || []).filter(Boolean);
  if (missing.length) notes.push(`Not found: ${missing.join('; ')}.`);
  const byTitle = clips.filter((c) => c.identity === 'title').length;
  if (type === 'broll' && byTitle) notes.push(`${byTitle} of ${clips.length} clip${clips.length === 1 ? '' : 's'} go by the video title only (his face or name is not confirmed on screen). Check them before you use them.`);
  if (clips.some((c) => isSensitive(c))) notes.push('Some clips show violence or abuse (marked "Sensitive"). YouTube may limit videos that use them, and they are left out of the loop.');
  if ((type !== 'news' || !out.shown || research.parse?.also_background) && notes.length) out.note = notes.join(' ');

  if (type === 'words') {
    const ms = research.case?.milestones || [];
    const groups = [...ms.map((m) => ({ id: m.id, title: m.what || '', sub: m.date || '' })), { id: null, title: 'More of them talking', sub: '' }];
    for (const g of groups) {
      const cs = clips.filter((c) => (g.id ? c.milestone === g.id : !ms.some((m) => m.id === c.milestone))).sort(strongFirst);
      if (cs.length) out.sections.push({ title: g.title, sub: g.sub, clips: cs.map((c) => clipView(dir, c)) });
    }
  } else if (type === 'news') {
    const cs = [...clips].sort((a, b) => (a.final === b.final ? (a.ageDays ?? 9e9) - (b.ageDays ?? 9e9) : a.final === 'KEEP' ? -1 : 1));
    const fresh = cs.filter((c) => c.final === 'KEEP').map((c) => c.ageDays).filter((d) => d != null);
    if (research.recency === 'latest' && (!fresh.length || Math.min(...fresh) > 14)) {
      out.note = `No TV station has posted a report on the newest development yet.${research.case?.latest ? ' ' + research.case.latest : ''}${fresh.length ? ` The newest station report here is ${Math.min(...fresh)} days old.` : ''}`;
    }
    out.sections.push({ title: 'News reports', sub: 'Strong reports first, newest first.', clips: cs.map((c) => clipView(dir, c)) });
  } else {
    out.sections.push({ title: 'All shots', sub: '', clips: [...clips].sort(strongFirst).map((c) => clipView(dir, c)) });
  }
  return out;
}
