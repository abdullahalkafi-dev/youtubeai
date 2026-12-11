export type ThreadType = 'video' | 'standalone'
export type ThreadCategory = 'general' | 'script' | 'seo' | 'thumbnail' | 'image' | 'competitor' | 'trends' | 'ideas' | 'outline' | 'package'
export type ThreadStatus = 'active' | 'archived'

export interface ChatImage {
  id: string
  url: string
  cleanBackgroundUrl?: string
  prompt: string
  conceptTitle?: string
  textOverlay?: string
  visualDescription?: string
  selectedHostImage?: string
  logoPosition?: 'top-left' | 'top-right' | 'none'
  aspectRatio?: '16:9' | '9:16'
  mode?: 'thumbnail' | 'scene'
  isSceneImage?: boolean
  createdAt: string
}

export interface ChatSource {
  title: string
  url: string
  snippet?: string
}

export interface ChatAttachment {
  type: 'pdf' | 'image'
  url: string
  filename: string
  extractedText?: string
}

export type ImageJobs = Record<string, { title: string; status: 'queued' | 'running' | 'failed' | 'skipped'; note?: string }>

export interface Message {
  id: string
  _id?: string
  threadId: string
  role: 'user' | 'assistant'
  content: string
  createdAt: string
  metadata?: {
    category?: string
    /** Package skill at high confidence — auto-generates 2 thumbnails in parallel. */
    autoImages?: boolean
    /** The server makes this reply's thumbnails: one job per card until its image exists. */
    serverImages?: boolean
    imagesPending?: boolean
    imageJobs?: ImageJobs
    /** Footage-service job cutting real clips for this reply (shown by FootageCard under the message). */
    footageJob?: { id: string }
    /** Concepts stopped for a missing real-person photo (key concept_1, concept_2...), saved so a reload still says why. */
    waitingPhotos?: Record<string, { name: string; role: string }[]>
    runId?: string
    episodeId?: string
    executionVersion?: number
    artifactIds?: string[]
    runStatus?: string
    generatedSeo?: {
      title: string
      description: string
      tags: string[]
    }
    generatedScript?: string
    scriptId?: string
    /** Library id of the saved bullet script of a two-script message. */
    bulletScriptId?: string
    /** True when the message carries both the full script and the bullet script. */
    dualScript?: boolean
    thumbnailConcept?: string
    images?: ChatImage[]
    sources?: ChatSource[]
    attachments?: ChatAttachment[]
  }
}

export interface Thread {
  id: string
  channelId: string
  type: ThreadType
  title: string
  status: ThreadStatus
  videoId?: string
  videoTitle?: string
  videoThumbnail?: string
  summary?: string | null
  totalPromptTokens: number
  totalCompletionTokens: number
  totalCachedTokens: number
  messages: Message[]
  isGenerating?: boolean
  generatingSkill?: ThreadCategory | string
  generationStartedAt?: string
  createdAt: string
  updatedAt: string
}

export interface ThreadListItem {
  id: string
  channelId: string
  type: ThreadType
  title: string
  status: ThreadStatus
  videoId?: string
  videoTitle?: string
  videoThumbnail?: string
  summary?: string | null
  totalPromptTokens: number
  totalCompletionTokens: number
  totalCachedTokens: number
  messageCount: number
  isGenerating?: boolean
  generatingSkill?: ThreadCategory | string
  generationStartedAt?: string
  createdAt: string
  updatedAt: string
}

export type SendMessageResponse =
  | Message
  | { error: string; threadId: string; archived: true }

export interface StorySubject {
  id: string
  name: string
  role?: string
  searchQuery: string
  imageUrl?: string
  source?: 'wikipedia' | 'web' | 'upload'
  selected?: boolean
}
