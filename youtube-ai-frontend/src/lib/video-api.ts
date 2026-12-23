import { getApiBaseUrl } from '@/lib/api'

/** Client for the Auto Video service (own container, served under /api/video): a script in, a finished video out. */

export interface VideoJob {
  id: string
  title: string
  scriptId: string
  /** held = it stopped and a developer has to look at it (the reason is never shown here). */
  status: 'working' | 'done' | 'held'
  createdAt: string
  finishedAt: string | null
  step?: number
  steps?: number
  stepText?: string
  seconds?: number
  sizeMB?: number
  /** Signed paths, only when done. */
  video?: string
  captions?: string
  notes?: string
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = typeof window !== 'undefined' ? localStorage.getItem('auth_token') : null
  const res = await fetch(`${getApiBaseUrl()}/api/video${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new Error(data?.message || 'Something went wrong. Try again.')
  return data as T
}

export const videoApi = {
  list: (channelId: string) => call<{ enabled: boolean; jobs: VideoJob[] }>(`/jobs?channelId=${encodeURIComponent(channelId)}`),
  start: (channelId: string, scriptId: string) => call<VideoJob>('/jobs', { method: 'POST', body: JSON.stringify({ channelId, scriptId }) }),
  remove: (id: string) => call<{ ok: boolean }>(`/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
}

export const videoFileUrl = (path: string, download = false) => `${getApiBaseUrl()}${path}${download ? '&dl=1' : ''}`
