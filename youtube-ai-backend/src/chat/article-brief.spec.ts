import {
  backedByText,
  cleanArticles,
  markUnbacked,
  parseBrief,
  parseExtra,
  sourceFacts,
  urlKey,
} from './article-brief';

const ARTICLE = `Combs' release date is now listed as March 2, 2028
Published on October 7, 2026
Sean "Diddy" Combs is at FCI Fort Dix. The listed date had previously been Jan. 21, 2028.
He was sentenced to 50 months after being convicted on two counts of transportation to engage in prostitution.`;

const raw = JSON.stringify({
  headline: 'Release date moved back',
  rightNow: ['New release date: Mar 2, 2028', 'He will be 58 then'],
  timeline: [
    { when: '', sort: '', text: 'Sentenced to 50 months' },
    { when: 'Oct 7, 2026', sort: '2026-10-07', text: 'New release date reported' },
  ],
  people: [{ name: 'Sean "Diddy" Combs', who: 'serving the time' }, { name: 'Jane Invented', who: 'lawyer' }],
  charges: ['Convicted on 2 counts'],
  questions: ['a?', 'b?', 'c?', 'd?'],
});

describe('cleanArticles', () => {
  it('drops a lone link and keeps at most five articles', () => {
    expect(cleanArticles(['https://people.com/some-story'])).toEqual([]);
    expect(cleanArticles(Array(8).fill(ARTICLE))).toHaveLength(5);
    expect(cleanArticles('not a list')).toEqual([]);
  });
});

describe('parseBrief', () => {
  it('reads fenced JSON and keeps three questions', () => {
    const brief = parseBrief('```json\n' + raw + '\n```')!;
    expect(brief.timeline).toHaveLength(2);
    expect(brief.questions).toHaveLength(3);
  });
  it('gives nothing for text that is not a brief', () => {
    expect(parseBrief('sorry')).toBeNull();
    expect(parseBrief('{"headline":"x"}')).toBeNull();
  });
});

describe('markUnbacked', () => {
  const brief = markUnbacked(parseBrief(raw)!, [ARTICLE]);
  it('marks a number that is not in the pasted text', () => {
    expect(brief.rightNow[0].check).toBeUndefined();
    expect(brief.rightNow[1].check).toBe(true);
  });
  it('accepts number words and marks an unknown name', () => {
    expect(brief.charges[0].check).toBeUndefined();
    expect(brief.people[0].check).toBeUndefined();
    expect(brief.people[1].check).toBe(true);
  });
  it('marks a month the text does not have', () => {
    const facts = sourceFacts([ARTICLE]);
    expect(backedByText('Arrested in Sep 2026', facts)).toBe(false);
    expect(backedByText('Reported Oct 7', facts)).toBe(true);
  });
});

describe('parseExtra', () => {
  const brief = parseBrief(raw)!;
  const seen = ['https://www.justice.gov/usao-sdny/pr/combs?utm_source=openai'];
  const url = 'https://justice.gov/usao-sdny/pr/combs/';

  it('keeps only facts whose page the search really saw', () => {
    const extra = parseExtra(
      JSON.stringify({
        dates: [
          { line: 1, when: 'Oct 3, 2025', sort: '2025-10-03', url },
          { line: 2, when: 'Oct 8, 2026', url },
          { line: 9, when: 'Oct 3, 2025', url },
        ],
        facts: [
          { text: 'Real fact', url },
          { text: 'Invented page', url: 'https://example.com/made-up' },
          { text: 'No link' },
        ],
      }),
      seen,
      brief,
    );
    expect(extra.dates).toHaveLength(1);
    expect(extra.dates[0]).toMatchObject({ line: 1, source: 'justice.gov' });
    expect(extra.facts.map((f) => f.text)).toEqual(['Real fact']);
  });

  it('keeps newer news apart and does not say it twice', () => {
    const extra = parseExtra(
      JSON.stringify({ newer: [{ text: 'Date moved again', url }], facts: [{ text: 'Date moved again', url }] }),
      seen,
      brief,
    );
    expect(extra.newer.map((f) => f.text)).toEqual(['Date moved again']);
    expect(extra.facts).toEqual([]);
  });

  it('compares pages without tracking parts, and keeps video ids apart', () => {
    expect(urlKey(seen[0])).toBe(urlKey(url));
    expect(urlKey('https://youtube.com/watch?v=a')).not.toBe(urlKey('https://youtube.com/watch?v=b'));
    expect(urlKey('javascript:alert(1)')).toBe('');
  });
});
