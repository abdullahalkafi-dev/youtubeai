import { getApiBaseUrl } from '@/lib/api'

/** Client for the footage service (own container, served under /api/footage): real clips cut for a chat ask. */

export type FootageType = 'words' | 'news' | 'broll' | 'visuals' | 'original'

export interface FootageClip {
  id: string
  /** Signed path of the cut clip (null once the clips were cleaned up). */
  file: string | null
  poster: string | null
  videoId: string
  start: number
  end: number
  seconds: number
  title: string
  channel: string
  age: string
  quote: string | null
  speaker: string | null
  what: string | null
  /** The finder's one line on why this clip fits (broll, visuals). */
  why?: string | null
  strength: 'strong' | 'maybe'
  /** Person footage: how we know it is him. face = face matched, caption = name on screen or in the words, title = only the video title says so. */
  identity?: 'face' | 'caption' | 'title' | null
  logo?: boolean
  copies: number
  sensitive: boolean
  /** YouTube link that opens at the moment the clip starts. */
  link: string
}

export interface FootageOriginal {
  videoId: string
  title: string
  channel: string
  verified: boolean
  length: string
  age: string
  same: 'yes' | 'maybe'
  overlay: 'yes' | 'no' | 'unsure'
  note: string | null
}

export interface ClipMark {
  pick: boolean
  vote: 'up' | 'down' | null
  reason: string | null
}

export interface FootageJobView {
  id: string
  status: 'working' | 'done' | 'empty'
  ask: string
  type: FootageType | null
  createdAt: string
  finishedAt: string | null
  /** Set when this ask is a "find more" of an earlier ask. */
  moreOf?: string | null
  personId?: string | null
  tab?: string | null
  step?: string | null
  stepText?: string
  /** What the finder is doing right now, in plain words (e.g. "scanned 6/12 videos, 15 shots"). */
  detail?: string | null
  /** The signed-in user's stars and thumbs on this ask's clips. */
  marks?: Record<string, ClipMark>
  lead?: string
  subject?: string | null
  people?: string[]
  note?: string | null
  expired?: boolean
  shown?: number
  strong?: number
  loop?: { file: string; seconds: number; shots: number; videos: number; target: number; short: boolean; sound?: boolean } | null
  sections?: Array<{ title: string; sub: string; clips: FootageClip[] }>
  source?: { videoId: string; title: string; channel: string } | null
  originals?: FootageOriginal[]
}

export class FootageRequestError extends Error {
  constructor(public status: number) {
    super(`footage ${status}`)
  }
}

export async function getFootageJob(id: string, signal?: AbortSignal): Promise<FootageJobView> {
  const token = typeof window !== 'undefined' ? localStorage.getItem('auth_token') : null
  const res = await fetch(`${getApiBaseUrl()}/api/footage/jobs/${encodeURIComponent(id)}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    cache: 'no-store',
    signal: signal || AbortSignal.timeout(20000),
  })
  if (!res.ok) throw new FootageRequestError(res.status)
  return res.json()
}

/** Signed file paths come back relative to the site; this makes them absolute for <video>/<a>. */
export function footageFileUrl(path: string | null | undefined, download = false): string | undefined {
  if (!path) return undefined
  return `${getApiBaseUrl()}${path}${download ? '&dl=1' : ''}`
}

export interface FootageAskRow {
  id: string
  ask: string
  status: 'working' | 'done' | 'empty'
  stepText: string | null
  detail?: string | null
  type: FootageType | null
  shown: number
  strong: number
  createdAt: string
  finishedAt: string | null
  moreOf?: string | null
  personId?: string | null
  tab?: string | null
}

export type PersonTabKey = 'news' | 'talking' | 'background' | 'court'
export interface PersonTab {
  jobId: string
  status: 'working' | 'done' | 'empty'
  stepText: string | null
  shown: number
  strong: number
  createdAt: string
  finishedAt: string | null
}
export interface FootagePerson {
  id: string
  name: string
  /** Photos he gave us: the face check uses them to confirm shots of this person. */
  photos: number
  createdAt: string
  tabs: Record<PersonTabKey, PersonTab | null>
}

async function footageRequest<T>(path: string, init: RequestInit = {}, timeoutMs = 20000): Promise<T> {
  const token = typeof window !== 'undefined' ? localStorage.getItem('auth_token') : null
  const res = await fetch(`${getApiBaseUrl()}/api/footage${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) {
    const data = await res.json().catch(() => ({}))
    const err = new FootageRequestError(res.status)
    if (data?.message && res.status !== 401 && res.status !== 403) err.message = String(data.message)
    throw err
  }
  return res.json()
}

/** The Find Clips page: his asks on this channel (newest first), and a new ask. */
export const footageApi = {
  list: (channelId: string) =>
    footageRequest<{ enabled: boolean; jobs: FootageAskRow[] }>(`/jobs?channelId=${encodeURIComponent(channelId)}`),
  ask: (channelId: string, ask: string, type?: FootageType | null) =>
    footageRequest<FootageJobView>('/jobs', { method: 'POST', body: JSON.stringify({ channelId, ask, ...(type ? { type } : {}) }) }),
  /** Takes an ask off his list (the data stays on our side). */
  hide: (jobId: string) => footageRequest<{ ok: boolean }>(`/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' }),
  /** Star a clip and/or thumbs up/down with a reason: the day-by-day feedback for the finder. */
  mark: (jobId: string, clipId: string, patch: { pick?: boolean; vote?: 'up' | 'down' | null; reason?: string }) =>
    footageRequest<{ ok: boolean }>(`/jobs/${encodeURIComponent(jobId)}/marks`, { method: 'POST', body: JSON.stringify({ clipId, ...patch }) }),
  /** "Find more": the same ask again, looking at other videos than the first time. */
  more: (jobId: string) => footageRequest<FootageJobView>(`/jobs/${encodeURIComponent(jobId)}/more`, { method: 'POST', body: '{}' }),
  people: (channelId: string) =>
    footageRequest<{ enabled: boolean; people: FootagePerson[]; suggestions: string[]; tabs: Record<PersonTabKey, string> }>(`/people?channelId=${encodeURIComponent(channelId)}`),
  addPerson: (channelId: string, name: string) => footageRequest<FootagePerson>('/people', { method: 'POST', body: JSON.stringify({ channelId, name }) }),
  removePerson: (id: string) => footageRequest<{ ok: boolean }>(`/people/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  askPerson: (id: string, tab: PersonTabKey) => footageRequest<FootageJobView>(`/people/${encodeURIComponent(id)}/ask`, { method: 'POST', body: JSON.stringify({ tab }) }),
  /** A photo (data URL) of the person: the face check then confirms shots of them. */
  addPhoto: (id: string, image: string) => footageRequest<{ ok: boolean; photos: number }>(`/people/${encodeURIComponent(id)}/photos`, { method: 'POST', body: JSON.stringify({ image }) }, 90000),
  picks: (channelId: string) =>
    footageRequest<{ picks: Array<{ jobId: string; ask: string; clip: FootageClip }> }>(`/picks?channelId=${encodeURIComponent(channelId)}`),
}

/** Downloads the chosen clips as one zip (with a sources.txt that lists where each clip comes from). */
export async function downloadClipsZip(items: Array<{ jobId: string; clipId: string }>): Promise<void> {
  const token = typeof window !== 'undefined' ? localStorage.getItem('auth_token') : null
  const res = await fetch(`${getApiBaseUrl()}/api/footage/zip`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ items }),
    signal: AbortSignal.timeout(300000),
  })
  if (!res.ok) {
    const data = await res.json().catch(() => ({}))
    const err = new FootageRequestError(res.status)
    if (data?.message && res.status !== 401 && res.status !== 403) err.message = String(data.message)
    throw err
  }
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `clips-${new Date().toISOString().slice(0, 10)}.zip`
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60000)
}
