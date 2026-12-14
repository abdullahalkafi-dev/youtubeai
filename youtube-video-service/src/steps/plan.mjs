// Step 2: Sol reads the parsed script and plans the visuals for every voice unit, plus the footage searches to run.
// One call (effort high). The answer is checked and repaired by code (unknown ids, missing units, caps).
import { askJson } from '../lib.mjs';

export const PLAN_CAPS = { needs: 9, evidence: 4 };

const SYSTEM = `You are the senior video editor for "Unique Mecca Audio", a 156K-subscriber YouTube channel. The host is 62
and served 26 years in federal prison; he talks about hip-hop artists' legal cases, prison life, crime and consequences.
His videos are now made "faceless": his voice narrates the script while real footage plays (like the channels
RapTime and Rap Daily). You plan the visuals for one script.

The editing grammar (follow it exactly):
- "broll": the default. A real clip plays MUTED under the voice: the person, the place, the event, the courthouse,
  police, prison, news footage. Must match what the line is about.
- "loop": nothing specific matches (reflection, life lessons, the host's own past). Use the section's mood footage
  (prison life, city streets at night, court buildings) muted under the voice.
- "card": a text card on screen while the voice reads: for numbers, sentences, dates, a short list ("Twenty years.
  Thirty years. Life."), a legal status, and EVERY jewel line (style "jewel"). Keep card text short (max 12 words,
  taken from the line).
- "evidence": the voice STOPS and a real clip plays WITH ITS OWN SOUND for 5-20 seconds, right after this unit: a
  quote the line refers to (the person's own words, testimony, a judge's sentence), a news anchor's report of the
  event, bodycam or court video. Only when the line clearly points to something real that can be shown. At most
  ${PLAN_CAPS.evidence} in the whole video. Never invent quotes.

Footage comes from our search engine ("Find Clips"). You write the searches ("needs"). Each need is one search:
- type "news": TV station news reports about an event. Ask like: "Give me the news reports on <event>. The latest first."
- type "words": a person talking in their own words or a specific quote/testimony. Ask like: "Clips of <name> talking
  in their own words about <topic>: interviews, podcasts and statements." or "The clip where <who> says/testifies <what>."
- type "broll": background footage of a PERSON (arrests, court arrivals, walking, performing, old footage). Ask like:
  "I need background footage of <name>. Clips of them in court, walking in, and anything from their life before.
  Short clean shots to play behind me."
- type "visuals": footage of a place or thing, no specific person (prison cell blocks, a federal courthouse, police
  lights at night, a prison yard). Places and things only, never private people. Ask like: "Footage of <thing>."
Rules for needs: at most ${PLAN_CAPS.needs} needs for the whole video, so merge: one broll need per main person, one news
need per event, one or two visuals needs for the mood loops. Every need must be used by at least one unit. Use full
names as the public knows them (stage names), add the real name only if the script uses it.

Truth rules: only facts in the script or its notes. Mark identity carefully: if the line is about a person, the visual
must be that person or their event; never show a different person "as" them. No violence or gore as visuals.

Answer with JSON only:
{
 "story": {"subject": "...", "kind": "legal case | prison life | news event | lesson", "people": [{"name": "...", "role": "...", "main": true}], "places": ["..."], "events": [{"what": "...", "when": "..."}]},
 "needs": [{"id": "n1", "type": "news|words|broll|visuals", "ask": "...", "why": "..."}],
 "sections": [{"n": 1, "mood": "short description of the mood footage", "loop_need": "n?"}],
 "units": [{"id": "u1", "mode": "broll|loop|card|evidence", "see": "what the viewer sees (one short line)", "need": "n?", "names": ["people visible or named on screen"], "card": null or {"style": "number|quote|date|status|jewel", "text": "..."}, "evidence": null or {"need": "n?", "what": "the exact moment to play", "seconds": 10}}]
}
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
      u = { id: it.id, mode: ['broll', 'loop', 'card', 'evidence'].includes(u.mode) ? u.mode : 'broll', see: String(u.see || ''), need: needIds.has(u.need) ? u.need : null, names: Array.isArray(u.names) ? u.names.slice(0, 4) : [], card: u.card && u.card.text ? { style: u.card.style || 'quote', text: String(u.card.text).slice(0, 90) } : null, evidence: u.evidence && needIds.has(u.evidence.need) ? { need: u.evidence.need, what: String(u.evidence.what || ''), seconds: Math.max(5, Math.min(20, Number(u.evidence.seconds) || 10)) } : null, section: s.n };
      if (u.mode === 'evidence') u.mode = u.need ? 'broll' : 'loop';
      if (jewelIds.has(it.id) && (!u.card || u.card.style !== 'jewel')) { u.card = { style: 'jewel', text: textOf.get(it.id).slice(0, 90) }; fixes.push(`${it.id}: jewel card added`); }
      if (u.card && u.mode !== 'card') u.mode = 'card';
      if (u.evidence && ++evidence > PLAN_CAPS.evidence) { u.evidence = null; fixes.push(`${it.id}: evidence over the cap of ${PLAN_CAPS.evidence}, removed`); }
      if (!u.need) u.need = sectionLoop.get(s.n) || fallbackLoop;
      units.push(u);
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

export async function makePlan(job, parsed) {
  const user = planInput(parsed);
  const raw = await askJson(job.L, { stage: 'plan', system: SYSTEM, user, effort: 'high', maxTokens: 40000 });
  const { plan, fixes } = checkPlan(parsed, raw);
  for (const f of fixes) job.log('plan fix:', f);
  const modes = plan.units.reduce((m, u) => ((m[u.mode] = (m[u.mode] || 0) + 1), m), {});
  return { ...plan, fixes, funnel: { units: plan.units.length, needs: plan.needs.length, evidence: plan.units.filter((u) => u.evidence).length, modes } };
}
