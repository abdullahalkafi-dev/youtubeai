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
  strength: 'strong' | 'maybe'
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

export interface FootageJobView {
  id: string
  status: 'working' | 'done' | 'empty'
  ask: string
  type: FootageType | null
  createdAt: string
  finishedAt: string | null
  step?: string | null
  stepText?: string
  lead?: string
  note?: string | null
  expired?: boolean
  shown?: number
  strong?: number
  loop?: { file: string; seconds: number; shots: number; videos: number; target: number; short: boolean } | null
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
  type: FootageType | null
  shown: number
  strong: number
  createdAt: string
  finishedAt: string | null
}

async function footageRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = typeof window !== 'undefined' ? localStorage.getItem('auth_token') : null
  const res = await fetch(`${getApiBaseUrl()}/api/footage${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    cache: 'no-store',
    signal: AbortSignal.timeout(20000),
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
  ask: (channelId: string, ask: string) =>
    footageRequest<FootageJobView>('/jobs', { method: 'POST', body: JSON.stringify({ channelId, ask }) }),
}
