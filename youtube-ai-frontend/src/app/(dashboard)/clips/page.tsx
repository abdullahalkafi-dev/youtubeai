'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { ChevronDown, ChevronRight, Download, Film, Loader2, Mic, MicOff, RefreshCw, RotateCw, Search, Star, Trash2, Users } from 'lucide-react'
import { toast } from 'sonner'
import { useAppSelector } from '@/store/hooks'
import { useSpeechRecognition } from '@/lib/hooks/use-speech-recognition'
import {
  downloadClipsZip,
  footageApi,
  footageFileUrl,
  FootageRequestError,
  type FootageAskRow,
  type FootageClip,
  type FootageType,
} from '@/lib/footage-api'
import { FootageCard, USUAL_TIME } from '@/components/chat/footage-card'
import { timeAgo } from '@/components/reels/reel-ui'
import { cn } from '@/lib/utils'

/** What he can pick before typing. "Not sure" lets the finder work it out from his words. */
const KINDS: Array<{ id: FootageType | null; label: string; hint: string; examples: string[] }> = [
  {
    id: null,
    label: 'Not sure',
    hint: 'Say it your own way. The finder works out what you need.',
    examples: [
      'Sauce Walka got arrested. Give me the news reports on it.',
      'Clips of Yella Beezy and MO3 talking about each other',
      'Background footage of prison food and the prison kitchen',
      'https://youtu.be/… find me the original video without the watermark',
    ],
  },
  {
    id: 'news',
    label: 'News reports',
    hint: 'TV news reports on a story, newest first.',
    examples: ['Sauce Walka got arrested. Give me the news reports on it.', 'Local news on the Lil Durk case, the latest'],
  },
  {
    id: 'words',
    label: 'People talking',
    hint: 'The people themselves, in their own words.',
    examples: ['Clips of Yella Beezy and MO3 talking about each other', 'Interviews where Diddy talks about the case'],
  },
  {
    id: 'broll',
    label: 'Background of a person',
    hint: 'Silent shots of one person to play behind you (arriving, walking, in public).',
    examples: ['Background footage of Diddy arriving and walking in public', 'Shots of Tupac for a three minute background loop'],
  },
  {
    id: 'visuals',
    label: 'Background of a place',
    hint: 'What a place or thing looks like, with a silent loop.',
    examples: ['Background footage of prison food and the prison kitchen', 'A federal prison cell and the yard'],
  },
  {
    id: 'original',
    label: 'Original of a video',
    hint: 'Paste a link. It finds the clean, original upload.',
    examples: ['https://youtu.be/… find me the original video without the watermark'],
  },
]
const TYPE_LABEL: Record<string, string> = {
  news: 'News reports',
  words: 'People talking',
  broll: 'Background · person',
  visuals: 'Background · place',
  original: 'Original of a video',
}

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

const dayLabel = (iso: string) => {
  const d = new Date(iso)
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diff = Math.round((start(new Date()) - start(d)) / 864e5)
  if (diff <= 0) return 'Today'
  if (diff === 1) return 'Yesterday'
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })
}

type Pick = { jobId: string; ask: string; clip: FootageClip }

export default function ClipsPage() {
  const channelId = useAppSelector((s) => s.auth.activeChannelId) || ''
  const [rows, setRows] = useState<FootageAskRow[]>([])
  const [loaded, setLoaded] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [tick, setTick] = useState(0)
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [text, setText] = useState('')
  const [kind, setKind] = useState<FootageType | null>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [picks, setPicks] = useState<Pick[]>([])
  const [picksOpen, setPicksOpen] = useState(true)
  const [zipping, setZipping] = useState(false)
  const firstLoad = useRef(true)
  const voiceBase = useRef('')
  const lastStatus = useRef<Record<string, string>>({})
  const baseTitle = useRef('')

  const refresh = useCallback(() => {
    setRefreshing(true)
    setTick((t) => t + 1)
  }, [])

  useEffect(() => {
    baseTitle.current = document.title
    const back = () => {
      if (document.title.startsWith('✓')) document.title = baseTitle.current
    }
    window.addEventListener('focus', back)
    return () => {
      window.removeEventListener('focus', back)
      document.title = baseTitle.current
    }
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
        // an ask that was working and is now finished: tell him, even from another tab
        const finished = r.jobs.filter((j) => j.status !== 'working' && lastStatus.current[j.id] === 'working')
        for (const j of r.jobs) lastStatus.current[j.id] = j.status
        if (finished.length) {
          document.title = `✓ Clips ready · ${baseTitle.current}`
          if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.hidden) {
            new Notification('Your clips are ready', { body: finished[0].ask.slice(0, 100) })
          }
        }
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

  const loadPicks = useCallback(() => {
    if (!channelId) return
    footageApi
      .picks(channelId)
      .then((r) => setPicks(r.picks))
      .catch(() => {})
  }, [channelId])
  useEffect(() => {
    loadPicks()
    const on = () => loadPicks()
    window.addEventListener('footage-marks', on)
    return () => window.removeEventListener('footage-marks', on)
  }, [loadPicks])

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

  const submit = async (ask: string, type: FootageType | null) => {
    if (!ask || !channelId) return null
    // the browser only lets us ask for notifications from a click: do it now
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') void Notification.requestPermission()
    const job = await footageApi.ask(channelId, ask, type)
    lastStatus.current[job.id] = 'working'
    setOpen((s) => new Set([job.id, ...s]))
    refresh()
    return job
  }
  const messageOf = (err: unknown) =>
    err instanceof FootageRequestError && err.message && !/^footage \d+$/.test(err.message)
      ? err.message
      : 'That did not go through. Please try again in a minute.'

  const send = async () => {
    const ask = text.trim()
    if (!ask || sending || !channelId) return
    if (isListening) stopListening()
    setSending(true)
    setError(null)
    try {
      await submit(ask, kind)
      setText('')
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setSending(false)
    }
  }

  const runAgain = async (row: FootageAskRow) => {
    try {
      await submit(row.ask, row.type)
      toast.success('Started again. It shows at the top.')
    } catch (err) {
      toast.error(messageOf(err))
    }
  }

  const remove = async (row: FootageAskRow) => {
    if (!window.confirm('Take this ask off your list?')) return
    try {
      await footageApi.hide(row.id)
      setRows((rs) => rs.filter((r) => r.id !== row.id))
    } catch {
      toast.error('That did not work. Please try again.')
    }
  }

  const unpick = async (p: Pick) => {
    setPicks((ps) => ps.filter((x) => !(x.jobId === p.jobId && x.clip.id === p.clip.id)))
    try {
      await footageApi.mark(p.jobId, p.clip.id, { pick: false })
      window.dispatchEvent(new Event('footage-marks'))
    } catch {
      loadPicks()
    }
  }

  const zipPicks = async () => {
    const items = picks.filter((p) => p.clip.file).map((p) => ({ jobId: p.jobId, clipId: p.clip.id }))
    if (!items.length || zipping) return
    setZipping(true)
    try {
      await downloadClipsZip(items)
    } catch (err) {
      toast.error(messageOf(err))
    } finally {
      setZipping(false)
    }
  }

  const toggle = (id: string) =>
    setOpen((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })

  const kindInfo = KINDS.find((k) => k.id === kind) || KINDS[0]
  const q = query.trim().toLowerCase()
  const shown = useMemo(() => (q ? rows.filter((r) => r.ask.toLowerCase().includes(q)) : rows), [rows, q])
  const groups = useMemo(() => {
    const out: Array<{ label: string; rows: FootageAskRow[] }> = []
    for (const r of shown) {
      const label = dayLabel(r.createdAt)
      const last = out[out.length - 1]
      if (last && last.label === label) last.rows.push(r)
      else out.push({ label, rows: [r] })
    }
    return out
  }, [shown])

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
        <Link href="/clips/people" className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:border-indigo-400">
          <Users className="w-3.5 h-3.5" /> People
        </Link>
        <button onClick={refresh} title="Refresh" className="p-1.5 rounded-lg text-zinc-400 hover:text-indigo-500">
          <RefreshCw className={cn('w-4 h-4', refreshing && 'animate-spin')} />
        </button>
      </div>

      <div className="p-4 rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
        <p className="text-sm font-bold text-zinc-900 dark:text-zinc-100">What do you need?</p>
        <div className="mt-2 flex flex-wrap gap-1.5" role="radiogroup" aria-label="Kind of clips">
          {KINDS.map((k) => (
            <button
              key={k.label}
              role="radio"
              aria-checked={kind === k.id}
              onClick={() => setKind(k.id)}
              className={cn(
                'px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors',
                kind === k.id
                  ? 'bg-indigo-500 border-indigo-500 text-white'
                  : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:border-indigo-400',
              )}
            >
              {k.label}
            </button>
          ))}
        </div>
        <p className="text-xs text-zinc-500 mt-2">
          {kindInfo.hint}
          {kind && USUAL_TIME[kind] ? ` Usually ${USUAL_TIME[kind]}.` : ''}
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
          {kindInfo.examples.map((ex) => (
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
          <p className="text-[11px] text-zinc-500">You can leave this page. Your clips will be here, and we tell you when they are ready.</p>
        </div>
        {error && <p className="text-xs text-red-500 mt-2">{error}</p>}
      </div>

      {picks.length > 0 && (
        <div className="rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
          <div className="flex items-center gap-2 p-3.5">
            <button onClick={() => setPicksOpen((v) => !v)} className="flex items-center gap-2 text-left flex-1 min-w-0">
              {picksOpen ? <ChevronDown className="w-4 h-4 text-zinc-400" /> : <ChevronRight className="w-4 h-4 text-zinc-400" />}
              <Star className="w-4 h-4 text-amber-500 fill-current" />
              <span className="text-sm font-bold text-zinc-900 dark:text-zinc-100">My picks</span>
              <span className="text-xs text-zinc-500">
                {picks.length} clip{picks.length === 1 ? '' : 's'}
              </span>
            </button>
            <button
              onClick={zipPicks}
              disabled={zipping}
              className="inline-flex items-center gap-1 text-xs font-medium text-indigo-500 hover:underline disabled:opacity-50"
            >
              {zipping ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />} Download all (zip)
            </button>
          </div>
          {picksOpen && (
            <div className="px-3.5 pb-3.5 grid grid-cols-1 sm:grid-cols-3 gap-3">
              {picks.map((p) => (
                <div key={`${p.jobId}-${p.clip.id}`} className="min-w-0">
                  {p.clip.file ? (
                    <video
                      controls
                      playsInline
                      preload="none"
                      poster={footageFileUrl(p.clip.poster)}
                      src={footageFileUrl(p.clip.file)}
                      className="w-full aspect-video rounded-lg bg-black"
                    />
                  ) : (
                    <div className="w-full aspect-video rounded-lg bg-zinc-100 dark:bg-zinc-800" />
                  )}
                  <div className="mt-1 flex items-start gap-1">
                    <a
                      href={p.clip.link}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex-1 min-w-0 text-[12px] font-semibold text-zinc-900 dark:text-zinc-100 line-clamp-2 hover:text-indigo-500"
                    >
                      {p.clip.title}
                    </a>
                    <button onClick={() => unpick(p)} title="Remove from My picks" className="text-amber-500 shrink-0">
                      <Star className="w-4 h-4 fill-current" />
                    </button>
                  </div>
                  <div className="text-[11px] text-zinc-500 line-clamp-1">{p.ask}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div>
        <div className="flex flex-wrap items-center gap-2 mb-2">
          <h2 className="text-xs font-bold uppercase tracking-wider text-zinc-500">Your asks</h2>
          {rows.length >= 5 && (
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search your asks"
              className="ml-auto w-full sm:w-56 px-2.5 py-1.5 rounded-lg text-xs bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 outline-none focus:border-indigo-500"
            />
          )}
        </div>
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
        ) : shown.length === 0 ? (
          <p className="text-xs text-zinc-500 py-6 text-center">No asks match “{query}”.</p>
        ) : (
          <div className="space-y-4">
            {groups.map((g) => (
              <div key={g.label}>
                <p className="text-[11px] font-semibold text-zinc-400 mb-1.5">{g.label}</p>
                <ul className="space-y-2">
                  {g.rows.map((r) => (
                    <li key={r.id} className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800" data-clips-ask={r.id}>
                      <div className="flex items-start">
                        <button onClick={() => toggle(r.id)} className="flex-1 min-w-0 flex items-start gap-2 p-3.5 text-left">
                          {open.has(r.id) ? (
                            <ChevronDown className="w-4 h-4 mt-0.5 text-zinc-400 shrink-0" />
                          ) : (
                            <ChevronRight className="w-4 h-4 mt-0.5 text-zinc-400 shrink-0" />
                          )}
                          <span className="min-w-0 flex-1">
                            <span className="block text-sm font-semibold text-zinc-900 dark:text-zinc-100 line-clamp-2">{r.ask}</span>
                            <span className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500">
                              <StatusChip row={r} />
                              {r.moreOf && <span className="font-semibold text-indigo-500">More clips</span>}
                              {r.type && TYPE_LABEL[r.type] && <span>{TYPE_LABEL[r.type]}</span>}
                              <span>{timeAgo(r.createdAt)}</span>
                            </span>
                          </span>
                        </button>
                        <span className="flex items-center gap-0.5 p-2 shrink-0">
                          <button onClick={() => runAgain(r)} title="Run this ask again" className="p-1.5 rounded-lg text-zinc-400 hover:text-indigo-500">
                            <RotateCw className="w-3.5 h-3.5" />
                          </button>
                          <button onClick={() => remove(r)} title="Take off my list" className="p-1.5 rounded-lg text-zinc-400 hover:text-red-500">
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </span>
                      </div>
                      {open.has(r.id) && (
                        <div className="px-3.5 pb-3.5 -mt-2">
                          <FootageCard
                            jobId={r.id}
                            where="page"
                            onMore={(job) => {
                              lastStatus.current[job.id] = 'working'
                              setOpen((s) => new Set([job.id, ...s]))
                              toast.success('Looking for more. It shows at the top.')
                              refresh()
                            }}
                          />
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
