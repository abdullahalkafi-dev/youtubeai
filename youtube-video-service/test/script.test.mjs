// Parser tests on made-up scripts that copy the shapes seen in the real library (no client text here).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseScript, classify, splitUnit } from '../src/steps/script.mjs';

const says = (p) => p.sections.flatMap((s) => s.items.filter((i) => i.t === 'say'));

test('teleprompter: title, sections, joined lines, pauses, jewel with emoji', () => {
  const p = parseScript([
    '# SCRIPT TITLE: THE TEST CASE',
    '## **1. THE OPENING**',
    '> Let me ask you something.',
    '> How do you go from',
    '> one thing to another?',
    '[PAUSE]',
    '> Second unit here.',
    '[BEAT]',
    '### 💎 JEWEL',
    '> The key line.',
    '>',
    '> Still the key line.',
    '[PAUSE]',
    '## 2. THE SECOND PART [0:45 - 3:00]',
    '> Back to normal.',
  ].join('\n'));
  assert.equal(p.title, 'THE TEST CASE');
  assert.equal(p.kind, 'narration');
  assert.deepEqual(p.sections.map((s) => s.title), ['THE OPENING', 'THE SECOND PART']);
  const u = says(p);
  assert.equal(u[0].text, 'Let me ask you something. How do you go from one thing to another?');
  assert.equal(u[0].lines, 3);
  assert.equal(u[2].jewel, true);
  assert.equal(u[2].text, 'The key line. Still the key line.');
  assert.equal(u[3].jewel, false);
  assert.deepEqual(p.sections[0].items.filter((i) => i.t === 'pause').map((i) => i.seconds), [0.7, 0.35, 0.7]);
});

test('inline jewel, on-screen block, directions, labels', () => {
  const p = parseScript([
    '# A TITLE',
    '### ON-SCREEN LEGAL STATUS',
    '> NAME — CHARGED',
    '> PLEADED NOT GUILTY',
    '[PAUSE]',
    '## COLD OPEN',
    '**A. THE HOOK**',
    '> Picture this.',
    '[DROP VOICE]',
    '> Quiet line.',
    '💎 **JEWEL:** Pressure reveals what talk was hiding.',
    '[ON-SCREEN LEGAL STATUS: AWAITING VERDICT]',
  ].join('\n'));
  const items = p.sections.flatMap((s) => s.items);
  assert.deepEqual(items.filter((i) => i.t === 'screen').map((i) => i.text), ['NAME — CHARGED', 'PLEADED NOT GUILTY', 'AWAITING VERDICT']);
  const u = says(p);
  assert.equal(u[0].label, 'A. THE HOOK');
  assert.equal(u[1].delivery, 'drop');
  assert.equal(u[2].jewel, true);
  assert.equal(u[2].text, 'Pressure reveals what talk was hiding.');
  assert.ok(items.some((i) => i.t === 'direction' && i.text === 'DROP VOICE'));
});

test('production package: preamble and appendix are notes, final jewel kept', () => {
  const p = parseScript([
    '# 1. STORY SCORE',
    '## **9/10**',
    '# 5. THREE TITLE OPTIONS',
    'Some title idea',
    '# 8. FULL TELEPROMPTER SCRIPT',
    '# THE REAL TITLE',
    '## 1. COLD OPEN [0:00 - 0:45]',
    'First spoken line.',
    '# 10 VIRAL QUESTIONS',
    '1. Is this a question?',
    '### 💎 FINAL JEWEL',
    '**The last word of the video.**',
    '# 9. YOUTUBE DESCRIPTION',
    'Watch this video about things.',
    '#Hashtag #Another',
    '# 17. 📺 YOUTUBE VIDEO SOURCES & B-ROLL CLIPS',
    '- **Scene / Timestamp:** court arrival',
  ].join('\n'));
  assert.equal(p.title, 'THE REAL TITLE');
  const u = says(p);
  assert.deepEqual(u.map((x) => x.text), ['First spoken line.', 'The last word of the video.']);
  assert.equal(u[1].jewel, true);
  assert.ok(p.extras.includes('Some title idea'));
  assert.ok(p.extras.some((x) => /court arrival/.test(x)));
  assert.ok(!u.some((x) => /Watch this video/.test(x.text)));
});

test('citations and editor notes leave the voice; numbered ### headings are sections; italic stage notes skipped', () => {
  const p = parseScript([
    '# TITLE',
    '*Full teleprompter script · 12 minutes.*',
    '### **1. FIRST**',
    '> The charge can carry life (DOJ, 2024). That matters.',
    '> [Editor only · show the court document here.]',
    '### **2. SECOND**',
    '> Next part ([apnews.com](https://apnews.com/x)).',
  ].join('\n'));
  assert.deepEqual(p.sections.map((s) => s.title), ['FIRST', 'SECOND']);
  const u = says(p);
  assert.equal(u[0].text, 'The charge can carry life. That matters.');
  assert.equal(u[1].text, 'Next part.');
  assert.ok(p.sections[0].notes.some((n) => /court document/.test(n)));
});

test('bullet sheets are detected', () => {
  assert.equal(parseScript('# X — Bullets\n## 1. HOOK\nA. POINT\nLine one.', { title: 'X — Bullets' }).kind, 'bullets');
  assert.equal(parseScript('# UNIQUE MECCA AUDIO NYC\n## UMA OUTLAW BULLET SCRIPT\n## 1. HOOK\nA line.').kind, 'bullets');
  assert.equal(parseScript('# A STORY\n## 1. HOOK\n> A line.').kind, 'narration');
});

test('long units split at sentence ends; junk lines skipped', () => {
  const long = Array.from({ length: 30 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
  const parts = splitUnit(long);
  assert.ok(parts.length > 1 && parts.every((x) => x.length <= 420));
  assert.equal(parts.join(' '), long);
  assert.equal(classify('---'), null);
  assert.equal(classify('(AP, 2026)'), null);
  assert.equal(classify('xxlmag.com'), null);
  assert.equal(classify('<!-- SCRIPT_START -->'), null);
  assert.equal(classify('#LilDurk #OTF'), null);
});
