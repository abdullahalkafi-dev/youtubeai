// One fixed list of situations. Every stored clip and every script line is read against the same list, so "do we already
// hold this?" has one answer, and a search runs only for what we do not hold.
export const TOPICS = {
  party: /\bpart(y|ies|ying)\b|celebrat|birthday|nightclub|dancing/i,
  holiday: /christmas|thanksgiving|holiday|new year|easter|presents|gifts/i,
  family: /famil|children|\bkids?\b|daughter|\bsons?\b|mother|father|\bmom\b|\bdad\b/i,
  concert: /concert|on stage|performs? (on|at|before)|crowd/i,
  court: /court(room|house)?\b|judge|jury|hearing|sentenc|testif|trial\b/i,
  arrest: /arrest|handcuff|in custody|police (stop|car|light)|bodycam|mugshot|booking/i,
  interview: /interview|podcast|speaks? (to|into)|radio studio/i,
  money: /money|cash|jewel|chain|bankroll|diamonds/i,
  'prison cells': /\bcells?\b|bunk|solitary/i,
  'prison food': /tray|commissary|(prison|jail).{0,20}(meal|food|kitchen)|(meal|food|kitchen).{0,20}(prison|jail)/i,
  'prison visits and calls': /visit(ing|ation)|inmate phone|prison phone|jail phone/i,
  'prison daily life': /dayroom|day room|recreation|yard|dominoes|chess|cards|push-?ups|count time|mail|letter/i,
  'prison buildings': /razor|guard tower|perimeter|prison (exterior|gate|building|complex)|fence/i,
  'release day': /released|release day|walk(s|ing)? out of prison|homecoming|coming home/i,
  'night streets': /night.*(street|road|driv|city)|(street|road|driv|city).*night/i,
  funeral: /funeral|cemetery|grave|mourn|memorial/i,
  lawyer: /lawyer|attorney|law books/i,
  phone: /smartphone|texting|phone screen/i,
};
export const topicsOf = (text) => Object.entries(TOPICS).filter(([, re]) => re.test(text || '')).map(([name]) => name);

// the host is never shown or heard as a clip
export const isHost = (text) => /\bmecca\b/i.test(String(text || ''));
export const hostClip = (c, look = c.look) => isHost([c.title, c.channel, c.who, c.onScreen, c.what, c.note, c.speaker, c.identity, look?.shows, ...(look?.shots || []).map((s) => s.shows)].join(' '));
/** The people the video is about. */
export const subjectsOf = (people = []) => people.filter((p) => p.main !== false && !isHost(p.name)).map((p) => p.name);
