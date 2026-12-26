'use client'

import { useEffect, useRef, useState } from 'react'
import { Check, Copy, ExternalLink, Loader2, Mic, Newspaper, Plus, RefreshCw, Sparkles, Square, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import api from '@/lib/api'
import type { ArticleBrief, BriefExtra, BriefLine } from '@/types/article-brief'
import { briefAsScriptAsk, briefAsText, timelineRows } from './article-brief-text'

const MAX_ARTICLES = 5
const MAX_RECORD_SECONDS = 300

interface Saved {
  articles: string[]
  brief: ArticleBrief | null
  extra: BriefExtra | null
  extraFailed?: boolean
  take: string
  /** Which reading the brief belongs to, so a late answer never lands on a newer story. */
  at: number
}

const EMPTY: Saved = { articles: [''], brief: null, extra: null, take: '', at: 0 }
const storeKey = (channelId: string) => `uma-article-brief:${channelId}`

function read(channelId: string): Saved {
  try {
    const raw = localStorage.getItem(storeKey(channelId))
    const parsed = raw ? JSON.parse(raw) : null
    return parsed && Array.isArray(parsed.articles) ? { ...EMPTY, ...parsed } : EMPTY
  } catch {
    return EMPTY
  }
}

// Work in progress lives outside the component: closing the window does not lose a reading.
const readings = new Map<string, Promise<void>>()
const lookups = new Map<string, Promise<void>>()
const watchers = new Set<() => void>()
const changed = () => watchers.forEach((w) => w())

function save(channelId: string, patch: Partial<Saved>): Saved {
  const next = { ...read(channelId), ...patch }
  try {
    localStorage.setItem(storeKey(channelId), JSON.stringify(next))
  } catch {
    /* private window or blocked storage */
  }
  return next
}

function lookUpExtra(channelId: string, brief: ArticleBrief, at: number) {
  save(channelId, { extraFailed: false })
  const job = api
    .articleBriefExtra(channelId, brief)
    .then(({ extra }) => {
      if (read(channelId).at === at) save(channelId, { extra })
    })
    .catch(() => {
      if (read(channelId).at === at) save(channelId, { extraFailed: true })
    })
    .finally(() => {
      lookups.delete(channelId)
      changed()
    })
  lookups.set(channelId, job)
  changed()
}

function readArticles(channelId: string, articles: string[]) {
  const at = Date.now()
  const job = api
    .articleBrief(channelId, articles)
    .then(({ brief }) => {
      save(channelId, { articles, brief, extra: null, extraFailed: false, take: '', at })
      lookUpExtra(channelId, brief, at)
    })
    .catch((err: any) => {
      toast.error(err?.message || 'Could not read it this time. Please press the button again.')
    })
    .finally(() => {
      readings.delete(channelId)
      changed()
    })
  readings.set(channelId, job)
  changed()
}

/** Record his side by voice; the words are added to what is already there. */
function useRecorder(channelId: string, onText: (text: string) => void) {
  const [state, setState] = useState<'idle' | 'recording' | 'writing'>('idle')
  const recorderRef = useRef<MediaRecorder | null>(null)
  const limitRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const stop = () => {
    if (recorderRef.current?.state === 'recording') recorderRef.current.stop()
  }

  useEffect(() => stop, [])

  const start = async () => {
    if (state !== 'idle') return
    if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      toast.error('This browser cannot record. Please use Chrome, Edge or Safari, or type it.')
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((t) => MediaRecorder.isTypeSupported(t))
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
      const chunks: Blob[] = []
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data)
      }
      recorder.onstop = async () => {
        if (limitRef.current) clearTimeout(limitRef.current)
        stream.getTracks().forEach((t) => t.stop())
        const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' })
        if (blob.size < 1500) {
          setState('idle')
          toast.error('I did not hear anything. Try again a little closer to the mic.')
          return
        }
        setState('writing')
        try {
          const { text } = await api.transcribeBullet(channelId, blob)
          if (text.trim()) onText(text.trim())
          else toast.error('I could not make out any words. Please record it again.')
        } catch (err: any) {
          toast.error(err?.message || 'Could not turn the recording into text. Please try again.')
        } finally {
          setState('idle')
        }
      }
      recorderRef.current = recorder
      recorder.start()
      limitRef.current = setTimeout(stop, MAX_RECORD_SECONDS * 1000)
      setState('recording')
    } catch (err: any) {
      toast.error(
        err?.name === 'NotAllowedError'
          ? 'The microphone is blocked. Allow the microphone for this site in your browser, then try again.'
          : 'Could not start the microphone.',
      )
    }
  }

  return { state, start, stop }
}

function CheckTag({ on }: { on?: boolean }) {
  return on ? (
    <span className="ml-1.5 whitespace-nowrap rounded bg-amber-100 dark:bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
      check in article
    </span>
  ) : null
}

function Section({ title, tone = 'plain', children }: { title: string; tone?: 'plain' | 'warn' | 'added'; children: React.ReactNode }) {
  const tones = {
    plain: 'border-zinc-200 dark:border-zinc-700',
    warn: 'border-amber-300 dark:border-amber-500/40 bg-amber-50/70 dark:bg-amber-500/10',
    added: 'border-violet-300 dark:border-violet-500/40 bg-violet-50/70 dark:bg-violet-500/10',
  }
  return (
    <section className={`rounded-xl border p-3 ${tones[tone]}`}>
      <h3 className="mb-1.5 text-[11px] font-bold uppercase tracking-wide text-indigo-600 dark:text-indigo-300">{title}</h3>
      {children}
    </section>
  )
}

function Bullets({ lines }: { lines: BriefLine[] }) {
  return (
    <ul className="space-y-1">
      {lines.map((l, i) => (
        <li key={i} className="flex gap-2 text-[15px] leading-snug text-zinc-900 dark:text-zinc-100">
          <span className="text-zinc-400">•</span>
          <span>
            {l.text}
            <CheckTag on={l.check} />
          </span>
        </li>
      ))}
    </ul>
  )
}

function SourceLink({ url, source }: { url: string; source: string }) {
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className="ml-1.5 inline-flex items-center gap-0.5 whitespace-nowrap text-[11px] text-violet-700 dark:text-violet-300 underline">
      {source} <ExternalLink className="w-3 h-3" />
    </a>
  )
}

const addedTag = (
  <span className="mr-1.5 whitespace-nowrap rounded bg-violet-100 dark:bg-violet-500/25 px-1.5 py-0.5 text-[10px] font-semibold text-violet-700 dark:text-violet-200">
    ADDED
  </span>
)

interface ArticleBriefPanelProps {
  channelId: string
  /** Sends the story (and his side) to the chat to be written. */
  onWriteScript: (message: string) => void
}

export function ArticleBriefPanel({ channelId, onWriteScript }: ArticleBriefPanelProps) {
  const [data, setData] = useState<Saved>(() => read(channelId))
  const [, setTick] = useState(0)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    const watch = () => {
      setData(read(channelId))
      setTick((t) => t + 1)
    }
    watchers.add(watch)
    watch()
    return () => {
      watchers.delete(watch)
    }
  }, [channelId])

  const update = (patch: Partial<Saved>) => setData(save(channelId, patch))

  // Read the store, not the screen: a recording can finish after other changes.
  const recorder = useRecorder(channelId, (text) => {
    const before = read(channelId).take.trim()
    save(channelId, { take: before ? `${before}\n${text}` : text })
    changed()
  })

  const reading = readings.has(channelId)
  const looking = lookups.has(channelId)
  const { brief, extra, articles, take } = data
  const usable = articles.map((a) => a.trim()).filter((a) => a.length >= 200)

  const submit = () => {
    if (!usable.length) {
      toast.error('Paste the words of the article, not only the link.')
      return
    }
    readArticles(channelId, usable)
  }

  const startOver = () => update({ ...EMPTY, articles: [''] })

  const copy = async () => {
    if (!brief) return
    try {
      await navigator.clipboard.writeText(briefAsText(brief, extra))
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      toast.error('Could not copy.')
    }
  }

  if (reading) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 p-10 text-center">
        <Loader2 className="w-7 h-7 animate-spin text-indigo-500" />
        <p className="text-sm text-zinc-600 dark:text-zinc-300">Reading your article. This takes about half a minute.</p>
        <p className="text-[11px] text-zinc-400">You can close this window. It will be here when you come back.</p>
      </div>
    )
  }

  if (!brief) {
    return (
      <>
        <div className="flex-1 overflow-y-auto p-5 space-y-3">
          {articles.map((a, i) => (
            <div key={i} className="space-y-1">
              {articles.length > 1 && (
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">Article {i + 1}</span>
                  <button onClick={() => update({ articles: articles.filter((_, k) => k !== i) })} className="p-1 text-zinc-400 hover:text-red-500" title="Remove this article">
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
              <textarea
                value={a}
                onChange={(e) => update({ articles: articles.map((v, k) => (k === i ? e.target.value : v)) })}
                rows={articles.length > 1 ? 6 : 12}
                placeholder="Copy the whole article from the website and paste it here. Ads and extra text are fine."
                className="w-full px-3 py-2 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-sm text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
              />
            </div>
          ))}
          {articles.length < MAX_ARTICLES && (
            <button
              onClick={() => update({ articles: [...articles, ''] })}
              className="px-3 py-2 rounded-xl border border-zinc-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 text-xs font-medium flex items-center gap-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              <Plus className="w-3.5 h-3.5" /> Add another article on the same story
            </button>
          )}
        </div>
        <div className="px-5 py-3.5 border-t border-zinc-200 dark:border-zinc-800 flex justify-end">
          <button
            onClick={submit}
            disabled={!usable.length}
            className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-indigo-500 to-purple-600 text-white font-semibold text-sm flex items-center gap-2 shadow disabled:opacity-50"
          >
            <Newspaper className="w-4 h-4" /> Make it short
          </button>
        </div>
      </>
    )
  }

  const rows = timelineRows(brief, extra)
  const addedFacts = (extra?.facts || []).filter((f) => !f.sort)
  const newer = extra?.newer || []

  return (
    <>
      <div className="flex-1 overflow-y-auto p-5 space-y-3">
        {brief.note && <p className="rounded-lg bg-amber-50 dark:bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-200">{brief.note}</p>}

        <Section title="The story">
          <p className="text-lg font-bold leading-snug text-zinc-900 dark:text-white">{brief.headline}</p>
        </Section>

        {newer.length > 0 && (
          <Section title="Careful: newer news than your article" tone="warn">
            <ul className="space-y-1">
              {newer.map((f, i) => (
                <li key={i} className="text-[15px] font-semibold leading-snug text-zinc-900 dark:text-zinc-100">
                  {f.when ? `${f.when}: ` : ''}
                  {f.text}
                  <SourceLink url={f.url} source={f.source} />
                </li>
              ))}
            </ul>
          </Section>
        )}

        {brief.rightNow.length > 0 && <Section title="Right now"><Bullets lines={brief.rightNow} /></Section>}
        {brief.whatsNext.length > 0 && <Section title="What's next"><Bullets lines={brief.whatsNext} /></Section>}

        {rows.length > 0 && (
          <Section title="Timeline">
            <ol className="space-y-1.5">
              {rows.map((r, i) => (
                <li key={i} className={`grid grid-cols-[6.5rem_1fr] gap-2 text-[15px] leading-snug ${r.added ? 'rounded-lg bg-violet-50 dark:bg-violet-500/10 py-1' : ''}`}>
                  <span className={`text-xs font-semibold pt-0.5 ${r.addedDate || r.added ? 'text-violet-700 dark:text-violet-300' : 'text-zinc-500 dark:text-zinc-400'}`}>
                    {r.when || '—'}
                  </span>
                  <span className="text-zinc-900 dark:text-zinc-100">
                    {r.added && addedTag}
                    {r.text}
                    <CheckTag on={r.check} />
                    {r.addedDate && (
                      <span className="ml-1.5 text-[11px] text-violet-700 dark:text-violet-300">
                        date added
                        <SourceLink url={r.addedDate.url} source={r.addedDate.source} />
                      </span>
                    )}
                    {r.added && <SourceLink url={r.added.url} source={r.added.source} />}
                  </span>
                </li>
              ))}
            </ol>
          </Section>
        )}

        {brief.people.length > 0 && (
          <Section title="Who is who">
            <ul className="space-y-1">
              {brief.people.map((p, i) => (
                <li key={i} className="text-[15px] leading-snug text-zinc-900 dark:text-zinc-100">
                  <b>{p.name}</b>: {p.who}
                  <CheckTag on={p.check} />
                </li>
              ))}
            </ul>
          </Section>
        )}

        {brief.charges.length > 0 && <Section title="The charges"><Bullets lines={brief.charges} /></Section>}
        {brief.notProven.length > 0 && <Section title="Careful, not proven" tone="warn"><Bullets lines={brief.notProven} /></Section>}
        {brief.disagree.length > 0 && <Section title="The articles do not agree" tone="warn"><Bullets lines={brief.disagree} /></Section>}

        {addedFacts.length > 0 && (
          <Section title="Added, not in your article" tone="added">
            <ul className="space-y-1">
              {addedFacts.map((f, i) => (
                <li key={i} className="text-[15px] leading-snug text-zinc-900 dark:text-zinc-100">
                  {f.when ? `${f.when}: ` : ''}
                  {f.text}
                  <SourceLink url={f.url} source={f.source} />
                </li>
              ))}
            </ul>
          </Section>
        )}

        {looking && (
          <p className="flex items-center gap-2 text-xs text-violet-700 dark:text-violet-300">
            <Loader2 className="w-3.5 h-3.5 animate-spin" /> Checking for newer news and missing dates outside your article. Wait for this before you record.
          </p>
        )}
        {!looking && data.extraFailed && (
          <button onClick={() => lookUpExtra(channelId, brief, data.at)} className="flex items-center gap-1.5 text-xs text-violet-700 dark:text-violet-300 underline">
            <RefreshCw className="w-3.5 h-3.5" /> Could not look for extra facts. Try again
          </button>
        )}

        <Section title="Your turn: say your side">
          {brief.questions.length > 0 && (
            <ul className="mb-2 space-y-1">
              {brief.questions.map((q, i) => (
                <li key={i} className="text-[15px] leading-snug text-zinc-700 dark:text-zinc-300">{i + 1}. {q}</li>
              ))}
            </ul>
          )}
          <textarea
            value={take}
            onChange={(e) => update({ take: e.target.value })}
            rows={Math.min(8, Math.max(2, Math.ceil(take.length / 70)))}
            placeholder="Talk or type what you think (you can skip this)"
            className="w-full px-3 py-2 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-sm text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
          />
          <button
            onClick={recorder.state === 'recording' ? recorder.stop : recorder.start}
            disabled={recorder.state === 'writing'}
            className={`mt-2 px-3 py-2 rounded-xl text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50 ${recorder.state === 'recording' ? 'bg-red-500 animate-pulse' : 'bg-indigo-600 hover:bg-indigo-700'}`}
          >
            {recorder.state === 'recording' ? <Square className="w-3.5 h-3.5" /> : recorder.state === 'writing' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Mic className="w-3.5 h-3.5" />}
            {recorder.state === 'recording' ? 'Stop' : recorder.state === 'writing' ? 'Writing it down...' : 'Talk my side'}
          </button>
        </Section>
      </div>

      <div className="px-5 py-3.5 border-t border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center gap-2">
        <button onClick={startOver} disabled={recorder.state !== 'idle'} className="text-xs text-zinc-500 hover:text-red-500 disabled:opacity-40">
          New article
        </button>
        <span className="flex-1" />
        <button onClick={copy} className="px-3 py-2.5 rounded-xl border border-zinc-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 text-sm flex items-center gap-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800">
          {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />} Copy
        </button>
        <button
          onClick={() => onWriteScript(briefAsScriptAsk(brief, extra, take))}
          disabled={recorder.state !== 'idle'}
          className="px-4 py-2.5 rounded-xl bg-gradient-to-r from-indigo-500 to-purple-600 text-white font-semibold text-sm flex items-center gap-2 shadow disabled:opacity-50"
        >
          <Sparkles className="w-4 h-4" /> Write the script
        </button>
      </div>
    </>
  )
}
