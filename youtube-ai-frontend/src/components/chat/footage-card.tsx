'use client'

import { useEffect, useRef, useState } from 'react'
import { Download, ExternalLink, Film, Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { FootageClip, FootageJobView, FootageRequestError, footageFileUrl, getFootageJob } from '@/lib/footage-api'

const HEADINGS: Record<string, string> = {
  words: 'Clips of them talking',
  news: 'News reports',
  broll: 'Background footage',
  visuals: 'Background footage',
  original: 'Original upload',
}
const FIRST_SHOWN = 8

const mmss = (s: number) => {
  s = Math.max(0, Math.round(s))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const x = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`
}

function Tag({ children, tone = 'plain' }: { children: React.ReactNode; tone?: 'ok' | 'warn' | 'plain' }) {
  return (
    <span
      className={cn(
        'inline-block rounded-full px-2 py-0.5 text-[11px] font-medium',
        tone === 'ok' && 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300',
        tone === 'warn' && 'bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300',
        tone === 'plain' && 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300',
      )}
    >
      {children}
    </span>
  )
}

function ClipCard({ clip }: { clip: FootageClip }) {
  const src = footageFileUrl(clip.file)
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
      <a
        href={clip.link}
        target="_blank"
        rel="noopener noreferrer"
        className="mt-1.5 block text-[13px] font-semibold leading-snug text-gray-900 dark:text-gray-100 hover:text-indigo-600 dark:hover:text-indigo-400 line-clamp-2"
      >
        {clip.title}
      </a>
      <div className="text-[11.5px] text-gray-500 dark:text-gray-400">
        {[clip.channel, clip.age, `${mmss(clip.start)}–${mmss(clip.end)}`].filter(Boolean).join(' · ')}
      </div>
      {clip.quote ? (
        <p className="mt-1 border-l-2 border-gray-200 dark:border-gray-700 pl-2 text-[12.5px] text-gray-700 dark:text-gray-300">
          “{clip.quote}”{clip.speaker ? <span className="text-gray-500"> — {clip.speaker}</span> : null}
        </p>
      ) : clip.what ? (
        <p className="mt-1 border-l-2 border-gray-200 dark:border-gray-700 pl-2 text-[12.5px] text-gray-700 dark:text-gray-300">{clip.what}</p>
      ) : null}
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        <Tag tone={clip.strength === 'strong' ? 'ok' : 'warn'}>{clip.strength === 'strong' ? 'strong' : 'maybe'}</Tag>
        {clip.sensitive && <Tag tone="warn">sensitive</Tag>}
        {clip.copies > 0 && <Tag>also in {clip.copies} other upload{clip.copies > 1 ? 's' : ''}</Tag>}
        <span className="ml-auto flex items-center gap-2">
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
    </div>
  )
}

/**
 * Real clips cut for this reply by the footage service. Shows progress while the job runs (it keeps running if the
 * client leaves), then the clips. Problems never show here: a job that found nothing just says so calmly.
 */
export function FootageCard({ jobId, where = 'chat' }: { jobId: string; where?: 'chat' | 'page' }) {
  const [job, setJob] = useState<FootageJobView | null>(null)
  const [hidden, setHidden] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    let alive = true
    let delay = 8000
    const load = async () => {
      try {
        const j = await getFootageJob(jobId)
        if (!alive) return
        setJob(j)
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

  if (hidden) return null
  const heading = (job?.type && HEADINGS[job.type]) || 'Real clips'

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
            <div className="text-xs text-gray-500">
              Finding and cutting real clips takes a few minutes. You can leave this {where}; they will be here when you come back.
            </div>
          </div>
        </div>
      )}

      {job?.status === 'empty' && (
        <p className="mt-2 text-[13px] text-gray-600 dark:text-gray-300">No usable clips were found for this one.</p>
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
                <span className="text-[13px] font-semibold text-gray-900 dark:text-gray-100">Background loop ({mmss(job.loop.seconds)}, no sound)</span>
                <a href={footageFileUrl(job.loop.file, true)} className="ml-auto inline-flex items-center gap-1 text-xs text-indigo-600 hover:underline">
                  <Download className="w-3.5 h-3.5" /> Download
                </a>
              </div>
              <div className="text-xs text-gray-500 mb-1">
                {job.loop.shots} shots from {job.loop.videos} videos
                {job.loop.short ? ` · only ${mmss(job.loop.seconds)} of clean footage was found` : ''}
              </div>
              <video controls playsInline loop muted preload="metadata" src={footageFileUrl(job.loop.file)} className="w-full max-w-3xl aspect-video rounded-lg bg-black" />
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
            (() => {
              let budget = showAll ? Infinity : FIRST_SHOWN
              const total = (job.sections || []).reduce((n, s) => n + s.clips.length, 0)
              return (
                <>
                  {(job.sections || []).map((s, i) => {
                    if (budget <= 0) return null
                    const clips = s.clips.slice(0, budget)
                    budget -= clips.length
                    return (
                      <div key={i}>
                        {(job.sections || []).length > 1 || job.loop ? (
                          <div className="text-[13px] font-semibold text-gray-900 dark:text-gray-100">{s.title}</div>
                        ) : null}
                        {s.sub && <div className="text-xs text-gray-500 mb-1">{s.sub}</div>}
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-1">
                          {clips.map((c) => (
                            <ClipCard key={c.id} clip={c} />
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
                </>
              )
            })()
          )}
        </div>
      )}
    </div>
  )
}
