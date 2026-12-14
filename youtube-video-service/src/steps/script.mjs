// Step 1: read a script in the client's formats and turn it into an ordered timeline skeleton. No paid calls.
//
// Formats seen in the library (Dec 14, 108 scripts): teleprompter ("> line", [PAUSE], [BEAT], ### JEWEL),
// plain text (no ">"), markdown with lettered sub-points, and bullet sheets for his live freestyle.
// Output: { title, kind: 'narration' | 'bullets', sections: [{ n, title, items: [...] , notes: [...] }], stats, warnings }
// Item kinds, in order:
//   say       { id, text, lines, jewel, label, delivery }   a voice unit (consecutive spoken lines joined)
//   pause     { seconds, mark }                              [PAUSE] 0.7 s, [BEAT] 0.35 s, [LONG PAUSE] 1.5 s
//   screen    { text }                                       on-screen text the script asks for (legal status, stats)
//   direction { text }                                       delivery notes ([DROP VOICE], [LOOK INTO CAMERA], ...)
//   label     { text }                                       a sub-point title ("A. MY ANSWER", "CURIOSITY RESET"): not spoken

export const PAUSES = { PAUSE: 0.7, BEAT: 0.35, 'LONG PAUSE': 1.5, 'SHORT PAUSE': 0.35 };
export const CHARS_PER_SECOND = 15; // ~150 words a minute, his measured script pace (130-150 WPM)
const MAX_UNIT = 420; // longer voice units are split at sentence ends

/** Strip markdown and source citations from a line; keep the words. */
export function clean(s) {
  return String(s)
    .replace(/\\\s*$/, '')
    .replace(/\(\s*\[[^\]]*\]\([^)]*\)\s*\)/g, '') // ([apnews.com](https://...))
    .replace(/!?\[([^\]]*)\]\((?:https?:)?[^)]*\)/g, '$1') // [text](url) -> text
    .replace(/\*\*|__/g, '')
    .replace(/(^|\s)\*(?=\S)|(?<=\S)\*(?=\s|$)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

const letters = (s) => (s.match(/\p{L}/gu) || []).length;
const upperShare = (s) => { const l = s.match(/\p{L}/gu) || []; return l.length ? l.filter((c) => c === c.toUpperCase() && c !== c.toLowerCase()).length / l.length : 0; };
const isCaps = (s) => letters(s) >= 3 && upperShare(s) > 0.85;

const JEWEL_HEAD = /^💎?\s*(FINAL\s+)?JEWEL\s*:?\s*💎?$/iu;
const JEWEL_INLINE = /^💎?\s*(?:FINAL\s+)?JEWEL\s*:\s*(.+)$/iu;
const NOTES_SECTION = /B-?ROLL|FOOTAGE|SOURCES?\b|CLIPS? TO USE|EDITOR|VISUALS? (LIST|GUIDE)|SHOT LIST/i;
/** "Production package" headings around the script (ChatGPT imports): their text is notes for the planner, never voice. */
export const APPENDIX = /YOUTUBE (DESCRIPTION|VIDEO SOURCES|TAG)|\bDESCRIPTION\b|KEYWORDS|HASHTAGS|\bTAGS?\b|PINNED[- ]COMMENT|SHORTS? CONCEPT|VIRAL (AUDIENCE )?QUESTIONS|TITLE OPTIONS|THUMBNAIL|B-?ROLL|\bSOURCES\b|REFERENCES|STORY SCORE|SCORE BREAKDOWN|SHOW TYPE|LESSON ANGLE|ACCURACY NOTE|PRODUCTION NOTE|VERIFIED LEGAL|LEGAL (&|AND) CUSTODY|UNIQUE MECCA AUDIO TWIST|SEO\b/i;
/** The heading that starts the real script inside a production package. */
export const SCRIPT_START = /FULL (TELEPROMPTER )?SCRIPT|^TELEPROMPTER SCRIPT|^THE SCRIPT$/i;

/** Classify one raw line. Returns { k, ... } or null to skip. */
export function classify(raw) {
  let line = raw.replace(/\s+$/, '');
  const quoted = /^\s*>/.test(line);
  line = line.replace(/^\s*>\s?/, '').trim();
  if (!line) return null;
  if (/^([-*_])\1{2,}$/.test(line)) return null;
  if (/^<!--.*-->$/.test(line)) return null;
  if (/^(#[\p{L}\p{N}_]+\s*)+$/u.test(line)) return null; // hashtag lines
  if (/^\*[^*].*[^*]\*$/.test(line) || /^_[^_].*_$/.test(line)) return { k: 'meta', text: clean(line) }; // italic stage note
  if (/^!?\[image\]\(/i.test(line) || /^https?:\/\//i.test(line)) return null;
  if (/^[a-z0-9.-]+\.(com|org|net|tv|news|gov|co)(\/\S*)?$/i.test(line)) return null;
  if (/^\((?:[^()]*\b(19|20)\d\d\b[^()]*|\s*\[[^\]]*\]\([^)]*\)\s*)\)\.?$/.test(line)) return null; // (AP, 2026)
  const h = line.match(/^(#{1,6})\s+(.*)$/);
  if (h) return { k: 'heading', level: h[1].length, text: clean(h[2]) };
  const br = line.match(/^\[([^\]]+)\]$/);
  if (br) {
    const inner = br[1].trim();
    const key = inner.toUpperCase().replace(/\s+/g, ' ');
    if (PAUSES[key] !== undefined) return { k: 'pause', mark: key, seconds: PAUSES[key] };
    const scr = inner.match(/^ON[- ]SCREEN[^:]*:\s*(.+)$/i);
    if (scr) return { k: 'screen', text: clean(scr[1]) };
    if (/^(editor|freestyle|note|b-?roll|visual)/i.test(inner)) return { k: 'note', text: clean(inner) };
    return { k: 'direction', text: clean(inner) };
  }
  const c = clean(line);
  if (!c || !letters(c)) return null;
  const ji = c.match(JEWEL_INLINE);
  if (ji) return { k: 'jewelLine', text: ji[1].trim() };
  if (JEWEL_HEAD.test(c)) return { k: 'jewelHead', final: /FINAL/i.test(c) };
  if (/^ON[- ]SCREEN\b/i.test(c)) return { k: 'screenHead', text: c };
  if (!quoted && /^\s*[-•*]\s+/.test(line)) return { k: 'note', text: c.replace(/^[-•*]\s+/, '') };
  if (!quoted && /^\d+[.)]\s+\*\*/.test(line)) return { k: 'note', text: c };
  if (/^\d{1,2}:\d{2}\s*[–-]\s*\d{1,2}:\d{2}/.test(c)) return { k: 'meta', text: c };
  if (!quoted && /^\d+[.)]\s+\S/.test(c) && isCaps(c)) return { k: 'heading', level: 2, text: c, implicit: true };
  const bold = /^\s*(?:[➤•]\s*)?\*\*.*\*\*\s*:?\s*$/.test(line);
  const lettered = /^[➤•]?\s*[A-H][.)](\s|$)/.test(c) && c.length <= 90;
  if ((bold || lettered) && (isCaps(c) || /^[➤•]?\s*[A-H][.)]/.test(c))) return { k: 'label', text: c.replace(/^[➤•]\s*/, '') };
  if (bold && isCaps(c)) return { k: 'label', text: c };
  if (!quoted && /^[A-Z][A-Z0-9 /&'’-]{2,30}:\s*\S/.test(c) && isCaps(c.split(':')[0])) return { k: 'meta', text: c };
  if (!quoted && isCaps(c) && c.length <= 70 && !/[.?!…]$/.test(c)) return { k: 'label', text: c };
  return { k: 'say', text: c.replace(/^[➤•]\s*/, '') };
}

/** Split a long voice unit at sentence ends so no unit is longer than MAX_UNIT characters. */
export function splitUnit(text) {
  if (text.length <= MAX_UNIT) return [text];
  const parts = text.match(/[^.!?…]+[.!?…]+["”’)]*\s*|[^.!?…]+$/g) || [text];
  const out = []; let cur = '';
  for (const p of parts) {
    if (cur && (cur + p).length > MAX_UNIT) { out.push(cur.trim()); cur = ''; }
    cur += p;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function isBulletSheet(title, lines) {
  if (/bullets?\s*$/i.test(title) || /\bBULLETS?\b/.test(title)) return true;
  const head = lines.filter((l) => l.trim()).slice(0, 15).join('\n');
  return /BULLET (SCRIPT|FORMAT)|STORY-FLOW BULLET|guide your freestyle|freestyle commentary|natural freestyle/i.test(head);
}

export function parseScript(text, { title: givenTitle = '' } = {}) {
  const raw = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const warnings = [];
  let title = '';
  const sections = [];
  let sec = null, buf = null, mode = null, modeLeft = 0, label = null, delivery = null, unitN = 0;
  let zone = 'script', zoneLevel = 0, zoneTitle = '';
  const extras = []; // production-package notes (title options, sources, accuracy notes): context for the planner
  const newSection = (t, implicit = false) => { flush(); sec = { n: sections.length, title: t, implicit, items: [], notes: [] }; sections.push(sec); if (!implicit) { mode = null; label = null; } };
  const ensure = () => { if (!sec) newSection('Opening', true); };
  const push = (it) => { ensure(); sec.items.push(it); };
  function flush() {
    if (!buf) return;
    let joined = buf.lines.join(' ').replace(/\s+/g, ' ');
    // inline [Editor only ...] / [FREESTYLE ...] notes go to the section notes; inline marks and source citations are dropped
    joined = joined.replace(/\[([^\]]{2,400})\]/g, (_, inner) => { if (/^(editor|freestyle|note|b-?roll|visual)/i.test(inner.trim())) sec.notes.push(inner.trim()); return ' '; });
    joined = joined.replace(/\((?:[^()]*\b(?:19|20)\d\d\b[^()]*)\)/g, ' ').replace(/\s+([.,;:!?])/g, '$1').replace(/\s+/g, ' ').trim();
    if (!joined || !letters(joined)) { buf = null; return; }
    for (const part of splitUnit(joined)) {
      sec.items.push({ t: 'say', id: `u${++unitN}`, text: part, lines: buf.lines.length, jewel: buf.jewel, label: buf.label, delivery: buf.delivery });
    }
    buf = null;
  }
  const endMode = () => { flush(); mode = null; };

  for (const l of raw) {
    const c = classify(l);
    if (!c) continue;
    if (c.k === 'heading') {
      const t = c.text.replace(/^(SCRIPT\s+)?TITLE\s*:\s*/i, '').replace(/\s*\[\d{1,2}:\d{2}\s*[-–]\s*\d{1,2}:\d{2}\]\s*$/, '').trim();
      const bare = t.replace(/^\d+[.)]\s*/, '').replace(/^[^\p{L}\p{N}]+/u, '');
      if (SCRIPT_START.test(bare)) {
        // everything before was the package preamble: keep its words as notes only
        flush();
        for (const s of sections) extras.push(...s.items.filter((i) => i.t === 'say' || i.t === 'screen').map((i) => i.text), ...s.notes);
        sections.length = 0; sec = null; mode = null; label = null; zone = 'script';
        continue;
      }
      if (APPENDIX.test(bare) && !/^ON[- ]SCREEN/i.test(bare)) { flush(); zone = 'notes'; zoneLevel = c.level; zoneTitle = bare; extras.push(`[${bare}]`); continue; }
      if (zone === 'notes' && !/JEWEL/i.test(t)) {
        if (c.level > zoneLevel) { extras.push(t); continue; }
        zone = 'script';
      }
      if (zone === 'notes' && /JEWEL/i.test(t)) zone = 'script';
      if (!title && c.level === 1 && !/^\d+[.)]\s/.test(t) && !/UNIQUE MECCA AUDIO/i.test(t)) { title = t; continue; }
      if (c.level >= 3 && /^\d+[.)]\s+\S/.test(t)) { newSection(t.replace(/^\d+[.)]\s*/, '').trim(), false); continue; }
      if (c.level >= 3) {
        if (/JEWEL/i.test(t)) { flush(); mode = 'jewel'; continue; }
        if (/^ON[- ]SCREEN/i.test(t)) { flush(); mode = 'screen'; modeLeft = 8; continue; }
        flush(); mode = null; label = t; push({ t: 'label', text: t }); continue;
      }
      if (/BULLET|UNIQUE MECCA AUDIO/i.test(t) && !/^\d/.test(t)) { continue; }
      newSection(t.replace(/^\d+[.)]\s*/, '').trim() || t, false);
      continue;
    }
    if (zone === 'notes') { if (c.text) extras.push(c.text); continue; }
    if (c.k === 'pause') { endMode(); push({ t: 'pause', mark: c.mark, seconds: c.seconds }); continue; }
    if (c.k === 'direction') { endMode(); push({ t: 'direction', text: c.text }); if (/DROP VOICE|LOWER|SOFT|WHISPER/i.test(c.text)) delivery = 'drop'; continue; }
    if (c.k === 'screen') { endMode(); push({ t: 'screen', text: c.text }); continue; }
    if (c.k === 'screenHead') { flush(); mode = 'screen'; modeLeft = 8; continue; }
    if (c.k === 'jewelHead') { flush(); mode = 'jewel'; continue; }
    if (c.k === 'jewelLine') { flush(); ensure(); buf = { lines: [c.text], jewel: true, label, delivery }; flush(); delivery = null; continue; }
    if (c.k === 'note') { flush(); ensure(); sec.notes.push(c.text); continue; }
    if (c.k === 'meta') { continue; }
    if (c.k === 'label') { endMode(); label = c.text; push({ t: 'label', text: c.text }); continue; }
    // spoken text
    ensure();
    if (sec && NOTES_SECTION.test(sec.title) && !sec.items.some((i) => i.t === 'say')) { sec.notes.push(c.text); continue; }
    if (mode === 'screen') { push({ t: 'screen', text: c.text }); if (--modeLeft <= 0) mode = null; continue; }
    const jewel = mode === 'jewel';
    if (buf && buf.jewel !== jewel) flush();
    if (!buf) { buf = { lines: [], jewel, label, delivery }; delivery = null; }
    buf.lines.push(c.text);
  }
  flush();

  // drop empty sections, renumber; a notes-only section keeps its notes on the previous section
  const kept = [];
  for (const s of sections) {
    if (s.items.some((i) => i.t === 'say' || i.t === 'screen')) kept.push(s);
    else if (s.notes.length && kept.length) kept[kept.length - 1].notes.push(...s.notes);
  }
  kept.forEach((s, i) => { s.n = i + 1; });

  if (!title) title = givenTitle.replace(/^(SCRIPT\s+)?TITLE\s*:\s*/i, '').trim();
  const kind = isBulletSheet(title || givenTitle, raw) ? 'bullets' : 'narration';
  const says = kept.flatMap((s) => s.items.filter((i) => i.t === 'say'));
  const chars = says.reduce((a, u) => a + u.text.length, 0);
  const pauseSec = kept.flatMap((s) => s.items.filter((i) => i.t === 'pause')).reduce((a, p) => a + p.seconds, 0);
  if (!kept.length) warnings.push('no spoken lines found');
  if (kept.length === 1 && says.length > 20) warnings.push('no section headings: the whole script is one section');
  if (kind === 'bullets') warnings.push('bullet sheet for live freestyle, not a narration script');
  const stats = {
    sections: kept.length,
    units: says.length,
    jewels: says.filter((u) => u.jewel).length,
    screens: kept.flatMap((s) => s.items.filter((i) => i.t === 'screen')).length,
    notes: kept.reduce((a, s) => a + s.notes.length, 0),
    extras: extras.length,
    chars,
    estSeconds: Math.round(chars / CHARS_PER_SECOND + pauseSec),
  };
  return { title, kind, sections: kept, extras: extras.slice(0, 300), stats, warnings };
}
