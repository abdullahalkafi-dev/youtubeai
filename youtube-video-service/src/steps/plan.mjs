// Step 2: Sol reads the parsed script and plans the visuals for every voice unit, plus the footage searches to run.
// One call (effort high). The answer is checked and repaired by code (unknown ids, missing units, caps).
import fs from 'node:fs';
import path from 'node:path';
import { askJson, parseJson } from '../lib.mjs';

export const PLAN_CAPS = { needs: 7, evidence: 12 };

const SYSTEM = `You are the senior video editor for "Unique Mecca Audio", a 156K-subscriber YouTube channel. The host is 62
and served 26 years in federal prison; he talks about hip-hop artists' legal cases, prison life, crime and consequences.
His videos are now made "faceless": his voice narrates the script while real footage plays (like the channels
RapTime and Rap Daily). You plan the visuals for one script.

The editing grammar (follow it exactly):
- "broll": the default. A real clip plays MUTED under the voice: the person, the place, the event, the courthouse,
  police, prison, news footage. Must match what the line is about.
- "loop": nothing specific matches (reflection, life lessons, the host's own past). Use the section's mood footage
  (prison life, city streets at night, court buildings) muted under the voice.
- "card": a text card on screen while the voice reads: EVERY jewel line (style "jewel"), plus a FEW other moments:
  a hard number or date, a short list ("Twenty years. Thirty years. Life."), a legal status. At most ONE non-jewel
  card per section (two in a long section), never the same fact twice in the video (the host's 26 years: once at
  most). Footage is what keeps viewers watching; text is the exception. Keep card text short (max 12 words, taken
  from the line).
- "evidence": the voice STOPS and a real clip plays WITH ITS OWN SOUND for 8-35 seconds, right after this unit: a
  quote the line refers to (the person's own words, testimony, a judge's sentence), a news anchor's report of the
  event, bodycam or court video. Only when the line clearly points to something real that can be shown. At most
  ${PLAN_CAPS.evidence} in the whole video. Aim for about a quarter of the video's running time, spread through it, when
  the script gives real things to show; fewer when it does not. Never invent quotes.
  Clips with sound come from "words" and "news" needs only, so plan enough of those (a person talking, news reports).

Footage comes from our search engine ("Find Clips"). You write the searches ("needs"). Each need is one search:
- type "news": TV station news reports about an event. Ask like: "Give me the news reports on <event>. The latest first."
- type "words": a person talking in their own words or a specific quote/testimony. Ask like: "Clips of <name> talking
  in their own words about <topic>: interviews, podcasts and statements." or "The clip where <who> says/testifies <what>."
  It MUST name one public person; a search for people in general ("formerly incarcerated parents", "defense lawyers") finds nothing. For such
  voices name a well-known one (a former prisoner with a podcast, a lawyer with a channel) or ask for a "news" report about families or prisoners.
- type "broll": background footage of a PERSON (arrests, court arrivals, walking, performing, old footage). Ask like:
  "I need background footage of <name>. Clips of them in court, walking in, and anything from their life before.
  Short clean shots to play behind me."
- type "visuals": footage of a place or thing, no specific person (prison cell blocks, a federal courthouse, police
  lights at night, a prison yard). Places and things only, never private people. Ask like: "Footage of <thing>."
Rules for needs: at most ${PLAN_CAPS.needs} needs for the whole video, so merge: one broll need per main person, one news
need per event, and one "words" need per main person (their own interviews and statements), plus "words" needs for
people whose real voices carry the script's lesson (former prisoners, families, lawyers, judges explaining the exact
thing this script talks about), because clips with sound should fill about a quarter of the video.
We already own a checked library of GENERAL footage: prison cells, corridors, yards, doors, keys, prison phones, visiting
rooms, courthouses, courtrooms, police lights, handcuffs, city streets at night, cars at night, a phone in the dark,
families, Christmas, money, jewellery, podcasts studios. Do NOT search for those. A "visuals" need is only for something
specific the library cannot have (a named prison, a neighbourhood in a named decade, a named building).
Every need must be used by at least one unit. Use full names as the public knows them (stage names), add the real name
only if the script uses it. Write each ask short and plain (at most 45 words).

Truth rules: only facts in the script or its notes. Mark identity carefully: if the line is about a person, the visual
must be that person or their event; never show a different person "as" them. No violence or gore as visuals.

Answer with JSON only:
{
 "story": {"subject": "...", "kind": "legal case | prison life | news event | lesson", "people": [{"name": "...", "role": "...", "main": true}], "places": ["..."], "events": [{"what": "...", "when": "..."}]},
 "needs": [{"id": "n1", "type": "news|words|broll|visuals", "ask": "...", "why": "..."}],
 "sections": [{"n": 1, "mood": "short description of the mood footage", "loop_need": "n? or null"}],
 "units": [{"id": "u1", "mode": "broll|loop|card|evidence", "see": "what the viewer sees (one short line)", "need": "n?", "names": ["people visible or named on screen"], "card": null or {"style": "number|quote|date|status|jewel", "text": "..."}, "evidence": null or {"need": "n?", "what": "the exact moment to play", "seconds": 10}}]
}
Leave "need" null when general library footage fits the line best.
Every unit id given must appear exactly once in "units", in order. For "card" units also set "need" (footage behind
the card). For "evidence" units: "mode" stays what plays under the unit's own voice, and "evidence" describes the
clip that plays AFTER it with sound.`;

/** The text Sol reads: sections, units with ids, on-screen texts, editor notes and package notes (trimmed). */
export function planInput(parsed) {
  const out = [`TITLE: ${parsed.title}`];
  for (const s of parsed.sections) {
    out.push('', `## SECTION ${s.n}: ${s.title}`);
    for (const it of s.items) {
      if (it.t === 'say') out.push(`${it.id}${it.jewel ? ' [JEWEL]' : ''}: ${it.text}`);
      else if (it.t === 'screen') out.push(`(on-screen text the script asks for: ${it.text})`);
    }
    if (s.notes.length) out.push(`(editor notes: ${s.notes.join(' | ').slice(0, 1200)})`);
  }
  if (parsed.extras?.length) out.push('', `PACKAGE NOTES (titles, sources, accuracy notes; context only): ${parsed.extras.join(' | ').slice(0, 4000)}`);
  return out.join('\n');
}

/** Check and repair Sol's plan against the parsed script; returns { plan, fixes }. */
export function checkPlan(parsed, plan) {
  const fixes = [];
  const unitIds = parsed.sections.flatMap((s) => s.items.filter((i) => i.t === 'say').map((i) => i.id));
  const jewelIds = new Set(parsed.sections.flatMap((s) => s.items.filter((i) => i.t === 'say' && i.jewel).map((i) => i.id)));
  const textOf = new Map(parsed.sections.flatMap((s) => s.items.filter((i) => i.t === 'say').map((i) => [i.id, i.text])));
  const needs = (plan.needs || []).filter((n) => n && n.id && n.ask && ['news', 'words', 'broll', 'visuals'].includes(n.type));
  if (needs.length !== (plan.needs || []).length) fixes.push(`dropped ${(plan.needs || []).length - needs.length} malformed needs`);
  const needIds = new Set(needs.map((n) => n.id));
  const byId = new Map((plan.units || []).map((u) => [u.id, u]));
  const sectionLoop = new Map((plan.sections || []).map((s) => [s.n, needIds.has(s.loop_need) ? s.loop_need : null]));
  const fallbackLoop = needs.find((n) => n.type === 'visuals')?.id || needs[0]?.id || null;
  const units = [];
  let evidence = 0;
  for (const s of parsed.sections) {
    for (const it of s.items.filter((i) => i.t === 'say')) {
      let u = byId.get(it.id);
      if (!u) { fixes.push(`${it.id}: missing, set to loop`); u = { id: it.id, mode: 'loop', see: 'section mood footage', need: null, names: [], card: null, evidence: null }; }
      u = { id: it.id, mode: ['broll', 'loop', 'card', 'evidence'].includes(u.mode) ? u.mode : 'broll', see: String(u.see || ''), need: needIds.has(u.need) ? u.need : null, names: Array.isArray(u.names) ? u.names.slice(0, 4) : [], card: u.card && u.card.text ? { style: u.card.style || 'quote', text: String(u.card.text).slice(0, u.card.style === 'jewel' ? 220 : 90) } : null, evidence: u.evidence && needIds.has(u.evidence.need) ? { need: u.evidence.need, what: String(u.evidence.what || ''), seconds: Math.max(5, Math.min(35, Number(u.evidence.seconds) || 10)) } : null, section: s.n };
      if (u.mode === 'evidence') u.mode = u.need ? 'broll' : 'loop';
      if (jewelIds.has(it.id) && (!u.card || u.card.style !== 'jewel')) { u.card = { style: 'jewel', text: textOf.get(it.id).slice(0, 220) }; fixes.push(`${it.id}: jewel card added`); }
      if (u.card && u.mode !== 'card') u.mode = 'card';
      if (u.evidence && ++evidence > PLAN_CAPS.evidence) { u.evidence = null; fixes.push(`${it.id}: evidence over the cap of ${PLAN_CAPS.evidence}, removed`); }
      units.push(u);
    }
  }
  // card budget: jewels always; other cards at most 1 per 6 units of a section (min 1), and no repeated idea
  const needType = new Map(needs.map((n) => [n.id, n.type]));
  const seenCards = [];
  const words = (t) => new Set(String(t).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2));
  const similar = (a, b) => { const A = words(a), B = words(b); const inter = [...A].filter((w) => B.has(w)).length; return inter / Math.max(1, Math.min(A.size, B.size)) >= 0.6; };
  for (const s of parsed.sections) {
    const su = units.filter((u) => u.section === s.n);
    let budget = Math.max(1, Math.round(su.length / 6));
    for (const u of su) {
      if (!u.card || u.card.style === 'jewel') continue;
      const dup = seenCards.some((t) => similar(t, u.card.text));
      if (dup || budget <= 0) {
        fixes.push(`${u.id}: card "${u.card.text}" removed (${dup ? 'repeats an earlier card' : 'over the section card budget'})`);
        u.card = null; u.mode = ['broll', 'news', 'words'].includes(needType.get(u.need)) ? 'broll' : 'loop';
        continue;
      }
      budget--; seenCards.push(u.card.text);
    }
  }
  const extra = [...byId.keys()].filter((id) => !unitIds.includes(id));
  if (extra.length) fixes.push(`ignored unknown unit ids: ${extra.join(', ')}`);
  const used = new Set(units.flatMap((u) => [u.need, u.evidence?.need]).concat([...sectionLoop.values()]).filter(Boolean));
  const keptNeeds = needs.filter((n) => used.has(n.id)).slice(0, PLAN_CAPS.needs);
  if (keptNeeds.length < needs.length) fixes.push(`dropped ${needs.length - keptNeeds.length} unused or over-cap needs`);
  const sections = parsed.sections.map((s) => ({ n: s.n, title: s.title, mood: (plan.sections || []).find((x) => x.n === s.n)?.mood || '', loopNeed: sectionLoop.get(s.n) || fallbackLoop }));
  return { plan: { story: plan.story || {}, needs: keptNeeds, sections, units }, fixes };
}

/** PLAN_REUSE=1: reuse the last plan answer in calls.jsonl (re-check the code rules without a paid call). */
function lastAnswer(job) {
  const f = path.join(job.dir, 'calls.jsonl');
  if (!fs.existsSync(f)) return null;
  const rows = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r?.stage === 'plan' && r.answer);
  return rows.length ? parseJson(rows[rows.length - 1].answer) : null;
}

export async function makePlan(job, parsed) {
  const user = planInput(parsed);
  const reused = process.env.PLAN_REUSE === '1' ? lastAnswer(job) : null;
  if (reused) job.log('plan: reusing the last saved answer (no paid call)');
  const raw = reused || await askJson(job.L, { stage: 'plan', system: SYSTEM, user, effort: 'high', maxTokens: 40000 });
  const { plan, fixes } = checkPlan(parsed, raw);
  for (const f of fixes) job.log('plan fix:', f);
  const modes = plan.units.reduce((m, u) => ((m[u.mode] = (m[u.mode] || 0) + 1), m), {});
  return { ...plan, fixes, funnel: { units: plan.units.length, needs: plan.needs.length, evidence: plan.units.filter((u) => u.evidence).length, modes } };
}
