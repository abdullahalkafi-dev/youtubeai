'use client'

import { useState, useEffect, useMemo, useRef } from 'react'
import { Image, Palette, Sparkles, Loader2, ExternalLink, Wand2, Monitor, Smartphone } from 'lucide-react'
import type { ThumbnailConcept } from '@/lib/content-detector'
import api, { formatAssetUrl } from '@/lib/api'
import { useAppDispatch, useAppSelector } from '@/store/hooks'
import { selectThread, refreshThreadSilent } from '@/store/slices/chat-slice'
import { toast } from 'sonner'
import { ThumbnailCustomizerModal } from './thumbnail-customizer-modal'

interface ThumbnailCardProps {
  thumbnails: ThumbnailConcept[]
  messageId?: string
  messageImages?: Array<{
    id: string
    url: string
    cleanBackgroundUrl?: string
    conceptTitle?: string
    styleId?: string
    reviewIssues?: string[]
    textOverlay?: string
    selectedHostImage?: string
    logoPosition?: 'top-left' | 'top-right' | 'none'
    aspectRatio?: '16:9' | '9:16'
    createdAt?: string
    /** 'short' = the new look (Dec 11 2026): its LIVE badge can be switched on and off. */
    look?: string
    live?: boolean
  }>
  /** Auto-fire the concept and style generations in parallel on mount
   *  (set by the package skill at high routing confidence). */
  autoGenerate?: boolean
  onStartGenerate?: (conceptTitle: string, count?: number) => void
  onFinishGenerate?: () => void
  onEditImage?: (
    url: string,
    cleanBackgroundUrl?: string,
    selectedHostImage?: string,
    aspectRatio?: '16:9' | '9:16',
    textOverlay?: string,
    visualDescription?: string,
    logoPosition?: 'top-left' | 'top-right' | 'none',
  ) => void
  videoTitle?: string
  threadTitle?: string
}

const STYLE_TITLES = { urban: 'Style Urban', quote: 'Style Quote' } as const

const STYLE_INFO = {
  urban: { badge: 'Real photos · no words', about: 'Real photos: a huge face on the left, the other side of the story on the right, small cut-out heads. Send photos in the chat for the best result.' },
  quote: { badge: 'Split quote · high CTR', about: 'A big reaction face and a dramatic scene split by a white line, with a short two-colour hook.' },
} as const

/** The name an image is saved under, and the key a waiting-for-photo note is saved under. */
const slotTitle = (concept: ThumbnailConcept, idx: number) => (concept.style ? STYLE_TITLES[concept.style] : `Concept ${idx + 1}`)
const slotKey = (concept: ThumbnailConcept, idx: number) => slotTitle(concept, idx).toLowerCase().replace(/[^a-z0-9]+/g, '_')

/** How often, and for how long at most, an open card asks whether the server has finished its images. */
const JOB_POLL_MS = 5000
const JOB_POLL_LIMIT_MS = 20 * 60 * 1000

/** Two written concepts get the two extra styles (16:9 only). */
function withStyleSlots(concepts: ThumbnailConcept[], vertical: boolean): ThumbnailConcept[] {
  if (!concepts || concepts.length !== 2 || vertical) return concepts
  const visual = concepts.map((c) => c.visual).filter(Boolean).join('\n')
  return [
    ...concepts,
    { text: concepts[0].text, visual, colors: '', style: 'urban' },
    { text: concepts[0].text, visual, colors: '', style: 'quote' },
  ]
}

function parseColorScheme(colors: string): string[] {
  const colorWords = colors.split(/[,;]+/).map(c => c.trim()).filter(Boolean)
  return colorWords.slice(0, 4)
}

function getColorClass(color: string): string {
  const lower = color.toLowerCase()
  if (lower.includes('gold') || lower.includes('yellow') || lower.includes('amber')) return 'bg-amber-500/20 text-amber-300 border-amber-500/30'
  if (lower.includes('blue') || lower.includes('navy') || lower.includes('cobalt')) return 'bg-blue-500/20 text-blue-300 border-blue-500/30'
  if (lower.includes('red') || lower.includes('crimson') || lower.includes('scarlet')) return 'bg-red-500/20 text-red-300 border-red-500/30'
  if (lower.includes('green') || lower.includes('emerald')) return 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30'
  if (lower.includes('purple') || lower.includes('violet')) return 'bg-purple-500/20 text-purple-300 border-purple-500/30'
  if (lower.includes('orange')) return 'bg-orange-500/20 text-orange-300 border-orange-500/30'
  if (lower.includes('black') || lower.includes('dark')) return 'bg-gray-800 text-gray-300 border-gray-700'
  if (lower.includes('white') || lower.includes('light')) return 'bg-gray-100 dark:bg-gray-800 text-gray-800 dark:text-gray-200 border-gray-300 dark:border-gray-700'
  return 'bg-violet-500/20 text-violet-300 border-violet-500/30'
}

type GenerateOutcome = 'made' | 'needsPhoto' | 'inProgress' | 'failed' | 'skipped'

export function ThumbnailCard({
  thumbnails,
  messageId,
  messageImages,
  autoGenerate,
  onStartGenerate,
  onFinishGenerate,
  onEditImage,
  videoTitle,
  threadTitle,
}: ThumbnailCardProps) {
  const dispatch = useAppDispatch()
  const activeThreadId = useAppSelector((s) => s.chat.activeThreadId)
  const activeThread = useAppSelector((s) => s.chat.activeThread)
  // Set of concept indexes currently generating — a SET (not a single index)
  // so parallel auto-generation can render both skeletons at once.
  const [generatingIdxs, setGeneratingIdxs] = useState<Set<number>>(new Set())
  // 'auto' sends no ratio, so the client's chat words ("make it a reel") decide; 16:9 is the default.
  const [aspectChoice, setAspectChoice] = useState<'auto' | '16:9' | '9:16'>('auto')
  const selectedAspectRatio: '16:9' | '9:16' = aspectChoice === '9:16' ? '9:16' : '16:9'
  const [generatedImages, setGeneratedImages] = useState<
    Record<number, { url: string; cleanBackgroundUrl?: string; selectedHostImage?: string; logoPosition?: 'top-left' | 'top-right' | 'none'; aspectRatio?: '16:9' | '9:16'; textOverlay?: string; notes?: string[]; id?: string; look?: string; live?: boolean }>
  >({})
  const slots = useMemo(() => withStyleSlots(thumbnails, aspectChoice === '9:16'), [thumbnails, aspectChoice])
  // why a style was not drawn (for example a vertical request)
  const [skipNotes, setSkipNotes] = useState<Record<number, string>>({})
  // Real people without a verified photo: the slot asks the client to upload one.
  const [needsPhoto, setNeedsPhoto] = useState<Record<number, { name: string; role: string }[]>>({})
  const [uploadingFor, setUploadingFor] = useState<string | null>(null)
  const [modalState, setModalState] = useState<{ isOpen: boolean; concept: ThumbnailConcept | null; idx: number }>({
    isOpen: false,
    concept: null,
    idx: 0,
  })

  // Hydrate generated images strictly from this message's metadata images
  useEffect(() => {
    if (messageImages && slots) {
      const restored: Record<number, { url: string; cleanBackgroundUrl?: string; selectedHostImage?: string; logoPosition?: 'top-left' | 'top-right' | 'none'; aspectRatio?: '16:9' | '9:16'; textOverlay?: string; notes?: string[]; id?: string; look?: string; live?: boolean }> = {}
      // Oldest first so the newest image for a concept wins; match the concept slot
      // before falling back to headline text, so an older image with the same headline
      // never replaces a newer one.
      const ordered = [...messageImages].sort(
        (a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime(),
      )
      for (const img of ordered) {
        let idx = slots.findIndex((c, i) => img.conceptTitle === slotTitle(c, i))
        if (idx === -1)
          idx = img.styleId
            ? slots.findIndex((c) => c.style === img.styleId)
            : slots.findIndex(
                (c) => !c.style && !!img.textOverlay && img.textOverlay.toLowerCase() === c.text.toLowerCase(),
              )
        if (idx !== -1 && img.url) {
          restored[idx] = {
            url: img.url,
            cleanBackgroundUrl: img.cleanBackgroundUrl,
            selectedHostImage: img.selectedHostImage,
            logoPosition: img.logoPosition,
            aspectRatio: img.aspectRatio || '16:9',
            textOverlay: img.textOverlay,
            notes: img.styleId ? img.reviewIssues : undefined,
            id: img.id,
            look: img.look,
            live: img.live,
          }
        }
      }
      setGeneratedImages(restored)
    }
  }, [messageImages, slots])

  const savedMessage = (activeThread?.messages || []).find((m) => (m._id || m.id) === messageId)
  // The server makes these images itself; the card only shows how far it is.
  const serverManaged = !!savedMessage?.metadata?.serverImages
  const jobs = savedMessage?.metadata?.imageJobs
  const jobFor = (idx: number) => (slots[idx] ? jobs?.[slotKey(slots[idx], idx)] : undefined)
  const pendingSlots = slots
    .map((_, idx) => idx)
    .filter((idx) => !generatedImages[idx] && ['queued', 'running'].includes(jobFor(idx)?.status || ''))
  const hasPending = pendingSlots.length > 0
  const chatBusy = useAppSelector((s) => s.chat.sending || !!s.chat.streamingContent)

  // Ask for the saved chat while the server is still drawing. Not while a new reply is streaming:
  // the refresh would replace the message list under it.
  useEffect(() => {
    if (!hasPending || chatBusy || !activeThreadId) return
    const startedAt = Date.now()
    const interval = setInterval(() => {
      if (Date.now() - startedAt > JOB_POLL_LIMIT_MS) return clearInterval(interval)
      void dispatch(refreshThreadSilent(activeThreadId))
    }, JOB_POLL_MS)
    return () => clearInterval(interval)
  }, [hasPending, chatBusy, activeThreadId, dispatch])

  // The gallery shows its "generating" placeholders while this card's images are on the way.
  const announcedRef = useRef(false)
  const finishRef = useRef(onFinishGenerate)
  useEffect(() => {
    finishRef.current = onFinishGenerate
  })
  useEffect(() => {
    if (!autoGenerate || !serverManaged) return
    if (hasPending && !announcedRef.current) {
      announcedRef.current = true
      onStartGenerate?.(pendingSlots.map((idx) => `Concept ${idx + 1}`).join(', '), pendingSlots.length)
    } else if (!hasPending && announcedRef.current) {
      announcedRef.current = false
      onFinishGenerate?.()
      const failed = slots.filter((_, idx) => jobFor(idx)?.status === 'failed').length
      const waiting = slots.filter((c, idx) => savedMessage?.metadata?.waitingPhotos?.[slotKey(c, idx)]?.length).length
      if (failed) toast.error(`${failed} thumbnail${failed > 1 ? 's' : ''} failed — use 1-Click Generate to retry`)
      else if (waiting) toast.info(`${waiting} waiting for a photo — upload one or choose "Make it without" on the card.`)
      else toast.success('Thumbnails ready — pick your winner!')
    }
    // only the change between "on the way" and "finished" matters here
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoGenerate, serverManaged, hasPending])
  // leaving the chat mid-way must not leave the gallery placeholder behind
  useEffect(
    () => () => {
      if (announcedRef.current) finishRef.current?.()
      announcedRef.current = false
    },
    [],
  )

  // A concept that stopped for a missing photo keeps saying so after a reload (the server saved who is missing).
  const waitingFromServer = savedMessage?.metadata?.waitingPhotos
  useEffect(() => {
    if (!waitingFromServer || !slots) return
    setNeedsPhoto((prev) => {
      const next = { ...prev }
      slots.forEach((c, i) => {
        const list = waitingFromServer[slotKey(c, i)]
        if (list?.length && !next[i]) next[i] = list
      })
      return next
    })
  }, [waitingFromServer, slots])

  // New-look images: the LIVE badge is drawn by the app, so switching it is instant and makes no new AI image.
  const [liveBusy, setLiveBusy] = useState<number | null>(null)
  const toggleLive = async (idx: number) => {
    const img = generatedImages[idx]
    if (!activeThreadId || !messageId || !img?.id) return
    setLiveBusy(idx)
    try {
      const res = await api.post<{ url: string; live: boolean }>(`/api/threads/${activeThreadId}/thumbnail-live`, {
        messageId,
        imageId: img.id,
        live: !img.live,
      })
      setGeneratedImages((prev) => ({ ...prev, [idx]: { ...prev[idx], url: res.url, live: res.live } }))
      void dispatch(refreshThreadSilent(activeThreadId))
    } catch (error: any) {
      toast.error(error?.message || 'Could not change the LIVE badge')
    } finally {
      setLiveBusy(null)
    }
  }

  const handleGenerateImage = async (
    concept: ThumbnailConcept,
    idx: number,
    options?: {
      selectedHostImage?: string
      customHostUrl?: string
      logoPosition?: 'top-left' | 'top-right' | 'none'
      customText?: string
      aspectRatio?: '16:9' | '9:16'
      referenceImageUrls?: string[]
      /** Silent mode for auto-generation: no per-image toasts/gallery hook. */
      silent?: boolean
      /** People the client chose to leave out because no photo exists. */
      omitPeople?: string[]
    },
  ): Promise<GenerateOutcome> => {
    if (!activeThreadId) {
      if (!options?.silent) toast.error('No active chat thread found')
      return 'failed'
    }

    const conceptTitle = slotTitle(concept, idx)
    const requestedAspectRatio = options?.aspectRatio || (aspectChoice === 'auto' ? undefined : aspectChoice)
    const targetAspectRatio = requestedAspectRatio || '16:9'
    // the extra styles carry no host photo or logo unless the client picks one
    const hostImg = options?.selectedHostImage || (concept.style ? 'none' : 'default')
    const excludeHost = hostImg === 'none'
    const logo = options?.logoPosition || (concept.style ? 'none' : 'top-right')

    // Already hydrated with an image (e.g. refetch mid-flight) — never double-burn.
    if (options?.silent && generatedImages[idx]) return 'skipped'

    try {
      setGeneratingIdxs((prev) => new Set(prev).add(idx))
      if (!options?.silent) {
        onStartGenerate?.(conceptTitle)
        toast.info(`Generating ${requestedAspectRatio || 'thumbnail'} for ${conceptTitle}...`)
      }

      const result = await api.generateThumbnailImage(activeThreadId, {
        text: options?.customText || concept.text,
        visual: concept.visual,
        colors: concept.colors,
        conceptTitle,
        videoTitle: videoTitle || (activeThread?.title && activeThread.title !== 'New Thread' ? activeThread.title : undefined),
        selectedHostImage: hostImg,
        customHostUrl: options?.customHostUrl,
        logoPosition: logo,
        ...(concept.style ? { style: concept.style, exactText: !!options?.customText && options.customText !== concept.text, excludeLogo: logo === 'none' } : {}),
        ...(requestedAspectRatio ? { aspectRatio: requestedAspectRatio } : {}),
        excludeHost,
        referenceImageUrls: options?.referenceImageUrls,
        messageId,
        ...(options?.silent ? { auto: true } : {}),
        ...(options?.omitPeople?.length ? { omitPeople: options.omitPeople } : {}),
      })

      if (result.inProgress) return 'inProgress'
      if (result.skipped) {
        setSkipNotes((prev) => ({ ...prev, [idx]: result.message || 'Not made for this request' }))
        if (!options?.silent) toast.info(result.message || 'This style was not made')
        return 'skipped'
      }
      if (result.needsPhoto?.length) {
        setNeedsPhoto((prev) => ({ ...prev, [idx]: result.needsPhoto! }))
        if (!options?.silent) toast.info(result.message || 'A real photo is needed for this thumbnail')
        return 'needsPhoto'
      }
      if (result.imageUrl) {
        setNeedsPhoto((prev) => {
          const next = { ...prev }
          delete next[idx]
          return next
        })
        setGeneratedImages((prev) => ({
          ...prev,
          [idx]: {
            url: result.imageUrl,
            cleanBackgroundUrl: (result as any).cleanBackgroundUrl,
            selectedHostImage: hostImg,
            // The ratio the server actually used (chat words may have chosen it).
            aspectRatio: result.image?.aspectRatio || targetAspectRatio,
            logoPosition: logo,
            textOverlay: result.image?.textOverlay,
            notes: concept.style ? result.image?.reviewIssues : undefined,
            id: (result.image as any)?.id,
            look: (result.image as any)?.look,
            live: (result.image as any)?.live,
          },
        }))
        await dispatch(selectThread(activeThreadId)).unwrap()
        if (!options?.silent) toast.success(`Pristine Thumbnail ${conceptTitle} generated!`)
        return 'made'
      } else if (!options?.silent) {
        toast.error('Failed to retrieve generated image URL')
      }
      return 'failed'
    } catch (error: any) {
      // Silent (auto) failures surface one consolidated toast from the caller.
      if (!options?.silent) toast.error(error.message || 'Failed to generate thumbnail image')
      else console.warn(`Auto thumbnail ${conceptTitle} failed:`, error?.message || error)
      return 'failed'
    } finally {
      setGeneratingIdxs((prev) => {
        const next = new Set(prev)
        next.delete(idx)
        return next
      })
      if (!options?.silent) onFinishGenerate?.()
    }
  }

  // Legacy (non-studio) auto-fire. The page passes autoGenerate ONLY for the message that was
  // just streamed in this session, so historical cards stay passive and studio runs are
  // owned by the server. A ref guard stops double-fire across re-renders.
  const autoFiredRef = useRef<string | null>(null)
  useEffect(() => {
    // only replies saved without server jobs (server images switched off, or older chats) are made from here
    if (!autoGenerate || !messageId || serverManaged) return
    if (!slots || slots.length === 0) return
    if (autoFiredRef.current === messageId) return
    autoFiredRef.current = messageId

    const hasPersisted = (idx: number) => {
      const slot = slots[idx]
      const text = slot.text?.toLowerCase()
      return (messageImages || []).some((img) =>
        slot.style
          ? img.styleId === slot.style
          : img.conceptTitle === slotTitle(slot, idx) ||
            (!img.styleId && !!text && !!img.textOverlay && img.textOverlay.toLowerCase() === text),
      )
    }
    // Two written concepts plus the two extra styles, all in parallel.
    // A concept already waiting for a photo is not retried by itself (it would only stop again).
    const waiting = savedMessage?.metadata?.waitingPhotos
    const targets = slots
      .slice(0, 4)
      .map((concept, idx) => ({ concept, idx }))
      .filter(({ concept, idx }) => !hasPersisted(idx) && !waiting?.[slotKey(concept, idx)]?.length)
    if (targets.length === 0) return

    onStartGenerate?.(targets.map(({ idx }) => `Concept ${idx + 1}`).join(', '), targets.length)
    Promise.allSettled(
      targets.map(({ concept, idx }) => handleGenerateImage(concept, idx, { silent: true })),
    ).then((results) => {
      const outcomes = results.map((r) => (r.status === 'fulfilled' ? r.value : 'failed'))
      const made = outcomes.filter((o) => o === 'made').length
      const waiting = outcomes.filter((o) => o === 'needsPhoto').length
      const failures = outcomes.filter((o) => o === 'failed').length
      if (activeThreadId) dispatch(selectThread(activeThreadId))
      if (failures > 0) {
        toast.error(`${failures} thumbnail${failures > 1 ? 's' : ''} failed — use 1-Click Generate to retry`)
      } else if (waiting > 0) {
        toast.info(
          `${made ? `${made} thumbnail${made > 1 ? 's' : ''} ready. ` : ''}${waiting} waiting for a photo — upload one or choose "Make it without" on the card.`,
        )
      } else if (made > 0) {
        toast.success(made > 1 ? `${made} thumbnails generated — pick your winner!` : 'Thumbnail generated!')
      }
      onFinishGenerate?.()
    })
    // Mount-only by design: the ref guard handles re-renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoGenerate, messageId])

  const uploadPersonPhoto = async (concept: ThumbnailConcept, idx: number, name: string, file: File) => {
    const channelId = activeThread?.channelId
    if (!channelId) return
    setUploadingFor(name)
    try {
      await api.uploadCreativeReference(channelId, file, 'identity', name)
      toast.success(`Saved the photo of ${name}. It will be used from now on.`)
      const remaining = (needsPhoto[idx] || []).filter((p) => p.name !== name)
      setNeedsPhoto((prev) => ({ ...prev, [idx]: remaining }))
      if (!remaining.length) await handleGenerateImage(concept, idx)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not upload the photo')
    } finally {
      setUploadingFor(null)
    }
  }

  if (!thumbnails || thumbnails.length === 0) return null

  return (
    <div className="space-y-3 min-w-0 max-w-full overflow-hidden">
      {/* Header & Aspect Ratio Selector */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <Image className="w-4 h-4 text-violet-500 shrink-0" />
          <span className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider shrink-0">
            Thumbnail Concepts
          </span>
          {videoTitle && (
            <span
              className="text-[11px] font-medium text-violet-600 dark:text-violet-400 bg-violet-500/10 dark:bg-violet-500/20 px-2 py-0.5 rounded-full truncate max-w-[120px] sm:max-w-[260px]"
              title={videoTitle}
            >
              {videoTitle}
            </span>
          )}
        </div>

        <div className="flex items-center bg-gray-200 dark:bg-gray-800 p-0.5 rounded-lg border border-gray-300 dark:border-gray-700 shrink-0 self-start sm:self-auto">
          <button
            type="button"
            onClick={() => setAspectChoice('auto')}
            className={`flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium transition ${
              aspectChoice === 'auto'
                ? 'bg-white dark:bg-gray-700 text-violet-600 dark:text-violet-300 shadow-sm'
                : 'text-gray-500 hover:text-gray-700 dark:hover:text-gray-300'
            }`}
          >
            Auto
          </button>
          <button
            type="button"
            onClick={() => setAspectChoice('16:9')}
            className={`flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium transition ${
              aspectChoice === '16:9'
                ? 'bg-white dark:bg-gray-700 text-violet-600 dark:text-violet-300 shadow-sm'
                : 'text-gray-500 hover:text-gray-700 dark:hover:text-gray-300'
            }`}
          >
            <Monitor className="w-3 h-3" />
            16:9 Video
          </button>
          <button
            type="button"
            onClick={() => setAspectChoice('9:16')}
            className={`flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium transition ${
              aspectChoice === '9:16'
                ? 'bg-white dark:bg-gray-700 text-violet-600 dark:text-violet-300 shadow-sm'
                : 'text-gray-500 hover:text-gray-700 dark:hover:text-gray-300'
            }`}
          >
            <Smartphone className="w-3 h-3" />
            9:16 Reel
          </button>
        </div>
      </div>

      {/* Context Anchor */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-gray-500 dark:text-gray-400 bg-gray-100 dark:bg-gray-800/50 rounded-lg px-3 py-2 mb-1 min-w-0 overflow-hidden">
        <span className="truncate max-w-[200px] sm:max-w-none">Target Subject: {videoTitle || 'Not set'}</span>
        <span className="hidden sm:inline">&middot;</span>
        <span className="truncate max-w-[200px] sm:max-w-none">Video Context: {threadTitle || 'General'}</span>
      </div>

      <div className="grid gap-3">
        {slots.map((concept, idx) => {
          const colors = parseColorScheme(concept.colors)
          const imgData = generatedImages[idx]
          const generatedUrl = typeof imgData === 'string' ? imgData : imgData?.url
          const cleanUrl = typeof imgData === 'object' ? imgData?.cleanBackgroundUrl : undefined
          const hostImg = typeof imgData === 'object' ? imgData?.selectedHostImage : undefined
          const logoPos = typeof imgData === 'object' ? imgData?.logoPosition : undefined
          const currentRatio = (imgData as any)?.aspectRatio || selectedAspectRatio
          const isGenerating = generatingIdxs.has(idx) || pendingSlots.includes(idx)
          const job = generatedUrl ? undefined : jobFor(idx)

          return (
            <div
              key={idx}
              className="bg-violet-50 dark:bg-violet-500/10 border border-violet-200 dark:border-violet-500/20 rounded-xl p-3 sm:p-4 space-y-3 min-w-0 overflow-hidden"
            >
              {/* Header */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div className="flex items-center gap-2 shrink-0">
                  <span className="w-6 h-6 rounded-full bg-violet-500 text-white text-xs font-bold flex items-center justify-center">
                    {idx + 1}
                  </span>
                  <span className="text-xs font-semibold text-violet-700 dark:text-violet-300">
                    Concept {idx + 1}
                  </span>
                  {concept.style ? (
                    <span className="text-[10px] font-semibold text-sky-700 dark:text-sky-300 bg-sky-500/10 px-1.5 py-0.5 rounded border border-sky-500/20">
                      {STYLE_INFO[concept.style].badge}
                    </span>
                  ) : idx === 1 ? (
                    <span className="text-[10px] font-semibold text-orange-600 dark:text-orange-400 bg-orange-500/10 px-1.5 py-0.5 rounded border border-orange-500/20">
                      Bold · high CTR
                    </span>
                  ) : idx === 0 && thumbnails.length > 1 ? (
                    <span className="text-[10px] font-semibold text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 px-1.5 py-0.5 rounded border border-emerald-500/20">
                      Safe
                    </span>
                  ) : null}
                  <span className="text-[10px] text-violet-600 dark:text-violet-400 bg-violet-500/10 px-1.5 py-0.5 rounded border border-violet-500/20 font-mono">
                    {currentRatio}
                  </span>
                </div>

                {/* Generate Buttons */}
                <div className="flex items-center gap-2 flex-wrap w-full sm:w-auto">
                  <button
                    onClick={() => setModalState({ isOpen: true, concept, idx })}
                    disabled={isGenerating}
                    className="flex-1 sm:flex-initial text-center justify-center px-2.5 py-1.5 rounded-lg border border-violet-300 dark:border-violet-600/40 text-violet-700 dark:text-violet-300 hover:bg-violet-100 dark:hover:bg-violet-500/20 disabled:opacity-50 text-xs font-medium transition shrink-0"
                  >
                    Select Host & Logo
                  </button>

                  <button
                    onClick={() => handleGenerateImage(concept, idx)}
                    disabled={isGenerating}
                    className="flex-1 sm:flex-initial justify-center flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-700 disabled:bg-violet-400 text-white text-xs font-medium transition shadow-sm shrink-0"
                  >
                    {isGenerating ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>Generating...</span>
                      </>
                    ) : (
                      <>
                        <Sparkles className="w-3.5 h-3.5" />
                        <span>1-Click Generate</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              {/* Text Overlay */}
              <div>
                <label className="text-[10px] text-gray-500 dark:text-gray-400 font-medium uppercase tracking-wider">
                  {concept.style ? 'Style' : 'Headline Text'}
                </label>
                {concept.style ? (
                  <p className="text-xs text-gray-700 dark:text-gray-300 mt-0.5 leading-relaxed">
                    {STYLE_INFO[concept.style].about}
                    {imgData?.textOverlay ? <span className="block text-sm font-bold text-gray-900 dark:text-white uppercase">{imgData.textOverlay}</span> : null}
                  </p>
                ) : (
                  <div className="text-sm font-bold text-gray-900 dark:text-white mt-0.5 tracking-wide uppercase">
                    &ldquo;{concept.text}&rdquo;
                  </div>
                )}
                {(skipNotes[idx] || (job?.status === 'skipped' && job.note)) && (
                  <p className="text-xs text-amber-700 dark:text-amber-300 mt-1">{skipNotes[idx] || job?.note}</p>
                )}
                {job?.status === 'failed' && !isGenerating && (
                  <p className="text-xs text-amber-700 dark:text-amber-300 mt-1">This one didn’t finish. Press 1-Click Generate to try again.</p>
                )}
                {pendingSlots.includes(idx) && (
                  <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">Being made on the server. You can leave this chat and come back.</p>
                )}
                {!!imgData?.notes?.length && <p className="text-xs text-amber-700 dark:text-amber-300 mt-1">{imgData.notes.join(' ')}</p>}
              </div>

              {!!needsPhoto[idx]?.length && (
                <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-500/10 p-3 space-y-2">
                  <p className="text-xs text-amber-800 dark:text-amber-300">
                    This concept is waiting: no verified public photo found for {needsPhoto[idx].map((p) => p.name).join(' and ')}. Upload a clear photo below (or send it in the chat and say who it is), then press 1-Click Generate.
                  </p>
                  <button
                    type="button"
                    disabled={uploadingFor !== null || generatingIdxs.has(idx)}
                    onClick={() =>
                      void handleGenerateImage(concept, idx, { omitPeople: needsPhoto[idx].map((p) => p.name) })
                    }
                    className="text-xs font-semibold text-amber-900 dark:text-amber-200 underline underline-offset-2 disabled:opacity-50"
                  >
                    Make it without {needsPhoto[idx].map((p) => p.name).join(' and ')}
                  </button>
                  {needsPhoto[idx].map((person) => (
                    <label key={person.name} className="flex items-center gap-2 text-xs font-medium text-amber-900 dark:text-amber-200">
                      <span>Upload photo of {person.name}</span>
                      <input
                        type="file"
                        accept="image/png,image/jpeg,image/webp"
                        aria-label={'Upload photo of ' + person.name}
                        disabled={uploadingFor !== null}
                        onChange={(e) => {
                          const file = e.target.files?.[0]
                          if (file) void uploadPersonPhoto(concept, idx, person.name, file)
                        }}
                        className="text-xs"
                      />
                      {uploadingFor === person.name && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    </label>
                  ))}
                </div>
              )}

              {/* Generating skeleton — shows immediately during parallel auto-gen */}
              {isGenerating && !generatedUrl && (
                <div className="mt-3 space-y-2">
                  <label className="text-[10px] text-gray-500 dark:text-gray-400 font-medium uppercase tracking-wider flex items-center gap-1">
                    <Loader2 className="w-3 h-3 animate-spin text-violet-500" />
                    Generating {currentRatio} thumbnail…
                  </label>
                  <div className={`relative rounded-lg overflow-hidden border border-violet-300 dark:border-violet-600/40 bg-gray-100 dark:bg-gray-800 animate-pulse ${
                    currentRatio === '9:16' ? 'aspect-[9/16] max-w-[280px] mx-auto' : 'aspect-video'
                  }`} />
                </div>
              )}

              {/* Generated Image Preview if Available */}
              {generatedUrl && (
                <div className="mt-3 space-y-2">
                  <label className="text-[10px] text-gray-500 dark:text-gray-400 font-medium uppercase tracking-wider flex items-center justify-between">
                    <span>Generated AI Thumbnail Preview ({currentRatio})</span>
                    <a
                      href={formatAssetUrl(generatedUrl)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-violet-500 hover:underline flex items-center gap-1 text-[10px]"
                    >
                      <ExternalLink className="w-3 h-3" /> Full View
                    </a>
                  </label>
                  <div className={`relative rounded-lg overflow-hidden border border-violet-300 dark:border-violet-600/40 bg-black ${
                    currentRatio === '9:16' ? 'aspect-[9/16] max-w-[280px] mx-auto' : 'aspect-video'
                  }`}>
                    <img
                      src={formatAssetUrl(generatedUrl)}
                      alt={`Generated thumbnail concept ${idx + 1}`}
                      className="w-full h-full object-contain"
                    />
                  </div>
                </div>
              )}

              {/* LIVE badge switch (new-look Concept 1 and 2 only) */}
              {generatedUrl && imgData?.look === 'short' && imgData?.id && messageId && (
                <button
                  type="button"
                  onClick={() => void toggleLive(idx)}
                  disabled={liveBusy !== null}
                  aria-pressed={!!imgData.live}
                  className={`mr-2 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold transition disabled:opacity-50 ${
                    imgData.live
                      ? 'border-red-500 bg-red-600 text-white hover:bg-red-700'
                      : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'
                  }`}
                >
                  {liveBusy === idx ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <span className={`w-2 h-2 rounded-full ${imgData.live ? 'bg-white' : 'bg-red-500'}`} />}
                  {imgData.live ? 'LIVE badge: on' : 'LIVE badge: off'}
                </button>
              )}

              {/* Edit / Iterate button */}
              {generatedUrl && onEditImage && (
                <button
                  onClick={() => onEditImage(generatedUrl, cleanUrl, hostImg, currentRatio, concept.style ? imgData?.textOverlay || '' : concept.text, concept.visual, logoPos)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 text-xs font-medium transition"
                >
                  <Wand2 className="w-3.5 h-3.5" /> Edit / Iterate
                </button>
              )}

              {/* Visual Concept */}
              <div className={concept.style ? 'hidden' : undefined}>
                <label className="text-[10px] text-gray-500 dark:text-gray-400 font-medium uppercase tracking-wider">Visual Concept</label>
                <p className="text-xs text-gray-700 dark:text-gray-300 mt-1 leading-relaxed">{concept.visual}</p>
              </div>

              {/* Color Scheme */}
              {colors.length > 0 && (
                <div>
                  <label className="text-[10px] text-gray-500 dark:text-gray-400 font-medium uppercase tracking-wider flex items-center gap-1">
                    <Palette className="w-3 h-3" />
                    Color Scheme
                  </label>
                  <div className="flex items-center gap-2 mt-1.5">
                    {colors.map((color, i) => (
                      <div key={i} className="flex items-center gap-1.5">
                        <div className={`w-5 h-5 rounded-full ${getColorClass(color)} shadow-sm`} />
                        <span className="text-[10px] text-gray-500 dark:text-gray-400">{color}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>

      {modalState.concept && (
        <ThumbnailCustomizerModal
          isOpen={modalState.isOpen}
          onClose={() => setModalState({ isOpen: false, concept: null, idx: 0 })}
          conceptTitle={`Concept ${modalState.idx + 1}`}
          defaultText={modalState.concept.text}
          visualDescription={modalState.concept.visual}
          colors={modalState.concept.colors}
          initialAspectRatio={selectedAspectRatio}
          initialHostImage={generatedImages[modalState.idx]?.selectedHostImage || 'none'}
          threadId={activeThreadId || undefined}
          videoTitle={videoTitle || (activeThread?.title && activeThread.title !== 'New Thread' ? activeThread.title : undefined)}
          onConfirmGenerate={async (options) => {
            if (modalState.concept) {
              await handleGenerateImage(modalState.concept, modalState.idx, options)
            }
          }}
        />
      )}
    </div>
  )
}

