'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { Download, ExternalLink, Film, Loader2, Plus, Star, ThumbsDown, ThumbsUp } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import {
  ClipMark,
  FootageClip,
  FootageJobView,
  FootageRequestError,
  downloadClipsZip,
  footageApi,
  footageFileUrl,
  getFootageJob,
} from '@/lib/footage-api'

const HEADINGS: Record<string, string> = {
  words: 'Clips of them talking',
  news: 'News reports',
  broll: 'Background footage',
  visuals: 'Background footage',
  original: 'Original upload',
}
/** How long each kind of ask usually takes, so the wait is never a surprise. */
export const USUAL_TIME: Record<string, string> = {
  news: 'about 5 minutes',
  words: 'about 25 minutes',
  broll: '20 to 30 minutes',
  visuals: '15 to 20 minutes',
  original: 'about a minute',
}
const FIRST_SHOWN = 8
const NO_MARK: ClipMark = { pick: false, vote: null, reason: null }
const DOWN_REASONS = ['Wrong person', 'Bad picture', 'Not what I asked']

const mmss = (s: number) => {
  s = Math.max(0, Math.round(s))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const x = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`
}

function Tag({ children, tone = 'plain', title }: { children: React.ReactNode; tone?: 'ok' | 'warn' | 'plain' | 'red'; title?: string }) {
  return (
    <span
      title={title}
      className={cn(
        'inline-block rounded-full px-2 py-0.5 text-[11px] font-medium',
        tone === 'ok' && 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300',
        tone === 'warn' && 'bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300',
        tone === 'red' && 'bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300',
        tone === 'plain' && 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300',
      )}
    >
      {children}
    </span>
  )
}

function ClipCard({ clip, mark, onMark }: { clip: FootageClip; mark: ClipMark; onMark: (patch: Partial<ClipMark>) => void }) {
  const src = footageFileUrl(clip.file)
  const strong = clip.strength === 'strong'
  return (
    <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-950/40 p-2 min-w-0">
      {src ? (
        <video
          controls
          playsInline
          preload="none"
          poster={footageFileUrl(clip.poster)}
          src={src}
          className="w-full aspect-video rounded-lg bg-black"
        />
      ) : (
        <div className="w-full aspect-video rounded-lg bg-gray-100 dark:bg-gray-800 flex items-center justify-center text-xs text-gray-500 text-center px-3">
          The cut clip was cleared after 30 days. The YouTube link below still opens at the moment.
        </div>
      )}
      <div className="mt-1.5 flex items-start gap-1.5">
        <a
          href={clip.link}
          target="_blank"
          rel="noopener noreferrer"
          className="flex-1 min-w-0 text-[13px] font-semibold leading-snug text-gray-900 dark:text-gray-100 hover:text-indigo-600 dark:hover:text-indigo-400 line-clamp-2"
        >
          {clip.title}
        </a>
        <button
          onClick={() => onMark({ pick: !mark.pick })}
          title={mark.pick ? 'Remove from My picks' : 'Add to My picks'}
          className={cn('shrink-0 p-0.5 rounded', mark.pick ? 'text-amber-500' : 'text-gray-400 hover:text-amber-500')}
        >
          <Star className={cn('w-4 h-4', mark.pick && 'fill-current')} />
        </button>
      </div>
      <div className="text-[11.5px] text-gray-500 dark:text-gray-400">
        {[clip.channel, clip.age, `${mmss(clip.start)}–${mmss(clip.end)} (${clip.seconds}s)`].filter(Boolean).join(' · ')}
      </div>
      {clip.quote ? (
        <p className="mt-1 border-l-2 border-gray-200 dark:border-gray-700 pl-2 text-[12.5px] text-gray-700 dark:text-gray-300">
          “{clip.quote}”{clip.speaker ? <span className="text-gray-500"> — {clip.speaker}</span> : null}
        </p>
      ) : clip.what || clip.why ? (
        <p className="mt-1 border-l-2 border-gray-200 dark:border-gray-700 pl-2 text-[12.5px] text-gray-700 dark:text-gray-300">{clip.what || clip.why}</p>
      ) : null}
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        <Tag tone={strong ? 'ok' : 'warn'} title={strong ? 'The finder is confident this is what you asked for' : 'Close, but check it before you use it'}>
          {strong ? 'Best match' : 'Check this one'}
        </Tag>
        {clip.identity === 'face' && <Tag tone="ok">Face matched</Tag>}
        {clip.identity === 'caption' && <Tag tone="ok">Name on screen</Tag>}
        {clip.identity === 'title' && <Tag tone="warn" title="Nothing on screen names him; only the video title does">Matches the title only</Tag>}
        {clip.sensitive && <Tag tone="red" title="Shows or describes violence or abuse. YouTube may limit videos that use it.">Sensitive</Tag>}
        {clip.logo && <Tag title="A channel logo or watermark covers part of the picture">Has a logo</Tag>}
        {clip.copies > 0 && <Tag>also in {clip.copies} other upload{clip.copies > 1 ? 's' : ''}</Tag>}
        <span className="ml-auto flex items-center gap-1.5">
          <button
            onClick={() => onMark({ vote: mark.vote === 'up' ? null : 'up' })}
            title="Good clip"
            className={cn('p-0.5 rounded', mark.vote === 'up' ? 'text-emerald-600' : 'text-gray-400 hover:text-emerald-600')}
          >
            <ThumbsUp className={cn('w-3.5 h-3.5', mark.vote === 'up' && 'fill-current')} />
          </button>
          <button
            onClick={() => onMark({ vote: mark.vote === 'down' ? null : 'down', reason: undefined })}
            title="Not right"
            className={cn('p-0.5 rounded', mark.vote === 'down' ? 'text-red-600' : 'text-gray-400 hover:text-red-600')}
          >
            <ThumbsDown className={cn('w-3.5 h-3.5', mark.vote === 'down' && 'fill-current')} />
          </button>
          <a href={clip.link} target="_blank" rel="noopener noreferrer" title="Open on YouTube" className="text-gray-500 hover:text-indigo-600">
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
          {src && (
            <a href={footageFileUrl(clip.file, true)} title="Download clip" className="text-gray-500 hover:text-indigo-600">
              <Download className="w-3.5 h-3.5" />
            </a>
          )}
        </span>
      </div>
      {mark.vote === 'down' && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[11.5px] text-gray-500">
          <span>What was wrong?</span>
          {DOWN_REASONS.map((r) => (
            <button
              key={r}
              onClick={() => onMark({ vote: 'down', reason: r })}
              className={cn(
                'rounded-full border px-2 py-0.5',
                mark.reason === r
                  ? 'border-red-300 bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300'
                  : 'border-gray-200 dark:border-gray-700 hover:border-red-300',
              )}
            >
              {r}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** Re-renders every `ms` so "started 3 minutes ago" stays true while he watches. */
function useNow(ms: number) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}

const minutesAgo = (iso: string, now: number) => Math.max(0, Math.round((now - new Date(iso).getTime()) / 60000))

/**
 * Real clips cut for one ask by the footage service (the Find Clips page, or the chat reply when chat jobs are on).
 * Shows progress while the job runs (it keeps running if the client leaves), then the clips. Problems never show
 * here: a job that found nothing just says so calmly.
 */
export function FootageCard({ jobId, where = 'chat', onMore }: { jobId: string; where?: 'chat' | 'page'; /** Page only: opens the new "find more" ask. When missing, the button is not shown. */ onMore?: (job: FootageJobView) => void }) {
  const [job, setJob] = useState<FootageJobView | null>(null)
  const [hidden, setHidden] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [showCheck, setShowCheck] = useState<boolean | null>(null)
  const [sort, setSort] = useState<'best' | 'short' | 'long'>('best')
  const [source, setSource] = useState('')
  const [marks, setMarks] = useState<Record<string, ClipMark>>({})
  const [zipping, setZipping] = useState(false)
  const [moreBusy, setMoreBusy] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const now = useNow(20000)

  useEffect(() => {
    let alive = true
    let delay = 8000
    const load = async () => {
      try {
        const j = await getFootageJob(jobId)
        if (!alive) return
        setJob(j)
        if (j.marks) setMarks((m) => ({ ...j.marks, ...m }))
        if (j.status === 'working') timer.current = setTimeout(load, 10000)
      } catch (err) {
        if (!alive) return
        // not this user's job, or gone: show nothing. Network trouble: try again quietly.
        if (err instanceof FootageRequestError && [401, 403, 404].includes(err.status)) setHidden(true)
        else {
          timer.current = setTimeout(load, delay)
          delay = Math.min(delay * 2, 60000)
        }
      }
    }
    void load()
    return () => {
      alive = false
      if (timer.current) clearTimeout(timer.current)
    }
  }, [jobId])

  const allClips = useMemo(() => (job?.sections || []).flatMap((s) => s.clips), [job])
  const strongCount = allClips.filter((c) => c.strength === 'strong').length
  const checkCount = allClips.length - strongCount
  const sources = useMemo(() => [...new Set(allClips.map((c) => c.channel).filter(Boolean))].sort(), [allClips])
  // the "check this one" group stays closed when there are best matches; with none at all he sees them straight away
  const checkOpen = showCheck ?? strongCount === 0

  const visible = (clips: FootageClip[]) => {
    let out = clips.filter((c) => (checkOpen ? true : c.strength === 'strong'))
    if (source) out = out.filter((c) => c.channel === source)
    if (sort === 'short') out = [...out].sort((a, b) => a.seconds - b.seconds)
    if (sort === 'long') out = [...out].sort((a, b) => b.seconds - a.seconds)
    return out
  }

  const onMark = (clip: FootageClip, patch: Partial<ClipMark>) => {
    const before = marks[clip.id] || NO_MARK
    const next = { ...before, ...patch, reason: patch.reason !== undefined ? patch.reason : patch.vote !== undefined ? null : before.reason }
    setMarks((m) => ({ ...m, [clip.id]: next }))
    footageApi
      .mark(jobId, clip.id, { pick: patch.pick, vote: patch.vote, reason: patch.reason ?? undefined })
      .then(() => {
        if (patch.pick !== undefined) window.dispatchEvent(new Event('footage-marks'))
      })
      .catch(() => {
        setMarks((m) => ({ ...m, [clip.id]: before }))
        toast.error('That did not save. Please try again.')
      })
  }

  const zip = async (clips: FootageClip[]) => {
    const items = clips.filter((c) => c.file).map((c) => ({ jobId, clipId: c.id }))
    if (!items.length || zipping) return
    setZipping(true)
    try {
      await downloadClipsZip(items)
    } catch (err) {
      toast.error(err instanceof FootageRequestError && err.message && !/^footage \d+$/.test(err.message) ? err.message : 'The zip did not download. Please try again.')
    } finally {
      setZipping(false)
    }
  }

  const findMore = async () => {
    if (moreBusy || !onMore) return
    setMoreBusy(true)
    try {
      onMore(await footageApi.more(jobId))
    } catch (err) {
      toast.error(err instanceof FootageRequestError && err.message && !/^footage \d+$/.test(err.message) ? err.message : 'That did not start. Please try again in a minute.')
    } finally {
      setMoreBusy(false)
    }
  }

  if (hidden) return null
  const heading = (job?.type && HEADINGS[job.type]) || 'Real clips'
  const pickedHere = allClips.filter((c) => marks[c.id]?.pick)
  const bestWithFile = allClips.filter((c) => c.strength === 'strong' && c.file)

  return (
    <div className="mt-4 rounded-2xl border border-indigo-100 dark:border-indigo-900/50 bg-indigo-50/40 dark:bg-indigo-950/20 p-3" data-footage-job={jobId}>
      <div className="flex items-center gap-2">
        <Film className="w-4 h-4 text-indigo-500" />
        <span className="text-sm font-semibold text-gray-900 dark:text-gray-100">{heading}</span>
        {job?.status === 'done' && !!job.shown && (
          <span className="text-xs text-gray-500">
            {job.shown} {job.type === 'original' ? (job.shown === 1 ? 'link' : 'links') : job.shown === 1 ? 'clip' : 'clips'}
          </span>
        )}
      </div>

      {(!job || job.status === 'working') && (
        <div className="mt-2 flex items-start gap-2 text-[13px] text-gray-600 dark:text-gray-300">
          <Loader2 className="w-4 h-4 mt-0.5 animate-spin text-indigo-500 shrink-0" />
          <div>
            <div className="font-medium">{job?.stepText || 'Starting'}…</div>
            {job?.detail && <div className="text-xs text-gray-500">{job.detail}</div>}
            <div className="text-xs text-gray-500">
              {job ? `Started ${minutesAgo(job.createdAt, now) < 1 ? 'just now' : `${minutesAgo(job.createdAt, now)} min ago`} · ` : ''}
              {job?.type && USUAL_TIME[job.type] ? `this kind of ask usually takes ${USUAL_TIME[job.type]}. ` : 'Usually a few minutes to half an hour, depending on the ask. '}
              You can leave this {where}; they will be here when you come back.
            </div>
          </div>
        </div>
      )}

      {job?.status === 'empty' && (
        <p className="mt-2 text-[13px] text-gray-600 dark:text-gray-300">
          {job.note || (job.moreOf ? 'No new clips this time: the first ask already used the best videos for this.' : 'No usable clips were found for this one.')}
        </p>
      )}

      {job?.status === 'done' && (
        <div className="mt-2 space-y-4">
          {job.lead && <p className="text-[13px] text-gray-600 dark:text-gray-300">{job.lead}</p>}
          {job.note && (
            <div className="rounded-lg bg-amber-50 dark:bg-amber-950/30 px-3 py-2 text-[13px] text-amber-800 dark:text-amber-200">{job.note}</div>
          )}

          {job.loop && (
            <div>
              <div className="flex items-baseline gap-2">
                <span className="text-[13px] font-semibold text-gray-900 dark:text-gray-100">{job.loop.sound ? `All clips in one video (${mmss(job.loop.seconds)})` : `Background loop (${mmss(job.loop.seconds)}, no sound)`}</span>
                <a href={footageFileUrl(job.loop.file, true)} className="ml-auto inline-flex items-center gap-1 text-xs text-indigo-600 hover:underline">
                  <Download className="w-3.5 h-3.5" /> Download
                </a>
              </div>
              <div className="text-xs text-gray-500 mb-1">
                {job.loop.shots} {job.loop.sound ? 'clips' : 'shots'} from {job.loop.videos} videos
                {job.loop.short && !job.loop.sound ? ` · only ${mmss(job.loop.seconds)} of clean footage was found` : ''}
              </div>
              <video controls playsInline loop={!job.loop.sound} muted={!job.loop.sound} preload="metadata" src={footageFileUrl(job.loop.file)} className="w-full max-w-3xl aspect-video rounded-lg bg-black" />
            </div>
          )}

          {job.type === 'original' ? (
            <div>
              {job.source && (
                <p className="text-xs text-gray-500 mb-2">
                  Your link: {job.source.title} · {job.source.channel}
                </p>
              )}
              <p className="text-xs text-gray-500 mb-2">Best match first. Check the first one; thumbnails can mislead.</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {(job.originals || []).map((o) => (
                  <a
                    key={o.videoId}
                    href={`https://youtu.be/${o.videoId}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white/70 dark:bg-gray-950/40 p-2 hover:border-indigo-300"
                  >
                    <img src={`https://i.ytimg.com/vi/${o.videoId}/hqdefault.jpg`} alt="" className="w-full aspect-video object-cover rounded-lg" />
                    <div className="mt-1.5 text-[13px] font-semibold leading-snug text-gray-900 dark:text-gray-100 line-clamp-2">{o.title}</div>
                    <div className="text-[11.5px] text-gray-500">
                      {[o.channel + (o.verified ? ' ✓' : ''), o.length, o.age].filter(Boolean).join(' · ')}
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      <Tag tone={o.same === 'yes' ? 'ok' : 'warn'}>{o.same === 'yes' ? 'same footage' : 'maybe same'}</Tag>
                      <Tag tone={o.overlay === 'no' ? 'ok' : 'warn'}>
                        {o.overlay === 'no' ? 'clean picture' : o.overlay === 'yes' ? 'has overlay' : 'overlay unsure'}
                      </Tag>
                    </div>
                    {o.note && <div className="mt-1 text-[11.5px] text-gray-500">{o.note}</div>}
                  </a>
                ))}
              </div>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-gray-500">
                <span>
                  <strong className="text-gray-800 dark:text-gray-200">{strongCount}</strong> best match{strongCount === 1 ? '' : 'es'}
                  {checkCount > 0 && ` · ${checkCount} to check`}
                </span>
                <select
                  value={sort}
                  onChange={(e) => setSort(e.target.value as 'best' | 'short' | 'long')}
                  className="rounded-md border border-gray-200 dark:border-gray-700 bg-transparent px-1.5 py-0.5"
                  aria-label="Sort clips"
                >
                  <option value="best">Best match first</option>
                  <option value="short">Shortest first</option>
                  <option value="long">Longest first</option>
                </select>
                {sources.length >= 3 && (
                  <select
                    value={source}
                    onChange={(e) => setSource(e.target.value)}
                    className="rounded-md border border-gray-200 dark:border-gray-700 bg-transparent px-1.5 py-0.5 max-w-[11rem]"
                    aria-label="Filter by source"
                  >
                    <option value="">All sources</option>
                    {sources.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                )}
                <span className="ml-auto flex items-center gap-3">
                  {pickedHere.length > 0 && (
                    <button onClick={() => zip(pickedHere)} disabled={zipping} className="inline-flex items-center gap-1 text-indigo-600 hover:underline disabled:opacity-50">
                      <Star className="w-3.5 h-3.5 fill-current" /> Download my {pickedHere.length} pick{pickedHere.length === 1 ? '' : 's'} (zip)
                    </button>
                  )}
                  {bestWithFile.length > 0 && (
                    <button onClick={() => zip(bestWithFile)} disabled={zipping} className="inline-flex items-center gap-1 text-indigo-600 hover:underline disabled:opacity-50">
                      {zipping ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />} All best matches (zip)
                    </button>
                  )}
                </span>
              </div>

              {(() => {
                let budget = showAll ? Infinity : FIRST_SHOWN
                const sections = (job.sections || []).map((s) => ({ ...s, clips: visible(s.clips) })).filter((s) => s.clips.length)
                const total = sections.reduce((n, s) => n + s.clips.length, 0)
                return (
                  <>
                    {sections.map((s, i) => {
                      if (budget <= 0) return null
                      const clips = s.clips.slice(0, budget)
                      budget -= clips.length
                      return (
                        <div key={i}>
                          {sections.length > 1 || job.loop ? (
                            <div className="text-[13px] font-semibold text-gray-900 dark:text-gray-100">{s.title}</div>
                          ) : null}
                          {s.sub && <div className="text-xs text-gray-500 mb-1">{s.sub}</div>}
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-1">
                            {clips.map((c) => (
                              <ClipCard key={c.id} clip={c} mark={marks[c.id] || NO_MARK} onMark={(patch) => onMark(c, patch)} />
                            ))}
                          </div>
                        </div>
                      )
                    })}
                    {!showAll && total > FIRST_SHOWN && (
                      <button onClick={() => setShowAll(true)} className="text-xs font-medium text-indigo-600 hover:underline">
                        Show all {total} clips
                      </button>
                    )}
                    {total === 0 && (
                      <p className="text-[13px] text-gray-500">{source ? 'No clips from this source.' : 'No best matches yet.'}</p>
                    )}
                  </>
                )
              })()}
              {onMore && (
                <div className="rounded-xl border border-dashed border-indigo-200 dark:border-indigo-900 p-3 flex flex-wrap items-center gap-3">
                  <button
                    onClick={findMore}
                    disabled={moreBusy}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 text-white text-xs font-bold"
                  >
                    {moreBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />} Find more clips
                  </button>
                  <span className="text-xs text-gray-500">Looks at other videos for the same ask and adds them as a new ask{job.type && USUAL_TIME[job.type] ? ` (${USUAL_TIME[job.type]})` : ''}.</span>
                </div>
              )}
              {checkCount > 0 && strongCount > 0 && (
                <button onClick={() => setShowCheck(!checkOpen)} className="text-xs font-medium text-indigo-600 hover:underline">
                  {checkOpen ? 'Hide the clips to check' : `Show ${checkCount} more to check (close, but not sure)`}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
