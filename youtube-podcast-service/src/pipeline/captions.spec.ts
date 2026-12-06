import { compactTranscript, json3ToSegments, parseChapters } from './captions';

describe('json3ToSegments', () => {
  it('makes the main app segment shape: text, whole-second start, m:ss / h:mm:ss', () => {
    const { segments, fullText } = json3ToSegments({
      events: [
        { tStartMs: 0, segs: [{ utf8: 'Heat.' }, { utf8: ' Heat.' }] },
        { tStartMs: 1500 }, // no text
        { tStartMs: 5400, segs: [{ utf8: '\n' }] }, // only a line break
        { tStartMs: 7_671_900, segs: [{ utf8: 'Cheers.\n' }] },
      ],
    });
    expect(segments).toEqual([
      { text: 'Heat. Heat.', startSeconds: 0, timestamp: '0:00' },
      { text: 'Cheers.', startSeconds: 7671, timestamp: '2:07:51' },
    ]);
    expect(fullText).toBe('Heat. Heat. Cheers.');
  });

  it('survives garbage', () => {
    expect(json3ToSegments(null).segments).toEqual([]);
    expect(json3ToSegments({ events: 'x' }).segments).toEqual([]);
  });
});

describe('compactTranscript', () => {
  it('one line per window, each starting at a real time', () => {
    const segs = [
      { text: 'a', startSeconds: 2, timestamp: '0:02' },
      { text: 'b', startSeconds: 20, timestamp: '0:20' },
      { text: 'c', startSeconds: 65, timestamp: '1:05' },
      { text: 'd', startSeconds: 3700, timestamp: '1:01:40' },
    ];
    expect(compactTranscript(segs, 30)).toBe('[0:00] a b\n[1:00] c\n[1:01:30] d');
  });
});

describe('parseChapters', () => {
  const answer = (chapters: unknown[]) => JSON.stringify({ chapters });

  it('accepts clock strings or seconds, sorts, forces the first to 0:00, and cleans the titles', () => {
    const out = parseChapters(
      '```json\n' + answer([{ start: '10:00', title: '**Bond** terms' }, { start: '0:40', title: 'Intro' }, { start: 1500, title: 'Family & home' }]) + '\n```',
      3600,
    );
    expect(out).toEqual([
      { sec: 0, title: 'Intro' },
      { sec: 600, title: 'Bond terms' },
      { sec: 1500, title: 'Family & home' },
    ]);
  });

  it('drops chapters that are too close together, outside the video, or without a title', () => {
    const out = parseChapters(
      answer([{ start: '0:00', title: 'A' }, { start: '0:30', title: 'too close' }, { start: '5:00', title: 'B' }, { start: '9:00', title: '' }, { start: '99:00', title: 'past the end' }, { start: '8:00', title: 'C' }]),
      1200,
    );
    expect(out?.map((c) => c.title)).toEqual(['A', 'B', 'C']);
  });

  it('refuses an unusable answer instead of publishing a bad list', () => {
    expect(parseChapters('not json', 3600)).toBeNull();
    expect(parseChapters(answer([{ start: '0:00', title: 'Only one' }, { start: '5:00', title: 'Two' }]), 3600)).toBeNull();
    expect(parseChapters('{"chapters":"x"}', 3600)).toBeNull();
  });
});
