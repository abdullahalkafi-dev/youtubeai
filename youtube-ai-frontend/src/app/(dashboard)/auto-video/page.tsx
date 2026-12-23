'use client'

import { useCallback, useEffect, useState } from 'react'
import { Clapperboard, Download, FileText, Loader2, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { videoApi, videoFileUrl, type VideoJob } from '@/lib/video-api'
import { useAppSelector } from '@/store/hooks'
import { timeAgo } from '@/components/reels/reel-ui'
import type { ScriptItem } from '@/types/script'

const clock = (s = 0) => `${Math.floor(s / 60)}:${String(Math.round(s) % 60).padStart(2, '0')}`

/** Script in, finished video out. Not in the sidebar yet: it opens by its address until the owner turns it on. */
export default function AutoVideoPage() {
  const channelId = useAppSelector((s) => s.auth.activeChannelId) || ''
  const [scripts, setScripts] = useState<ScriptItem[]>([])
  const [scriptId, setScriptId] = useState('')
  const [jobs, setJobs] = useState<VideoJob[] | null>(null)
  const [starting, setStarting] = useState(false)

  const refresh = useCallback(async () => {
    if (!channelId) return
    try {
      setJobs((await videoApi.list(channelId)).jobs)
    } catch {
      setJobs((j) => j ?? [])
    }
  }, [channelId])

  useEffect(() => {
    if (!channelId) return
    void refresh()
    const t = setInterval(refresh, 15_000)
    api
      .getScripts(channelId, { limit: 50 })
      .then((r) => setScripts(r.items || []))
      .catch(() => setScripts([]))
    return () => clearInterval(t)
  }, [channelId, refresh])

  const start = async () => {
    setStarting(true)
    try {
      await videoApi.start(channelId, scriptId)
      setScriptId('')
      toast.success('Your video is being made. You can leave this page.')
      await refresh()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setStarting(false)
    }
  }

  const remove = async (id: string) => {
    if (!window.confirm('Take this video off your list?')) return
    try {
      await videoApi.remove(id)
      await refresh()
    } catch (e) {
      toast.error((e as Error).message)
    }
  }

  const button = 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:border-indigo-400'

  return (
    <div className="max-w-4xl mx-auto p-4 sm:p-6 space-y-6">
      <div className="flex items-center gap-3">
        <span className="w-10 h-10 rounded-xl bg-indigo-500/10 text-indigo-500 flex items-center justify-center">
          <Clapperboard className="w-5 h-5" />
        </span>
        <div>
          <h1 className="text-lg font-bold text-zinc-900 dark:text-zinc-100">Auto Video</h1>
          <p className="text-xs text-zinc-500">Choose a script. You get a finished video in your voice, with real clips.</p>
        </div>
      </div>

      <div className="p-4 rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
        <label htmlFor="script" className="text-sm font-bold text-zinc-900 dark:text-zinc-100">
          Which script?
        </label>
        <div className="mt-2 flex flex-col sm:flex-row gap-2">
          <select
            id="script"
            value={scriptId}
            onChange={(e) => setScriptId(e.target.value)}
            className="flex-1 min-w-0 px-3 py-2 rounded-lg text-sm bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 outline-none focus:border-indigo-500"
          >
            <option value="">Choose a script</option>
            {scripts.map((s) => (
              <option key={s._id || s.id} value={s._id || s.id}>
                {s.title}
              </option>
            ))}
          </select>
          <button
            onClick={start}
            disabled={!scriptId || starting}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 text-white text-sm font-bold"
          >
            {starting && <Loader2 className="w-4 h-4 animate-spin" />} Make the video
          </button>
        </div>
        <p className="text-[11px] text-zinc-500 mt-2">It takes a few hours. You can leave this page and come back.</p>
      </div>

      {jobs === null && channelId && <Loader2 className="w-5 h-5 animate-spin text-indigo-500 mx-auto" />}
      {jobs?.length === 0 && <p className="text-sm text-zinc-500 text-center py-6">No videos yet.</p>}

      {jobs?.map((j) => (
        <div key={j.id} className="p-4 rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-3">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-bold text-zinc-900 dark:text-zinc-100">{j.title}</p>
              <p className="text-xs text-zinc-500">
                {timeAgo(j.createdAt)}
                {j.status === 'done' && ` · ${clock(j.seconds)}`}
              </p>
            </div>
            <button onClick={() => remove(j.id)} aria-label="Remove" title="Remove" className="p-1.5 rounded-lg text-zinc-400 hover:text-red-500">
              <Trash2 className="w-4 h-4" />
            </button>
          </div>

          {j.status === 'working' && (
            <div>
              <div className="h-1.5 rounded-full bg-zinc-200 dark:bg-zinc-800 overflow-hidden">
                <div className="h-full bg-indigo-500 transition-all" style={{ width: `${Math.max(3, ((j.step || 0) / (j.steps || 1)) * 100)}%` }} />
              </div>
              <p className="text-xs text-zinc-500 mt-1.5">{j.stepText}</p>
            </div>
          )}
          {j.status === 'held' && <p className="text-xs text-zinc-500">This one needs a look from us before it is ready.</p>}
          {j.status === 'done' && j.video && (
            <>
              <video controls preload="metadata" src={videoFileUrl(j.video)} className="w-full rounded-xl bg-black aspect-video" />
              <div className="flex flex-wrap gap-2">
                <a href={videoFileUrl(j.video, true)} className={button}>
                  <Download className="w-3.5 h-3.5" /> Video ({j.sizeMB} MB)
                </a>
                <a href={videoFileUrl(j.captions!, true)} className={button}>
                  <Download className="w-3.5 h-3.5" /> Captions
                </a>
                <a href={videoFileUrl(j.notes!, true)} className={button}>
                  <FileText className="w-3.5 h-3.5" /> Chapters and sources
                </a>
              </div>
            </>
          )}
        </div>
      ))}
    </div>
  )
}
