// Text on screen as one ASS subtitle file (rendered by ffmpeg/libass): captions, text cards, jewel cards,
// chapter titles, source credits. 1920x1080. Fonts: Anton (titles/cards), Roboto (captions, credits).

const ts = (s) => { s = Math.max(0, s); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return `${h}:${String(m).padStart(2, '0')}:${x.toFixed(2).padStart(5, '0')}`; };
export const esc = (t) => String(t).replace(/\\/g, '\\\\').replace(/\{/g, '(').replace(/\}/g, ')').replace(/\n/g, '\\N');

// colours are &HAABBGGRR
const HEAD = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,Roboto Black,62,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,5,2,2,120,120,70,1
Style: Card,Anton,104,&H00FFFFFF,&H000000FF,&H00000000,&H96000000,0,0,0,0,100,100,1,0,1,6,3,5,160,160,0,1
Style: Jewel,Anton,96,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,1,0,1,0,0,5,200,200,0,1
Style: JewelTag,Roboto Black,40,&H003C3CE6,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,4,0,1,0,0,5,0,0,0,1
Style: Chapter,Anton,84,&H00FFFFFF,&H000000FF,&H003C3CE6,&H00000000,0,0,0,0,100,100,2,0,3,18,0,7,90,90,80,1
Style: Credit,Roboto,28,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,3,8,0,3,36,36,28,1
Style: Tag,Anton,72,&H00FFFFFF,&H000000FF,&H001E1EC8,&H00000000,0,0,0,0,100,100,2,0,3,16,0,1,90,90,130,1
Style: Fact,Roboto Black,42,&H00FFFFFF,&H000000FF,&H28101010,&H00000000,-1,0,0,0,100,100,0,0,3,22,0,6,70,90,0,1
Style: Name,Roboto Black,46,&H00101010,&H000000FF,&H0000D7FF,&H00000000,-1,0,0,0,100,100,0,0,3,12,0,1,70,70,150,1
Style: Big,Anton,150,&H00FFFFFF,&H000000FF,&H00000000,&H96000000,0,0,0,0,100,100,2,0,1,8,4,2,120,120,90,1
Style: Box,Roboto,10,&H00000000,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

/** Split a voice unit into caption chunks (max ~7 words / 40 characters), timed by character share. */
export function captionChunks(text, start, end) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const chunks = []; let cur = [];
  for (const w of words) {
    const next = [...cur, w].join(' ');
    if (cur.length && (cur.length >= 7 || next.length > 40)) { chunks.push(cur.join(' ')); cur = []; }
    cur.push(w);
    if (/[.!?…]$/.test(w) && cur.length >= 3) { chunks.push(cur.join(' ')); cur = []; }
  }
  if (cur.length) chunks.push(cur.join(' '));
  const total = chunks.reduce((a, c) => a + c.length, 0) || 1;
  let t = start; const span = end - start;
  return chunks.map((c) => { const d = span * (c.length / total); const o = { text: c, start: t, end: t + d }; t += d; return o; });
}

/** A jewel's sentences, each on its own row, long ones broken at word ends. */
export function jewelRows(text, width = 40) {
  const rows = [];
  for (const x of String(text).match(/[^.?!]+[.?!]+["”’]?|[^.?!]+$/g) || [text]) {
    let cur = '';
    for (const w of x.trim().split(/\s+/)) { if (cur && `${cur} ${w}`.length > width) { rows.push(cur); cur = w; } else cur = cur ? `${cur} ${w}` : w; }
    if (cur) rows.push(cur);
  }
  return rows;
}

/** Rows where every word appears as it is spoken. said = seconds after the card starts, one per spoken word. */
export function revealed(rows, said = []) {
  if (!said.length) return rows.map(esc);
  const count = rows.reduce((n, r) => n + r.split(/\s+/).length, 0); let i = 0;
  // the script may write a number as digits where the voice says several words, so words are matched by position in the line
  return rows.map((r) => r.split(/\s+/).map((w) => { const t = Math.max(0, Math.round((said[Math.floor((i++ * said.length) / count)] - 0.08) * 1000)); return `{\\alpha&HFF&\\t(${t},${t + 90},\\alpha&H00&)}${esc(w)}`; }).join(' '));
}

/** events: [{kind: caption|card|jewel|chapter|credit|tag|fact|name, text, lines?, start, end}] -> ASS file text. */
export function buildAss(events) {
  const lines = [];
  const dial = (layer, s, e, style, text) => lines.push(`Dialogue: ${layer},${ts(s)},${ts(e)},${style},,0,0,0,,${text}`);
  for (const ev of events) {
    const { start: s, end: e } = ev;
    if (e - s < 0.05) continue;
    if (ev.kind === 'caption') dial(5, s, e, 'Caption', `${ev.top ? '{\\an8}' : ev.raised ? '{\\an2\\pos(960,830)}' : ''}${esc(ev.text)}`);
    else if (ev.kind === 'big') dial(4, s, e, 'Big', `{\\fad(80,200)\\fscx112\\fscy112\\t(0,220,\\fscx100\\fscy100)}${esc(ev.text.toUpperCase())}`);
    else if (ev.kind === 'pop') dial(4, s, e, 'Big', `{\\an5\\pos(960,300)\\fs136\\c&H00D7FF&\\fad(0,120)\\fscx55\\fscy55\\t(0,90,\\fscx112\\fscy112)\\t(90,170,\\fscx100\\fscy100)}${esc(ev.text.toUpperCase())}`);
    else if (ev.kind === 'card') dial(4, s, e, 'Card', `{\\fad(180,180)}${esc(ev.text.toUpperCase())}`);
    else if (ev.kind === 'jewel') {
      dial(2, s, e, 'Box', `{\\fad(250,250)\\p1\\1c&H000000&\\1a&H78&}m 0 0 l 1920 0 1920 1080 0 1080{\\p0}`);
      const rows = jewelRows(ev.text); const size = rows.length > 5 ? 66 : rows.length > 3 ? 78 : 92;
      dial(3, s, e, 'JewelTag', `{\\fad(250,250)\\pos(960,${Math.round(540 - (rows.length * size * 1.25) / 2 - 70)})}JEWEL`);
      dial(3, s, e, 'Jewel', `{\\fad(120,250)\\bord5\\fs${size}}${revealed(rows, ev.said).join('\\N')}`);
    } else if (ev.kind === 'chapter') dial(4, s, e, 'Chapter', `{\\fad(200,300)}${esc(ev.text.toUpperCase())}`);
    else if (ev.kind === 'credit') dial(4, s, e, 'Credit', esc(ev.text));
    else if (ev.kind === 'tag') dial(4, s, e, 'Tag', `{\\fad(100,150)\\move(-600,950,90,950,0,220)}${esc(ev.text.toUpperCase())}`);
    else if (ev.kind === 'flash') dial(6, s, e, 'Box', `{\\fad(70,230)\\p1\\1c&H9CD6FF&\\1a&H30&}m 0 0 l 1920 0 1920 1080 0 1080{\\p0}`);
    else if (ev.kind === 'name') dial(4, s, e, 'Name', `{\\fad(200,200)${ev.top ? '\\an7\\pos(70,70)' : ev.raised ? '\\an1\\pos(70,730)' : ''}}${esc(ev.text)}`);
    else if (ev.kind === 'fact') dial(4, s, e, 'Fact', `{\\fad(250,250)}{\\c&H00D7FF&\\fs50}${esc(ev.text.toUpperCase())}{\\c&HFFFFFF&\\fs42}${(ev.lines || []).map((l) => `\\N${esc(l)}`).join('')}`);
  }
  return HEAD + lines.join('\n') + '\n';
}
