export interface BriefLine {
  text: string
  /** A number or month in this line was not found in the pasted text. */
  check?: boolean
}

export interface BriefEvent extends BriefLine {
  when: string
  sort: string
}

export interface BriefPerson {
  name: string
  who: string
  check?: boolean
}

export interface ArticleBrief {
  headline: string
  rightNow: BriefLine[]
  whatsNext: BriefLine[]
  timeline: BriefEvent[]
  people: BriefPerson[]
  charges: BriefLine[]
  notProven: BriefLine[]
  disagree: BriefLine[]
  questions: string[]
  note: string
}

export interface AddedDate {
  /** 1-based line of the timeline it gives a date to. */
  line: number
  when: string
  sort: string
  url: string
  source: string
}

export interface AddedFact {
  when: string
  sort: string
  text: string
  url: string
  source: string
}

export interface BriefExtra {
  /** Since the article: what makes part of it out of date. */
  newer?: AddedFact[]
  dates: AddedDate[]
  facts: AddedFact[]
}
