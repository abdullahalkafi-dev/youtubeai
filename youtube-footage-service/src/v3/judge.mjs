// Step 5 JUDGE: GLM looks at 6 frames + the clip's words, answers fixed questions; the verdict is decided in CODE from those
// answers (v2 let the model's numbers decide and was too lenient: audit doc 07).
// Dec 11: rules per ask type (doc 16 #12, doc 17 #6):
//  words   - the people themselves (or court / event footage) talking; person on screen unless court/event/song
//  news    - a real report: reporter, court, event footage or the people; nobody needs to be on screen
//  broll   - no speech needed; the person must be on screen; text over the picture and talking heads are hard faults
//  visuals - no person needed; the thing must be shown; talking heads are hard faults
// text_covers_face is now a hard fault only for broll (for talking clips it costs a point of picture, not the clip).
// "Violence/drugs YouTube would flag" rejects only when he asked for safe footage; otherwise it is shown as a tag.
// Dec 12 (audit doc 20):
//  - broll: a STRONG shot needs identity proof (face match, or a name on screen / in the words). A shot that only matches the
//    video's title is a MAYBE tagged "identity from the title", not a Best match.
//  - harmonize(): clips of one video are judged the same way (a "person unsure" reject next to a confirmed clip of the same video becomes a MAYBE).
//  - violence_or_abuse is a new problem tag; sensitive clips are tagged for the client and kept out of the loop.
//  - coverage(): one cheap call says in plain words what he asked for that no clip shows (page note).
import fs from 'node:fs';
import path from 'node:path';
import { askJson, pool } from './lib.mjs';

const HARD_ALL = ['reaction_overlay', 'split_screen', 'black_or_still', 'unrelated_people', 'ai_avatar_or_cartoon'];
const HARD_BY_TYPE = { words: [], news: [], broll: ['text_covers_face', 'host_talking_to_camera', 'still_photo_or_slideshow', 'web_page_or_small_picture'], visuals: ['host_talking_to_camera', 'still_photo_or_slideshow', 'web_page_or_small_picture'] };

// Jan 2: in a talking or news clip the words are what he wants. Jail video calls and interview clips often sit in a
// reaction box, a split screen or a poor picture: those are shown as "check this", never thrown out.
const PICTURE_FAULTS = ['reaction_overlay', 'split_screen', 'black_or_still'];
const OWN_WORDS = { words: ['main', 'connected', 'court'], news: ['main', 'connected', 'court', 'reporter', 'event'] };
const nameKey = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

/** mains: names of the main people; when given, only THEIR face counts as proof (a co-defendant's face is not him). */
export function verdict(c, j, type = 'words', safeOnly = false, recency = 'any', mains = []) {
  const reasons = [];
  const hard = [...HARD_ALL, ...(HARD_BY_TYPE[type] || []), ...(safeOnly ? ['graphic_violence_or_drugs', 'violence_or_abuse'] : [])];
  const wantKeys = new Set(mains.map(nameKey));
  const facePeople = c.face ? Object.entries(c.face).filter(([k]) => !wantKeys.size || wantKeys.has(nameKey(k))).map(([, v]) => v) : [];
  const faceShown = facePeople.length ? Math.max(...facePeople) >= 0.3 : null;
  const music = c.lane === 'music' || c.speaker_is === 'song';
  const talk = j.who_is_talking;
  if (j.fits_request < 5) reasons.push('does not give what he asked for');
  const theirWords = !!OWN_WORDS[type]?.includes(talk) && j.fits_request >= 5;
  const bad = (j.problems || []).filter((p) => hard.includes(p) && !(theirWords && PICTURE_FAULTS.includes(p)));
  const soft = theirWords ? (j.problems || []).filter((p) => PICTURE_FAULTS.includes(p)) : [];
  if (bad.length) reasons.push('bad picture: ' + bad.join(', '));
  if (talk === 'commentator' && type !== 'visuals') reasons.push('a commentator talking, not the people');
  if (type === 'broll' && (j.person_on_screen === 'no' || faceShown === false && j.person_on_screen !== 'yes')) reasons.push('person not on screen');
  if (j.picture < (theirWords ? 2 : 4)) reasons.push('picture too poor');
  if ((type === 'broll' || type === 'visuals') && (c.frozen || 0) >= 0.7) reasons.push('frozen picture');
  if (reasons.length) return { final: 'REJECT', reasons };
  const onScreen = j.person_on_screen === 'yes' || faceShown === true;
  // how do we know it is him? face match > a name on screen or in the words > only the video's title says so
  const identity = type !== 'broll' ? null : faceShown === true ? 'face' : !onScreen ? null : j.identity_basis === 'caption' ? 'caption' : 'title';
  const pic = j.picture - ((j.problems || []).includes('text_covers_face') ? 1 : 0);
  // frozen picture is measured in code (ffmpeg freezedetect in the cut step); the model missed a 9 s frozen mugshot (audit Dec 11)
  const frozen = (c.frozen || 0) >= 0.7;
  if (frozen) reasons.push('picture frozen for most of the clip');
  // a 'latest' news ask: a report on an old chapter is backstory, not a strong clip
  const oldChapter = type === 'news' && recency === 'latest' && (c.ageDays ?? 0) > 180;
  if (oldChapter) reasons.push('old chapter of the story');
  let keep = false;
  if (type === 'words') {
    const strong = ['main', 'connected', 'court', 'reporter', 'event'].includes(talk) || music;
    keep = j.fits_request >= 7 && j.standalone >= 6 && pic >= 5 && strong && (onScreen || music || ['court', 'reporter', 'event'].includes(talk));
    if (!strong) reasons.push('speaker unclear');
    if (!onScreen && !music && !['court', 'reporter', 'event'].includes(talk)) reasons.push('person not clearly on screen');
  } else if (type === 'news') {
    const strong = ['reporter', 'court', 'event', 'main', 'connected'].includes(talk);
    keep = j.fits_request >= 6 && j.standalone >= 5 && pic >= 5 && strong;
    if (!strong) reasons.push('not a real report');
  } else if (type === 'broll') {
    keep = j.fits_request >= 6 && pic >= 5 && onScreen && (c.face == null || faceShown === true || j.person_on_screen === 'yes');
    if (!onScreen) reasons.push('person not clearly on screen');
    if (keep && identity === 'title') { keep = false; reasons.push('identity from the video title only'); }
  } else {
    keep = j.fits_request >= 6 && pic >= 5;
  }
  if (keep && !frozen && !oldChapter && !soft.length) return { final: 'KEEP', reasons: [], identity };
  if (soft.length) reasons.push('check the picture: ' + soft.map((p) => p.replace(/_/g, ' ')).join(', '));
  if (j.standalone < 6 && (type === 'words' || type === 'news')) reasons.push('needs context');
  if (j.fits_request < (type === 'words' ? 7 : 6)) reasons.push('partial fit');
  if (pic < 5) reasons.push('picture only fair');
  return { final: 'MAYBE', reasons, identity };
}

/** Clips of one video are judged alike: a reject only because "person unsure" next to a clip of the same video that shows him becomes a MAYBE. */
export function harmonize(clips, type) {
  if (type !== 'broll') return 0;
  const shows = new Set(clips.filter((c) => c.judge?.person_on_screen === 'yes' && c.final !== 'REJECT').map((c) => c.videoId));
  let n = 0;
  for (const c of clips) {
    const j = c.judge || {};
    if (c.final !== 'REJECT' || !shows.has(c.videoId)) continue;
    if (!(c.reasons?.length === 1 && c.reasons[0] === 'person not on screen' && j.person_on_screen === 'unsure' && j.fits_request >= 6 && j.picture >= 5)) continue;
    c.final = 'MAYBE'; c.identity = 'title'; c.reasons = ['same video as clips that show him; identity from the title only']; n++;
  }
  return n;
}

/** What he asked for that no usable clip shows, in plain words for the client (one cheap call). */
async function coverage(job, research, clips, type) {
  const shown = clips.filter((c) => c.final !== 'REJECT');
  const lines = shown.map((c) => `- ${c.final}: "${c.title}" (${c.channel}) ${c.judge?.reason || ''}`).join('\n') || '(no usable clip)';
  try {
    const r = await askJson(job.L, { stage: 'coverage', effort: 'low', maxTokens: 900,
      system: 'You help a YouTube commentary host. Compare what he asked for with the clips we found. List only the things he asked for that NO clip shows. Each item at most 12 words, plain words, no jargon, no mention of scores or face checks. Do not invent requests. Return JSON {"missing":[]} (empty when everything he asked for is covered).',
      user: `HIS REQUEST: ${job.ask}\nWHAT HE WANTS TO SEE: ${research.parse?.footage_wanted || research.subject || ''}\nCLIPS FOUND:\n${lines.slice(0, 5000)}` });
    return (Array.isArray(r?.missing) ? r.missing : []).map((x) => String(x).slice(0, 120)).slice(0, 3);
  } catch (e) { job.warn('coverage check failed: ' + e.message.slice(0, 80)); return []; }
}

const mainNames = (research) => (research.case?.people || []).filter((p) => p.is_main).map((p) => p.name);

/** Decide again from the saved answers (after a rule change): no frames and no judge calls, only the missing-list call. */
export async function reverdict(job, judged, research) {
  const type = research.type || 'words';
  const clips = judged.clips.map((c) => ({ ...c, ...verdict(c, c.judge, type, research.safeOnly, research.recency, mainNames(research)) }));
  harmonize(clips, type);
  const count = (f) => clips.filter((x) => x.final === f).length;
  job.log(`decided again: KEEP ${count('KEEP')} | MAYBE ${count('MAYBE')} | REJECT ${count('REJECT')}`);
  const missing = type === 'news' ? [] : await coverage(job, research, clips, type);
  return { ...judged, clips, coverage: { missing }, funnel: { ...judged.funnel, keep: count('KEEP'), maybe: count('MAYBE'), reject: count('REJECT') } };
}

export async function judge(job, cutOut, research) {
  const { L, ask } = job;
  const type = research.type || 'words';
  const people = (research.case?.people || []).map((p) => p.name).join(', ') || '-';
  const task = {
    words: 'He wants the people themselves talking.',
    news: 'He wants a real news report (or court/police video) that explains the story.',
    broll: `He wants silent background SHOTS of ${people} (arriving, walking, in court, in public). Nobody needs to speak.`,
    visuals: `He wants to SHOW what this looks like: ${research.parse?.footage_wanted || research.subject}. No person needed.`,
  }[type];
  const system = `You check ONE clip for a commentary host's footage library. He plays it behind him while he talks about the story. ${task} Be strict.
You get 6 frames from the clip in time order and the words spoken in it. You cannot recognise people from faces; use on-screen names, captions, the face-check line, the setting and the words.
Answer these questions only:
- fits_request 0-10: does this clip give what HIS REQUEST asks for
- who_is_talking: main (a main person themselves) | connected (family, lawyer, witness) | court (courtroom speech) | reporter (news anchor/reporter) | event (bodycam, police, surveillance or phone video of the event) | commentator (a YouTuber/host retelling or reacting) | song | nobody (no speech, just footage) | unclear
- person_on_screen: yes | no | unsure (is a main person visible in most frames; "no" when there is no main person in this story)
- standalone 0-10: does it make sense on its own
- picture 0-10: sharpness and framing (5 = usable, 8 = clean)
- identity_basis: caption (an on-screen name, caption or chyron, or the spoken words, name the person in THIS clip) | title (only the video's title says it is him) | none
- problems: any of reaction_overlay (someone reacting in a box), split_screen, text_covers_face, black_or_still, unrelated_people, big_logo, low_resolution, starts_or_ends_mid_sentence, host_talking_to_camera, still_photo_or_slideshow, ai_avatar_or_cartoon (an animated, cartoon or AI-generated presenter), web_page_or_small_picture (the footage sits in a small box inside a web page, news-site layout, phone screen or graphic frame), graphic_violence_or_drugs, violence_or_abuse (ONLY when the FRAMES themselves show hitting, dragging, a fight, a weapon in use, an injury, a shooting or a dead body. A reporter, caption or document that merely describes charges, an arrest or an allegation does NOT count)
reason: plain words for the client; do not mention the face check, percentages or scores.
Return JSON {"fits_request":0,"who_is_talking":"...","person_on_screen":"...","identity_basis":"caption|title|none","standalone":0,"picture":0,"problems":[],"reason":"<=25 words"}`;
  let n = 0;
  const judged = await pool(cutOut.clips, 3, async (c) => {
    const images = c.frames.map((f) => ({ mime: 'image/jpeg', data: fs.readFileSync(path.join(job.dir, f)) }));
    const faceLine = c.face ? Object.entries(c.face).map(([p, s]) => `${p} matched in ${Math.round(s * 100)}% of frames`).join('; ') : 'no reference photos';
    const j = await askJson(L, { stage: 'judge', effort: 'medium', maxTokens: 2500, system, images,
      user: `HIS REQUEST: ${ask}\nMAIN PEOPLE: ${people}\nCLIP: ${c.seconds}s from "${c.title}" (${c.channel})\nFACE CHECK (on-device): ${faceLine}\nWORDS IN THE CLIP: ${(c.text || '').slice(0, 1800) || '(none)'}` });
    job.progress(`judged ${++n}/${cutOut.clips.length}`);
    return { ...c, judge: j, ...verdict(c, j, type, research.safeOnly, research.recency, mainNames(research)) };
  });
  const ok = judged.filter((x) => x && !x.error);
  const upgraded = harmonize(ok, type);
  if (upgraded) job.log(`harmonized ${upgraded} clip(s): same video as a clip that shows him`);
  const count = (f) => ok.filter((x) => x.final === f).length;
  job.log(`KEEP ${count('KEEP')} | MAYBE ${count('MAYBE')} | REJECT ${count('REJECT')} | identity from title only ${ok.filter((x) => x.final !== 'REJECT' && x.identity === 'title').length}`);
  const missing = type === 'news' ? [] : await coverage(job, research, ok, type);
  if (missing.length) job.log('not found: ' + missing.join(' | '));
  return { clips: ok, coverage: { missing }, funnel: { judged: ok.length, failed: judged.length - ok.length, keep: count('KEEP'), maybe: count('MAYBE'), reject: count('REJECT'), harmonized: upgraded } };
}
