// Step 7 PAGE: the client's view, one layout per ask type. Rejected clips are hidden.
//  words   - clips in story order (case milestones, oldest first), strong ones first
//  news    - newest reports first: link, channel, age, what it shows, timestamp, and the cut clip
//  broll / visuals - the background loop on top, then every shot
//  original - ranked links to the likely original uploads, with why
import fs from 'node:fs';
import path from 'node:path';
import { mkdir, fmtT } from './lib.mjs';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const css = `:root{--bg:#f4f5f7;--card:#fff;--ink:#14161a;--mute:#5d6470;--line:#e3e6eb;--accent:#4f46e5;--soft:#eef0ff;--ok:#e3f6e8;--warn:#fff4d6}@media(prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#181b21;--ink:#eceef2;--mute:#9aa3b0;--line:#272b33;--accent:#8b87ff;--soft:#23233f;--ok:#14301d;--warn:#33290f}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,sans-serif}a{color:var(--accent)}.wrap{max-width:1200px;margin:0 auto;padding:0 16px}
header{background:var(--card);border-bottom:1px solid var(--line);padding:22px 0}h1{font-size:22px;margin:6px 0}header p{color:var(--mute);margin:0}
section{padding:20px 0 0}h2{font-size:17px;margin:0 0 4px}.sub{color:var(--mute);font-size:13px;margin-bottom:10px}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px}video{width:100%;aspect-ratio:16/9;background:#000;border-radius:8px}.t{font-weight:600;font-size:14px;margin-top:6px}.m{color:var(--mute);font-size:12.5px}.q{font-size:13.5px;border-left:3px solid var(--line);padding-left:8px;margin-top:6px}
.tag{display:inline-block;border-radius:999px;padding:1px 9px;font-size:12px;margin:6px 4px 0 0;background:var(--soft)}.tag.ok{background:var(--ok)}.tag.w{background:var(--warn)}footer{color:var(--mute);font-size:12.5px;padding:28px 0 40px}
.big video{max-width:960px}`;

const link = (c) => `https://youtu.be/${esc(c.videoId)}${c.start ? `?t=${Math.floor(c.start)}` : ''}`;
function card(job, out, c) {
  fs.copyFileSync(path.join(job.dir, c.file), path.join(out, 'media', `${c.id}.mp4`));
  const tags = [`<span class="tag ${c.final === 'KEEP' ? 'ok' : 'w'}">${c.final === 'KEEP' ? 'strong' : 'maybe'}</span>`];
  if (c.copies?.length) tags.push(`<span class="tag">also in ${c.copies.length} other upload${c.copies.length > 1 ? 's' : ''}</span>`);
  if ((c.judge?.problems || []).includes('graphic_violence_or_drugs')) tags.push('<span class="tag w">sensitive</span>');
  const words = c.quote ? `<div class="q">“${esc(String(c.quote).slice(0, 220))}” <span class="m">— ${esc(c.speaker)}</span></div>` : c.what ? `<div class="q">${esc(c.what)}</div>` : '';
  return `<div class="card"><video controls preload="none" playsinline src="media/${c.id}.mp4#t=0.1"></video><div class="t"><a href="${link(c)}" target="_blank" rel="noopener">${esc(c.title)}</a></div><div class="m">${esc(c.channel)} · ${esc(c.age)} · ${fmtT(c.start)}–${fmtT(c.end)}</div>${words}${tags.join('')}</div>`;
}

export function page(job, judged, research, loopOut = null) {
  const out = mkdir(path.join(job.dir, 'page')); mkdir(path.join(out, 'media'));
  const type = research.type || 'words';
  let body = '', count = 0, strong = 0;
  if (type === 'original') {
    const src = research.source;
    body += `<section><div class="wrap"><h2>Your link</h2><div class="sub"><a href="https://youtu.be/${esc(src.videoId)}" target="_blank" rel="noopener">${esc(src.title)}</a> · ${esc(src.channel)}</div><h2>Likely originals</h2><div class="sub">Best match first. Check the first one; thumbnails can mislead.</div><div class="grid">`;
    for (const c of research.candidates.filter((c) => c.same !== 'no').slice(0, 6)) {
      count++; if (c.same === 'yes' && c.overlay !== 'yes') strong++;
      body += `<div class="card"><a href="https://youtu.be/${esc(c.videoId)}" target="_blank" rel="noopener"><img src="https://i.ytimg.com/vi/${esc(c.videoId)}/hqdefault.jpg" style="width:100%;border-radius:8px" alt=""></a><div class="t"><a href="https://youtu.be/${esc(c.videoId)}" target="_blank" rel="noopener">${esc(c.title)}</a></div><div class="m">${esc(c.channel)}${c.verified ? ' ✓' : ''} · ${esc(c.length)} · ${esc(c.age)}</div><span class="tag ${c.same === 'yes' ? 'ok' : 'w'}">${c.same === 'yes' ? 'same footage' : 'maybe same'}</span><span class="tag ${c.overlay === 'no' ? 'ok' : 'w'}">${c.overlay === 'no' ? 'clean picture' : c.overlay === 'yes' ? 'has overlay' : 'overlay unsure'}</span>${c.note ? `<div class="m">${esc(c.note)}</div>` : ''}</div>`;
    }
    body += '</div></div></section>';
  } else {
    const clips = judged.clips.filter((c) => c.final !== 'REJECT');
    count = clips.length; strong = clips.filter((c) => c.final === 'KEEP').length;
    const sortStrong = (a, b) => (a.final === b.final ? (b.value || 0) - (a.value || 0) : a.final === 'KEEP' ? -1 : 1);
    if ((type === 'broll' || type === 'visuals') && loopOut?.file) {
      fs.copyFileSync(path.join(job.dir, loopOut.file), path.join(out, 'media', 'loop.mp4'));
      body += `<section class="big"><div class="wrap"><h2>Background loop (${fmtT(loopOut.funnel.seconds)}, no sound)</h2><div class="sub">${loopOut.funnel.shots} shots from ${loopOut.funnel.videos} videos${loopOut.funnel.seconds < loopOut.funnel.target * 0.8 ? ` · only ${fmtT(loopOut.funnel.seconds)} of clean footage found` : ''}</div><video controls preload="metadata" playsinline loop src="media/loop.mp4"></video></div></section>`;
    }
    if (type === 'words') {
      const ms = research.case?.milestones || [];
      const sections = [...ms.map((m) => ({ id: m.id, title: m.what, sub: m.date })), { id: null, title: 'More of them talking', sub: '' }];
      for (const s of sections) {
        const cs = clips.filter((c) => (s.id ? c.milestone === s.id : !ms.some((m) => m.id === c.milestone))).sort(sortStrong);
        if (!cs.length) continue;
        body += `<section><div class="wrap"><h2>${esc(s.title)}</h2><div class="sub">${esc(s.sub)}</div><div class="grid">${cs.map((c) => card(job, out, c)).join('')}</div></div></section>`;
      }
    } else if (type === 'news') {
      const cs = [...clips].sort((a, b) => (a.final === b.final ? (a.ageDays ?? 9e9) - (b.ageDays ?? 9e9) : a.final === 'KEEP' ? -1 : 1));
      const fresh = cs.filter((c) => c.final === 'KEEP').map((c) => c.ageDays).filter((d) => d != null);
      if (research.recency === 'latest' && (!fresh.length || Math.min(...fresh) > 14)) body += `<section><div class="wrap"><div class="card"><b>No TV station has posted a report on the newest development yet.</b> ${esc(research.case?.latest || '')}${fresh.length ? ` The newest station report below is ${Math.min(...fresh)} days old.` : ''}</div></div></section>`;
      body += `<section><div class="wrap"><h2>News reports</h2><div class="sub">Strong reports first, newest first. Each link opens the report at the right moment.</div><div class="grid">${cs.map((c) => card(job, out, c)).join('')}</div></div></section>`;
    } else {
      body += `<section><div class="wrap"><h2>All shots</h2><div class="grid">${[...clips].sort(sortStrong).map((c) => card(job, out, c)).join('')}</div></div></section>`;
    }
  }
  const lead = research.plan?.line_for_client || research.case?.title || '';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Footage</title><style>${css}</style></head><body><header><div class="wrap"><h1>${esc(job.ask.slice(0, 200))}</h1><p>${esc(lead)}</p></div></header>${body || '<div class="wrap"><p>Nothing usable found for this one.</p></div>'}<div class="wrap"><footer>${count} ${type === 'original' ? 'links' : 'clips'} · draft</footer></div></body></html>`;
  fs.writeFileSync(path.join(out, 'index.html'), html);
  return { dir: 'page', funnel: { shown: count, strong } };
}
