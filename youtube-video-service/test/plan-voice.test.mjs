// Plan repair and voice timeline tests (no paid calls).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseScript } from '../src/steps/script.mjs';
import { checkPlan, planInput, PLAN_CAPS } from '../src/steps/plan.mjs';
import { voiceTimeline, speakable, GAP } from '../src/steps/voice.mjs';

const parsed = parseScript([
  '# T', '## 1. ONE', '> Line one.', '[PAUSE]', '> Line two.', '### JEWEL', '> The jewel.',
  '## 2. TWO', '> Line three.', '> still three.',
].join('\n'));

test('planInput lists every unit id with jewel marks', () => {
  const s = planInput(parsed);
  assert.match(s, /u1: Line one\./);
  assert.match(s, /u3 \[JEWEL\]: The jewel\./);
});

test('checkPlan repairs missing units, unknown needs, jewel cards and the evidence cap', () => {
  const raw = {
    needs: [{ id: 'n1', type: 'broll', ask: 'a' }, { id: 'n2', type: 'visuals', ask: 'b' }, { id: 'n9', type: 'bad', ask: 'c' }],
    sections: [{ n: 1, mood: 'm', loop_need: 'n2' }],
    units: [
      { id: 'u1', mode: 'broll', need: 'n1', evidence: { need: 'n1', what: 'x', seconds: 99 } },
      { id: 'u3', mode: 'broll', need: 'n1' },
      { id: 'u4', mode: 'weird', need: 'nX' },
      { id: 'u99', mode: 'broll' },
    ],
  };
  const { plan, fixes } = checkPlan(parsed, raw);
  assert.deepEqual(plan.units.map((u) => u.id), ['u1', 'u2', 'u3', 'u4']);
  assert.equal(plan.units[0].evidence.seconds, 20);
  assert.equal(plan.units[1].mode, 'loop');
  assert.equal(plan.units[1].need, 'n2');
  assert.equal(plan.units[2].mode, 'card');
  assert.equal(plan.units[2].card.style, 'jewel');
  assert.equal(plan.units[3].mode, 'broll');
  assert.ok(plan.units[3].need);
  assert.ok(!plan.needs.some((n) => n.id === 'n9'));
  assert.ok(fixes.some((f) => /u99/.test(f)));
  const many = { needs: [{ id: 'n1', type: 'news', ask: 'a' }], units: Array.from({ length: 4 }, (_, i) => ({ id: `u${i + 1}`, mode: 'broll', need: 'n1', evidence: { need: 'n1', what: 'w' } })) };
  const r2 = checkPlan(parsed, many);
  assert.ok(r2.plan.units.filter((u) => u.evidence).length <= PLAN_CAPS.evidence);
});

test('card budget: jewels always, other cards capped per section and never repeated', () => {
  const p = parseScript(['# T', '## 1. ONE', ...Array.from({ length: 6 }, (_, i) => `> Line ${i}.\n[PAUSE]`), '## 2. TWO', '> Again.', '[PAUSE]', '> More.'].join('\n'));
  const raw = {
    needs: [{ id: 'n1', type: 'broll', ask: 'a' }, { id: 'n2', type: 'visuals', ask: 'b' }],
    units: [
      { id: 'u1', mode: 'card', need: 'n1', card: { style: 'number', text: 'I did twenty-six federal years' } },
      { id: 'u2', mode: 'card', need: 'n2', card: { style: 'date', text: 'December second' } },
      { id: 'u3', mode: 'card', need: 'n2', card: { style: 'jewel', text: 'A jewel' } },
      { id: 'u7', mode: 'card', need: 'n2', card: { style: 'number', text: 'Twenty-six federal years I did' } },
    ],
  };
  const { plan } = checkPlan(p, raw);
  const by = new Map(plan.units.map((u) => [u.id, u]));
  assert.equal(by.get('u1').mode, 'card');
  assert.equal(by.get('u2').card, null);
  assert.equal(by.get('u2').mode, 'loop');
  assert.equal(by.get('u3').card.style, 'jewel');
  assert.equal(by.get('u7').card, null, 'repeat of u1 removed');
});

test('voice timeline: unit gaps, pauses, section gaps', () => {
  const d = new Map([['u1', 2], ['u2', 1.5], ['u3', 1], ['u4', 3]]);
  const tl = voiceTimeline(parsed, d);
  const say = tl.items.filter((i) => i.t === 'say');
  assert.equal(say[0].start, 0);
  assert.equal(say[1].start, 2 + 0.7);
  assert.equal(say[2].start, +(2 + 0.7 + 1.5 + GAP.unit).toFixed(3));
  assert.equal(say[3].start, +(say[2].end + GAP.section).toFixed(3));
  assert.equal(tl.total, say[3].end);
  assert.throws(() => voiceTimeline(parsed, new Map()), /no audio/);
});

test('speakable text for the voice', () => {
  assert.equal(speakable('Drop a 💎 if — you know… 50% & more'), 'Drop a diamond if, you know... 50 percent and more');
  assert.equal(speakable('“Real” talk'), '"Real" talk');
});
