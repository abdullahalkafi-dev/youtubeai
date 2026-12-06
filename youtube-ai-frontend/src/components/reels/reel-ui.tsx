'use client'

import { cn } from '@/lib/utils'
import type { CampaignStatus, ClipRole, ReelShape, ReelStatus } from '@/types/reel'
import type { PlatformId, PostStatus } from '@/types/publishing'

export const PLATFORM_LABEL: Record<PlatformId, string> = {
  youtube: 'YouTube',
  x: 'X',
  linkedin: 'LinkedIn',
  instagram: 'Instagram',
  facebook: 'Facebook',
}

export const PLATFORM_SHORT: Record<PlatformId, string> = { youtube: 'YT', x: 'X', linkedin: 'IN', instagram: 'IG', facebook: 'FB' }

const POST_STATUS: Record<PostStatus, { label: string; cls: string }> = {
  queued: { label: 'Queued', cls: 'bg-zinc-500/10 text-zinc-500' },
  uploading: { label: 'Uploading', cls: 'bg-amber-500/10 text-amber-500' },
  processing: { label: 'Processing', cls: 'bg-sky-500/10 text-sky-500' },
  scheduled: { label: 'Scheduled', cls: 'bg-violet-500/10 text-violet-500' },
  published: { label: 'Published', cls: 'bg-emerald-500/10 text-emerald-500' },
  failed: { label: 'Failed', cls: 'bg-red-500/10 text-red-500' },
  cancelled: { label: 'Cancelled', cls: 'bg-zinc-500/10 text-zinc-400' },
  blocked: { label: 'Waiting', cls: 'bg-amber-500/10 text-amber-500' },
  removed: { label: 'Removed', cls: 'bg-zinc-500/10 text-zinc-400' },
}

export function PostStatusBadge({ status }: { status: PostStatus }) {
  const s = POST_STATUS[status] ?? POST_STATUS.queued
  return <span className={cn('px-2 py-0.5 rounded-md text-[11px] font-semibold whitespace-nowrap', s.cls)}>{s.label}</span>
}

const CAMPAIGN_STATUS: Record<CampaignStatus, { label: string; cls: string }> = {
  queued: { label: 'Queued', cls: 'bg-zinc-500/10 text-zinc-500' },
  researching: { label: 'Researching', cls: 'bg-sky-500/10 text-sky-500' },
  sourcing: { label: 'Finding videos', cls: 'bg-sky-500/10 text-sky-500' },
  preparing: { label: 'Analyzing videos', cls: 'bg-indigo-500/10 text-indigo-500' },
  composing: { label: 'Editing reels', cls: 'bg-violet-500/10 text-violet-500' },
  rendering: { label: 'Rendering', cls: 'bg-amber-500/10 text-amber-500' },
  completed: { label: 'Completed', cls: 'bg-emerald-500/10 text-emerald-500' },
  partial: { label: 'Partly done', cls: 'bg-lime-500/10 text-lime-600' },
  // calm, never red: a campaign that found nothing worth a reel is not an error the client has to act on
  failed: { label: 'No reels made', cls: 'bg-zinc-500/10 text-zinc-500' },
  cancelled: { label: 'Cancelled', cls: 'bg-zinc-500/10 text-zinc-400' },
}

const REEL_STATUS: Record<ReelStatus, { label: string; cls: string }> = {
  queued: { label: 'Queued', cls: 'bg-zinc-500/10 text-zinc-500' },
  rendering: { label: 'Rendering', cls: 'bg-amber-500/10 text-amber-500' },
  todo: { label: 'To-do', cls: 'bg-indigo-500/10 text-indigo-500' },
  posted: { label: 'Posted', cls: 'bg-emerald-500/10 text-emerald-500' },
  rejected: { label: 'Rejected', cls: 'bg-zinc-500/10 text-zinc-400' },
  failed: { label: 'Failed', cls: 'bg-red-500/10 text-red-500' },
}

export const SHAPE_LABEL: Record<ReelShape, string> = {
  single_take: 'Single take',
  cold_open: 'Cold open',
  condensed: 'Condensed',
  cross_video: '2 videos',
}

export const ROLE_COLOR: Record<ClipRole, string> = {
  hook: 'bg-rose-500',
  setup: 'bg-sky-500',
  build: 'bg-indigo-500',
  payoff: 'bg-amber-500',
  close: 'bg-emerald-500',
}

export function CampaignStatusBadge({ status }: { status: CampaignStatus }) {
  const s = CAMPAIGN_STATUS[status] ?? CAMPAIGN_STATUS.queued
  return <span className={cn('px-2 py-0.5 rounded-md text-[11px] font-semibold whitespace-nowrap', s.cls)}>{s.label}</span>
}

/**
 * The one line the client sees under a campaign. A failed campaign gets a calm, plain sentence: the technical reason is for the developer
 * (server ops report), not the client.
 */
export function campaignStatusLine(c: { status: CampaignStatus; origin?: string; progress?: { message?: string } | null }): string {
  if (c.status === 'failed') {
    return c.origin === 'daily'
      ? "This topic didn't give usable reels. Today's reels come from other videos."
      : "This footage didn't give usable reels. Try another topic or video."
  }
  return c.progress?.message ?? ''
}

/**
 * Campaigns the client sees in the list. A DAILY campaign that made nothing is the system's own try (it already moves on to other footage and
 * the developer report records it), so it is not shown: the list stays about reels, not about misses. A campaign the client started himself
 * always shows, with a calm line.
 */
export function visibleCampaigns<T extends { status: CampaignStatus; origin?: string }>(list: T[]): T[] {
  return list.filter((c) => !(c.status === 'failed' && c.origin === 'daily'))
}

/** Activity lines worth showing the client: the steps, without the AI's working notes, warnings or errors. */
export function clientLogLine(l: { level: string; msg: string }): boolean {
  return l.level === 'info' && !/^(Director|Producer notes|Detail|Round \d+)/.test(l.msg)
}

export function ReelStatusBadge({ status }: { status: ReelStatus }) {
  const s = REEL_STATUS[status] ?? REEL_STATUS.queued
  return <span className={cn('px-2 py-0.5 rounded-md text-[11px] font-semibold whitespace-nowrap', s.cls)}>{s.label}</span>
}

export function ScorePill({ value }: { value?: number }) {
  if (value === undefined || value === null) return null
  const cls = value >= 85 ? 'bg-emerald-500/15 text-emerald-500' : value >= 72 ? 'bg-amber-500/15 text-amber-500' : 'bg-zinc-500/15 text-zinc-400'
  return <span className={cn('px-1.5 py-0.5 rounded-md text-[11px] font-bold tabular-nums', cls)}>{value}</span>
}

export function fmtSec(sec: number): string {
  const s = Math.max(0, Math.round(sec))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export function timeAgo(iso?: string | null): string {
  if (!iso) return '—'
  const diff = Date.now() - new Date(iso).getTime()
  const m = Math.round(diff / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}

export function compact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}
