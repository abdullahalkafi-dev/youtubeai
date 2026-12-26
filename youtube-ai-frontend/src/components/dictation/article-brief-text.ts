import type { AddedDate, AddedFact, ArticleBrief, BriefExtra, BriefLine } from '@/types/article-brief'

export interface TimelineRow {
  when: string
  text: string
  check?: boolean
  /** The line is from the article, the date is from outside. */
  addedDate?: AddedDate
  /** The whole line is from outside. */
  added?: AddedFact
}

/**
 * The article's timeline with the outside dates filled in and the outside events placed by date.
 * The article's own lines keep their order.
 */
export function timelineRows(brief: ArticleBrief, extra: BriefExtra | null): TimelineRow[] {
  const rows: Array<TimelineRow & { sort: string }> = brief.timeline.map((e, i) => {
    const date = extra?.dates.find((d) => d.line === i + 1 && !e.when)
    return { when: date ? date.when : e.when, sort: date ? date.sort : e.sort, text: e.text, check: e.check, addedDate: date }
  })
  const outside = (extra?.facts || []).filter((f) => f.sort).sort((a, b) => a.sort.localeCompare(b.sort))
  for (const fact of outside) {
    const at = rows.findIndex((r) => r.sort && r.sort > fact.sort)
    rows.splice(at === -1 ? rows.length : at, 0, { when: fact.when, sort: fact.sort, text: fact.text, added: fact })
  }
  return rows
}

function sections(brief: ArticleBrief, extra: BriefExtra | null): string[] {
  const out: string[] = []
  const block = (title: string, lines: string[]) => {
    if (lines.length) out.push('', `${title}:`, ...lines.map((l) => `- ${l}`))
  }
  const plain = (lines: BriefLine[]) => lines.map((l) => (l.check ? `${l.text} (check this first)` : l.text))
  out.push(`THE STORY: ${brief.headline}`)
  block(
    'NEWER THAN MY ARTICLE (this is what is true now, use it instead of the old fact)',
    (extra?.newer || []).map((f) => `${f.when ? `${f.when}: ` : ''}${f.text} (${f.source})`),
  )
  block('RIGHT NOW', plain(brief.rightNow))
  block("WHAT'S NEXT", plain(brief.whatsNext))
  block(
    'TIMELINE',
    timelineRows(brief, extra).map((r) => {
      const from = r.added ? ` (added from ${r.added.source})` : r.addedDate ? ` (date added from ${r.addedDate.source})` : ''
      return `${r.when || 'no date'}: ${r.text}${r.check ? ' (check this first)' : ''}${from}`
    }),
  )
  block('WHO IS WHO', brief.people.map((p) => `${p.name}: ${p.who}`))
  block('THE CHARGES', plain(brief.charges))
  block('NOT PROVEN (only reported or accused, never say as fact)', plain(brief.notProven))
  block('THE ARTICLES DO NOT AGREE', plain(brief.disagree))
  block(
    'ADDED, NOT IN THE ARTICLE',
    (extra?.facts || []).filter((f) => !f.sort).map((f) => `${f.text} (${f.source})`),
  )
  return out
}

export function briefAsText(brief: ArticleBrief, extra: BriefExtra | null): string {
  return sections(brief, extra).join('\n')
}

/** The chat message behind "Write the script": his side first, then the facts. */
export function briefAsScriptAsk(brief: ArticleBrief, extra: BriefExtra | null, take: string): string {
  return [
    'Write me a new script with bullets about this story, in my voice.',
    ...(take.trim() ? ['', 'MY SIDE (build the story on this):', take.trim()] : []),
    '',
    'THE FACTS FROM MY ARTICLE:',
    ...sections(brief, extra),
  ].join('\n')
}
