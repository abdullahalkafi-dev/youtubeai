'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { ArrowLeft, Camera, Loader2, Plus, RotateCw, Trash2, UserRound } from 'lucide-react'
import { toast } from 'sonner'
import { useAppSelector } from '@/store/hooks'
import { footageApi, FootageRequestError, type FootagePerson, type PersonTabKey } from '@/lib/footage-api'
import { FootageCard, USUAL_TIME } from '@/components/chat/footage-card'
import { timeAgo } from '@/components/reels/reel-ui'
import { cn } from '@/lib/utils'

/** What he can ask about a person with one click, and what it finds. */
const TABS: Array<{ key: PersonTabKey; label: string; hint: string; usual: string }> = [
  { key: 'news', label: 'Latest news', hint: 'TV news reports about them, newest first.', usual: USUAL_TIME.news },
  { key: 'talking', label: 'Talking', hint: 'Interviews, podcasts and statements in their own words.', usual: USUAL_TIME.words },
  { key: 'background', label: 'Background', hint: 'Silent shots of them to play behind you: arriving, walking, in public.', usual: USUAL_TIME.broll },
  { key: 'court', label: 'Court & police', hint: 'Arrest, court, bodycam and surveillance video.', usual: USUAL_TIME.news },
]

const messageOf = (err: unknown, fallback = 'That did not go through. Please try again in a minute.') =>
  err instanceof FootageRequestError && err.message && !/^footage \d+$/.test(err.message) ? err.message : fallback

/** A photo shrunk to 1400 px on the long side, as a data URL (big phone photos are slow to send). */
function photoData(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    const url = URL.createObjectURL(file)
    img.onload = () => {
      const s = Math.min(1, 1400 / Math.max(img.width, img.height))
      const c = document.createElement('canvas')
      c.width = Math.round(img.width * s)
      c.height = Math.round(img.height * s)
      c.getContext('2d')?.drawImage(img, 0, 0, c.width, c.height)
      URL.revokeObjectURL(url)
      resolve(c.toDataURL('image/jpeg', 0.9))
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('unreadable'))
    }
    img.src = url
  })
}

function PersonCard({
  person,
  onChanged,
  onRemoved,
}: {
  person: FootagePerson
  onChanged: () => void
  onRemoved: () => void
}) {
  const [tab, setTab] = useState<PersonTabKey>('news')
  const [busy, setBusy] = useState(false)
  const [photoBusy, setPhotoBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const info = TABS.find((t) => t.key === tab)!
  const job = person.tabs[tab]

  const ask = async () => {
    if (busy) return
    setBusy(true)
    try {
      await footageApi.askPerson(person.id, tab)
      onChanged()
    } catch (err) {
      toast.error(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  const addPhoto = async (file: File | undefined) => {
    if (!file) return
    setPhotoBusy(true)
    try {
      const r = await footageApi.addPhoto(person.id, await photoData(file))
      toast.success(`Photo added (${r.photos}). Shots of ${person.name} are now checked against it.`)
      onChanged()
    } catch (err) {
      toast.error(messageOf(err, 'That photo did not work. Try another one.'))
    } finally {
      setPhotoBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const remove = async () => {
    if (!window.confirm(`Take ${person.name} off your list? Your clips stay in your asks.`)) return
    try {
      await footageApi.removePerson(person.id)
      onRemoved()
    } catch {
      toast.error('That did not work. Please try again.')
    }
  }

  return (
    <div className="rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-4" data-person={person.id}>
      <div className="flex items-center gap-3">
        <span className="w-10 h-10 rounded-full bg-indigo-500/10 text-indigo-500 flex items-center justify-center text-sm font-bold shrink-0">
          {person.name.slice(0, 1).toUpperCase()}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-bold text-zinc-900 dark:text-zinc-100 truncate">{person.name}</p>
          <p className="text-[11px] text-zinc-500">
            {person.photos > 0
              ? `${person.photos} photo${person.photos === 1 ? '' : 's'}: shots of them are checked by face`
              : 'No photo yet. Add one and shots of them are checked by face.'}
          </p>
        </div>
        <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={(e) => addPhoto(e.target.files?.[0])} />
        <button
          onClick={() => fileRef.current?.click()}
          disabled={photoBusy || person.photos >= 8}
          title="Add a photo of their face"
          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-semibold text-zinc-600 dark:text-zinc-300 hover:border-indigo-400 disabled:opacity-50"
        >
          {photoBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Camera className="w-3.5 h-3.5" />} Add photo
        </button>
        <button onClick={remove} title="Take off my list" className="p-1.5 rounded-lg text-zinc-400 hover:text-red-500">
          <Trash2 className="w-4 h-4" />
        </button>
      </div>

      <div className="mt-3 flex flex-wrap gap-1.5" role="tablist">
        {TABS.map((t) => {
          const tj = person.tabs[t.key]
          return (
            <button
              key={t.key}
              role="tab"
              aria-selected={tab === t.key}
              onClick={() => setTab(t.key)}
              className={cn(
                'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors',
                tab === t.key
                  ? 'bg-indigo-500 border-indigo-500 text-white'
                  : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:border-indigo-400',
              )}
            >
              {t.label}
              {tj?.status === 'working' && <Loader2 className="w-3 h-3 animate-spin" />}
              {tj?.status === 'done' && <span className={cn('px-1.5 rounded text-[10px]', tab === t.key ? 'bg-white/20' : 'bg-emerald-500/10 text-emerald-500')}>{tj.shown}</span>}
            </button>
          )
        })}
      </div>

      <div className="mt-3">
        {!job ? (
          <div className="rounded-xl border border-dashed border-zinc-300 dark:border-zinc-700 p-4 text-center">
            <p className="text-xs text-zinc-500">{info.hint}</p>
            <button
              onClick={ask}
              disabled={busy}
              className="mt-2 inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 text-white text-sm font-bold"
            >
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <UserRound className="w-4 h-4" />} Find {info.label.toLowerCase()} clips
            </button>
            <p className="text-[11px] text-zinc-500 mt-2">Usually {info.usual}. You can leave this page.</p>
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2 text-[11px] text-zinc-500 mb-1">
              <span>{info.hint}</span>
              <span className="ml-auto shrink-0">{job.status === 'working' ? 'Working…' : `Found ${timeAgo(job.finishedAt || job.createdAt)}`}</span>
              {job.status !== 'working' && (
                <button onClick={ask} disabled={busy} title="Look again for new clips" className="inline-flex items-center gap-1 text-indigo-500 font-semibold hover:underline disabled:opacity-50">
                  <RotateCw className={cn('w-3 h-3', busy && 'animate-spin')} /> Look again
                </button>
              )}
            </div>
            <FootageCard
              jobId={job.jobId}
              where="page"
              onMore={() => {
                toast.success('Looking for more. It shows in your asks on the Find Clips page.')
                onChanged()
              }}
            />
          </>
        )}
      </div>
    </div>
  )
}

export default function PeoplePage() {
  const channelId = useAppSelector((s) => s.auth.activeChannelId) || ''
  const [people, setPeople] = useState<FootagePerson[]>([])
  const [suggestions, setSuggestions] = useState<string[]>([])
  const [loaded, setLoaded] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const [tick, setTick] = useState(0)
  const [name, setName] = useState('')
  const [adding, setAdding] = useState(false)

  useEffect(() => {
    if (!channelId) return
    let alive = true
    footageApi
      .people(channelId)
      .then((r) => {
        if (!alive) return
        setPeople(r.people)
        setSuggestions(r.suggestions)
        setUnavailable(false)
      })
      .catch(() => alive && setUnavailable(true))
      .finally(() => alive && setLoaded(true))
    return () => {
      alive = false
    }
  }, [channelId, tick])

  const working = people.some((p) => Object.values(p.tabs).some((t) => t?.status === 'working'))
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), working ? 15_000 : 120_000)
    return () => clearInterval(t)
  }, [working])

  const reload = useCallback(() => setTick((n) => n + 1), [])

  const add = async (value: string) => {
    const n = value.trim()
    if (!n || adding || !channelId) return
    setAdding(true)
    try {
      await footageApi.addPerson(channelId, n)
      setName('')
      reload()
    } catch (err) {
      toast.error(messageOf(err))
    } finally {
      setAdding(false)
    }
  }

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
        <Link href="/clips" className="p-1.5 rounded-lg text-zinc-400 hover:text-indigo-500" title="Back to Find Clips">
          <ArrowLeft className="w-4 h-4" />
        </Link>
        <span className="w-10 h-10 rounded-xl bg-indigo-500/10 text-indigo-500 flex items-center justify-center">
          <UserRound className="w-5 h-5" />
        </span>
        <div className="min-w-0">
          <h1 className="text-lg font-bold text-zinc-900 dark:text-zinc-100">People</h1>
          <p className="text-xs text-zinc-500">Add a person once. Then one click finds their news, their words, background shots, or court footage.</p>
        </div>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault()
          void add(name)
        }}
        className="p-4 rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800"
      >
        <p className="text-sm font-bold text-zinc-900 dark:text-zinc-100">Add a person</p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            list="clips-people-suggestions"
            placeholder="Type a name, like Sauce Walka"
            maxLength={60}
            className="flex-1 min-w-[12rem] px-3 py-2 rounded-lg text-sm bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 outline-none focus:border-indigo-500"
          />
          <datalist id="clips-people-suggestions">
            {suggestions.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
          <button
            type="submit"
            disabled={adding || name.trim().length < 2 || !channelId}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 text-white text-sm font-bold"
          >
            {adding ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />} Add
          </button>
        </div>
        {suggestions.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-zinc-500">From your earlier asks:</span>
            {suggestions.slice(0, 8).map((s) => (
              <button key={s} type="button" onClick={() => void add(s)} className="px-2 py-1 rounded-md text-[11px] text-zinc-500 bg-zinc-500/10 hover:text-indigo-500">
                + {s}
              </button>
            ))}
          </div>
        )}
      </form>

      {unavailable && people.length === 0 ? (
        <div className="text-center py-12 rounded-2xl border border-dashed border-zinc-300 dark:border-zinc-800 text-zinc-400">
          <p className="text-sm font-semibold text-zinc-700 dark:text-zinc-300">People are not available right now</p>
          <p className="text-xs mt-1">They will show up here again shortly. You do not need to do anything.</p>
        </div>
      ) : people.length === 0 ? (
        <div className="text-center py-12 rounded-2xl border border-dashed border-zinc-300 dark:border-zinc-800 text-zinc-400">
          <p className="text-sm font-semibold text-zinc-700 dark:text-zinc-300">Nobody here yet</p>
          <p className="text-xs mt-1">Add a person above and pick what you want about them.</p>
        </div>
      ) : (
        <div className="space-y-4">
          {people.map((p) => (
            <PersonCard key={p.id} person={p} onChanged={reload} onRemoved={() => setPeople((ps) => ps.filter((x) => x.id !== p.id))} />
          ))}
        </div>
      )}
    </div>
  )
}
