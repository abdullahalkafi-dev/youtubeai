'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Film, Loader2, Mic, MicOff, RefreshCw, Search } from 'lucide-react'
import { toast } from 'sonner'
import { useAppSelector } from '@/store/hooks'
import { useSpeechRecognition } from '@/lib/hooks/use-speech-recognition'
import { footageApi, FootageRequestError, type FootageAskRow } from '@/lib/footage-api'
import { FootageCard } from '@/components/chat/footage-card'
import { timeAgo } from '@/components/reels/reel-ui'
import { cn } from '@/lib/utils'

/** Tapping one fills the box, so he sees the kinds of asks that work. */
const EXAMPLES = [
  'Sauce Walka got arrested. Give me the news reports on it.',
  'Clips of Yella Beezy and MO3 talking about each other',
  'Background footage of prison food and the prison kitchen',
  'https://youtu.be/… find me the original video without the watermark',
]

function StatusChip({ row }: { row: FootageAskRow }) {
  if (row.status === 'working') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-sky-500/10 text-sky-500">
        <Loader2 className="w-3 h-3 animate-spin" /> {row.stepText || 'Working'}
      </span>
    )
  }
  if (row.status === 'done') {
    const unit = row.type === 'original' ? (row.shown === 1 ? 'link' : 'links') : row.shown === 1 ? 'clip' : 'clips'
    return <span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-emerald-500/10 text-emerald-500">{row.shown} {unit}</span>
  }
  return <span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-zinc-500/10 text-zinc-500">No clips found</span>
}

export default function ClipsPage() {
  const channelId = useAppSelector((s) => s.auth.activeChannelId) || ''
  const [rows, setRows] = useState<FootageAskRow[]>([])
  const [loaded, setLoaded] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [tick, setTick] = useState(0)
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const firstLoad = useRef(true)
  const voiceBase = useRef('')

  const refresh = useCallback(() => {
    setRefreshing(true)
    setTick((t) => t + 1)
  }, [])

  useEffect(() => {
    if (!channelId) return
    let alive = true
    footageApi
      .list(channelId)
      .then((r) => {
        if (!alive) return
        setRows(r.jobs)
        setUnavailable(false)
        // open the newest ask the first time the page loads
        if (firstLoad.current && r.jobs[0]) setOpen(new Set([r.jobs[0].id]))
        firstLoad.current = false
      })
      .catch(() => alive && setUnavailable(true))
      .finally(() => {
        if (!alive) return
        setLoaded(true)
        setRefreshing(false)
      })
    return () => {
      alive = false
    }
  }, [channelId, tick])

  // while something is being found, keep the list fresh
  const working = rows.some((r) => r.status === 'working')
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), working ? 15_000 : 60_000)
    return () => clearInterval(t)
  }, [working])

  const onTranscript = useCallback((spoken: string) => {
    const base = voiceBase.current
    setText(base ? `${base}${/\s$/.test(base) ? '' : ' '}${spoken}` : spoken)
  }, [])
  const onVoiceError = useCallback((err: string) => {
    toast.error(err)
  }, [])
  const { isListening, isSupported: voiceSupported, startListening, stopListening, resetTranscript } = useSpeechRecognition({
    onTranscript,
    onError: onVoiceError,
  })
  const toggleVoice = () => {
    if (isListening) return stopListening()
    voiceBase.current = text
    resetTranscript()
    startListening()
  }

  const send = async () => {
    const ask = text.trim()
    if (!ask || sending || !channelId) return
    if (isListening) stopListening()
    setSending(true)
    setError(null)
    try {
      const job = await footageApi.ask(channelId, ask)
      setText('')
      setOpen((s) => new Set([job.id, ...s]))
      refresh()
    } catch (err) {
      setError(
        err instanceof FootageRequestError && err.message && !/^footage \d+$/.test(err.message)
          ? err.message
          : 'That did not go through. Please try again in a minute.',
      )
    } finally {
      setSending(false)
    }
  }

  const toggle = (id: string) =>
    setOpen((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })

  if (!loaded && channelId) {
    return (
      <div className="flex justify-center py-24">
        <Loader2 className="w-6 h-6 animate-spin text-indigo-500" />
      </div>
    )
  }

  return (
    <div className="max-w-5xl mx-auto p-4 sm:p-6 space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <span className="w-10 h-10 rounded-xl bg-indigo-500/10 text-indigo-500 flex items-center justify-center">
          <Film className="w-5 h-5" />
        </span>
        <div className="min-w-0">
          <h1 className="text-lg font-bold text-zinc-900 dark:text-zinc-100">Find Clips</h1>
          <p className="text-xs text-zinc-500">Say what you need. It finds real clips on YouTube, cuts them and checks every one for you.</p>
        </div>
        <button onClick={refresh} title="Refresh" className="ml-auto p-1.5 rounded-lg text-zinc-400 hover:text-indigo-500">
          <RefreshCw className={cn('w-4 h-4', refreshing && 'animate-spin')} />
        </button>
      </div>

      <div className="p-4 rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
        <p className="text-sm font-bold text-zinc-900 dark:text-zinc-100">What clips do you need?</p>
        <p className="text-xs text-zinc-500 mt-0.5">
          News reports on a story, people saying it in their own words, background footage, or the original of a video you paste.
        </p>
        <div className="mt-3 relative">
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send()
            }}
            rows={4}
            placeholder="Tell it like you would tell your editor…"
            className="w-full px-3 py-2 pr-11 rounded-lg text-sm bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 outline-none focus:border-indigo-500 resize-y"
          />
          {voiceSupported && (
            <button
              onClick={toggleVoice}
              title={isListening ? 'Stop' : 'Speak'}
              className={cn(
                'absolute right-2 top-2 p-1.5 rounded-lg',
                isListening ? 'bg-red-500/10 text-red-500' : 'text-zinc-400 hover:text-indigo-500',
              )}
            >
              {isListening ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
            </button>
          )}
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {EXAMPLES.map((ex) => (
            <button
              key={ex}
              onClick={() => setText(ex)}
              className="px-2 py-1 rounded-md text-[11px] text-zinc-500 bg-zinc-500/10 hover:text-indigo-500 text-left"
            >
              {ex}
            </button>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button
            onClick={send}
            disabled={sending || !text.trim() || !channelId}
            className="flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 text-white text-sm font-bold"
          >
            {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />} Find clips
          </button>
          <p className="text-[11px] text-zinc-500">Takes a few minutes. You can leave this page; your clips will be here.</p>
        </div>
        {error && <p className="text-xs text-red-500 mt-2">{error}</p>}
      </div>

      <div>
        <h2 className="text-xs font-bold uppercase tracking-wider text-zinc-500 mb-2">Your asks</h2>
        {unavailable && rows.length === 0 ? (
          <div className="text-center py-12 rounded-2xl border border-dashed border-zinc-300 dark:border-zinc-800 text-zinc-400">
            <p className="text-sm font-semibold text-zinc-700 dark:text-zinc-300">Your clips are not available right now</p>
            <p className="text-xs mt-1">They will show up here again shortly. You do not need to do anything.</p>
          </div>
        ) : rows.length === 0 ? (
          <div className="text-center py-12 rounded-2xl border border-dashed border-zinc-300 dark:border-zinc-800 text-zinc-400">
            <p className="text-sm font-semibold text-zinc-700 dark:text-zinc-300">No asks yet</p>
            <p className="text-xs mt-1">Your first ask and its clips will show up here.</p>
          </div>
        ) : (
          <ul className="space-y-2">
            {rows.map((r) => (
              <li key={r.id} className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800" data-clips-ask={r.id}>
                <button onClick={() => toggle(r.id)} className="w-full flex items-start gap-2 p-3.5 text-left">
                  {open.has(r.id) ? (
                    <ChevronDown className="w-4 h-4 mt-0.5 text-zinc-400 shrink-0" />
                  ) : (
                    <ChevronRight className="w-4 h-4 mt-0.5 text-zinc-400 shrink-0" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-semibold text-zinc-900 dark:text-zinc-100 line-clamp-2">{r.ask}</span>
                    <span className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500">
                      <StatusChip row={r} />
                      <span>{timeAgo(r.createdAt)}</span>
                    </span>
                  </span>
                </button>
                {open.has(r.id) && (
                  <div className="px-3.5 pb-3.5 -mt-2">
                    <FootageCard jobId={r.id} where="page" />
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
