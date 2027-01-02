// One name per person, and the words a script uses for them. A footage label says "Tupac Shakur" where the script says "Tupac".
// [the name we keep, labels that mean them, what a script calls them]
const PEOPLE = [
  ['Diddy', /^(sean (john )?combs|diddy|p\.? ?diddy|puff daddy)\b/i, ['diddy', 'combs', 'puff daddy']],
  ['Guy Fisher', /\bguy (t\.? )?fisher\b/i, ['fisher']],
  ['Nicky Barnes', /\bnicky\W+barnes\b/i, ['barnes']],
  ['Tupac', /^(tupac( shakur)?|2pac)$/i, ['tupac', '2pac', 'shakur']],
  ['Wallo267', /^wallo(267)?$/i, ['wallo', 'wallo267']],
  ['Lil Durk', /^(lil )?durk$/i, ['durk']],
  ['Lil Baby', /^lil baby$/i, ['lil baby']],
  ['Sauce Walka', /^sauce walk(a|er)$/i, ['walka', 'sauce walker']],
  ['Fredo Bang', /^fredo bang$/i, ['fredo']],
  ['YNW Melly', /^(ynw )?melly$/i, ['melly']],
  ['Yella Beezy', /^yella beezy$/i, ['yella beezy', 'yell beezy', 'beezy']],
  ['Pooh Shiesty', /^pooh shiesty$/i, ['shiesty', 'pooh shiesty']],
  ['Gucci Mane', /^gucci( mane)?$/i, ['gucci mane']],
  ['Blueface', /^blueface$/i, ['blueface']],
  ['Shaka Senghor', /^shaka senghor$/i, ['senghor', 'shaka']],
  ['Cain Velasquez', /^cain velasquez$/i, ['velasquez']],
];

const clean = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export const canonical = (name) => { const raw = String(name || '').trim(); const plain = clean(raw); return PEOPLE.find(([, labels]) => labels.test(raw) || labels.test(plain))?.[0] || raw; };

/** Names learned while making videos (the library's people.json): [{name, words}] as their scripts write them. */
export function learn(list = []) {
  for (const p of list) {
    const name = String(p?.name || '').trim(); if (!clean(name)) continue;
    const words = [name, ...(p.words || [])].map(clean).filter((w) => w.length >= 3);
    const known = PEOPLE.find(([n]) => n === canonical(name));
    if (known) known[2] = [...new Set([...known[2], ...words])];
    else PEOPLE.push([name, new RegExp(`^${clean(name).split(' ').join('\\W+')}$`, 'i'), [...new Set(words)]]);
  }
}

/** The words that mean this person in a script: the listed ones, else the whole name and the surname. */
export function calledBy(name) {
  const known = PEOPLE.find(([n]) => n === canonical(name));
  if (known) return known[2];
  const full = clean(name), last = full.split(' ').pop();
  // a short last word could be any word of a script
  return last.length >= 5 ? [full, last] : [full];
}

/** The known people a text names, e.g. a source video's title. */
export const namedIn = (text) => { const t = ` ${clean(text)} `; return PEOPLE.filter(([, , words]) => words.some((w) => t.includes(` ${w} `))).map(([n]) => n); };
