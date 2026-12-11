import { RECOMMENDATION } from './studio/studio-router';
import { layoutZones, zonePrompt } from '../openai/thumbnail-layout';
import {
  Injectable,
  NotFoundException,
  Logger,
  forwardRef,
  Inject,
  Optional,
  BadRequestException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as fs from 'fs';
import * as path from 'path';
import { Channel, ChannelDocument } from '../mongo/schemas/channel.schema';
import {
  Thread,
  ThreadDocument,
  Message,
} from '../mongo/schemas/thread.schema';
import { User, UserDocument } from '../mongo/schemas/user.schema';
import { Video, VideoDocument } from '../mongo/schemas/video.schema';
import {
  TrendingTopic,
  TrendingTopicDocument,
} from '../mongo/schemas/trending-topic.schema';
import {
  AIOutputLog,
  AIOutputLogDocument,
} from '../mongo/schemas/ai-output-log.schema';
import { OpenAIService, TokenUsage } from '../openai/openai.service';
import { ThumbnailComposerService } from '../openai/thumbnail-composer.service';
import { SubjectReferenceService } from '../openai/subject-reference.service';
import { MinioService } from '../minio/minio.service';
import { ChromaService } from '../chroma/chroma.service';
import { PerformanceContextService } from '../youtube/performance-context.service';
import {
  LocalClip,
  LocalNewsService,
  LocalScenePack,
} from '../youtube/local-news.service';
import {
  VIDEO_AUTOPSY_SYSTEM_PROMPT,
  CHANNEL_DIAGNOSIS_SYSTEM_PROMPT,
  PUBLIC_VIDEO_SYSTEM_PROMPT,
} from '../openai/prompts/video-autopsy';
import { SkillRegistry } from './skills/skill-registry';
import { SkillContext } from './skills/skill.interface';
import {
  IntentClassifierService,
  AUTO_IMAGE_MIN_CONFIDENCE,
} from './intent-classifier.service';
import { CreateThreadDto, SendMessageDto } from './dto/chat.dto';
import { leanDoc, leanDocs } from '../common/utils/lean';
import {
  isOpenAiCreditsError,
  OPENAI_NO_CREDITS_CODE,
  OPENAI_NO_CREDITS_MESSAGE,
} from '../common/errors/openai-credits';
import { YOUTUBE_TITLE_MAX, capChatTitle } from '../openai/prompts/title-rules';
import {
  analyzeSpokenScript,
  closeScriptMarkers,
  sanitizeSpokenScript,
  splitLongRails,
} from '../openai/prompts/script-length';
import { TrendsService } from '../trends/trends.service';
import { ReelContextService } from './reel-context.service';
import {
  mayReplaceSystemPrompt,
  shouldSkipPerformanceLookup,
} from './script-guards';
import { BookMemoryService, recentBookChunkIds, topicAwareRequest } from './book-memory.service';
import { extractRecentTwists } from './twist';
import {
  BULLET_SCRIPT_SYSTEM_PROMPT,
  buildBulletScriptRequest,
  extractFactNote,
  scriptForBullets,
} from '../openai/prompts/bullet-script';
import {
  BULLET_SCRIPT_START,
  buildTwistBrief,
  personaEnabled,
} from '../openai/prompts/unique-persona';
import {
  DUAL_FORMAT_NOTE,
  buildRedoNote,
  bulletShape,
  extractBulletBlock,
  insertBulletBlock,
  isFullScript,
  isScriptRedo,
  latestScriptReply,
  originalScriptRequest,
  wantsBulletsOnly,
  wantsDualScript,
} from './dual-script';
import { FootageIntentService } from './footage-intent.service';
import { FootageJobsService } from './footage-jobs.service';
import { matchUploadedPhoto, recentChatUploads, uploadNamesOtherPerson } from './thumbnail-uploads';
import {
  asksToMakeImage,
  hasConceptBlock,
  needsConceptRescue,
  scrubImageRefusals,
} from './thumbnail-intent';
import { autoImageMetadata } from './thumbnail-concepts';
import { THUMBNAIL_MARKDOWN } from './studio/studio.prompts';
import { asksForLive, chosenHostFile, isLiveBroadcast, reactionHostFor, shortLookOn } from '../openai/prompts/thumbnail-look';
import { ThumbnailStyleService } from '../openai/thumbnail-styles/thumbnail-style.service';
import { NewsTag, STYLE_TITLES, ThumbnailStyleId, isThumbnailStyle, twoLines } from '../openai/thumbnail-styles/style-plan';
import { cleanRewordText, removeTextPrompt, rewordPrompt } from './thumbnail-reword';

const MAX_MESSAGES_BEFORE_SUMMARY = 30;
const THREAD_EXPIRY_DAYS = 7;

/** Auto-fired thumbnail generations currently running, keyed thread:message:concept. */
const THUMBNAIL_IN_FLIGHT = new Map<string, number>();
/** Longer than the slowest image (retries included): the lock is released as soon as the image is done. */
const THUMBNAIL_LOCK_MS = 12 * 60 * 1000;

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);
  private readonly modelName: string;

  constructor(
    @InjectModel(Thread.name)
    private readonly threadModel: Model<ThreadDocument>,
    @InjectModel(Channel.name)
    private readonly channelModel: Model<ChannelDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Video.name) private readonly videoModel: Model<VideoDocument>,
    @InjectModel(TrendingTopic.name)
    private readonly trendingTopicModel: Model<TrendingTopicDocument>,
    @InjectModel(AIOutputLog.name)
    private readonly aiOutputLogModel: Model<AIOutputLogDocument>,
    private readonly openaiService: OpenAIService,
    private readonly composerService: ThumbnailComposerService,
    private readonly subjectReferenceService: SubjectReferenceService,
    private readonly thumbnailStyleService: ThumbnailStyleService,
    private readonly minioService: MinioService,
    private readonly chromaService: ChromaService,
    private readonly skillRegistry: SkillRegistry,
    private readonly intentClassifier: IntentClassifierService,
    private readonly performanceContext: PerformanceContextService,
    private readonly localNewsService: LocalNewsService,
    @Optional()
    private readonly footageIntentService: FootageIntentService,
    @Optional()
    private readonly reelContext: ReelContextService,
    @Inject(forwardRef(() => TrendsService))
    private readonly trendsService: TrendsService,
    private readonly configService: ConfigService,
    @InjectModel('CreatorPreferences')
    private readonly creatorPreferencesModel: Model<any>,
    @Optional()
    private readonly bookMemory?: BookMemoryService,
    @Optional()
    private readonly footageJobs?: FootageJobsService,
  ) {
    this.modelName = this.configService.get<string>(
      'OPENAI_MODEL',
      'gpt-6.1-sol',
    );
  }

  async createThread(channelId: string, dto: CreateThreadDto) {
    let title = dto.title;
    let videoTitle: string | undefined;
    let videoThumbnail: string | undefined;

    // Auto-name from video title
    if (dto.type === 'video' && dto.videoId) {
      if (Types.ObjectId.isValid(dto.videoId)) {
        const video = await this.videoModel.findById(dto.videoId).lean();
        if (video) {
          videoTitle = video.youtubeTitle || video.title;
          videoThumbnail =
            video.thumbnailUrl || (video as any)?.thumbnails?.default?.url;
          if (!title) title = videoTitle?.slice(0, 50) || 'Video Thread';
        }
      }
    }

    // Default placeholder — will be auto-named after first message
    if (!title) {
      title = 'New Thread';
    }

    const thread = await this.threadModel.create({
      channelId: new Types.ObjectId(channelId),
      type: dto.type,
      title,
      videoId: dto.videoId,
      videoTitle: videoTitle || dto.title,
      videoThumbnail,
      status: 'active',
      messages: [],
    });
    return this.findById(thread._id.toString());
  }

  async findAll(channelId: string, includeArchived = false) {
    if (!Types.ObjectId.isValid(channelId)) {
      throw new NotFoundException(`Invalid channel ID: ${channelId}`);
    }
    const filter: any = { channelId: new Types.ObjectId(channelId) };
    if (!includeArchived) filter.status = 'active';
    const threads = await this.threadModel
      .find(filter)
      .select('-messages.embedding -messages.content -messages.metadata -messages.attachments')
      .sort({ updatedAt: -1 })
      .lean();
    return leanDocs(threads).map((t: any) => ({
      ...t,
      messageCount: Array.isArray(t.messages) ? t.messages.length : (t.messageCount || 0),
      messages: undefined,
    }));
  }

  async findByVideoId(channelId: string, videoId: string) {
    const thread = await this.threadModel
      .findOne({
        channelId: new Types.ObjectId(channelId),
        videoId: videoId,
        status: 'active',
      })
      .lean();
    return thread ? leanDoc(thread) : null;
  }

  async findById(id: string) {
    const thread = await this.threadModel
      .findById(new Types.ObjectId(id))
      .lean();
    if (!thread) throw new NotFoundException(`Thread ${id} not found`);

    // Self-healing: if thread was marked isGenerating but started > 3 mins ago, auto-clear zombie state
    if ((thread as any).isGenerating && (thread as any).generationStartedAt) {
      const elapsedMs =
        Date.now() - new Date((thread as any).generationStartedAt).getTime();
      if (elapsedMs > 180000) {
        await this.threadModel.findByIdAndUpdate(new Types.ObjectId(id), {
          $set: { isGenerating: false },
          $unset: { generatingSkill: 1, generationStartedAt: 1 },
        });
        (thread as any).isGenerating = false;
        delete (thread as any).generatingSkill;
        delete (thread as any).generationStartedAt;
      }
    }

    return leanDoc(thread);
  }

  async renameThread(id: string, title: string) {
    const updated = await this.threadModel
      .findByIdAndUpdate(
        new Types.ObjectId(id),
        { $set: { title } },
        { new: true },
      )
      .lean();
    if (!updated) throw new NotFoundException(`Thread ${id} not found`);
    return leanDoc(updated);
  }

  /**
   * Auto-name a thread from the first user message.
   * Only runs if title is still the default "New Thread" pattern.
   * Uses fast model with generous token limit, with an intelligent heuristic fallback.
   */
  async autoNameThread(
    threadId: string,
    firstUserMessage: string,
  ): Promise<string | void> {
    try {
      const thread = await this.threadModel.findById(threadId);
      if (!thread || (thread.title && thread.title !== 'New Thread')) return;

      // Direct extraction if message contains active script context
      const scriptMatch = firstUserMessage.match(
        /\[ACTIVE SCRIPT CONTEXT:\s*"([^"]+)"\]/i,
      );
      if (scriptMatch && scriptMatch[1]) {
        const cleanTitle = `Script: ${scriptMatch[1].trim().slice(0, 45)}`;
        await this.threadModel.findByIdAndUpdate(threadId, {
          $set: { title: cleanTitle },
        });
        this.logger.log(
          `Auto-named script thread ${threadId}: "${cleanTitle}"`,
        );
        return cleanTitle;
      }

      let cleanTitle = '';
      try {
        const generatedTitle = await this.openaiService.chatFast({
          systemPrompt:
            'Generate a concise, descriptive thread title (3 to 6 words maximum) for this user request. Return ONLY the plain text title, nothing else. No quotes, no markdown, no punctuation at the end.',
          userMessage: firstUserMessage,
          temperature: 0.3,
          maxCompletionTokens: 150,
        });

        cleanTitle = (generatedTitle || '')
          .replace(/^["'#*`]+|["'#*`]+$/g, '')
          .replace(/[\r\n]+/g, ' ')
          .trim()
          .slice(0, 50);
      } catch (err: any) {
        this.logger.warn(
          `OpenAI auto-name failed for thread ${threadId}: ${err.message}`,
        );
      }

      // Intelligent fallback if OpenAI call returns empty or fails
      if (!cleanTitle || cleanTitle.length < 2) {
        const words = (firstUserMessage || '')
          .replace(/[\r\n]+/g, ' ')
          .replace(/[#*`_~[\]()]/g, '')
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 6);
        cleanTitle = words.join(' ').slice(0, 45);
      }

      if (cleanTitle && cleanTitle.length > 0) {
        await this.threadModel.findByIdAndUpdate(threadId, {
          $set: { title: cleanTitle },
        });
        this.logger.log(`Auto-named thread ${threadId}: "${cleanTitle}"`);
        return cleanTitle;
      }
    } catch (error) {
      this.logger.warn(
        `Auto-name failed for thread ${threadId}: ${error.message}`,
      );
    }
  }

  async sendMessage(threadId: string, dto: SendMessageDto) {
    const thread = await this.threadModel.findById(threadId);
    if (!thread) throw new NotFoundException(`Thread ${threadId} not found`);

    const health = await this.checkThreadHealth(thread);
    if (!health.ok) throw new BadRequestException(health.error);

    // Auto-name from first user message (background, non-blocking)
    this.handleFirstMessage(threadId, thread, dto.content);

    // Save user message atomically — persists even if OpenAI call fails
    const userMsg = {
      role: 'user' as const,
      content: dto.content,
      createdAt: new Date(),
    };
    await this.threadModel.findByIdAndUpdate(threadId, {
      $push: { messages: userMsg },
    });

    // Re-load thread to get the updated messages array (includes the user message we just saved)
    const updatedThread = await this.threadModel.findById(threadId);
    if (!updatedThread)
      throw new NotFoundException(`Thread ${threadId} not found`);

    // Extract actual user prompt if prepended with injected active script context
    const cleanUserPrompt = dto.content
      .replace(/^\[ACTIVE SCRIPT CONTEXT:[\s\S]*?\[USER REQUEST\]\s*/i, '')
      .trim();

    // Find previous assistant message for dynamic A/B/C/D menu option resolution
    const prevAssistantMsg = updatedThread.messages
      .slice(0, -1)
      .reverse()
      .find((m) => m.role === 'assistant')?.content;

    // Resolve skill: always-LLM intent routing (fast-paths + regex fallback inside)
    const intentResult = await this.intentClassifier.classify({
      message: cleanUserPrompt || dto.content,
      previousAssistantMessage: prevAssistantMsg,
    });
    const detectedIntent = intentResult.intent;
    const packageMode = intentResult.mode;
    // Auto-fire images for confident package/thumbnail asks (0.6 fast-path
    // replies stay below the 0.8 gate so follow-ups never burn credits).
    const autoImages =
      ((detectedIntent === 'package' || detectedIntent === 'thumbnail') &&
        intentResult.confidence >= AUTO_IMAGE_MIN_CONFIDENCE) ||
      // "script and thumbnails" routes to the script skill, but the client still
      // asked for thumbnails: whenever the reply offers the pair, generate both.
      explicitlyAsksForThumbnails(dto.content);

    // Bidirectional override: if user clearly asks for a specific skill (non-general), override sticky tab
    const resolvedSkill =
      detectedIntent &&
      detectedIntent !== 'general' &&
      (!dto.skill || dto.skill === 'general' || detectedIntent !== dto.skill)
        ? detectedIntent
        : dto.skill || detectedIntent || 'general';

    // Get channel and skill
    const channel = await this.channelModel
      .findById(updatedThread.channelId)
      .lean();
    const skill = this.skillRegistry.get(resolvedSkill);

    // Auto-load context based on skill
    const skillContext = await skill.loadContext(
      updatedThread.channelId.toString(),
      updatedThread.videoId || undefined,
    );

    // RAG context
    const ragContext = await this.buildRagContext(dto.content, resolvedSkill, {
      topicHint: updatedThread.title,
      messages: updatedThread.messages,
    });

    // On-demand performance lookup (Analytics + local catalog) when asked about views / this video
    let performanceLookup = '';
    let analysisMode: 'autopsy' | 'diagnosis' | 'public' | undefined;
    let lookupThumbnailUrl: string | undefined;
    let lookupReferenceUrl: string | undefined;
    try {
      const q = cleanUserPrompt || dto.content;
      // A pasted script can mention "views" or "the video"; never look up an unrelated video for it.
      const uid = shouldSkipPerformanceLookup(resolvedSkill, q)
        ? undefined
        : channel?.userId?.toString();
      const cid = updatedThread.channelId.toString();
      if (uid && PerformanceContextService.isChannelDiagnosisQuery(q)) {
        analysisMode = 'diagnosis';
        const health = await this.performanceContext.buildChannelHealthBundle(
          uid,
          cid,
        );
        if (health?.text) performanceLookup = '\n\n' + health.text;
      } else if (
        uid &&
        (PerformanceContextService.isVideoAutopsyQuery(q) ||
          PerformanceContextService.isPerformanceQuery(q))
      ) {
        const lookup =
          await this.performanceContext.buildVideoPerformanceLookup(
            uid,
            cid,
            q,
            updatedThread.videoId || undefined,
          );
        if (lookup?.text) performanceLookup = '\n\n' + lookup.text;
        if (lookup?.thumbnailUrl) lookupThumbnailUrl = lookup.thumbnailUrl;
        if (lookup?.referenceThumbnailUrl)
          lookupReferenceUrl = lookup.referenceThumbnailUrl;
        if (lookup?.mode === 'public') analysisMode = 'public';
        else if (PerformanceContextService.isVideoAutopsyQuery(q))
          analysisMode = 'autopsy';
      } else if (uid && resolvedSkill === 'package' && packageMode === 'audit') {
        // Package AUDIT mode: always load the referenced video's performance +
        // current thumbnail (metrics for the diagnosis, no prompt swap).
        try {
          const lookup =
            await this.performanceContext.buildVideoPerformanceLookup(
              uid,
              cid,
              q,
              updatedThread.videoId || undefined,
            );
          if (lookup?.text) performanceLookup = '\n\n' + lookup.text;
          if (lookup?.thumbnailUrl) lookupThumbnailUrl = lookup.thumbnailUrl;
        } catch {
          /* optional */
        }
      }
    } catch (perfErr: any) {
      this.logger.warn(
        `Performance lookup skipped: ${perfErr?.message || perfErr}`,
      );
    }

    // The package skill owns its system prompt — autopsy/diagnosis prompt
    // swaps must never hijack a packaging ask (metrics stay via performanceLookup).
    // Script skills own theirs too: words inside a pasted script ("retention", "the video")
    // must never turn a script request into a video autopsy.
    if (!mayReplaceSystemPrompt(resolvedSkill)) {
      analysisMode = undefined;
    }

    // Build conversation history (last N messages)
    const allMessages = updatedThread.messages.map((m) => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    }));
    let contextMessages = allMessages;
    let summaryToPrepend = updatedThread.summary;

    if (allMessages.length > MAX_MESSAGES_BEFORE_SUMMARY) {
      if (!summaryToPrepend) {
        const summaryResult = await this.summarizeAndCompress(
          threadId.toString(),
          allMessages.slice(0, -5),
          channel || undefined,
        );
        summaryToPrepend = summaryResult.summary;
        await this.threadModel.findByIdAndUpdate(threadId, {
          $set: { summary: summaryToPrepend },
        });
      }
      contextMessages = [
        {
          role: 'user' as const,
          content: `[Previous conversation summary]\n${summaryToPrepend}`,
        },
        ...allMessages.slice(-5),
      ];
    }

    // Build STATIC system prompt (byte-identical across requests for caching)
    let systemPrompt = skill.buildSystemPrompt(channel || {}, skillContext);
    if (analysisMode === 'autopsy') {
      systemPrompt = VIDEO_AUTOPSY_SYSTEM_PROMPT;
    } else if (analysisMode === 'public') {
      systemPrompt = PUBLIC_VIDEO_SYSTEM_PROMPT;
    } else if (analysisMode === 'diagnosis') {
      systemPrompt = CHANNEL_DIAGNOSIS_SYSTEM_PROMPT;
    }

    // Build DYNAMIC context (goes in user message prefix, NOT system prompt)
    // Request-driven signals (competitor/duplicate asks) load BEFORE rendering — skill-agnostic.
    await this.skillRegistry.applyRequestDrivenContext(
      updatedThread.channelId.toString(),
      dto.content,
      skillContext,
    );
    // Reels Studio facts (read-only) when the question is about reels or campaigns.
    if (this.reelContext && ReelContextService.isReelQuery(dto.content)) {
      performanceLookup += await this.reelContext.build(
        updatedThread.channelId.toString(),
      );
    }
    let dynamicContext =
      this.skillRegistry.buildDynamicContext(channel || {}, skillContext) +
      ragContext +
      performanceLookup;

    // P1 package unity: when the SEO skill runs, the title must complete the
    // thumbnail's curiosity loop (75/25 rule). Fail-open: no thumbnail in this
    // thread → context identical to previous behaviour (zero regression risk).
    let seoThumbnailUrl: string | undefined;
    if (resolvedSkill === 'seo') {
      const thumb = this.extractLatestThumbnail(updatedThread.messages);
      const headline =
        thumb?.textOverlay ||
        this.extractThumbnailHeadline(updatedThread.messages);
      if (thumb || headline) {
        seoThumbnailUrl = thumb?.url;
        dynamicContext +=
          '\n\nTHUMBNAIL ALREADY DESIGNED' +
          (headline ? `: "${headline}"` : ' (image attached)') +
          ' — the title must complete this curiosity loop, not compete with it (assess the title and thumbnail together; no fixed click-attribution percentage is established). If the user explicitly asks for a different direction, follow the user.' +
          '\nAfter the ## Hashtags section, end your response with exactly one more line: **Package check:** [one sentence rating how well the title completes the thumbnail promise + one fix if they do not].';
      }
    }

    dynamicContext += await this.photoAvailabilityContext(
      updatedThread,
      dto.content,
      resolvedSkill,
    );

    // Unified Package mode — audit vs new-concept instructions for the package skill.
    if (resolvedSkill === 'package') {
      dynamicContext += this.buildPackageModeContext({
        packageMode,
        autoImages,
        skillContext,
        performanceLookup,
        lookupThumbnailUrl,
        messages: updatedThread.messages,
      });
    }

    // Detect if research is needed — BEFORE pack loading (topic packs auto-load
    // only for research-backed content requests).
    let needsResearch = this.detectNeedsResearch(
      dto.content,
      resolvedSkill,
      updatedThread.messages,
    );
    // Autopsy/diagnosis are metrics-first — skip web search noise
    if (analysisMode || resolvedSkill === 'analysis') {
      needsResearch = false;
    }
    // Package AUDIT = metrics-first (like analysis); package NEW = research-backed.
    if (resolvedSkill === 'package' && packageMode === 'audit') {
      needsResearch = false;
    }

    // Footage pack: local market pack preferred; marketless topic pack otherwise.
    const recentThreadText = this.buildRecentThreadText(contextMessages);
    const footagePack = await this.loadFootagePack(
      channel,
      dto.content,
      resolvedSkill,
      recentThreadText,
      needsResearch,
      (skillContext.trendingTopics || [])
        .map((t: any) => t?.title)
        .filter(Boolean),
      intentResult.footage === true,
    );
    if (footagePack) {
      this.logger.log(
        `Thread ${threadId}: Footage pack loaded (${footagePack.kind || 'local'}, ${footagePack.clips.length} clips)`,
      );
      dynamicContext += `\n\n${this.localNewsService.formatPack(footagePack)}`;
    }

    // Auto-lite refresh: if trends are stale/empty, refresh in background
    if (!this.areTrendsFresh(skillContext.trendingTopics)) {
      this.logger.log(
        `Thread ${threadId}: Stale trends, triggering lite refresh in background`,
      );
      this.trendsService
        .refreshTrendsLite(updatedThread.channelId.toString())
        .then((freshTopics) => {
          if (freshTopics.length > 0) {
            this.logger.log(
              `Lite refresh completed: ${freshTopics.length} new topics for channel ${updatedThread.channelId}`,
            );
          }
        })
        .catch((error) => {
          this.logger.warn(`Lite trends refresh failed: ${error.message}`);
        });
    }

    let aiResponse: { content: string; usage?: TokenUsage };
    let sources: any[] = [];

    if (needsResearch) {
      this.logger.log(
        `Thread ${threadId}: Research detected, using web search`,
      );
      const searchResult = await this.openaiService.chatWithSearch({
        userMessage: dto.content,
        systemPrompt: systemPrompt + '\n\n' + this.buildResearchProtocol(),
        dynamicContext,
        conversationHistory: contextMessages.slice(0, -1),
      });
      aiResponse = { content: searchResult.content, usage: searchResult.usage };
      sources = searchResult.sources;
    } else {
      const visionImages =
        analysisMode === 'autopsy'
          ? ([lookupThumbnailUrl, lookupReferenceUrl].filter(
              Boolean,
            ) as string[])
          : resolvedSkill === 'seo' && seoThumbnailUrl
            ? [seoThumbnailUrl]
            : resolvedSkill === 'package' && lookupThumbnailUrl
              ? [lookupThumbnailUrl]
              : [];
      const chatParams = {
        messages: [{ role: 'user' as const, content: dto.content }],
        channel: (channel || undefined) as any,
        // earlier "I can't render" replies are not shown to the model again (it copies them)
        conversationHistory: scrubImageRefusals(contextMessages.slice(0, -1)),
        threadId: threadId.toString(),
        systemPromptOverride: systemPrompt,
        dynamicContext,
        temperature: skill.getTemperature?.() ?? 0.7,
        // 12,000 cap (probed OK on gpt-5.6-terra) — ceiling, not a charge; fixes truncated packages
        maxCompletionTokens: 12000,
      };
      try {
        aiResponse = await this.openaiService.chat({
          ...chatParams,
          imageUrl: visionImages[0],
          imageUrls: visionImages.slice(1),
        });
      } catch (err: any) {
        if (!visionImages.length || isOpenAiCreditsError(err)) throw err;
        // Vision payload rejected (bad URL / model) → never lose the answer: retry text-only
        this.logger.warn(
          `Chat vision failed (${err?.message || err}) — retrying without images`,
        );
        aiResponse = await this.openaiService.chat(chatParams);
      }
    }

    // "generate thumbnail" must end in images, never in "I can't render images here".
    if (
      needsConceptRescue({
        explicitAsk: asksToMakeImage(dto.content),
        routedThumbnail:
          detectedIntent === 'thumbnail' && intentResult.confidence >= AUTO_IMAGE_MIN_CONFIDENCE,
        reply: aiResponse.content,
      })
    ) {
      const rescued = await this.rescueThumbnailReply({
        userText: dto.content,
        history: contextMessages.slice(0, -1),
        channel,
        threadId: threadId.toString(),
      });
      if (rescued) aiResponse = { content: rescued.content, usage: aiResponse.usage };
    }

    // Phase 3: backend-rendered clip list — server-appended so the model cannot
    // drop or invent clip IDs (inserted before the model's Sources section).
    const finalContent = this.capSavedTitle(
      this.cleanSavedScript(
        this.appendFootagePackBlock(aiResponse.content, footagePack),
        threadId,
      ),
      threadId,
    );

    // Save AI response atomically
    const assistantMessage: Message = {
      role: 'assistant',
      content: finalContent,
      metadata: {
        category: resolvedSkill,
        ...autoImageMetadata(autoImages, finalContent),
        ...(sources.length > 0 ? { sources } : {}),
      },
      createdAt: new Date(),
    };

    await this.threadModel.findByIdAndUpdate(threadId, {
      $push: { messages: assistantMessage },
      $set: { updatedAt: new Date() },
      $inc: {
        totalPromptTokens: aiResponse.usage?.promptTokens || 0,
        totalCompletionTokens: aiResponse.usage?.completionTokens || 0,
        totalCachedTokens: aiResponse.usage?.cachedTokens || 0,
      },
    });
    if (assistantMessage.metadata?.imagesPending) this.imageJobsListener?.();

    // Store in ChromaDB
    try {
      await this.chromaService.upsert(
        'chat_messages',
        `${threadId}_${updatedThread.messages.length + 1}`,
        `User: ${dto.content}\nAssistant: ${finalContent}`,
        {
          threadId: threadId.toString(),
          channelId: updatedThread.channelId.toString(),
          category: resolvedSkill,
        },
      );
    } catch {
      /* RAG optional */
    }

    // Log AI output
    await this.logAiOutput({
      channelId: updatedThread.channelId.toString(),
      operation: 'chat',
      threadId: threadId.toString(),
      inputSummary: dto.content.substring(0, 200),
      output: { content: finalContent },
      usage: aiResponse.usage,
    });

    return assistantMessage;
  }

  /** YouTube allows 100 characters: trim an over-long title line in a saved chat reply. */
  private capSavedTitle(content: string, threadId: string | Types.ObjectId): string {
    const { content: capped, changed } = capChatTitle(content);
    if (changed) this.logger.log(`Thread ${threadId}: trimmed a chat title over ${YOUTUBE_TITLE_MAX} characters`);
    return capped;
  }

  /**
   * Safety net for spoken scripts: strips the on-screen legal header, sub-labels, curiosity-reset
   * markers and leaked "verification references" lines, and logs scripts that run over the default budget.
   */
  private cleanSavedScript(content: string, threadId: string | Types.ObjectId): string {
    if (!content.includes('<!-- SCRIPT_START -->')) return content;
    // Close the script first so the footage block, sources and notes that follow it can never be
    // measured or shown as spoken lines; then clean it and break any line too long for one breath.
    const { content: sanitized, removed } = sanitizeSpokenScript(closeScriptMarkers(content));
    const cleaned = splitLongRails(sanitized);
    if (removed.length) {
      this.logger.warn(`Thread ${threadId}: removed ${removed.length} non-spoken script line(s): ${removed.join('; ').slice(0, 300)}`);
    }
    const shape = analyzeSpokenScript(cleaned);
    this.logger.log(
      `Thread ${threadId}: script ${shape.spokenWords} spoken words, ${shape.sections} sections, longest line ${shape.longestLineWords} words`,
    );
    return cleaned;
  }

  /**
   * Stream a message — returns an async generator that yields chunks.
   */
  async *streamMessage(
    threadId: string,
    dto: SendMessageDto,
    /** Set by the Stop button. Leaving the chat does not set it: the reply is still wanted. */
    control?: { stopped?: boolean },
  ): AsyncGenerator<{
    type: string;
    content?: string;
    messageId?: string;
    usage?: TokenUsage;
    title?: string;
    category?: string;
    autoImages?: boolean;
    serverImages?: boolean;
    imageJobs?: Record<string, any>;
    code?: string;
    finalContent?: string;
    footageJob?: { id: string };
  }> {
    const thread = await this.threadModel.findById(threadId);
    if (!thread) throw new NotFoundException(`Thread ${threadId} not found`);

    const health = await this.checkThreadHealth(thread);
    if (!health.ok) {
      yield { type: 'error', content: health.error };
      return;
    }

    // Auto-name from first user message (tracked promise)
    const autoNamePromise = this.handleFirstMessage(
      threadId,
      thread,
      dto.content,
    );

    // Save user message atomically — persists even if stream drops
    const userMsg = {
      role: 'user' as const,
      content: dto.content,
      createdAt: new Date(),
    };
    await this.threadModel.findByIdAndUpdate(threadId, {
      $push: { messages: userMsg },
    });

    // Re-load thread to get the updated messages array
    const updatedThread = await this.threadModel.findById(threadId);
    if (!updatedThread) {
      yield { type: 'error', content: 'Thread not found' };
      return;
    }

    // Extract actual user prompt if prepended with injected active script context
    const cleanUserPrompt = dto.content
      .replace(/^\[ACTIVE SCRIPT CONTEXT:[\s\S]*?\[USER REQUEST\]\s*/i, '')
      .trim();

    const prevAssistantMsg = updatedThread.messages
      ?.slice(0, -1)
      ?.reverse()
      ?.find((m) => m.role === 'assistant')?.content;

    // Resolve skill: always-LLM intent routing (deterministic fast-paths +
    // regex fallback inside), runs concurrently with the channel fetch below.
    const intentPromise = this.intentClassifier.classify({
      message: cleanUserPrompt || dto.content,
      previousAssistantMessage: prevAssistantMsg,
    });
    const channelPromise = this.channelModel
      .findById(updatedThread.channelId)
      .lean();
    const intentResult = await intentPromise;
    const detectedIntent = intentResult.intent;
    const packageMode = intentResult.mode;
    const intentConfidence = intentResult.confidence;
    // Auto image generation: only when the router is confident AND the ask is
    // a package or a thumbnail (per client spec: "when client asks for package
    // or thumbnail, generate the images auto in parallel"). Fast-path/menu/
    // iteration replies carry confidence 0.6 → below the 0.8 gate, so follow-ups
    // never silently burn image credits.
    const autoImages =
      ((detectedIntent === 'package' || detectedIntent === 'thumbnail') &&
        intentConfidence >= AUTO_IMAGE_MIN_CONFIDENCE) ||
      // "script and thumbnails" routes to the script skill, but the client still
      // asked for thumbnails: whenever the reply offers the pair, generate both.
      explicitlyAsksForThumbnails(dto.content);

    // Bidirectional override: if user clearly asks for a specific skill (non-general), override sticky tab
    const resolvedSkill =
      detectedIntent &&
      detectedIntent !== 'general' &&
      (!dto.skill || dto.skill === 'general' || detectedIntent !== dto.skill)
        ? detectedIntent
        : dto.skill || detectedIntent || 'general';

    // The client rejected the script just written ("this is whack, it's not Unique Mecca Audio"): the
    // answer is a new script on the same story, not a discussion, so research and footage are skipped
    // (the facts are already in this chat) and the book is searched with the ORIGINAL request, not his
    // complaint, which names the very memory he did not want.
    const earlierMessages = updatedThread.messages.slice(0, -1);
    const redoScript =
      resolvedSkill === 'script' && isScriptRedo(intentResult.redoScript, earlierMessages);
    // "write this up in bullets" on a chat that already has a script: the bullet card of THAT script,
    // straight from it (no new full script, no research, no book search).
    const bulletsOnly = wantsBulletsOnly({
      skill: resolvedSkill,
      userContent: cleanUserPrompt || dto.content,
      freshScript: intentResult.freshScript,
      redoScript,
      earlier: earlierMessages,
    });
    const priorScript = bulletsOnly ? latestScriptReply(earlierMessages) || '' : '';
    const originalRequest =
      redoScript || bulletsOnly ? originalScriptRequest(updatedThread.messages) : '';
    if (redoScript) this.logger.log(`Thread ${threadId}: client rejected the script, writing it again`);
    if (bulletsOnly) this.logger.log(`Thread ${threadId}: bullets asked for the script above, writing only the bullet card`);

    // Mark thread as actively generating with skill and timestamp
    await this.threadModel.findByIdAndUpdate(threadId, {
      $set: {
        isGenerating: true,
        generatingSkill: resolvedSkill,
        generationStartedAt: new Date(),
      },
    });

    // RAG context starts now and runs alongside the channel/skill context loading: the book recall
    // makes one small model call (about 5 s) that should not add to the wait.
    const ragSink: { bookChunkIds?: string[] } = {};
    const ragPromise = bulletsOnly
      ? Promise.resolve('')
      : this.buildRagContext(dto.content, resolvedSkill, {
          topicHint: updatedThread.title,
          messages: updatedThread.messages,
          sink: ragSink,
          bookRequest: redoScript ? originalRequest || undefined : undefined,
        }).catch(() => '');

    const channel = await channelPromise;
    const skill = this.skillRegistry.get(resolvedSkill);
    const skillContext = await skill.loadContext(
      updatedThread.channelId.toString(),
      updatedThread.videoId || undefined,
    );

    if (resolvedSkill === 'script' && personaEnabled() && BookMemoryService.enabled() && !bulletsOnly) {
      yield { type: 'status', content: 'Pulling a real memory from the book…' };
    }
    const ragContext = await ragPromise;

    // On-demand performance lookup for stream path
    let performanceLookup = '';
    let analysisMode: 'autopsy' | 'diagnosis' | 'public' | undefined;
    let lookupThumbnailUrl: string | undefined;
    let lookupReferenceUrl: string | undefined;
    try {
      const q = dto.content;
      // A pasted script can mention "views" or "the video"; never look up an unrelated video for it.
      const uid = shouldSkipPerformanceLookup(resolvedSkill, q)
        ? undefined
        : channel?.userId?.toString();
      const cid = updatedThread.channelId.toString();
      if (uid && PerformanceContextService.isChannelDiagnosisQuery(q)) {
        analysisMode = 'diagnosis';
        const health = await this.performanceContext.buildChannelHealthBundle(
          uid,
          cid,
        );
        if (health?.text) performanceLookup = '\n\n' + health.text;
      } else if (
        uid &&
        (PerformanceContextService.isVideoAutopsyQuery(q) ||
          PerformanceContextService.isPerformanceQuery(q))
      ) {
        if (PerformanceContextService.isVideoAutopsyQuery(q))
          analysisMode = 'autopsy';
        const lookup =
          await this.performanceContext.buildVideoPerformanceLookup(
            uid,
            cid,
            q,
            updatedThread.videoId || undefined,
          );
        if (lookup?.text) performanceLookup = '\n\n' + lookup.text;
        if (lookup?.thumbnailUrl) lookupThumbnailUrl = lookup.thumbnailUrl;
        if (lookup?.referenceThumbnailUrl)
          lookupReferenceUrl = lookup.referenceThumbnailUrl;
        if (lookup?.mode === 'public') analysisMode = 'public';
        else if (PerformanceContextService.isVideoAutopsyQuery(q))
          analysisMode = 'autopsy';
      } else if (uid && resolvedSkill === 'package' && packageMode === 'audit') {
        // Package AUDIT mode: always load the referenced video's performance +
        // current thumbnail so the diagnosis has metrics and the existing
        // packaging to critique. Never flips analysisMode — the package skill's
        // system prompt must stay in charge (no autopsy prompt swap).
        try {
          const lookup =
            await this.performanceContext.buildVideoPerformanceLookup(
              uid,
              cid,
              q,
              updatedThread.videoId || undefined,
            );
          if (lookup?.text) performanceLookup = '\n\n' + lookup.text;
          if (lookup?.thumbnailUrl) lookupThumbnailUrl = lookup.thumbnailUrl;
        } catch {
          /* optional */
        }
      }
    } catch {
      /* optional */
    }

    // The package skill owns its system prompt — autopsy/diagnosis prompt
    // swaps must never hijack a packaging ask (metrics stay via performanceLookup).
    // Script skills own theirs too: words inside a pasted script ("retention", "the video")
    // must never turn a script request into a video autopsy.
    if (!mayReplaceSystemPrompt(resolvedSkill)) {
      analysisMode = undefined;
    }

    // Build STATIC system prompt (byte-identical across requests for caching)
    let systemPrompt = skill.buildSystemPrompt(channel || {}, skillContext);
    if (analysisMode === 'autopsy') {
      systemPrompt = VIDEO_AUTOPSY_SYSTEM_PROMPT;
    } else if (analysisMode === 'public') {
      systemPrompt = PUBLIC_VIDEO_SYSTEM_PROMPT;
    } else if (analysisMode === 'diagnosis') {
      systemPrompt = CHANNEL_DIAGNOSIS_SYSTEM_PROMPT;
    }

    // Build DYNAMIC context (goes in user message prefix, NOT system prompt)
    // Request-driven signals (competitor/duplicate asks) load BEFORE rendering — skill-agnostic.
    await this.skillRegistry.applyRequestDrivenContext(
      updatedThread.channelId.toString(),
      dto.content,
      skillContext,
    );
    // Reels Studio facts (read-only) when the question is about reels or campaigns.
    if (this.reelContext && ReelContextService.isReelQuery(dto.content)) {
      performanceLookup += await this.reelContext.build(
        updatedThread.channelId.toString(),
      );
    }
    let dynamicContext =
      this.skillRegistry.buildDynamicContext(channel || {}, skillContext) +
      ragContext +
      performanceLookup;

    // P1 package unity: when the SEO skill runs, the title must complete the
    // thumbnail's curiosity loop (75/25 rule). Fail-open: no thumbnail in this
    // thread → context identical to previous behaviour (zero regression risk).
    let seoThumbnailUrl: string | undefined;
    if (resolvedSkill === 'seo') {
      const thumb = this.extractLatestThumbnail(updatedThread.messages);
      const headline =
        thumb?.textOverlay ||
        this.extractThumbnailHeadline(updatedThread.messages);
      if (thumb || headline) {
        seoThumbnailUrl = thumb?.url;
        dynamicContext +=
          '\n\nTHUMBNAIL ALREADY DESIGNED' +
          (headline ? `: "${headline}"` : ' (image attached)') +
          ' — the title must complete this curiosity loop, not compete with it (assess the title and thumbnail together; no fixed click-attribution percentage is established). If the user explicitly asks for a different direction, follow the user.' +
          '\nAfter the ## Hashtags section, end your response with exactly one more line: **Package check:** [one sentence rating how well the title completes the thumbnail promise + one fix if they do not].';
      }
    }

    dynamicContext += await this.photoAvailabilityContext(
      updatedThread,
      dto.content,
      resolvedSkill,
    );

    // Unified Package mode — audit vs new-concept instructions for the package skill.
    if (resolvedSkill === 'package') {
      dynamicContext += this.buildPackageModeContext({
        packageMode,
        autoImages,
        skillContext,
        performanceLookup,
        lookupThumbnailUrl,
        messages: updatedThread.messages,
      });
    }

    // Detect if research is needed — BEFORE pack loading (topic packs auto-load
    // only for research-backed content requests).
    let needsResearch = this.detectNeedsResearch(
      dto.content,
      resolvedSkill,
      updatedThread.messages,
    );
    if (analysisMode || resolvedSkill === 'analysis') {
      needsResearch = false;
    }
    // Package AUDIT = metrics-first (like analysis); package NEW = research-backed.
    if (resolvedSkill === 'package' && packageMode === 'audit') {
      needsResearch = false;
    }

    // Footage pack: local market pack preferred; marketless topic pack otherwise.
    if (redoScript || bulletsOnly) needsResearch = false;
    const recentThreadText = this.buildRecentThreadText(updatedThread.messages);
    const loadedPack = redoScript || bulletsOnly ? null : await this.loadFootagePack(
      channel,
      dto.content,
      resolvedSkill,
      recentThreadText,
      needsResearch,
      (skillContext.trendingTopics || [])
        .map((t: any) => t?.title)
        .filter(Boolean),
      intentResult.footage === true,
    );

    // Real clips: a footage ask also starts a footage-service job (find, download, cut, check). It runs for minutes;
    // the reply carries its id and the chat page shows the clips under this reply when they are ready.
    const footageJob =
      intentResult.footage === true && !redoScript && !bulletsOnly && this.footageJobs
        ? await this.footageJobs.start({
            ask: dto.content,
            context: recentThreadText,
            channelId: String(updatedThread.channelId),
            threadId: String(threadId),
          })
        : null;
    // With a clips job running, an empty quick pack would only say "nothing found" next to a card that is still searching.
    const footagePack =
      footageJob && loadedPack && !loadedPack.clips?.length && !loadedPack.brollClips?.length ? null : loadedPack;
    if (footagePack) {
      this.logger.log(
        `Thread ${threadId}: Footage pack loaded (${footagePack.kind || 'local'}, ${footagePack.clips.length} clips)`,
      );
      dynamicContext += `\n\n${this.localNewsService.formatPack(footagePack)}`;
    }
    if (footageJob) {
      dynamicContext +=
        '\n\nREAL CLIPS: the app is now finding, downloading, cutting and checking real clips for this ask. They appear under this reply by themselves in about 5 to 25 minutes, even if he leaves the chat. That search is still running, so never say nothing was found or that you could not find or verify clips. Answer what you can, then end with one short plain line that the clips are on the way. Do not invent clips, timestamps or links.';
    }

    // Build conversation history (last N messages)
    const allMessages = updatedThread.messages.map((m) => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    }));
    let contextMessages = allMessages;
    let summaryToPrepend = updatedThread.summary;

    if (allMessages.length > MAX_MESSAGES_BEFORE_SUMMARY) {
      if (!summaryToPrepend) {
        const summaryResult = await this.summarizeAndCompress(
          threadId.toString(),
          allMessages.slice(0, -5),
          channel || undefined,
        );
        summaryToPrepend = summaryResult.summary;
        await this.threadModel.findByIdAndUpdate(threadId, {
          $set: { summary: summaryToPrepend },
        });
      }
      contextMessages = [
        {
          role: 'user' as const,
          content: `[Previous conversation summary]\n${summaryToPrepend}`,
        },
        ...allMessages.slice(-5),
      ];
    }

    // earlier "I can't render" replies are not shown to the model again (it copies them)
    const conversationHistory = scrubImageRefusals(contextMessages.slice(0, -1));

    // The Unique twist (point 2) is a fixed slot with dynamic content: hand the writer a fresh
    // shape to lean toward and the earlier twists in this chat so it does not repeat itself.
    if (resolvedSkill === 'script' && personaEnabled()) {
      dynamicContext +=
        '\n\n' + buildTwistBrief(extractRecentTwists(updatedThread.messages));
    }

    // A fresh script request also gets the bullet version (written after the full script).
    const dualWanted =
      !bulletsOnly &&
      wantsDualScript({
        skill: resolvedSkill,
        userContent: cleanUserPrompt || dto.content,
        freshScript: redoScript ? true : intentResult.freshScript,
        earlierHasScript: latestScriptReply(earlierMessages) !== null,
      });
    if (dualWanted) dynamicContext += '\n\n' + DUAL_FORMAT_NOTE;
    if (redoScript) dynamicContext += '\n\n' + buildRedoNote(cleanUserPrompt || dto.content);
    // What the bullet writer reads as the client's request: after a rejection, the story he first asked
    // for plus his notes on the first version (his complaint alone says nothing about the story).
    const bulletRequest = redoScript
      ? `${originalRequest}\n\nHis notes on the first version: ${(cleanUserPrompt || dto.content).slice(0, 700)}`
      : bulletsOnly && originalRequest
        ? `${originalRequest}\n\nNow he asks: ${(cleanUserPrompt || dto.content).slice(0, 700)}`
        : cleanUserPrompt || dto.content;
    let bulletAttempted = false;
    // set when a refusing reply was rewritten as thumbnail concepts: the page must swap to the saved text
    let rescuedConcepts = false;
    let bulletBlock: string | null = null;
    // The full script finished streaming / the clip list is in / the whole tail is in place. They let
    // the save step finish the tail when the client leaves in the middle of it.
    let scriptStreamed = false;
    let packInserted = false;
    let tailDone = false;

    // Stream
    let fullContent = '';
    let finalUsage: TokenUsage | undefined;
    const addUsage = (usage?: TokenUsage) => {
      if (!usage) return;
      finalUsage = {
        promptTokens: (finalUsage?.promptTokens || 0) + usage.promptTokens,
        completionTokens: (finalUsage?.completionTokens || 0) + usage.completionTokens,
        cachedTokens: (finalUsage?.cachedTokens || 0) + usage.cachedTokens,
        cacheHitRate: usage.cacheHitRate,
      };
    };
    let sources: any[] = [];
    let savedThread: any = null;
    let imageMeta: ReturnType<typeof autoImageMetadata> = {};

    // Auto-lite refresh: if trends are stale/empty, refresh in background
    if (!this.areTrendsFresh(skillContext.trendingTopics)) {
      this.logger.log(
        `Thread ${threadId}: Stale trends, triggering lite refresh in background`,
      );
      this.trendsService
        .refreshTrendsLite(updatedThread.channelId.toString())
        .then(async (freshTopics) => {
          if (freshTopics.length > 0) {
            this.logger.log(
              `Lite refresh completed: ${freshTopics.length} new topics for channel ${updatedThread.channelId}`,
            );
          }
        })
        .catch((error) => {
          this.logger.warn(`Lite trends refresh failed: ${error.message}`);
        });
    }

    try {
      if (bulletsOnly) {
        // Only the bullet card, written from the script already in this chat.
        yield { type: 'status', content: 'Writing your bullet card from the script above…' };
        const out: { block: string | null; usage?: TokenUsage } = { block: null };
        try {
          for await (const piece of this.streamBulletScript({
            clientRequest: bulletRequest,
            reply: priorScript,
            threadId: threadId.toString(),
            out,
          })) {
            yield { type: 'chunk', content: piece };
          }
        } catch (error: any) {
          this.logger.warn(`Thread ${threadId}: bullet card failed (${error?.message || error})`);
        }
        addUsage(out.usage);
        if (!out.block) {
          yield { type: 'error', content: 'Could not write the bullet card this time. Please try again.' };
          return;
        }
        bulletBlock = out.block;
        bulletAttempted = true;
      } else if (needsResearch) {
        this.logger.log(
          `Thread ${threadId}: Research detected in stream, using web search`,
        );
        yield { type: 'status', content: 'Checking the latest facts on the web…' };
        try {
          for await (const chunk of this.openaiService.chatWithSearchStream({
            userMessage: dto.content,
            // The per-request context rides in the last user message so the system prompt and the
            // history stay identical between requests and the prompt cache can serve them.
            systemPrompt: systemPrompt + '\n\n' + this.buildResearchProtocol(),
            dynamicContext,
            conversationHistory,
          })) {
            if (chunk.chunk) {
              fullContent += chunk.chunk;
              yield { type: 'chunk', content: chunk.chunk };
            }
            if (chunk.sources) sources = chunk.sources;
            if (chunk.usage) finalUsage = chunk.usage;
          }
        } catch (error) {
          this.logger.warn(
            `Stream research error for thread ${threadId}: ${error.message}`,
          );
          if (isOpenAiCreditsError(error)) {
            yield {
              type: 'error',
              content: OPENAI_NO_CREDITS_MESSAGE,
              code: OPENAI_NO_CREDITS_CODE,
            };
            return;
          }
          yield {
            type: 'error',
            content: 'Stream interrupted. Please try again.',
          };
          return;
        }
      } else {
        const visionImages =
          analysisMode === 'autopsy'
            ? ([lookupThumbnailUrl, lookupReferenceUrl].filter(
                Boolean,
              ) as string[])
            : resolvedSkill === 'seo' && seoThumbnailUrl
              ? [seoThumbnailUrl]
              : resolvedSkill === 'package' && lookupThumbnailUrl
                ? [lookupThumbnailUrl]
                : [];
        const streamParams = {
          messages: [{ role: 'user' as const, content: dto.content }],
          channel: (channel || undefined) as any,
          conversationHistory,
          threadId: threadId.toString(),
          systemPromptOverride: systemPrompt,
          dynamicContext,
          temperature: skill.getTemperature?.() ?? 0.7,
          // 12,000 cap (probed OK on gpt-5.6-terra) — ceiling, not a charge; fixes truncated packages
          maxCompletionTokens: 12000,
        };
        // Attempt 1 with vision (autopsy pair or SEO thumbnail); on vision
        // failure retry text-only so the answer is never lost to a bad image.
        const attempts = visionImages.length ? [true, false] : [true];
        for (const withImages of attempts) {
          const checkpoint = fullContent.length;
          try {
            for await (const chunk of this.openaiService.chatStream({
              ...streamParams,
              ...(withImages && visionImages.length
                ? {
                    imageUrl: visionImages[0],
                    imageUrls: visionImages.slice(1),
                  }
                : {}),
            })) {
              if (chunk.chunk) {
                fullContent += chunk.chunk;
                yield { type: 'chunk', content: chunk.chunk };
              }
              if (chunk.usage) finalUsage = chunk.usage;
            }
            break; // streamed cleanly
          } catch (error: any) {
            // Drop any partial text from the failed attempt before retrying
            fullContent = fullContent.slice(0, checkpoint);
            if (isOpenAiCreditsError(error)) {
              yield {
                type: 'error',
                content: OPENAI_NO_CREDITS_MESSAGE,
                code: OPENAI_NO_CREDITS_CODE,
              };
              return;
            }
            if (withImages && visionImages.length) {
              this.logger.warn(
                `Stream vision failed (${error?.message || error}) — retrying without images`,
              );
              continue;
            }
            this.logger.warn(
              `Stream error for thread ${threadId}: ${error?.message || error}`,
            );
            yield {
              type: 'error',
              content: 'Stream interrupted. Please try again.',
            };
            return;
          }
        }
      }

      // "generate thumbnail" must end in images, never in "I can't render images here". The refusing
      // text was already streamed; the rewrite replaces it (the done event carries the saved text).
      if (
        needsConceptRescue({
          explicitAsk: asksToMakeImage(dto.content),
          routedThumbnail: detectedIntent === 'thumbnail' && intentConfidence >= AUTO_IMAGE_MIN_CONFIDENCE,
          reply: fullContent,
        })
      ) {
        const rescued = await this.rescueThumbnailReply({
          userText: dto.content,
          history: conversationHistory,
          channel,
          threadId: threadId.toString(),
        });
        if (rescued) {
          fullContent = rescued.content;
          rescuedConcepts = true;
        }
      }

      // Second script: the bullet version of the same episode, in the same message. It runs only
      // for a fresh script request that produced a real full script; any failure leaves the full
      // script exactly as it would have been (the bullet script is purely additive).
      scriptStreamed = true;
      if (dualWanted && isFullScript(fullContent)) {
        bulletAttempted = true;
        const out: { block: string | null; usage?: TokenUsage } = { block: null };
        yield { type: 'chunk', content: '\n\n' };
        try {
          for await (const piece of this.streamBulletScript({
            clientRequest: bulletRequest,
            reply: fullContent,
            threadId: threadId.toString(),
            out,
          })) {
            yield { type: 'chunk', content: piece };
          }
        } catch (error: any) {
          this.logger.warn(
            `Thread ${threadId}: bullet script failed (${error?.message || error}); keeping the full script only`,
          );
        }
        bulletBlock = out.block;
        addUsage(out.usage);
        if (!bulletBlock) {
          this.logger.warn(`Thread ${threadId}: bullet script was not usable; saving the full script only`);
        }
      }

      // Phase 3: backend clip list — server-appended (model can't drop/invent IDs),
      // streamed as a final chunk so the live view updates before 'done'.
      const packBlock = this.buildFootagePackBlock(footagePack);
      if (packBlock) {
        fullContent = this.insertFootagePackBlock(fullContent, packBlock);
        packInserted = true;
        // the saved text puts a blank line before the block; the live view needs the same, or the heading sticks to the last line
        yield { type: 'chunk', content: `\n\n${packBlock}` };
      }
      packInserted = true;
      // Inserted after the footage block so no heading match can ever land inside it, and placed
      // right after the full script so the two script cards sit together.
      if (bulletBlock) {
        fullContent = bulletsOnly ? bulletBlock : insertBulletBlock(fullContent, bulletBlock);
      }
      tailDone = true;
    } finally {
      // The client left (opened another chat, closed the tab, lost the connection) after the full
      // script was done but before the rest was written. Nobody is listening any more, but the second
      // script is part of the answer, so finish it here instead of saving half a reply. The chat's
      // recovery polling shows it when the client comes back.
      if (dualWanted && scriptStreamed && !tailDone && !control?.stopped && isFullScript(fullContent)) {
        if (!bulletBlock) {
          const out: { block: string | null; usage?: TokenUsage } = { block: null };
          try {
            for await (const _piece of this.streamBulletScript({
              clientRequest: bulletRequest,
              reply: fullContent,
              threadId: threadId.toString(),
              out,
            })) {
              // nobody is listening: the checked block comes back through `out`
            }
            bulletBlock = out.block;
            addUsage(out.usage);
          } catch (error: any) {
            this.logger.warn(
              `Thread ${threadId}: bullet script failed after the client left (${error?.message || error}); keeping the full script only`,
            );
          }
          this.logger.log(
            `Thread ${threadId}: client left during the bullet script; finished it on the server (${bulletBlock ? 'saved' : 'not usable'})`,
          );
        }
        if (!packInserted) {
          const packBlock = this.buildFootagePackBlock(footagePack);
          if (packBlock) fullContent = this.insertFootagePackBlock(fullContent, packBlock);
          packInserted = true;
        }
        if (bulletBlock && !fullContent.includes(BULLET_SCRIPT_START)) {
          fullContent = insertBulletBlock(fullContent, bulletBlock);
        }
        tailDone = true;
      }
      // Save response atomically — GUARANTEED to execute even on client abort/disconnect
      if (fullContent && fullContent.trim().length > 0) {
        fullContent = this.capSavedTitle(this.cleanSavedScript(fullContent, threadId), threadId);
        try {
          // A stopped reply asks for nothing more: its cards keep their 1-Click buttons.
          imageMeta = control?.stopped ? {} : autoImageMetadata(autoImages, fullContent);
          const assistantMessage: Message = {
            role: 'assistant',
            content: fullContent,
            metadata: {
              category: resolvedSkill,
              // The thumbnails this reply promised: the server makes them (see thumbnail-auto.service).
              ...imageMeta,
              ...(sources.length > 0 ? { sources } : {}),
              // Both scripts live in this one message (the client saves each independently).
              ...(fullContent.includes(BULLET_SCRIPT_START) ? { dualScript: true } : {}),
              // Book moments used, so the next script in this chat can pick different ones.
              ...(ragSink.bookChunkIds?.length ? { bookChunkIds: ragSink.bookChunkIds } : {}),
              // The footage-service job cutting real clips for this ask (shown under the reply).
              ...(footageJob ? { footageJob } : {}),
            },
            createdAt: new Date(),
          };

          const updateOps: any = {
            $push: { messages: assistantMessage },
            $set: {
              updatedAt: new Date(),
              isGenerating: false,
            },
            $unset: {
              generatingSkill: 1,
              generationStartedAt: 1,
            },
          };
          if (finalUsage) {
            updateOps.$inc = {
              totalPromptTokens: finalUsage.promptTokens || 0,
              totalCompletionTokens: finalUsage.completionTokens || 0,
              totalCachedTokens: finalUsage.cachedTokens || 0,
            };
          }

          // Ensure auto-naming has finished so savedThread reflects updated title
          try {
            await autoNamePromise;
          } catch {
            /* auto-naming optional */
          }

          savedThread = await this.threadModel.findByIdAndUpdate(
            threadId,
            updateOps,
            { new: true },
          );
          if ('imagesPending' in imageMeta) this.imageJobsListener?.();

          // Store in ChromaDB
          try {
            await this.chromaService.upsert(
              'chat_messages',
              `${threadId}_${(updatedThread?.messages?.length || 0) + 1}`,
              `User: ${dto.content}\nAssistant: ${fullContent}`,
              {
                threadId: threadId.toString(),
                channelId: updatedThread.channelId.toString(),
                category: resolvedSkill,
              },
            );
          } catch {
            /* RAG optional */
          }

          // Log AI output
          await this.logAiOutput({
            channelId: updatedThread.channelId.toString(),
            operation: 'chat_stream',
            threadId: threadId.toString(),
            inputSummary: dto.content.substring(0, 200),
            output: { content: fullContent },
            usage: finalUsage,
          });
        } catch (saveError: any) {
          this.logger.error(
            `Failed to persist stream message to DB: ${saveError.message}`,
          );
          await this.threadModel.findByIdAndUpdate(threadId, {
            $set: { isGenerating: false },
            $unset: { generatingSkill: 1, generationStartedAt: 1 },
          });
        }
      } else {
        // Stream completed with empty content or aborted early
        await this.threadModel.findByIdAndUpdate(threadId, {
          $set: { isGenerating: false },
          $unset: { generatingSkill: 1, generationStartedAt: 1 },
        });
      }
    }

    if (savedThread) {
      const lastMsgId =
        savedThread?.messages?.[
          savedThread.messages.length - 1
        ]?._id?.toString();
      yield {
        type: 'done',
        messageId: lastMsgId,
        usage: finalUsage,
        title: savedThread.title,
        category: resolvedSkill,
        // exactly what was saved on the message, so the live view shows the same state as a reload
        ...imageMeta,
        ...(footageJob ? { footageJob } : {}),
        // The live view streamed the bullet script after the full script's footage and notes; send the
        // saved order so the two script cards sit together exactly as they will after a reload.
        ...(bulletAttempted || rescuedConcepts ? { finalContent: fullContent } : {}),
      };
    }
  }

  /**
   * Writes the bullet version of a finished full script. It is its own small call: the bullet writer's
   * own system prompt (the client's story-flow directives) and one message holding his request, the
   * verified facts and the finished script, so the chat history and the full script's line rules
   * (short stop-start lines) cannot leak into the bullets. Yields the raw text as it is written; the
   * checked block and token usage come back through `params.out`.
   */
  private async *streamBulletScript(params: {
    clientRequest: string;
    /** The whole reply so far: the full script plus the fact-check note after it. */
    reply: string;
    threadId: string;
    out: { block: string | null; usage?: TokenUsage };
  }): AsyncGenerator<string> {
    let raw = '';
    for await (const chunk of this.openaiService.chatStream({
      messages: [
        {
          role: 'user',
          content: buildBulletScriptRequest({
            clientRequest: params.clientRequest,
            fullScript: scriptForBullets(params.reply),
            facts: extractFactNote(params.reply),
          }),
        },
      ],
      threadId: params.threadId,
      systemPromptOverride: BULLET_SCRIPT_SYSTEM_PROMPT,
      temperature: 0.7,
      maxCompletionTokens: 9000,
    })) {
      if (chunk.chunk) {
        raw += chunk.chunk;
        yield chunk.chunk;
      }
      if (chunk.usage) params.out.usage = chunk.usage;
    }
    params.out.block = extractBulletBlock(raw);
    if (params.out.block) {
      const shape = bulletShape(params.out.block);
      this.logger.log(
        `Thread ${params.threadId}: bullet card ${shape.words} words, ${shape.bullets} bullets in ${shape.sections} sections, ${Math.round(shape.continuedShare * 100)}% of lines carry the thought on`,
      );
    }
  }

  async archiveThread(id: string, reason: string) {
    await this.threadModel.findByIdAndUpdate(id, {
      $set: { status: 'archived' },
    });
    this.logger.log(`Thread ${id} archived: ${reason}`);
  }

  async archiveManual(id: string) {
    await this.findById(id);
    await this.archiveThread(id, 'manual');
    return { success: true, threadId: id };
  }

  async remove(id: string) {
    const thread = await this.findById(id);

    // Clean up ChromaDB vectors for this thread
    try {
      await this.chromaService.deleteByMetadata('chat_messages', {
        threadId: id,
      });
    } catch (error) {
      this.logger.warn(
        `Failed to clean ChromaDB for thread ${id}: ${error.message}`,
      );
    }

    const removed = await this.threadModel
      .findByIdAndDelete(new Types.ObjectId(id))
      .lean();
    return leanDoc(removed);
  }

  async deleteMessage(threadId: string, messageId: string) {
    const rawId =
      typeof messageId === 'string' ? messageId : String(messageId || '');
    if (!rawId || !Types.ObjectId.isValid(rawId)) {
      throw new BadRequestException(`Invalid message ID format: ${rawId}`);
    }

    const thread = await this.threadModel.findById(threadId);
    if (!thread) throw new NotFoundException(`Thread ${threadId} not found`);

    const msgIndex = thread.messages.findIndex(
      (m) => m._id?.toString() === rawId || (m as any).id === rawId,
    );
    if (msgIndex === -1)
      throw new NotFoundException(`Message ${rawId} not found`);

    // Best-effort cleanup: if it's an assistant message with generated images, delete from MinIO
    const msg = thread.messages[msgIndex];
    if (msg.role === 'assistant' && msg.metadata?.images) {
      for (const img of msg.metadata.images) {
        try {
          const key = img.url.includes('/thumbnails/')
            ? img.url.split('/thumbnails/')[1]
            : img.url.split('/api/assets/minio/')[1];
          if (key) {
            await this.minioService.deleteFile(decodeURIComponent(key));
          }
        } catch {
          /* best effort */
        }
      }
    }

    await this.threadModel.findByIdAndUpdate(threadId, {
      $pull: { messages: { _id: new Types.ObjectId(rawId) } },
    });

    return { success: true, threadId, messageId: rawId };
  }

  private async summarizeAndCompress(
    threadId: string,
    messages: Array<{ role: 'user' | 'assistant'; content: string }>,
    channel?: any,
  ): Promise<{ summary: string }> {
    const result = await this.openaiService.summarizeConversation({
      messages,
      channel,
    });
    await this.logAiOutput({
      channelId: '',
      operation: 'summarize',
      threadId,
      inputSummary: `Summarizing ${messages.length} messages`,
      output: { summary: result.summary },
      usage: result.usage,
    });
    return { summary: result.summary };
  }

  private async logAiOutput(params: {
    channelId: string;
    operation: string;
    threadId?: string;
    videoId?: string;
    inputSummary: string;
    output: any;
    usage?: TokenUsage;
  }) {
    try {
      await this.aiOutputLogModel.create({
        channelId: params.channelId,
        operation: params.operation,
        threadId: params.threadId,
        videoId: params.videoId,
        inputSummary: params.inputSummary,
        output: params.output,
        promptTokens: params.usage?.promptTokens || 0,
        completionTokens: params.usage?.completionTokens || 0,
        cachedTokens: params.usage?.cachedTokens || 0,
        cacheHitRate: params.usage?.cacheHitRate || 0,
        model: this.modelName,
      });
    } catch (error) {
      this.logger.error(`Failed to log AI output: ${error.message}`);
    }
  }

  async uploadAssetOnly(
    threadId: string,
    file: Express.Multer.File,
  ): Promise<{ url: string; filename: string }> {
    const thread = await this.threadModel.findById(threadId);
    if (!thread) throw new NotFoundException(`Thread ${threadId} not found`);

    const channelId = thread.channelId.toString();
    const safeFilename = file.originalname
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .substring(0, 100);
    const isMinioReady = await this.minioService
      .isAvailable()
      .catch(() => false);
    let url: string;

    if (isMinioReady) {
      try {
        const key = `uploads/${channelId}/${Date.now()}_${safeFilename}`;
        url = await this.minioService.uploadBuffer(
          key,
          file.buffer,
          file.mimetype,
        );
      } catch (err: any) {
        this.logger.warn(
          `MinIO upload failed in uploadAssetOnly (${err.message}), falling back to local...`,
        );
        const filename = `${Date.now()}_${safeFilename}`;
        const genDir = path.join(process.cwd(), 'src', 'assets', 'generated');
        if (!fs.existsSync(genDir)) fs.mkdirSync(genDir, { recursive: true });
        fs.writeFileSync(path.join(genDir, filename), file.buffer);
        url = `/api/assets/generated/${filename}`;
      }
    } else {
      const filename = `${Date.now()}_${safeFilename}`;
      const genDir = path.join(process.cwd(), 'src', 'assets', 'generated');
      if (!fs.existsSync(genDir)) fs.mkdirSync(genDir, { recursive: true });
      fs.writeFileSync(path.join(genDir, filename), file.buffer);
      url = `/api/assets/generated/${filename}`;
    }

    return { url, filename: safeFilename };
  }

  async handleFileUpload(
    threadId: string,
    file: Express.Multer.File,
    content?: string,
  ) {
    const thread = await this.threadModel.findById(threadId);
    if (!thread) throw new NotFoundException(`Thread ${threadId} not found`);

    const health = await this.checkThreadHealth(thread);
    if (!health.ok) return { error: health.error, threadId, archived: true };

    // Auto-name from first user message (background, non-blocking)
    this.handleFirstMessage(threadId, thread, content || file.originalname);

    const channel = await this.channelModel.findById(thread.channelId).lean();
    const channelId = thread.channelId.toString();

    // Sanitize filename to prevent path traversal
    const safeFilename = file.originalname
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .substring(0, 100);
    const key = `uploads/${channelId}/${Date.now()}_${safeFilename}`;
    const url = await this.minioService.uploadBuffer(
      key,
      file.buffer,
      file.mimetype,
    );

    let extractedText = '';
    const isPdf = file.mimetype === 'application/pdf';
    const isImage = file.mimetype.startsWith('image/');
    const isText =
      file.mimetype === 'text/plain' ||
      file.mimetype.includes('markdown') ||
      safeFilename.endsWith('.txt') ||
      safeFilename.endsWith('.md');

    if (isPdf) {
      try {
        const pdfParse = require('pdf-parse');
        const data = await pdfParse(file.buffer);
        extractedText = data.text.substring(0, 10000);
      } catch (error) {
        this.logger.warn(`PDF parse failed: ${error.message}`);
      }
    } else if (isText) {
      extractedText = file.buffer.toString('utf-8').substring(0, 10000);
    }

    // Build user message
    let userContent = content || '';
    if (isPdf && extractedText) {
      userContent += `\n\n[Uploaded PDF: ${safeFilename}]\n\n${extractedText}`;
    } else if (isText && extractedText) {
      userContent += `\n\n[Uploaded File: ${safeFilename}]\n\n${extractedText}`;
    } else if (isImage) {
      userContent += `\n\n[Image uploaded: ${safeFilename}]`;
    } else {
      userContent += `\n\n[File uploaded: ${safeFilename}]`;
    }

    // Save user message atomically
    const userMsg = {
      role: 'user' as const,
      content: userContent,
      metadata: {
        attachments: [
          {
            type: isPdf ? ('pdf' as const) : ('image' as const),
            url,
            filename: safeFilename,
            extractedText: isPdf ? extractedText : undefined,
          },
        ],
      },
      createdAt: new Date(),
    };
    await this.threadModel.findByIdAndUpdate(threadId, {
      $push: { messages: userMsg },
    });

    // Re-load thread for conversation history
    const updatedThread = await this.threadModel.findById(threadId);
    if (!updatedThread)
      throw new NotFoundException(`Thread ${threadId} not found`);

    // Resolve skill from user-provided content only (not PDF extracted text)
    // If no user text provided (pure file upload), default to 'general' skill
    const uploadIntent = content?.trim()
      ? await this.intentClassifier.classify({
          message: content,
          previousAssistantMessage:
            updatedThread.messages
              .slice(0, -1)
              .reverse()
              .find((m) => m.role === 'assistant')?.content,
        })
      : null;
    const resolvedSkill = uploadIntent ? uploadIntent.intent : 'general';
    // Same rule as a normal message: a confident package/thumbnail ask (or the client's own
    // "thumbnail" / "package" words) makes the two images automatically.
    const autoImages = uploadIntent
      ? shouldAutoGenerateImages(uploadIntent.intent, uploadIntent.confidence, content || '')
      : false;

    // Get AI response with RAG context
    const skill = this.skillRegistry.get(resolvedSkill);
    const skillContext = await skill.loadContext(
      channelId,
      updatedThread.videoId || undefined,
    );
    const systemPrompt = skill.buildSystemPrompt(channel || {}, skillContext);

    // RAG context
    const ragContext = await this.buildRagContext(userContent, resolvedSkill);

    if (content?.trim()) {
      await this.skillRegistry.applyRequestDrivenContext(
        channelId,
        content,
        skillContext,
      );
    }
    const dynamicContext =
      this.skillRegistry.buildDynamicContext(channel || {}, skillContext) +
      ragContext;
    // earlier "I can't render" replies are not shown to the model again (it copies them)
    const conversationHistory = scrubImageRefusals(
      updatedThread.messages.slice(0, -1).map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.content,
      })),
    );

    let aiResponse: { content: string; usage?: TokenUsage };

    if (isImage) {
      // Use base64 Data URL instead of presigned URL — OpenAI can't fetch internal Docker URLs
      const base64 = file.buffer.toString('base64');
      const dataUrl = `data:${file.mimetype};base64,${base64}`;
      aiResponse = await this.openaiService.chatWithVision({
        imageUrl: dataUrl,
        userMessage: userContent,
        systemPrompt,
        conversationHistory,
      });
    } else {
      aiResponse = await this.openaiService.chat({
        messages: [{ role: 'user', content: userContent }],
        channel: channel || undefined,
        conversationHistory,
        systemPromptOverride: systemPrompt,
        dynamicContext,
        temperature: skill.getTemperature?.() ?? 0.7,
      });
    }

    // "use this picture to make the thumbnail" / "generate thumbnail" must end in images, never in
    // "I can't render images here" (the Nov 25 chat: three refusals after two uploaded photos).
    let rescuedUpload = false;
    if (
      uploadIntent &&
      needsConceptRescue({
        explicitAsk: asksToMakeImage(content || ''),
        routedThumbnail:
          uploadIntent.intent === 'thumbnail' && uploadIntent.confidence >= AUTO_IMAGE_MIN_CONFIDENCE,
        reply: aiResponse.content,
      })
    ) {
      const rescued = await this.rescueThumbnailReply({
        userText: userContent,
        history: conversationHistory,
        channel,
        threadId: threadId.toString(),
      });
      if (rescued) {
        aiResponse = { content: rescued.content, usage: aiResponse.usage };
        rescuedUpload = true;
      }
    }

    // Save AI response atomically with token tracking
    const assistantMsg: Message = {
      role: 'assistant',
      content: aiResponse.content,
      metadata: {
        category: rescuedUpload ? 'thumbnail' : resolvedSkill,
        ...autoImageMetadata(autoImages || rescuedUpload, aiResponse.content),
      },
      createdAt: new Date(),
    };

    await this.threadModel.findByIdAndUpdate(threadId, {
      $push: { messages: assistantMsg },
      $set: { updatedAt: new Date() },
      $inc: {
        totalPromptTokens: aiResponse.usage?.promptTokens || 0,
        totalCompletionTokens: aiResponse.usage?.completionTokens || 0,
        totalCachedTokens: aiResponse.usage?.cachedTokens || 0,
      },
    });
    if (assistantMsg.metadata?.imagesPending) this.imageJobsListener?.();

    // Store in ChromaDB
    try {
      await this.chromaService.upsert(
        'chat_messages',
        `${threadId}_${updatedThread.messages.length + 1}`,
        `User: ${userContent}\nAssistant: ${aiResponse.content}`,
        { threadId: threadId.toString(), channelId, category: resolvedSkill },
      );
    } catch {
      /* RAG optional */
    }

    // Log AI output
    await this.logAiOutput({
      channelId,
      operation: 'chat_upload',
      threadId: threadId.toString(),
      inputSummary: userContent.substring(0, 200),
      output: { content: aiResponse.content },
      usage: aiResponse.usage,
    });

    return {
      ...assistantMsg,
      url,
      userMessage: userMsg,
      metadata: {
        ...assistantMsg.metadata,
        attachments: userMsg.metadata.attachments,
      },
    };
  }

  // ─── Shared helpers ─────────────────────────────────────────────────

  /**
   * Check if thread is active and not expired.
   * Returns { ok: true } or { ok: false, error: string }.
   */
  private async checkThreadHealth(
    thread: ThreadDocument,
  ): Promise<{ ok: boolean; error?: string }> {
    if (thread.status === 'archived') {
      return {
        ok: false,
        error: 'This thread has been archived. Start a new conversation.',
      };
    }
    const daysSinceUpdate = Math.floor(
      (Date.now() -
        (thread.updatedAt?.getTime() ||
          thread.createdAt?.getTime() ||
          Date.now())) /
        (1000 * 60 * 60 * 24),
    );
    if (daysSinceUpdate >= THREAD_EXPIRY_DAYS) {
      await this.archiveThread(thread._id.toString(), 'expired_inactivity');
      return {
        ok: false,
        error:
          'This thread expired due to inactivity. Start a new conversation.',
      };
    }
    return { ok: true };
  }

  /**
   * Handle first-message auto-naming (returns promise).
   */
  private handleFirstMessage(
    threadId: string,
    thread: ThreadDocument,
    content: string,
  ): Promise<string | void> {
    const userMessageCount = thread.messages.filter(
      (m) => m.role === 'user',
    ).length;
    if (
      userMessageCount === 0 &&
      (!thread.title || thread.title === 'New Thread')
    ) {
      return this.autoNameThread(threadId, content);
    }
    return Promise.resolve();
  }

  /**
   * Build RAG context from ChromaDB — chat messages, SEO patterns, video metadata, and book passages.
   */
  private async buildRagContext(
    content: string,
    resolvedSkill: string,
    opts: {
      /** Thread title / topic, so a short follow-up ("make it harder") still recalls the right moments. */
      topicHint?: string;
      /** Earlier messages of the thread, used to avoid repeating the same book moments. */
      messages?: Array<{ role: string; content?: string; metadata?: any }>;
      /** Receives the book chunk ids used, to be remembered on the saved message. */
      sink?: { bookChunkIds?: string[] };
      /** Searches the book with this request instead of `content` (a rejected script is redone from the request that made it). */
      bookRequest?: string;
    } = {},
  ): Promise<string> {
    let ragContext = '';
    try {
      const [chatResults, seoResults, videoResults] = await Promise.all([
        this.chromaService.query('chat_messages', content, 3),
        this.chromaService.query('seo_suggestions', content, 2),
        this.chromaService.query('video_metadata', content, 2),
      ]);
      const allResults = [
        ...chatResults,
        ...seoResults,
        ...videoResults,
      ].filter((r) => r.distance < 0.7);
      if (allResults.length > 0) {
        ragContext =
          '\n\n## RELEVANT CONTEXT FROM PAST INTERACTIONS\n' +
          allResults.map((r) => `- ${r.text.substring(0, 200)}`).join('\n');
      }

      // Script and outline requests recall the moments of his own life that mirror the story
      // (the full book, matched by situation). If that yields nothing, or it is switched off,
      // the original short-summary lookup below runs exactly as before.
      let recalledBook = false;
      if (
        (resolvedSkill === 'script' || resolvedSkill === 'outline') &&
        this.bookMemory &&
        BookMemoryService.enabled()
      ) {
        try {
          const request =
            opts.bookRequest ||
            content.replace(/^\[ACTIVE SCRIPT CONTEXT:[\s\S]*?\[USER REQUEST\]\s*/i, '').trim();
          const recall = await this.bookMemory.recall(topicAwareRequest(request, opts.messages), {
            topicHint: opts.topicHint,
            avoidIds: recentBookChunkIds(opts.messages || []),
          });
          if (recall.block) {
            ragContext += '\n\n' + recall.block;
            if (opts.sink) opts.sink.bookChunkIds = recall.ids;
            recalledBook = true;
          }
        } catch {
          /* fall back to the short summaries below */
        }
      }

      // Search client book for script/general — adds authentic voice and story references
      if (!recalledBook && (resolvedSkill === 'script' || resolvedSkill === 'general' || resolvedSkill === 'outline')) {
        try {
          const bookResults = await this.chromaService.query(
            'client_book',
            content,
            3,
          );
          const relevantBook = bookResults.filter((r) => r.distance < 0.75);
          if (relevantBook.length > 0) {
            ragContext +=
              '\n\n## RELEVANT PASSAGES FROM "A ROAR IN HARLEM" (Unique\'s Book)\n' +
              relevantBook
                .map(
                  (r) =>
                    `- [${r.metadata.type || 'passage'}] ${r.text.substring(0, 300)}`,
                )
                .join('\n');
          }
        } catch {
          /* book collection may not exist yet */
        }
      }
    } catch {
      /* RAG optional */
    }
    return ragContext;
  }

  /**
   * Flatten recent thread messages into one location-scanning string.
   * Capped (last 6 msgs × 500 chars) — used only for market/city matching,
   * not as model context.
   */
  /**
   * Conversation window for footage-pack subject/market resolution. The NEWEST
   * messages matter most (the latest proposal heading lives near the top of
   * its message), so walk newest→oldest, head-cap each message at 1500 chars,
   * keep up to 6000 total — then re-join chronologically so "latest heading
   * match" still means the newest proposal. This string never reaches the
   * model, so the budget is a pure accuracy/cost tradeoff on our side.
   */
  private buildRecentThreadText(
    messages: Array<{ role: string; content: string }>,
  ): string {
    if (!messages?.length) return '';
    const BUDGET = 6000;
    const PER_MESSAGE = 1500;
    const picked: string[] = [];
    let used = 0;
    for (let i = messages.length - 1; i >= 0 && used < BUDGET; i--) {
      const head = (messages[i].content || '').slice(0, PER_MESSAGE);
      if (!head) continue;
      picked.push(head);
      used += head.length;
    }
    return picked.reverse().join('\n');
  }

  /**
   * Load a footage pack for this message (Phase 2 lite).
   * - Topic resolution: message entity → stripped footage phrasing → anaphora
   *   ("script for this" / "local news for that topic") → the thread's latest
   *   proposal heading → top trend (Rule-0 recommendation asks only).
   * - Market: message-named city first; conversation only as fallback.
   * - Precedence: user-named/absent subject → local market pack first when a
   *   market resolves. Thread/trend subjects → topic pack only, EXCEPT an
   *   explicit "local news" ask, which gets local coverage of that subject
   *   first with topic-pack fallback. Subject-less non-footage asks load
   *   nothing (honest absence beats random clips).
   * Returns null when nothing should load (behavior identical to pre-pack).
   */
  private async loadFootagePack(
    channel: any,
    message: string,
    category: string,
    conversationText: string,
    needsResearch: boolean,
    trendTitles: string[] = [],
    forceFootage = false,
  ): Promise<LocalScenePack | null> {
    try {
      if (!channel?.userId) return null;

      // 0. Middle-layer AI intent & entity extractor (graceful fallback to regex)
      const footageIntent = this.footageIntentService
        ? await this.footageIntentService.extractIntent({
            message,
            conversationText,
            trendTitles,
            force: forceFootage,
          })
        : null;

      const wantsFootage =
        forceFootage ||
        (footageIntent?.hasFootageIntent ?? false) ||
        this.localNewsService.isFootageRequest(message);
      const wantsLocalNews =
        /\blocal\s+news\b/i.test(message || '') ||
        (footageIntent?.hasFootageIntent &&
          footageIntent.requestTypes.includes('news'));
      const wantsBroll =
        (footageIntent?.hasFootageIntent &&
          footageIntent.requestTypes.includes('broll')) ||
        /\b(b-?roll|clips?|shorts?|reels?|lifestyle|moments)\b/i.test(message);
      const wantsBrollOnly =
        footageIntent?.hasFootageIntent &&
        footageIntent.requestTypes.includes('broll') &&
        !footageIntent.requestTypes.includes('news');

      const topicCat = ['general', 'ideas', 'script', 'outline'].includes(
        category,
      );
      // Market priority: a city the USER typed beats anything the conversation
      // merely mentions (discussing Chicago must not hijack a Miami ask).
      const marketHint = footageIntent?.locationHint || message;
      const marketMsg = this.localNewsService.resolveMarket(undefined, marketHint);
      const marketConv = marketMsg
        ? null
        : this.localNewsService.resolveMarket(undefined, conversationText);
      const market = marketMsg || marketConv;
      const marketFrom: 'message' | 'conversation' | 'none' = marketMsg
        ? 'message'
        : marketConv
          ? 'conversation'
          : 'none';
      const wantsLocal =
        (wantsFootage && !wantsBrollOnly) || (topicCat && market != null);

      // Topic resolution: explicit footage ask → stripped phrasing; entity-bearing
      // message → entity window; follow-up anaphora ("script for this") → the
      // thread's established subject; Rule-0 recommendation ask → top trend.
      const topicRecAsk =
        topicCat &&
        /\b(?:what should i (?:post|make|cover|upload)|next (?:post|video|upload)|topic (?:suggestion|idea|recommendation)|video idea|content plan)\b/i.test(
          message,
        );
      // The AI-extracted entity wins: a capitalized phrase in the message (a quoted
      // title, a pasted headline) must not replace the person the client named.
      let topic: string | null = footageIntent?.primaryEntity || null;
      if (!topic) topic = this.extractEntityTopic(message);
      let topicSrc:
        | 'message'
        | 'message-search'
        | 'conversation-heading'
        | 'trends'
        | 'none' = topic ? 'message' : 'none';

      if (!topic && wantsFootage) {
        const stripped = this.localNewsService.extractSearchTopic(message);
        if (stripped) {
          topic = stripped;
          topicSrc = 'message-search';
        }
      }
      // Anaphora — "script for this", "clips for the script", "news for that
      // topic". The subject is a REFERENCE, not a name: substring match so
      // "local news for that topic" resolves too (the old full-string test
      // missed it and the raw sentence went to YouTube as the query).
      const isAnaphoricTopic = (t: string | null): boolean => {
        if (!t) return true;
        return (
          /^(?:this|that|it|the\s+(?:script|video|post|story|case|clip|clips|one|thing))\s*$/i.test(
            t,
          ) ||
          /\b(?:this|that|it|them|they|these|those)\b/i.test(t) ||
          /\b(?:for|about|on|of)\s+(?:this|that|it|these|those)\b/i.test(t)
        );
      };
      // A whole request sentence ("write up a 30 minute live and give me video…") is never a
      // search subject; treat it like a reference and use the thread's established topic.
      const looksLikeSentence = (t: string | null): boolean =>
        !!t &&
        (t.trim().split(/\s+/).length > 12 ||
          /^(?:write|give|find|show|make|can you|could you|please|i\s)/i.test(t.trim()));
      const anaphoric =
        !footageIntent?.primaryEntity &&
        (isAnaphoricTopic(topic) || looksLikeSentence(topic));
      let ctxResult: 'hit' | 'miss' | 'skip' = 'skip';
      if (anaphoric && !topicRecAsk) {
        const ctx = this.extractContextTopic(conversationText);
        if (ctx) {
          ctxResult = 'hit';
          topic = ctx;
          topicSrc = 'conversation-heading';
        } else {
          ctxResult = 'miss';
          if (topic && topic !== '') {
            topic = ''; // reference only ("that topic") — never search for it
            topicSrc = 'none';
          }
          const firstHeading = (conversationText || '')
            .split('\n')
            .find((l) => /^#{1,4}\s/.test(l));
          this.logger.log(
            `[FootagePack] ctx=miss scanned=${(conversationText || '').length}chars ` +
              `firstHeading=${JSON.stringify((firstHeading || '').slice(0, 80))}`,
          );
        }
      }
      let topicFromTrends = false;
      if (!topic && topicRecAsk && needsResearch) {
        const trend = (trendTitles || []).find((t) => t && t.trim().length > 0);
        if (trend) {
          topic = trend.trim().slice(0, 120);
          topicFromTrends = true;
          topicSrc = 'trends';
        }
      }

      const wantsTopic = wantsFootage || (topicCat && needsResearch && !!topic);
      if (!wantsLocal && !wantsTopic && !wantsBroll) {
        this.logger.log(
          `[FootagePack] cat=${category} skip: no market and no subject`,
        );
        return null;
      }

      // Precedence: a user-named (or absent) subject ranks the local market
      // pack first. Thread/trend subjects are story-specific → topic pack
      // only — UNLESS the user explicitly asked for "local news", which means
      // market-specific coverage of that subject (local first, topic fallback).
      const localFirst =
        topicSrc === 'none' ||
        topicSrc === 'message' ||
        topicSrc === 'message-search' ||
        (topicSrc === 'conversation-heading' && wantsLocalNews);
      let pack: LocalScenePack | null = null;

      // 1) Primary autonomous pipeline: findAdaptiveFootagePack across all US cities
      if (wantsFootage || (topicCat && !!topic)) {
        const denyChannelIds = await this.getFootageDenyChannelIds(channel);
        pack = await this.localNewsService.findAdaptiveFootagePack({
          userId: channel.userId.toString(),
          channelId: channel._id?.toString(),
          primaryEntity: footageIntent?.primaryEntity || topic || undefined,
          eventOrTopic: footageIntent?.eventOrTopic || topic || undefined,
          locationHint: footageIntent?.locationHint || (market ? market.label : undefined),
          storyType: footageIntent?.storyType,
          requestTypes: footageIntent?.requestTypes,
          newsQueries: footageIntent?.newsQueries,
          brollQueries: footageIntent?.brollQueries,
          aliases: footageIntent?.aliases,
          denyChannelIds,
        });
      }

      // Legacy fallbacks if findAdaptiveFootagePack returned null or has no clips (for mocks in older tests)
      const hasAdaptiveClips = pack && (pack.clips.length > 0 || (pack.brollClips && pack.brollClips.length > 0));
      const runLocal =
        !hasAdaptiveClips && wantsLocal && market != null && localFirst && (!!topic || wantsFootage) && !wantsBrollOnly;
      if (runLocal) {
        const localPack = await this.localNewsService.findFootagePack({
          userId: channel.userId.toString(),
          topic: topic || '',
          locationHint: marketMsg ? message : conversationText,
          queries: footageIntent?.newsQueries,
          maxClips: 5,
          maxSeconds: 360,
        });
        if (localPack) pack = localPack;
      }

      // 2) Topic pack — always for thread/trend subjects; for user-named
      //    subjects only when the local pack is absent or empty.
      const hasLocalClips = pack && pack.clips.length > 0;
      const runTopicPack =
        !hasLocalClips &&
        wantsTopic &&
        !!topic &&
        !wantsBrollOnly;
      if (runTopicPack && topic) {
        const denyChannelIds = await this.getFootageDenyChannelIds(channel);
        // Trend-derived topics are a ranked list and the top story can have
        // zero allowlisted coverage — walk down (3-word dup guard, ≤3 tries).
        // Entity/explicit topics stay single-attempt: the user named the subject.
        const topicKey = (t: string) =>
          (t || '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, ' ')
            .split(/\s+/)
            .filter(Boolean)
            .slice(0, 3)
            .join(' ');
        const candidates = [topic];
        // Thread subjects can be weak search phrasings ("Rihanna Home Case").
        // Walk to trend titles of the SAME story (≥2 shared tokens ≥4 chars);
        // other trends are different stories — never attach their clips.
        const subjectTokens = (s: string) =>
          new Set(
            (s || '')
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, ' ')
              .split(/\s+/)
              .filter((w) => w.length >= 4),
          );
        const sharedCount = (a: Set<string>, b: Set<string>) => {
          let n = 0;
          for (const w of a) if (b.has(w)) n++;
          return n;
        };
        if (topicFromTrends) {
          const seen = new Set([topicKey(topic)]);
          for (const t of trendTitles || []) {
            const v = (t || '').trim().slice(0, 120);
            const k = topicKey(v);
            if (!v || !k || seen.has(k)) continue;
            seen.add(k);
            candidates.push(v);
            if (candidates.length >= 3) break;
          }
        } else if (topicSrc === 'conversation-heading') {
          const subjToks = subjectTokens(topic);
          const seen = new Set([topicKey(topic)]);
          for (const t of trendTitles || []) {
            const v = (t || '').trim().slice(0, 120);
            const k = topicKey(v);
            if (!v || !k || seen.has(k)) continue;
            if (sharedCount(subjToks, subjectTokens(v)) < 2) continue;
            seen.add(k);
            candidates.push(v);
            if (candidates.length >= 3) break;
          }
        }
        // Thread subjects need real coverage (≥3 clips); trends/user-named
        // subjects keep the original first-non-empty semantics.
        const need = topicSrc === 'conversation-heading' ? 3 : 1;
        let fallback: LocalScenePack | null = null;
        let thin: LocalScenePack | null = null;
        for (const t of candidates) {
          const topicPack = await this.localNewsService.findTopicFootagePack({
            userId: channel.userId.toString(),
            channelId: channel._id?.toString(),
            topic: t,
            queries: footageIntent?.newsQueries,
            denyChannelIds,
          });
          if (!topicPack) continue;
          if (topicPack.clips.length >= need) {
            pack = topicPack;
            break;
          }
          if (topicPack.clips.length > 0 && !fallback) fallback = topicPack;
          if (topicPack.clips.length === 0 && !thin) thin = topicPack;
        }
        if (!pack || pack.clips.length === 0) pack = fallback || thin || pack;
      }

      // 3) Raw celebrity B-roll clips (5–7 clips, strict anti-commentary filter).
      //    Runs whenever the adaptive pass found fewer than 3 B-roll clips, not only
      //    when it found nothing at all (an empty pack is still a pack).
      let brollPack: LocalScenePack | null = null;
      const brollSubject = (footageIntent?.primaryEntity || topic || '').trim();
      const adaptiveBrollCount = pack
        ? pack.kind === 'broll'
          ? pack.clips.length
          : (pack.brollClips?.length ?? 0)
        : 0;
      if (wantsBroll && brollSubject && adaptiveBrollCount < 3) {
        const denyChannelIds = await this.getFootageDenyChannelIds(channel);
        brollPack = await this.localNewsService.findCelebrityBrollPack({
          userId: channel.userId.toString(),
          entity: brollSubject,
          aliases: footageIntent?.aliases,
          queries: footageIntent?.brollQueries,
          denyChannelIds,
          maxClips: 7,
          maxSeconds: 180,
        });
      }

      const mergeClips = (a: LocalClip[] = [], b: LocalClip[] = []) => {
        const seen = new Set<string>();
        return [...a, ...b].filter((c) => {
          if (seen.has(c.videoId)) return false;
          seen.add(c.videoId);
          return true;
        });
      };

      if (pack && brollPack && brollPack.clips.length > 0 && !wantsBrollOnly) {
        pack = {
          market: pack.market || 'News & B-Roll',
          locationLabel: pack.locationLabel || 'Verified Footage',
          topic: topic || brollPack.topic,
          stations: [...new Set([...pack.stations, ...brollPack.stations])],
          clips: pack.kind === 'broll' ? [] : pack.clips,
          brollClips: mergeClips(
            pack.kind === 'broll' ? pack.clips : pack.brollClips,
            brollPack.clips,
          ),
          note: `${pack.note}
Raw B-roll clips: ${brollPack.clips.length} clean visual cutaway clips.`,
          kind: 'combined',
        };
      } else if (wantsBrollOnly && brollPack) {
        pack =
          pack && pack.kind === 'broll' && pack.clips.length > 0
            ? {
                ...brollPack,
                clips: mergeClips(pack.clips, brollPack.clips),
                stations: [
                  ...new Set([...pack.stations, ...brollPack.stations]),
                ],
              }
            : brollPack;
      } else if (!pack && brollPack) {
        pack = brollPack;
      }

      this.logger.log(
        `[FootagePack] cat=${category} src=${topicSrc} ` +
          `anaphoric=${anaphoric ? 'yes' : 'no'} ctx=${ctxResult} ` +
          `marketFrom=${marketFrom} ` +
          `topic=${topic ? JSON.stringify(String(topic).slice(0, 60)) : 'none'} → ` +
          (pack
            ? `${pack.kind || 'unknown'}(${pack.clips.length} clips${pack.brollClips ? `, ${pack.brollClips.length} broll` : ''})`
            : 'none'),
      );
      return pack;
    } catch (err: any) {
      this.logger.warn(`Footage pack failed: ${err?.message || err}`);
      return null;
    }
  }

  /** Own channel + all competitor channels — never allowed into the clip pack. */
  private async getFootageDenyChannelIds(channel: any): Promise<string[]> {
    const ids = new Set<string>();
    if (channel?.youtubeChannelId) ids.add(channel.youtubeChannelId);
    try {
      if (channel?._id) {
        const competitorIds = await this.skillRegistry.getCompetitorYoutubeIds(
          channel._id.toString(),
        );
        for (const id of competitorIds) ids.add(id);
      }
    } catch {
      /* denylist is best-effort */
    }
    return [...ids];
  }

  /**
   * Entity topic for auto-loaded packs: first Capitalized Pair → end of clause.
   * "Make a video about Tory Lanez stabbing" → "Tory Lanez stabbing".
   * Returns null when the message names no entity (trivial chats load no pack).
   */
  private extractEntityTopic(message: string): string | null {
    const m = (message || '').match(
      /\b[A-Z][A-Za-z'’.-]+(?:\s+[A-Z0-9][A-Za-z'’.-]*)+[^.?!:\n]{0,70}/,
    );
    if (!m) return null;
    let topic = m[0].replace(/\s+/g, ' ').trim();
    topic = topic
      .replace(
        /\s+(and|or|of|the|a|an|to|for|in|on|with|about|is|are|was|were)\s*$/i,
        '',
      )
      .trim();
    const words = topic.split(' ');
    if (words.length < 2) return null;
    if (words.length > 10) topic = words.slice(0, 10).join(' ');
    return topic || null;
  }

  /**
   * The subject a follow-up like "script for this" refers back to — the thread's
   * latest proposal heading. Models paraphrase headings freely ("Best Next
   * Post:", "Post Next:", "Make This Video Today", "Best Title"), so matching
   * literals is whack-a-mole: instead take ANY heading line carrying a bold
   * segment, plus the two next-line shapes, then score:
   *  - reject section labels: single word ("JEWEL"), numbered ("1. COLD OPEN")
   *  - tier A (proposal-shaped): has a caption separator (" — ", ":") or ≥5
   *    words; tier B otherwise. Latest tier A wins, else latest tier B —
   *    script/answer sections can never outrank the actual proposal title.
   * Caption tails after the dash/colon are dropped ("Rick Ross: Fame Can't…"
   * → "Rick Ross").
   */
  private extractContextTopic(conversationText: string): string | null {
    const text = conversationText || '';
    if (!text) return null;
    const candidates: Array<{ idx: number; raw: string; tier: 1 | 2 }> = [];
    const push = (idx: number, raw0: string) => {
      const raw = (raw0 || '')
        .replace(/^[#\s*]+/, '')
        .replace(/\*\*/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (raw.length < 3) return;
      if (/^\d/.test(raw)) return; // numbered script sections ("1. COLD OPEN")
      const words = raw.split(/\s+/).length;
      if (words < 2) return; // single-word section labels ("JEWEL")
      const tier: 1 | 2 = /\s[—–-]\s|:/.test(raw) || words >= 5 ? 1 : 2;
      candidates.push({ idx, raw, tier });
    };

    // Any heading line carrying a bold segment — "## Post Next: **…**",
    // "## Best Next Post: **…**", "## **Title**".
    for (const m of text.matchAll(
      /^#{1,4}\s+[^\n]{0,70}?\*\*([^*\n]{3,90})\*\*/gm,
    )) {
      push(m.index ?? 0, m[1]);
    }
    // Proposal sub-headings whose subject is the next line.
    for (const m of text.matchAll(
      /^#{0,3}\s*(?:make this video today|best title)\b[^\n]*\n+([^\n]{3,90})/gim,
    )) {
      push(m.index ?? 0, m[1]);
    }

    if (!candidates.length) return null;
    candidates.sort((a, b) => a.idx - b.idx);
    const best =
      candidates.filter((c) => c.tier === 1).pop() ?? candidates.pop();
    if (!best) return null;
    const subject = best.raw
      .split(/\s+[—–-]\s+/)[0]
      .split(/[:,]/)[0]
      .trim();
    const words = subject.split(/\s+/).length;
    return subject.length >= 3 && words >= 2 ? subject.slice(0, 120) : null;
  }

  /**
   * Phase 3: build the server-rendered clip block ('' when pack is null).
   * IDs/links come from the verified pack only — the model never writes them.
   */
  private buildFootagePackBlock(pack: LocalScenePack | null): string {
    if (!pack) return '';
    if (
      (!pack.clips || pack.clips.length === 0) &&
      (!pack.brollClips || pack.brollClips.length === 0)
    ) {
      return [
        '## 🎬 FOOTAGE PACK',
        '',
        '> Footage thin this turn — no verified clips found. Use courthouse/agency B-roll or licensed pool feed, or ask me: "news clips for [topic]".',
        '',
      ].join('\n');
    }

    if (pack.kind === 'broll') {
      const lines = pack.clips.map((c, i) => {
        const mins = Math.floor(c.durationSeconds / 60);
        const secs = c.durationSeconds % 60;
        const label = c.tierLabel ? ` | ${c.tierLabel}` : '';
        return `${i + 1}. [${c.channelTitle}: ${c.title}](${c.videoUrl}) — ${mins}:${String(secs).padStart(2, '0')} | ${c.viewCount.toLocaleString()} views${label}`;
      });
      return [
        `## 🎬 RAW CELEBRITY B-ROLL CLIPS (${pack.topic})`,
        '',
        ...lines,
        '',
        pack.note,
        '',
      ].join('\n');
    }

    if (pack.kind === 'combined' && pack.brollClips && pack.brollClips.length > 0) {
      const newsLines = (pack.clips || []).map((c, i) => {
        const mins = Math.floor(c.durationSeconds / 60);
        const secs = c.durationSeconds % 60;
        const label = c.tierLabel ? ` | ${c.tierLabel}` : '';
        return `${i + 1}. [${c.channelTitle}: ${c.title}](${c.videoUrl}) — ${mins}:${String(secs).padStart(2, '0')} | ${c.viewCount.toLocaleString()} views${label}`;
      });
      const brollLines = pack.brollClips.map((c, i) => {
        const mins = Math.floor(c.durationSeconds / 60);
        const secs = c.durationSeconds % 60;
        const label = c.tierLabel ? ` | ${c.tierLabel}` : '';
        return `${i + 1}. [${c.channelTitle}: ${c.title}](${c.videoUrl}) — ${mins}:${String(secs).padStart(2, '0')} | ${c.viewCount.toLocaleString()} views${label}`;
      });
      return [
        '## 🎬 VERIFIED FOOTAGE PACK',
        '',
        '### 📰 News Coverage',
        ...(newsLines.length ? newsLines : ['> No newsroom clips found.']),
        '',
        '### 🎥 Raw Celebrity B-Roll Clips (Visual Cutaways)',
        ...brollLines,
        '',
        pack.note,
        '',
      ].join('\n');
    }

    const lines = pack.clips.map((c, i) => {
      const mins = Math.floor(c.durationSeconds / 60);
      const secs = c.durationSeconds % 60;
      const label = c.tierLabel ? ` | ${c.tierLabel}` : '';
      return `${i + 1}. [${c.channelTitle}: ${c.title}](${c.videoUrl}) — ${mins}:${String(secs).padStart(2, '0')} | ${c.viewCount.toLocaleString()} views${label}`;
    });
    return [
      '## 🎬 VERIFIED FOOTAGE PACK',
      '',
      ...lines,
      '',
      pack.note,
      '',
    ].join('\n');
  }

  /**
   * Insert the pack block BEFORE the model's Sources heading. extractSources()
   * captures '## Sources' to end-of-message, so appending after would swallow
   * the clip links into the wrong section.
   */
  private insertFootagePackBlock(content: string, block: string): string {
    if (!block) return content;
    const body = content || '';
    const src = body.match(/^#{2,3}\s+.*\bSources?\b.*$/im);
    if (src && src.index != null) {
      return body.slice(0, src.index) + block + '\n' + body.slice(src.index);
    }
    return `${body.trimEnd()}\n\n${block}`;
  }

  private appendFootagePackBlock(
    content: string,
    pack: LocalScenePack | null,
  ): string {
    return this.insertFootagePackBlock(
      content,
      this.buildFootagePackBlock(pack),
    );
  }

  /**
   * Live research brief appended when web search runs.
   * Forces docket/status checks so topic packs do not ship stale legal stages.
   */
  private buildResearchProtocol(): string {
    return `

## LIVE RESEARCH PROTOCOL (required this turn)
You have web search. Use it BEFORE recommending a topic, title, hook, thumbnail, or legal framing.

Search checklist:
1. **Legal/custody stage for every named person** — arrested / charged / indicted / on trial / awaiting trial / convicted / sentenced / appealing. Prefer court and major outlets (AP, Reuters, Court TV, Law & Crime, local affiliates).
2. **Last 14 days of news** for each named person or case (updates, hearings, verdicts, sentencing dates, appeals).
3. **YouTube / video coverage** from competitors and news channels that audiences already watch — list real watchable URLs when you find them.
4. **Competitor / demand signals** if CHANNEL CONTEXT includes competitor or existing videos — do not ignore them; use them for angle, not for stale facts.

Hard rules:
- Search results beat training memory. If they conflict, follow search and say what changed.
- Never label status "Verified" unless THIS turn's research confirms it. Otherwise: \`UNVERIFIED — confirm docket before publishing\`.
- Do **not** build a GREENLIGHT package around a guessed legal stage (e.g. "before trial" / "awaiting trial") if you did not verify it this turn.
- Only list real source URLs you actually saw. If you cannot verify sources: say so. Do **not** write "Sources pending verification" as if the package is production-ready.
- Today's date is in the context — reject case stages that are older than current reporting.
- **LOCAL NEWS / FOOTAGE REQUESTS**: never reply asking the user for the city, county, or federal district when the story or person is named. FIRST search the story (defendant name + case + "guilty plea"/"trial" etc.) to identify the city/county/DMA, the federal district, and the real local affiliates (e.g. Fort Walton Beach/Okaloosa → WJHG, WECP, WKRG, WEAR). Then deliver local clips/stations from that research. Asking for the location is only allowed if search genuinely returns no jurisdiction.`;
  }

  /**
   * Detect if the user message needs web search / research.
   * Triggers for: outline/script/trends/thumbnail/ideas skills, legal/crime keywords, and research-oriented questions.
   */
  /**
   * Latest thumbnail generated in THIS thread (1-Click Generate flow).
   * `mode: 'thumbnail'` is the precise discriminator — never picks up subject
   * reference photos or scene images. Newest-first scan = always fresh, so a
   * regenerated thumbnail is picked up on the very next request (no staleness).
   */
  /**
   * Unified Package mode context — tells the package skill which of its two
   * modes the router detected (audit = re-package an existing video,
   * new = fresh concept) and what each mode must deliver first.
   * Shared by the stream and non-stream paths to prevent prompt drift.
   */
  private buildPackageModeContext(params: {
    packageMode?: 'audit' | 'new';
    autoImages: boolean;
    skillContext: SkillContext;
    performanceLookup: string;
    lookupThumbnailUrl?: string;
    messages: Array<{ metadata?: any; content?: string }>;
  }): string {
    const {
      packageMode,
      autoImages,
      skillContext,
      performanceLookup,
      lookupThumbnailUrl,
      messages,
    } = params;

    let ctx = '';
    if (packageMode === 'audit') {
      const currentTitle =
        skillContext.videoMetadata?.youtubeTitle ||
        skillContext.videoMetadata?.title;
      const latestThumb = this.extractLatestThumbnail(messages);
      ctx +=
        '\n\nPACKAGE MODE: AUDIT (existing video)' +
        (currentTitle ? `\nCURRENT TITLE: "${currentTitle}"` : '') +
        (lookupThumbnailUrl || latestThumb
          ? '\nCURRENT THUMBNAIL: attached / latest in thread — critique its existing overlay text and composition in RESEARCH.'
          : '\nNo current thumbnail found — diagnose the title alone and say a thumbnail critique needs the image.') +
        (performanceLookup
          ? '\nMetrics loaded above — cite the real numbers in RESEARCH.'
          : '\nNo metrics available for this video — say what data you would need instead of inventing CTR/views.') +
        '\nFirst 2-4 lines of ## RESEARCH must diagnose WHY the current packaging underperforms (promise mismatch, vague title, crowded thumbnail). Then deliver the replacement package that fixes exactly that.';
    } else {
      ctx +=
        "\n\nPACKAGE MODE: NEW CONCEPT (video does not exist yet)" +
        "\nLead ## RESEARCH with the market analytics in context: which of the channel's high-CTR winners this title style should mirror, which low-CTR misses to avoid, and what competitor demand supports the topic. The user already knows what video they want — never propose a different topic, never offer alternative packages, never ask questions before delivering the complete package.";
    }
    if (autoImages) {
      ctx +=
        '\nOutput exactly two well-formed concepts in the THUMBNAILS block. The application reports image generation progress; never claim images exist before generation completes.';
    }
    return ctx;
  }

  private extractLatestThumbnail(
    messages: Array<{ metadata?: any }>,
  ): { url: string; textOverlay: string } | null {
    for (let i = messages.length - 1; i >= 0; i--) {
      const images = messages[i]?.metadata?.images;
      if (!Array.isArray(images)) continue;
      for (let j = images.length - 1; j >= 0; j--) {
        const img = images[j];
        if (img?.mode === 'thumbnail' && typeof img.url === 'string' && img.url) {
          return {
            url: img.url,
            textOverlay:
              typeof img.textOverlay === 'string' ? img.textOverlay.trim() : '',
          };
        }
      }
    }
    return null;
  }

  /** Headline fallback: parse the THUMBNAILS_START concept block in history. */
  private extractThumbnailHeadline(
    messages: Array<{ role?: string; content?: string }>,
  ): string {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m?.role !== 'assistant' || !m.content?.includes('THUMBNAILS_START')) {
        continue;
      }
      const match = /\*\*Text overlay:\*\*\s*"([^"]{1,60})"/i.exec(m.content);
      if (match?.[1]) return match[1].trim();
    }
    return '';
  }

  /** Capitalized name sequences (e.g. "Rihanna", "Rick Ross") — SEO topic detection. */
  private extractNamedEntities(message: string): string[] {
    const STOP = new Set([
      'The', 'This', 'That', 'These', 'Those', 'Give', 'Title', 'Description',
      'High', 'Ctr', 'Seo', 'For', 'And', 'New', 'Best', 'Good', 'Make',
      'Write', 'My', 'Video', 'Thumbnail', 'Thumbnails', 'Tags', 'Hashtags',
      'A', 'An', 'Me', 'Please', 'Need', 'Want', 'Some', 'More', 'With',
      'From', 'Today', 'Chat', 'System', 'Hey', 'Hello', 'Okay',
    ]);
    const matches: string[] = message.match(/\b[A-Z][a-zA-Z']+(?:\s+[A-Z][a-zA-Z']+){0,2}\b/g) || [];
    return [
      ...new Set(
        matches.filter((m) => !m.split(' ').every((w) => STOP.has(w))),
      ),
    ];
  }

  private detectNeedsResearch(
    message: string,
    category?: string,
    threadMessages?: Array<{ role?: string; content?: string; metadata?: any }>,
  ): boolean {
    // Performance analysis is metrics-first — never force web search
    if (category === 'analysis') return false;

    // Footage / local-news asks need live research so the model can self-resolve
    // the story's city/county/market and real local affiliates instead of asking the user.
    if (this.localNewsService.isFootageRequest(message)) return true;

    // Trends, outline, script, thumbnail, ideas, competitor, and package
    // (new-concept mode — audit overrides to false at the call site) always
    // benefit from current web research.
    if (
      category === 'outline' ||
      category === 'script' ||
      category === 'trends' ||
      category === 'thumbnail' ||
      category === 'ideas' ||
      category === 'competitor' ||
      category === 'package'
    ) {
      return true;
    }

    // SEO requests: research ONLY when the topic is NEW to this thread — if the
    // same entity was already researched here, reuse it (no wasted latency).
    if (category === 'seo') {
      const history = (threadMessages || []).filter(
        (m) => (m.content || '').trim() !== message.trim(),
      );
      const priorText = history
        .map((m) => m.content || '')
        .join(' ')
        .toLowerCase();
      const researchedText = history
        .filter(
          (m) =>
            m.role === 'assistant' &&
            Array.isArray(m.metadata?.sources) &&
            m.metadata.sources.length > 0,
        )
        .map((m) => m.content || '')
        .join(' ')
        .toLowerCase();
      const entities = this.extractNamedEntities(message);
      if (entities.length === 0) {
        // "give me title for this" → topic = this thread; research only if
        // this thread has never researched anything yet.
        return researchedText.trim().length === 0;
      }
      if (!researchedText.trim()) {
        // Named topic but the thread never ran a web search → verify facts.
        return true;
      }
      // Thread has research: skip only when every entity was already discussed
      // (i.e. part of the researched conversation). Any unseen entity = new topic.
      const unseen = entities.filter((e) => {
        const words = e
          .split(' ')
          .filter((w) => w.length >= 4 && !/^(title|description|thumbnail)$/i.test(w));
        if (!words.length) return false;
        return !words.some((w) => priorText.includes(w.toLowerCase()));
      });
      return unseen.length > 0;
    }

    const lower = message.trim().toLowerCase();

    // Short option selection (e.g. "b", "option b", "1", "choice a") — inherit research context
    if (/^(option\s*)?[a-d1-4]$/i.test(lower)) return true;

    // Topic / "what should I post" planning — always need live case status (not training memory)
    // e.g. "which topic video should i make today", "what to post today", "make this video today"
    if (/\b(which|what)\s+(topic|video|story|case|angle)\b/i.test(lower))
      return true;
    if (
      /\b(today|tonight|this week|this month)\b/i.test(lower) &&
      /\b(video|topic|post|content|idea|upload|make|cover|story|script)\b/i.test(
        lower,
      )
    ) {
      return true;
    }
    if (
      /\b(make this video|content plan|video ideas?|topic ideas?|post today|upload today|pitch|greenlight)\b/i.test(
        lower,
      )
    ) {
      return true;
    }
    // Rule-0 topic-recommendation phrases (must mirror classifyTextIntent Rule 0)
    if (
      /\b(?:what should i (?:post|make|cover|upload)|next (?:post|video|upload)|topic (?:suggestion|idea|recommendation))\b/i.test(
        lower,
      )
    ) {
      return true;
    }

    // News/current events & criminal case keywords — terms that indicate live news, person lookup, or case status
    const newsKeywords = [
      'latest news',
      'recent news',
      'current events',
      'what happened',
      'breaking news',
      'update on',
      'just happened',
      'this week',
      'today in',
      'happening now',
      'allegedly',
      'trending',
      'top stories',
      'trending stories',
      "what's trending",
      'arrested',
      'jail',
      'prison',
      'trial',
      'sentenced',
      'verdict',
      'indicted',
      'plea deal',
      'released',
      'charges',
      'raided',
      'fbi',
      'doj',
      'court',
      'guilty',
      'custody',
      'bail',
      'investigation',
      'convicted',
      'acquitted',
      'sentencing',
      'appeal',
      'plea',
      'probation',
    ];
    if (newsKeywords.some((kw) => lower.includes(kw))) return true;

    // Specific topic/person queries — "tell me about [X]", "what happened to [X]", "thumbnail for [X]"
    if (
      /\b(tell me about|what happened to|what's going on with|give me info on|research|look up|thumbnail|thumbnails)\b/i.test(
        lower,
      )
    )
      return true;

    return false;
  }

  /**
   * Check if trending topics are fresh (less than 3 days old).
   * Checks the NEWEST topic — if the newest is fresh, trends are usable.
   */
  private areTrendsFresh(trends: any[] | undefined): boolean {
    if (!trends || trends.length === 0) return false;
    const newestFetchAt = Math.max(
      ...trends.map((t) => new Date(t.fetchedAt).getTime()),
    );
    const daysSinceFetch = (Date.now() - newestFetchAt) / (1000 * 60 * 60 * 24);
    return daysSinceFetch <= 3;
  }

  /**
   * Parses user input and conversation context for thumbnail directives:
   * - Host removal / inclusion ("remove me", "don't put me", "without host")
   * - Logo removal / inclusion ("no logo", "without logo", "remove logo")
   * - Aspect ratio selection ("reel", "shorts", "tiktok", "9:16", "vertical")
   * - Custom host attachment recognition ("use this for me", "this is me")
   *
   * PRECEDENCE RULE: Directives in the current user prompt strictly override thread history.
   */
  parseClientThumbnailDirectives(
    currentPrompt?: string,
    threadMessages: any[] = [],
    attachments?: Array<{ type: string; url: string }>,
  ): {
    excludeHost?: boolean;
    excludeLogo?: boolean;
    aspectRatio?: '16:9' | '9:16';
    customHostUrl?: string;
  } {
    const result: {
      excludeHost?: boolean;
      excludeLogo?: boolean;
      aspectRatio?: '16:9' | '9:16';
      customHostUrl?: string;
    } = {};

    const promptText = (currentPrompt || '').toLowerCase();

    // Reusable regexes with negation protection for both prompt and thread history scanning
    const hostExclusionRegex =
      /(?<!don'?t\s+|do\s+not\s+|never\s+)\b(?:remove\s+me|don'?t\s+put\s+me|dont\s+put\s+me|without\s+me|without\s+host|no\s+host|take\s+me\s+out|no\s+me|delete\s+me)\b/i;
    const hostInclusionRegex =
      /(?<!don'?t\s+|do\s+not\s+|never\s+)\b(?:put\s+me|add\s+me|with\s+me|include\s+me|keep\s+me|use\s+host|with\s+host)\b/i;
    const logoExclusionRegex =
      /(?<!don'?t\s+|do\s+not\s+|never\s+)\b(?:remove\s+logo|no\s+logo|without\s+logo|delete\s+logo|no\s+brand|without\s+brand)\b/i;
    const logoInclusionRegex =
      /(?<!don'?t\s+|do\s+not\s+|never\s+)\b(?:add\s+logo|with\s+logo|include\s+logo|keep\s+logo|put\s+logo)\b/i;

    // 1. Check current prompt with negation protection
    if (promptText) {
      if (hostExclusionRegex.test(promptText)) {
        result.excludeHost = true;
      } else if (hostInclusionRegex.test(promptText)) {
        result.excludeHost = false;
      }

      if (logoExclusionRegex.test(promptText)) {
        result.excludeLogo = true;
      } else if (logoInclusionRegex.test(promptText)) {
        result.excludeLogo = false;
      }

      // Aspect ratio auto-detection
      // "short"/"shorts" alone is not a format request ("find an old short video").
      if (
        /\b(?:reels?|tiktok|9:16|vertical|portrait|shorts?\s+(?:thumbnail|cover|image|format)|(?:for|as)\s+(?:a\s+)?(?:youtube\s+)?shorts?)\b/i.test(
          promptText,
        )
      ) {
        result.aspectRatio = '9:16';
      } else if (
        /\b(?:16:9|landscape|horizontal|standard\s+video)\b/i.test(promptText)
      ) {
        result.aspectRatio = '16:9';
      }

      // Custom host attachment detection ("use this for me", "this is me", multi-turn supported)
      let customAttachUrl: string | undefined;
      if (attachments && attachments.length > 0) {
        const imgAttach = attachments.find(
          (a) => a.type === 'image' || /\.(png|jpg|jpeg|webp)$/i.test(a.url),
        );
        if (imgAttach) customAttachUrl = imgAttach.url;
      } else if (threadMessages && threadMessages.length > 0) {
        for (const msg of threadMessages.slice().reverse()) {
          if (
            msg.role === 'user' &&
            (msg.attachments?.length || msg.metadata?.attachments?.length)
          ) {
            const list = msg.attachments || msg.metadata?.attachments || [];
            const imgAttach = list.find(
              (a: any) =>
                a.type === 'image' ||
                /\.(png|jpg|jpeg|webp)$/i.test(a.url || a.path),
            );
            if (imgAttach?.url || imgAttach?.path) {
              customAttachUrl = imgAttach.url || imgAttach.path;
              break;
            }
          }
        }
      }

      if (customAttachUrl) {
        if (
          /\b(?:use\s+this\s+(?:one\s+)?(?:for\s+me|picture|photo)|this\s+is\s+me|my\s+picture|my\s+photo|with\s+this\s+photo|use\s+my\s+photo)\b/i.test(
            promptText,
          )
        ) {
          result.customHostUrl = customAttachUrl;
        }
      }
    }

    // 2. Fallback to thread history ONLY if current prompt is silent on the option
    if (result.excludeLogo === undefined && threadMessages.length > 0) {
      for (const msg of threadMessages.slice().reverse()) {
        if (msg.role === 'user' && msg.content) {
          const content = msg.content.toLowerCase();
          if (logoExclusionRegex.test(content)) {
            result.excludeLogo = true;
            break;
          } else if (logoInclusionRegex.test(content)) {
            result.excludeLogo = false;
            break;
          }
        }
      }
    }

    if (result.excludeHost === undefined && threadMessages.length > 0) {
      for (const msg of threadMessages.slice().reverse()) {
        if (msg.role === 'user' && msg.content) {
          const content = msg.content.toLowerCase();
          if (hostExclusionRegex.test(content)) {
            result.excludeHost = true;
            break;
          } else if (hostInclusionRegex.test(content)) {
            result.excludeHost = false;
            break;
          }
        }
      }
    }

    return result;
  }

  /**
   * Generate a thumbnail image. Auto-fired requests are guarded so a double mount, a second
   * tab or a retry cannot start the same concept twice while the first is still running.
   */
  async generateThumbnailImage(
    threadId: string,
    dto: Parameters<ChatService['runThumbnailGeneration']>[1],
  ) {
    const key =
      dto.auto && dto.messageId && dto.conceptTitle
        ? `${threadId}:${dto.messageId}:${dto.conceptTitle}`
        : null;
    if (key) {
      const until = THUMBNAIL_IN_FLIGHT.get(key);
      if (until && until > Date.now()) {
        this.logger.log(`[Thumbnail] ${key} is already generating; skipping the duplicate request`);
        return {
          imageUrl: '',
          revisedPrompt: '',
          image: null,
          inProgress: true,
          message: 'This thumbnail is already being generated.',
        };
      }
      THUMBNAIL_IN_FLIGHT.set(key, Date.now() + THUMBNAIL_LOCK_MS);
    }
    try {
      return await this.runThumbnailGeneration(threadId, dto);
    } finally {
      if (key) THUMBNAIL_IN_FLIGHT.delete(key);
    }
  }

  /** The real people a concept needs, each with a photo status (a photo the client sent in chat wins). */
  private async resolveThumbnailPeople(
    thread: any,
    dto: { text: string; visual?: string; omitPeople?: string[] },
    videoContextTitle: string,
    focus: 'story' | 'image' = 'image',
  ) {
      const omitted = new Set((dto.omitPeople || []).map((n) => n.trim().toLowerCase()));
      const chatUploads = recentChatUploads(thread.messages as any[]);
      const resolved = (
        await this.subjectReferenceService.resolveSubjects({
          title: videoContextTitle,
          concept: `Headline: ${dto.text}. ${dto.visual || ''}`,
          overrides: await this.photoOverrides(thread.channelId),
          focus,
        })
      ).filter((p) => !omitted.has(String(p.name).trim().toLowerCase()));
      const missingCount = resolved.filter((p) => p.photoStatus === 'missing').length;
      const people = resolved
        // A person with no verified photo uses the photo the client sent in this chat for that name
        // (a loosely typed name is fine; with one person missing, "this is him" is enough).
        .map((p) => {
          // A photo the client sent in this chat and named ("use this picture of Yella Beezy") is the one
          // he wants, so it also wins over a stored public photo; a saved identity photo still wins over both.
          if (p.photoStatus === 'client_upload') return p;
          let upload =
            p.photoStatus === 'missing'
              ? matchUploadedPhoto(p.name, chatUploads, { onlyMissingPerson: missingCount === 1 })
              : matchUploadedPhoto(p.name, chatUploads);
          // One photo sent with "this is yellow busy and Moe 3" is nobody's face: it never replaces a
          // stored photo, and never counts as the photo of a person it only shares a message with.
          if (
            upload &&
            resolved.some((o) => o !== p && o.name !== p.name && uploadNamesOtherPerson(p.name, o.name, upload!))
          ) {
            upload = undefined;
          }
          if (!upload) return p;
          this.logger.log(`[Thumbnail] Using the client's chat photo for "${p.name}"`);
          return {
            ...p,
            imageUrl: upload.url,
            source: 'Chat upload',
            photoStatus: 'client_upload' as const,
          };
        });
    return people;
  }

  /** No usable photo: say who is missing, and remember it on the message so a reload still says so. */
  private async waitForPhotos(
    threadId: string,
    dto: { messageId?: string; conceptTitle?: string },
    missing: Array<{ name: string; role: string }>,
  ) {
    this.logger.log(
      `[Thumbnail] Waiting for client photo(s): ${missing.map((p) => p.name).join(', ')}`,
    );
    await this.markWaitingPhotos(
      threadId,
      dto.messageId,
      dto.conceptTitle,
      missing.map((p) => ({ name: p.name, role: p.role })),
    );
    return {
      imageUrl: '',
      revisedPrompt: '',
      image: null,
      needsPhoto: missing.map((p) => ({ name: p.name, role: p.role })),
      message:
        'No verified public photo found for ' +
        missing.map((p) => p.name).join(' and ') +
        '. Upload a clear photo so the thumbnail shows the real person.',
    };
  }

  /**
   * The two extra, bolder thumbnails ("Style Urban": real photos, no words; "Style Quote": split scene
   * with a two-colour hook). They have their own path so the two default concepts stay exactly as they are.
   * No host photo or logo unless the client picks one: the channels they follow carry neither.
   */
  private async runStyleThumbnail(
    threadId: string,
    thread: any,
    dto: Parameters<ChatService['runThumbnailGeneration']>[1],
    ctx: { style: ThumbnailStyleId; videoContextTitle: string; videoDescription?: string; aspectRatio: '16:9' | '9:16' },
  ) {
    const skipped = (message: string) => ({ imageUrl: '', revisedPrompt: '', image: null, skipped: true, message });
    if (String(process.env.THUMBNAIL_STYLES || 'on').toLowerCase() === 'off')
      return skipped('The extra thumbnail styles are switched off.');
    if (ctx.aspectRatio === '9:16') return skipped('The two extra styles are made for 16:9 videos only.');

    // a style takes everyone central to the story, not only the people the cautious default concept names
    const resolved = await this.resolveThumbnailPeople(thread, { text: dto.text, omitPeople: dto.omitPeople }, ctx.videoContextTitle, 'story');
    const withPhoto = resolved
      .filter((p) => p.photoStatus !== 'missing' && !!p.imageUrl)
      .filter((p, i, all) => all.findIndex((o) => o.imageUrl === p.imageUrl) === i);
    const missing = resolved.filter((p) => p.photoStatus === 'missing');
    // one missing person does not block a style: it is built around the people who have a photo
    if (!withPhoto.length) {
      return missing.length
        ? this.waitForPhotos(threadId, dto, missing)
        : skipped('This idea names no real person, so there is nothing to build this style from.');
    }

    const storyContext = await this.openaiService.extractStoryContextFromThread({
      videoTitle: ctx.videoContextTitle,
      videoDescription: ctx.videoDescription,
      recentMessages: thread.messages,
      userPrompt: dto.text,
    });
    const used = new Set(withPhoto.map((p) => p.imageUrl));
    const sourceText = [
      ctx.videoContextTitle,
      ctx.videoDescription || '',
      ...(thread.messages || []).filter((m: any) => m.role === 'user').map((m: any) => String(m.content || '')),
    ].join(' \n ');

    const built = await this.thumbnailStyleService.build({
      style: ctx.style,
      videoTitle: ctx.videoContextTitle,
      headline: dto.text,
      clientAsk: (thread.messages || [])
        .filter((m: any) => m.role === 'user')
        .slice(-2)
        .map((m: any) => String(m.content || '').replace(/\[Image uploaded:[^\]]*\]/gi, ' '))
        .join(' \n ')
        .slice(-900),
      storyContext,
      people: withPhoto.map((p) => ({ name: p.name, role: p.role, imageUrl: p.imageUrl as string })),
      extraPhotos: recentChatUploads(thread.messages as any[])
        .map((u) => u.url)
        .filter((url) => !used.has(url)),
      sourceText,
    });

    const lines = ctx.style === 'quote' ? (dto.exactText ? twoLines(dto.text) : built.lines) : [];
    const quoted = dto.exactText ? false : built.quoted;
    const tag = dto.exactText ? undefined : built.tag;
    const selectedHost = dto.excludeHost === false ? dto.selectedHostImage || 'default' : dto.selectedHostImage || 'none';
    const excludeHost = selectedHost === 'none';
    const logoPosition: 'top-left' | 'top-right' | 'none' = dto.excludeLogo ? 'none' : dto.logoPosition || 'none';
    const finished = await this.thumbnailStyleService.finish(built.clean, {
      lines,
      quoted,
      tag,
      selectedHostImage: selectedHost,
      customHostBuffer: await this.styleHostBuffer(dto.customHostUrl || dto.customHostImage, excludeHost),
      excludeHost,
      logoPosition,
    });
    const cleanBackgroundUrl = await this.storeComposedPng(built.clean, `style_${ctx.style}_layout`);
    const imageUrl = await this.storeComposedPng(finished, `style_${ctx.style}`);
    const reviewIssues = [
      ...built.issues,
      ...(missing.length ? [`No photo found for ${missing.map((p) => p.name).join(' and ')}, so they are not shown.`] : []),
    ];
    const imageObj = {
      id: new Types.ObjectId().toString(),
      url: imageUrl,
      cleanBackgroundUrl,
      prompt: built.prompt,
      conceptTitle: STYLE_TITLES[ctx.style],
      styleId: ctx.style,
      textOverlay: lines.join(' / '),
      styleQuoted: quoted,
      ...(tag ? { styleTag: tag } : {}),
      visualDescription: dto.visual || '',
      selectedHostImage: selectedHost,
      logoPosition,
      aspectRatio: '16:9' as const,
      mode: 'thumbnail',
      reviewIssues,
      createdAt: new Date(),
    };
    if (dto.messageId && Types.ObjectId.isValid(dto.messageId)) {
      await this.threadModel.updateOne(
        { _id: threadId, 'messages._id': new Types.ObjectId(dto.messageId) },
        {
          $push: { 'messages.$.metadata.images': imageObj },
          $unset: { [`messages.$.metadata.waitingPhotos.${this.conceptKey(imageObj.conceptTitle)}`]: 1 },
        },
      );
    } else {
      const target = [...(thread.messages || [])].reverse().find((m: any) => m.role === 'assistant');
      if (target?._id) {
        await this.threadModel.updateOne(
          { _id: threadId, 'messages._id': target._id },
          { $push: { 'messages.$.metadata.images': imageObj } },
        );
      }
    }
    return { imageUrl, cleanBackgroundUrl, revisedPrompt: built.prompt, image: imageObj };
  }

  private async styleHostBuffer(url: string | undefined, excludeHost: boolean): Promise<Buffer | undefined> {
    if (!url || excludeHost) return undefined;
    try {
      return await this.composerService.fetchBufferFromUrl(url);
    } catch (e: any) {
      this.logger.warn(`Failed to fetch custom host buffer for a style thumbnail: ${e.message}`);
      return undefined;
    }
  }

  /** New words, no words or a new host/logo on a style thumbnail: drawn again on its word-free layout. */
  private async redrawStyleImage(
    threadId: string,
    matchedImg: any,
    o: {
      lines: string[];
      quoted: boolean;
      tag?: NewsTag;
      selectedHost: string;
      logoPosition: 'top-left' | 'top-right' | 'none';
      customHostUrl?: string;
      conceptTitle: string;
      message: string;
      extra: Record<string, any>;
    },
  ) {
    const excludeHost = o.selectedHost === 'none';
    const clean = await this.thumbnailStyleService.load(matchedImg.cleanBackgroundUrl);
    const buffer = await this.thumbnailStyleService.finish(clean, {
      lines: o.lines,
      quoted: o.quoted,
      tag: o.tag,
      selectedHostImage: o.selectedHost,
      customHostBuffer: await this.styleHostBuffer(o.customHostUrl, excludeHost),
      excludeHost,
      logoPosition: o.logoPosition,
    });
    const imageUrl = await this.storeComposedPng(buffer, `style_${matchedImg.styleId}_redrawn`);
    const imageObj = {
      id: new Types.ObjectId().toString(),
      url: imageUrl,
      cleanBackgroundUrl: matchedImg.cleanBackgroundUrl,
      prompt: matchedImg.prompt || 'Style layout',
      conceptTitle: o.conceptTitle,
      styleId: matchedImg.styleId,
      textOverlay: o.lines.join(' / '),
      styleQuoted: o.quoted,
      ...(o.tag ? { styleTag: o.tag } : {}),
      visualDescription: matchedImg.visualDescription || '',
      selectedHostImage: o.selectedHost,
      logoPosition: o.logoPosition,
      aspectRatio: '16:9' as const,
      mode: 'thumbnail',
      reviewIssues: [],
      ...o.extra,
      createdAt: new Date(),
    };
    await this.threadModel.findByIdAndUpdate(threadId, {
      $push: {
        messages: {
          role: 'assistant',
          content: o.message,
          metadata: { category: 'image', images: [imageObj] },
          createdAt: new Date(),
        } as Message,
      },
      $set: { updatedAt: new Date() },
    });
    return { imageUrl, image: imageObj };
  }

  /**
   * Generate a thumbnail image using video context, default MAE logo, user reference images & custom layout rules.
   */
  async runThumbnailGeneration(
    threadId: string,
    dto: {
      text: string;
      visual: string;
      colors: string;
      conceptTitle?: string;
      videoTitle?: string;
      selectedHostImage?: string;
      logoPosition?: 'top-left' | 'top-right' | 'none';
      customLayoutInstructions?: string;
      messageId?: string;
      aspectRatio?: '16:9' | '9:16';
      excludeHost?: boolean;
      excludeLogo?: boolean;
      customHostUrl?: string;
      customHostImage?: string;
      referenceImageUrls?: string[];
      /** Auto-fire path: dedupe against existing images on the message so a
       *  reload/retry never burns a second generation for the same concept. */
      auto?: boolean;
      /** People the client chose to leave out (no photo): the scene is built without them. */
      omitPeople?: string[];
      /** One of the two extra styles; absent for the two default concepts. */
      style?: ThumbnailStyleId;
      /** The client typed these words for a style: print them as they are. */
      exactText?: boolean;
      /** Short look: LIVE badge on (true) or off (false); absent = decided from the chat and the video. */
      live?: boolean;
    },
  ) {
    const style = isThumbnailStyle(dto.style) ? dto.style : undefined;
    if (style) dto.conceptTitle = STYLE_TITLES[style];
    const thread = await this.threadModel.findById(threadId);
    if (!thread) throw new NotFoundException(`Thread ${threadId} not found`);

    // Auto-gen idempotency: concept already has an image on this message →
    // return it instead of regenerating (reload, stream retry, double-mount).
    if (dto.auto && dto.messageId && Types.ObjectId.isValid(dto.messageId)) {
      const targetMsg = thread.messages.find(
        (m) => m._id?.toString() === dto.messageId,
      );
      const existing = (targetMsg?.metadata?.images || []).find((img: any) => {
        const sameConcept =
          dto.conceptTitle && img?.conceptTitle === dto.conceptTitle;
        const sameText =
          !style &&
          !img?.styleId &&
          dto.text &&
          typeof img?.textOverlay === 'string' &&
          img.textOverlay.toLowerCase() === dto.text.toLowerCase();
        return Boolean(img?.url) && (sameConcept || sameText);
      });
      if (existing) {
        return {
          imageUrl: existing.url,
          revisedPrompt: existing.prompt || '',
          image: existing,
          deduped: true,
        };
      }
    }

    // 0. Resolve Video Document for deep Video Context (showType, full video title)
    let videoContextTitle = dto.videoTitle || thread.videoTitle;
    let resolvedShowType: string | undefined;

    let videoDoc: any = null;
    if (thread.videoId) {
      try {
        videoDoc = await this.videoModel.findById(thread.videoId).lean();
        if (videoDoc) {
          videoContextTitle =
            dto.videoTitle || videoDoc.youtubeTitle || videoDoc.title || videoContextTitle;
          resolvedShowType = videoDoc.showType || undefined;
        }
      } catch {
        /* optional */
      }
    }

    if (
      !videoContextTitle ||
      videoContextTitle === 'New Thread' ||
      videoContextTitle === 'Video Thread'
    ) {
      const firstUserMsg = thread.messages.find(
        (m) => m.role === 'user',
      )?.content;
      videoContextTitle =
        thread.title && thread.title !== 'New Thread'
          ? thread.title
          : firstUserMsg
            ? firstUserMsg.slice(0, 80)
            : 'YouTube Video';
    }

    // 1. Inspect user prompt / messages for negative host/logo constraints
    const parsedDirectives = this.parseClientThumbnailDirectives(
      dto.text,
      thread.messages,
    );

    const excludeLogo =
      dto.excludeLogo ??
      (dto.logoPosition === 'none' || parsedDirectives.excludeLogo === true);

    const excludeHost =
      dto.excludeHost ??
      (dto.selectedHostImage === 'none' ||
        parsedDirectives.excludeHost === true);

    // The card sends a ratio only when the client picked one; otherwise the client's last chat
    // message ("make it a reel") decides, and 16:9 is the default.
    const lastUserText = [...(thread.messages || [])]
      .reverse()
      .find((m: any) => m.role === 'user')?.content;
    const resolvedAspectRatio: '16:9' | '9:16' =
      dto.aspectRatio ||
      parsedDirectives.aspectRatio ||
      (lastUserText
        ? this.parseClientThumbnailDirectives(lastUserText).aspectRatio
        : undefined) ||
      '16:9';

    if (style) {
      return this.runStyleThumbnail(threadId, thread, dto, {
        style,
        videoContextTitle,
        videoDescription: videoDoc?.description,
        aspectRatio: resolvedAspectRatio,
      });
    }

    const effectiveCustomHostUrl =
      dto.customHostUrl ||
      dto.customHostImage ||
      parsedDirectives.customHostUrl;
    // Canonical host: default to channel default host unless explicitly excluded
    const selectedHost = excludeHost
      ? undefined
      : dto.selectedHostImage || 'default';

    // Real people in the concept must come from real photos. The auto path sends no
    // references, so resolve them here; a required person without a usable photo is
    // asked from the client instead of being invented by the image model.
    let referenceImageUrls = dto.referenceImageUrls;
    if (!referenceImageUrls?.length) {
      const people = await this.resolveThumbnailPeople(thread, dto, videoContextTitle);
      const missing = people.filter((p) => p.photoStatus === 'missing');
      if (missing.length) {
        return this.waitForPhotos(threadId, dto, missing);
      }
      referenceImageUrls = people
        .map((p) => p.imageUrl)
        .filter((url): url is string => !!url);
    }

    // The short look (THUMBNAIL_LOOK, on by default) makes Concept 1 and 2 the new way. If that fails for any
    // reason, the classic image below is made instead, so the client always gets a picture.
    if (shortLookOn() && /^concept\s*[12]\b/i.test(dto.conceptTitle || '')) {
      const shortImage = await this.runShortConcept(threadId, thread, dto, {
        videoDoc,
        referenceImageUrls: referenceImageUrls || [],
        aspectRatio: resolvedAspectRatio,
        excludeHost: excludeHost === true,
        excludeLogo,
        customHostUrl: effectiveCustomHostUrl,
      });
      if (shortImage) return shortImage;
    }

    const storyContext = await this.openaiService.extractStoryContextFromThread(
      {
        videoTitle: videoContextTitle,
        videoDescription: videoDoc?.description,
        recentMessages: thread.messages,
        userPrompt: dto.text,
      },
    );

    // Concept 2 is the bold, higher-CTR thumbnail; concept 1 keeps today's look.
    const variant: 'safe' | 'bold' = /^concept\s*2\b/i.test(dto.conceptTitle || '') ? 'bold' : 'safe';
    const thumbnailParams = {
      concept: { text: dto.text, description: dto.visual, colors: dto.colors },
      videoTitle: videoContextTitle,
      showType: resolvedShowType,
      selectedHostImage: selectedHost,
      customHostUrl: effectiveCustomHostUrl,
      logoPosition: excludeLogo ? 'none' : dto.logoPosition || 'top-right',
      customLayoutInstructions: [
        dto.customLayoutInstructions,
        dto.omitPeople?.length
          ? `Do not show ${dto.omitPeople.join(' or ')}; carry the same feeling with a symbolic scene (an empty chair, a closed door, a shadow) instead of drawing anyone's face`
          : '',
      ]
        .filter(Boolean)
        .join('. ') || undefined,
      excludeLogo,
      excludeHost: excludeHost === true,
      aspectRatio: resolvedAspectRatio,
      storyContext,
      referenceImageUrls,
      variant,
    };
    const result = await this.openaiService.generateThumbnailImage(thumbnailParams);

    // Bold lets the model change the expression, so confirm it is still the same person:
    // one retry with stronger identity wording, then keep the image and say so.
    let likenessNote: string | undefined;
    // A safety-fallback image (headline drawn locally) skips the AI reviews below: they would send
    // the person's name and photo back to OpenAI, which refused them already.
    const usedSafetyFallback = !!result.safetyFallback;
    if (!usedSafetyFallback && variant === 'bold' && referenceImageUrls?.length && this.openaiService.isBoldV2Enabled()) {
      let likeness = await this.openaiService.reviewThumbnailLikeness({
        imageUrl: result.imageUrl,
        referenceUrl: referenceImageUrls[0],
      });
      if (!likeness.ok) {
        this.logger.warn(`[Thumbnail] Bold likeness check failed (${likeness.issue}); retrying once`);
        try {
          const retried = await this.openaiService.generateThumbnailImage({
            ...thumbnailParams,
            customLayoutInstructions: [
              thumbnailParams.customLayoutInstructions,
              'IDENTITY: the main face must match the reference photo exactly (same face shape, nose, eyes, jawline, age, skin tone, hair and facial hair) even though the expression is different',
            ]
              .filter(Boolean)
              .join('. '),
          });
          likeness = await this.openaiService.reviewThumbnailLikeness({
            imageUrl: retried.imageUrl,
            referenceUrl: referenceImageUrls[0],
          });
          Object.assign(result, retried);
        } catch (retryErr: any) {
          this.logger.warn(`[Thumbnail] Likeness retry failed: ${retryErr.message}`);
        }
        if (!likeness.ok) {
          likenessNote = 'The face may not match the photo closely. Compare it with the original before using it.';
        }
      }
    }

    // The AI renders the headline: check spelling and that it is clear of the logo and
    // host photo. One automatic fix edits the same image; remaining issues are shown.
    let reviewIssues: string[] = likenessNote ? [likenessNote] : [];
    if (usedSafetyFallback) {
      reviewIssues.push(
        result.safetyFallback === 'symbolic'
          ? 'OpenAI’s safety filter refused this person, so this is a symbolic scene with your exact headline.'
          : 'OpenAI’s safety filter refused the usual method for this person, so this was made a safer way: your exact headline is drawn on top of the photo-based image.',
      );
    }
    if (!usedSafetyFallback && dto.text?.trim()) {
      const check = await this.openaiService.reviewThumbnailText({
        imageUrl: result.imageUrl,
        headline: dto.text,
        excludeLogo,
        excludeHost: excludeHost === true,
      });
      if (!check.ok) {
        const zones = layoutZones({
          aspectRatio: resolvedAspectRatio,
          logoPosition: excludeLogo ? 'none' : dto.logoPosition || 'top-right',
          excludeLogo,
          excludeHost: excludeHost === true,
        });
        try {
          const fixed = await this.openaiService.editImageWithReference(
            result.cleanBackgroundUrl || result.imageUrl,
            'Fix ONLY the headline lettering. Problems: ' +
              check.issues.join('; ') +
              '. Keep the people, faces, expressions, setting, colors and composition exactly the same.\n' +
              zonePrompt(zones, dto.text),
            {
              referenceImageUrls: referenceImageUrls || [],
              mode: 'thumbnail',
              selectedHostImage: selectedHost,
              customHostUrl: effectiveCustomHostUrl,
              excludeHost: excludeHost === true,
              excludeLogo,
              logoPosition: excludeLogo ? 'none' : dto.logoPosition || 'top-right',
              aspectRatio: resolvedAspectRatio,
              storyContext,
              // A Bold headline fix must not re-style the image with the standard rules.
              ...(variant === 'bold' && this.openaiService.isBoldV2Enabled()
                ? { profile: 'bold' as const }
                : {}),
            },
          );
          const recheck = await this.openaiService.reviewThumbnailText({
            imageUrl: fixed.imageUrl,
            headline: dto.text,
            excludeLogo,
            excludeHost: excludeHost === true,
          });
          Object.assign(result, fixed);
          reviewIssues = [...(likenessNote ? [likenessNote] : []), ...recheck.issues];
        } catch (fixErr: any) {
          this.logger.warn(`[Thumbnail] Headline fix failed: ${fixErr.message}`);
          reviewIssues = [...(likenessNote ? [likenessNote] : []), ...check.issues];
        }
      }
    }

    const imageObj = {
      id: new Types.ObjectId().toString(),
      url: result.imageUrl,
      cleanBackgroundUrl: result.cleanBackgroundUrl || result.imageUrl,
      prompt: result.revisedPrompt,
      conceptTitle: dto.conceptTitle || 'Concept',
      textOverlay: dto.text || '',
      visualDescription: dto.visual || '',
      selectedHostImage: excludeHost
        ? 'none'
        : selectedHost || (effectiveCustomHostUrl ? 'custom' : 'none'),
      logoPosition: excludeLogo ? 'none' : dto.logoPosition || 'top-right',
      aspectRatio: resolvedAspectRatio,
      mode: 'thumbnail',
      reviewIssues,
      // Safety-fallback images: the headline is live text over a text-free picture (see recompose/reword).
      ...(usedSafetyFallback ? { localHeadline: true } : {}),
      createdAt: new Date(),
    };

    if (dto.messageId && Types.ObjectId.isValid(dto.messageId)) {
      await this.threadModel.updateOne(
        { _id: threadId, 'messages._id': new Types.ObjectId(dto.messageId) },
        {
          $push: { 'messages.$.metadata.images': imageObj },
          // the concept has its picture now: it is no longer waiting for a photo
          $unset: { [`messages.$.metadata.waitingPhotos.${this.conceptKey(dto.conceptTitle)}`]: 1 },
        },
      );
    } else {
      const targetMessage =
        thread.messages
          .slice()
          .reverse()
          .find(
            (m) =>
              m.role === 'assistant' &&
              (m.content.includes('Concept') ||
                (dto.text &&
                  m.content.toLowerCase().includes(dto.text.toLowerCase()))),
          ) ||
        thread.messages
          .slice()
          .reverse()
          .find((m) => m.role === 'assistant');

      if (targetMessage && targetMessage._id) {
        await this.threadModel.updateOne(
          { _id: threadId, 'messages._id': targetMessage._id },
          { $push: { 'messages.$.metadata.images': imageObj } },
        );
      } else if (thread.messages.length > 0) {
        const lastMsgIdx = thread.messages.length - 1;
        await this.threadModel.updateOne(
          { _id: threadId },
          { $push: { [`messages.${lastMsgIdx}.metadata.images`]: imageObj } },
        );
      }
    }

    return { ...result, image: imageObj };
  }

  /**
   * Generate a scene image (16:9 cinematic b-roll/background).
   * No host face compositing — only optional logo overlay.
   */
  async generateSceneImage(
    threadId: string,
    dto: {
      scene: string;
      style: string;
      colors: string;
      textOverlay?: string;
      videoTitle?: string;
      referenceImageUrl?: string;
      logoPosition?: 'top-right' | 'none';
      messageId?: string;
    },
  ) {
    const thread = await this.threadModel.findById(threadId);
    if (!thread) throw new NotFoundException(`Thread ${threadId} not found`);

    let videoDoc: any = null;
    let videoContextTitle = dto.videoTitle || thread.title;
    if (thread.videoId) {
      try {
        videoDoc = await this.videoModel.findById(thread.videoId).lean();
        if (videoDoc)
          videoContextTitle =
            videoDoc.youtubeTitle || videoDoc.title || videoContextTitle;
      } catch {
        /* optional */
      }
    }

    const storyContext = await this.openaiService.extractStoryContextFromThread(
      {
        videoTitle: videoContextTitle,
        videoDescription: videoDoc?.description,
        recentMessages: thread.messages,
        userPrompt: dto.scene,
      },
    );

    const result = await this.openaiService.generateSceneImage({
      scene: dto.scene,
      style: dto.style,
      colors: dto.colors,
      textOverlay: dto.textOverlay,
      videoTitle: videoContextTitle,
      storyContext,
      referenceImageUrl: dto.referenceImageUrl,
    });

    // Optionally composite logo only (no host face)
    let finalImageUrl = result.imageUrl;
    if (dto.logoPosition && dto.logoPosition !== 'none') {
      try {
        const composedBuffer = await this.composerService.composeThumbnail({
          backgroundInput: result.imageUrl,
          logoPosition: dto.logoPosition || 'top-right',
          selectedHostImage: 'none',
          excludeHost: true,
        });
        const isMinioReady = await this.minioService
          .isAvailable()
          .catch(() => false);
        if (isMinioReady) {
          try {
            finalImageUrl = await this.minioService.uploadThumbnail(
              'system',
              `scene_composed_${Date.now()}.png`,
              composedBuffer,
            );
          } catch {
            const filename = `scene_composed_${Date.now()}.png`;
            const genDir = path.join(
              process.cwd(),
              'src',
              'assets',
              'generated',
            );
            if (!fs.existsSync(genDir))
              fs.mkdirSync(genDir, { recursive: true });
            fs.writeFileSync(path.join(genDir, filename), composedBuffer);
            finalImageUrl = `/api/assets/generated/${filename}`;
          }
        } else {
          const filename = `scene_composed_${Date.now()}.png`;
          const genDir = path.join(process.cwd(), 'src', 'assets', 'generated');
          if (!fs.existsSync(genDir)) fs.mkdirSync(genDir, { recursive: true });
          fs.writeFileSync(path.join(genDir, filename), composedBuffer);
          finalImageUrl = `/api/assets/generated/${filename}`;
        }
      } catch {
        /* use raw image if compositing fails */
      }
    }

    const imageObj = {
      id: new Types.ObjectId().toString(),
      url: finalImageUrl,
      cleanBackgroundUrl: result.imageUrl,
      prompt: result.revisedPrompt,
      conceptTitle: 'Scene',
      textOverlay: dto.textOverlay || '',
      visualDescription: dto.scene || '',
      isSceneImage: true,
      mode: 'scene',
      createdAt: new Date(),
    };

    // Store in message (same pattern as generateThumbnailImage)
    if (dto.messageId && Types.ObjectId.isValid(dto.messageId)) {
      await this.threadModel.updateOne(
        { _id: threadId, 'messages._id': new Types.ObjectId(dto.messageId) },
        { $push: { 'messages.$.metadata.images': imageObj } },
      );
    } else {
      const targetMessage = thread.messages
        .slice()
        .reverse()
        .find((m) => m.role === 'assistant');
      if (targetMessage && targetMessage._id) {
        await this.threadModel.updateOne(
          { _id: threadId, 'messages._id': targetMessage._id },
          { $push: { 'messages.$.metadata.images': imageObj } },
        );
      } else if (thread.messages.length > 0) {
        const lastMsgIdx = thread.messages.length - 1;
        await this.threadModel.updateOne(
          { _id: threadId },
          { $push: { [`messages.${lastMsgIdx}.metadata.images`]: imageObj } },
        );
      }
    }

    return { ...result, image: imageObj };
  }

  /**
   * Direct image edit — takes base image + prompt + optional reference images.
   * Calls images.edit API directly, stores result in message metadata.
   */
  async editImage(
    threadId: string,
    dto: {
      prompt: string;
      baseImageUrl: string;
      referenceImageUrls?: string[];
      mode?: 'thumbnail' | 'scene';
      selectedHostImage?: string;
      excludeHost?: boolean;
      excludeLogo?: boolean;
      logoPosition?: 'top-left' | 'top-right' | 'none';
      aspectRatio?: '16:9' | '9:16';
      customHostUrl?: string;
      customHostImage?: string;
      textOverlay?: string;
      visualDescription?: string;
    },
  ) {
    const thread = await this.threadModel.findById(threadId);
    if (!thread) throw new NotFoundException(`Thread ${threadId} not found`);

    // Auto-name thread if first message
    this.handleFirstMessage(threadId, thread, dto.prompt);

    let videoDoc: any = null;
    let videoContextTitle = thread.title;
    if (thread.videoId) {
      try {
        videoDoc = await this.videoModel.findById(thread.videoId).lean();
        if (videoDoc)
          videoContextTitle =
            videoDoc.youtubeTitle || videoDoc.title || videoContextTitle;
      } catch {
        /* optional */
      }
    }

    // Directives parsing on edit prompt
    const parsedDirectives = this.parseClientThumbnailDirectives(
      dto.prompt,
      thread.messages,
    );

    // Context resolution from parent thumbnail metadata
    let matchedImg: any = null;
    let matchedMessageId: string | undefined;
    let resolvedAspectRatio: '16:9' | '9:16' | undefined =
      dto.aspectRatio || parsedDirectives.aspectRatio;
    if (thread.messages) {
      const cleanBase = (dto.baseImageUrl || '').split('?')[0];
      for (const msg of thread.messages.slice().reverse()) {
        const found = (msg as any).metadata?.images?.find(
          (img: any) =>
            (img.url && img.url.split('?')[0] === cleanBase) ||
            (img.cleanBackgroundUrl &&
              img.cleanBackgroundUrl.split('?')[0] === cleanBase),
        );
        if (found) {
          matchedImg = found;
          matchedMessageId = (msg as any)._id?.toString();
          if (!resolvedAspectRatio && found.aspectRatio) {
            resolvedAspectRatio = found.aspectRatio;
          }
          break;
        }
      }
    }

    const storyContext = await this.openaiService.extractStoryContextFromThread(
      {
        videoTitle: videoContextTitle,
        videoDescription: videoDoc?.description,
        recentMessages: thread.messages,
        userPrompt: dto.prompt,
      },
    );

    // Run gpt-5.6-luna compiler middleware to disambiguate intent and shield main subject
    const compiledDecision = await this.openaiService.compileEditIntent({
      clientPrompt: dto.prompt,
      videoTitle: videoContextTitle,
      storyContext,
      visualDescription:
        dto.visualDescription || matchedImg?.visualDescription || dto.prompt,
      textOverlay: dto.textOverlay || matchedImg?.textOverlay || '',
      currentHostImage: matchedImg?.selectedHostImage || dto.selectedHostImage,
      currentAspectRatio: resolvedAspectRatio || '16:9',
      recentMessages: thread.messages,
    });

    // Disambiguate uploaded images: Host vs Story Subject
    const incomingUploadedUrls = [...(dto.referenceImageUrls || [])];
    const rawCustomHost =
      dto.customHostUrl ||
      dto.customHostImage ||
      parsedDirectives.customHostUrl;
    let effectiveCustomHost = rawCustomHost;
    const diffusionReferenceUrls: string[] = [];

    for (const u of incomingUploadedUrls) {
      if (
        u === rawCustomHost ||
        compiledDecision.uploadedImageRole === 'host'
      ) {
        if (!effectiveCustomHost) effectiveCustomHost = u;
      } else {
        diffusionReferenceUrls.push(u);
      }
    }

    // Derive overlay flags from middleware decision with top priority
    let excludeHost: boolean;
    if (dto.excludeHost !== undefined) {
      excludeHost = dto.excludeHost;
    } else if (compiledDecision.overlayActions.host === 'remove') {
      excludeHost = true;
    } else if (
      compiledDecision.overlayActions.host === 'keep' ||
      compiledDecision.overlayActions.host === 'change_image'
    ) {
      excludeHost = false;
    } else {
      excludeHost =
        parsedDirectives.excludeHost === true ||
        dto.selectedHostImage === 'none';
    }

    let excludeLogo: boolean;
    if (dto.excludeLogo !== undefined) {
      excludeLogo = dto.excludeLogo;
    } else if (compiledDecision.overlayActions.logo === 'remove') {
      excludeLogo = true;
    } else if (
      compiledDecision.overlayActions.logo === 'keep' ||
      compiledDecision.overlayActions.logo === 'top-left' ||
      compiledDecision.overlayActions.logo === 'top-right'
    ) {
      excludeLogo = false;
    } else {
      excludeLogo =
        dto.logoPosition === 'none' || parsedDirectives.excludeLogo === true;
    }

    if (
      compiledDecision.overlayActions.aspectRatio &&
      compiledDecision.overlayActions.aspectRatio !== 'keep'
    ) {
      resolvedAspectRatio = compiledDecision.overlayActions.aspectRatio;
    }
    const finalAspectRatio: '16:9' | '9:16' = resolvedAspectRatio || '16:9';

    // A different shape cannot be edited from the old picture (the model crops faces and
    // misplaces the headline), so rebuild the same concept at the new ratio from the photos.
    const baseRatio: '16:9' | '9:16' = matchedImg?.aspectRatio === '9:16' ? '9:16' : '16:9';
    if (matchedImg?.styleId && finalAspectRatio !== baseRatio) {
      throw new BadRequestException('This style is made for 16:9 only. For a vertical thumbnail use Concept 1 or 2.');
    }
    if (
      matchedImg &&
      matchedMessageId &&
      finalAspectRatio !== baseRatio &&
      (matchedImg.textOverlay || matchedImg.visualDescription)
    ) {
      this.logger.log(
        `[Thumbnail Edit] ratio ${baseRatio} -> ${finalAspectRatio}: rebuilding the concept instead of editing the old picture`,
      );
      const validLogo = ['top-left', 'top-right', 'none'].includes(matchedImg.logoPosition)
        ? matchedImg.logoPosition
        : undefined;
      const rebuilt: any = await this.runThumbnailGeneration(threadId, {
        text: matchedImg.textOverlay || '',
        visual: matchedImg.visualDescription || dto.prompt,
        colors: '',
        conceptTitle: matchedImg.conceptTitle,
        messageId: matchedMessageId,
        aspectRatio: finalAspectRatio,
        selectedHostImage: matchedImg.selectedHostImage,
        logoPosition: validLogo,
        excludeHost: matchedImg.selectedHostImage === 'none' ? true : undefined,
        customLayoutInstructions: dto.prompt,
      });
      if (rebuilt?.needsPhoto?.length) {
        throw new BadRequestException(
          rebuilt.message || 'A real photo is needed to rebuild this thumbnail at the new size.',
        );
      }
      return rebuilt;
    }

    // Prioritize clean un-composited background so OpenAI operates on clean scene pixels
    const baseImageToSend = matchedImg?.cleanBackgroundUrl || dto.baseImageUrl;

    // Look back in thread messages to find original concept's host if restoring
    let threadOriginalHost: string | undefined;
    for (const msg of thread.messages) {
      if (msg.metadata?.images) {
        for (const img of msg.metadata.images as any[]) {
          if (
            img.selectedHostImage &&
            img.selectedHostImage !== 'none' &&
            (/^host_\d+(\.png)?$/i.test(img.selectedHostImage) ||
              img.selectedHostImage === 'default')
          ) {
            threadOriginalHost = img.selectedHostImage;
            break;
          }
        }
      }
      if (threadOriginalHost) break;
    }

    const rawNewHost = compiledDecision.overlayActions.newHostImage;
    const isValidHostFilename =
      typeof rawNewHost === 'string' &&
      (/^host_\d+(\.png)?$/i.test(rawNewHost) || rawNewHost === 'default');

    let resolvedHostImage = 'none';
    if (!excludeHost) {
      if (isValidHostFilename) {
        resolvedHostImage =
          rawNewHost.endsWith('.png') || rawNewHost === 'default'
            ? rawNewHost
            : `${rawNewHost}.png`;
      } else if (
        dto.selectedHostImage &&
        dto.selectedHostImage !== 'none' &&
        (/^host_\d+(\.png)?$/i.test(dto.selectedHostImage) ||
          dto.selectedHostImage === 'default')
      ) {
        resolvedHostImage = dto.selectedHostImage;
      } else if (
        matchedImg?.selectedHostImage &&
        matchedImg.selectedHostImage !== 'none' &&
        (/^host_\d+(\.png)?$/i.test(matchedImg.selectedHostImage) ||
          matchedImg.selectedHostImage === 'default')
      ) {
        resolvedHostImage = matchedImg.selectedHostImage;
      } else if (threadOriginalHost) {
        resolvedHostImage = threadOriginalHost;
      } else {
        resolvedHostImage = 'default';
      }
    }

    this.logger.log(
      `[Thumbnail Edit] Processing edit request for thread ${threadId}:\n` +
        `- Client Prompt: "${dto.prompt}"\n` +
        `- Category: ${compiledDecision.category}\n` +
        `- Middleware Intent: "${compiledDecision.userIntentSummary}"\n` +
        `- Main Subject Decision: ${compiledDecision.sceneActions?.mainSubject || 'keep_intact'}\n` +
        `- Host Action: ${compiledDecision.overlayActions.host} (excludeHost: ${excludeHost}, selectedHost: ${resolvedHostImage}, customHost: ${effectiveCustomHost || 'none'})\n` +
        `- Logo Action: ${compiledDecision.overlayActions.logo} (excludeLogo: ${excludeLogo})\n` +
        `- Base Image Sent: ${baseImageToSend}`,
    );

    // Instant 50ms Overlay-Only Path: When user only changes host/logo and no scene modifications
    if (compiledDecision.category === 'overlay_only' && baseImageToSend) {
      this.logger.log(
        `[Thumbnail Edit] Executing instant overlay-only composition via Sharp (zero background drift)...`,
      );

      let customHostBuffer: Buffer | undefined;
      if (effectiveCustomHost && !excludeHost) {
        try {
          customHostBuffer =
            await this.composerService.fetchBufferFromUrl(effectiveCustomHost);
        } catch (e: any) {
          this.logger.warn(`Failed to fetch custom host buffer: ${e.message}`);
        }
      }

      const composedBuffer = await this.composerService.composeThumbnail({
        backgroundInput: baseImageToSend,
        selectedHostImage: excludeHost ? 'none' : resolvedHostImage,
        customHostBuffer,
        excludeHost,
        logoPosition: excludeLogo ? 'none' : dto.logoPosition || 'top-right',
        excludeLogo,
        aspectRatio: finalAspectRatio,
      });

      let finalUrl: string;
      const isMinioReady = await this.minioService
        .isAvailable()
        .catch(() => false);
      if (isMinioReady) {
        try {
          finalUrl = await this.minioService.uploadThumbnail(
            'system',
            `edited_${Date.now()}.png`,
            composedBuffer,
          );
        } catch {
          const filename = `edited_${Date.now()}.png`;
          const genDir = path.join(process.cwd(), 'src', 'assets', 'generated');
          if (!fs.existsSync(genDir)) fs.mkdirSync(genDir, { recursive: true });
          fs.writeFileSync(path.join(genDir, filename), composedBuffer);
          finalUrl = `/api/assets/generated/${filename}`;
        }
      } else {
        const filename = `edited_${Date.now()}.png`;
        const genDir = path.join(process.cwd(), 'src', 'assets', 'generated');
        if (!fs.existsSync(genDir)) fs.mkdirSync(genDir, { recursive: true });
        fs.writeFileSync(path.join(genDir, filename), composedBuffer);
        finalUrl = `/api/assets/generated/${filename}`;
      }

      const imageObj = {
        id: new Types.ObjectId().toString(),
        url: finalUrl,
        cleanBackgroundUrl: baseImageToSend,
        prompt: matchedImg?.prompt || dto.prompt,
        conceptTitle: 'Edit',
        textOverlay: matchedImg?.textOverlay || dto.textOverlay || '',
        visualDescription: compiledDecision.userIntentSummary || dto.prompt,
        selectedHostImage: resolvedHostImage,
        logoPosition: excludeLogo ? 'none' : dto.logoPosition || 'top-right',
        aspectRatio: finalAspectRatio,
        mode: dto.mode || 'thumbnail',
        createdAt: new Date(),
      };

      const assistantMessage: Message = {
        role: 'assistant',
        content: `Edited image: ${dto.prompt}`,
        metadata: {
          category: 'image',
          images: [imageObj],
        },
        createdAt: new Date(),
      };

      await this.threadModel.findByIdAndUpdate(threadId, {
        $push: { messages: assistantMessage },
        $set: { updatedAt: new Date() },
      });

      return { imageUrl: finalUrl, image: imageObj };
    }

    // Diffusion Path (Scene / Hybrid Edit)
    const result = await this.openaiService.editImageWithReference(
      baseImageToSend,
      compiledDecision.compiledDiffusionPrompt || dto.prompt,
      {
        referenceImageUrls: diffusionReferenceUrls,
        mode: dto.mode || 'thumbnail',
        selectedHostImage: resolvedHostImage,
        customHostUrl: effectiveCustomHost,
        excludeHost,
        excludeLogo,
        logoPosition: excludeLogo ? 'none' : dto.logoPosition || 'top-right',
        aspectRatio: finalAspectRatio,
        storyContext,
      },
    );

    const imageObj = {
      id: new Types.ObjectId().toString(),
      url: result.imageUrl,
      cleanBackgroundUrl: result.cleanBackgroundUrl || result.imageUrl,
      prompt: result.revisedPrompt,
      conceptTitle: 'Edit',
      textOverlay:
        compiledDecision.sceneActions?.newHeadlineText ||
        matchedImg?.textOverlay ||
        dto.textOverlay ||
        '',
      visualDescription: compiledDecision.userIntentSummary || dto.prompt,
      selectedHostImage: resolvedHostImage,
      logoPosition: excludeLogo ? 'none' : dto.logoPosition || 'top-right',
      aspectRatio: finalAspectRatio,
      mode: dto.mode || 'thumbnail',
      createdAt: new Date(),
    };

    // Store as assistant message with image
    const assistantMessage: Message = {
      role: 'assistant',
      content: `Edited image: ${dto.prompt}`,
      metadata: {
        category: 'image',
        images: [imageObj],
      },
      createdAt: new Date(),
    };

    await this.threadModel.findByIdAndUpdate(threadId, {
      $push: { messages: assistantMessage },
      $set: { updatedAt: new Date() },
    });

    return { imageUrl: result.imageUrl, image: imageObj };
  }

  /**
   * Change only the headline of a finished thumbnail. The picture is edited once with an
   * instruction to keep everything else; the result is read back to confirm the spelling, with
   * one automatic fix. The original image stays in the chat, the new one is added next to it.
   */
  async rewordThumbnail(
    threadId: string,
    dto: {
      baseImageUrl: string;
      /** The new words: one string (line breaks or " / " between lines) or `lines`. */
      text?: string;
      /** The new words, one entry per line (the editor's one box per line). */
      lines?: string[];
      /** A new photo of the main person, already uploaded (replaces the face, keeps the rest). */
      photoUrl?: string;
      aspectRatio?: '16:9' | '9:16';
      selectedHostImage?: string;
      customHostUrl?: string;
      logoPosition?: 'top-left' | 'top-right' | 'none';
    },
  ) {
    const thread = await this.threadModel.findById(threadId);
    if (!thread) throw new NotFoundException(`Thread ${threadId} not found`);

    const cleaned = cleanRewordText(dto.lines?.length ? dto.lines : dto.text || '');
    if ('error' in cleaned) throw new BadRequestException(cleaned.error);
    const newText = cleaned.text;

    let matchedImg: any = null;
    const cleanBase = (dto.baseImageUrl || '').split('?')[0];
    for (const msg of (thread.messages || []).slice().reverse()) {
      const found = (msg as any).metadata?.images?.find(
        (img: any) =>
          (img.url && img.url.split('?')[0] === cleanBase) ||
          (img.cleanBackgroundUrl && img.cleanBackgroundUrl.split('?')[0] === cleanBase),
      );
      if (found) {
        matchedImg = found;
        break;
      }
    }

    // Same look as the picture being reworded: ratio, host and logo are kept.
    const aspectRatio: '16:9' | '9:16' =
      dto.aspectRatio || (matchedImg?.aspectRatio === '9:16' ? '9:16' : '16:9');
    const selectedHost: string =
      dto.selectedHostImage || matchedImg?.selectedHostImage || 'default';
    const excludeHost = selectedHost === 'none';
    const logoPosition: 'top-left' | 'top-right' | 'none' =
      dto.logoPosition ||
      (['top-left', 'top-right', 'none'].includes(matchedImg?.logoPosition)
        ? matchedImg.logoPosition
        : 'top-right');
    const excludeLogo = logoPosition === 'none';
    const base = matchedImg?.cleanBackgroundUrl || dto.baseImageUrl;
    if (matchedImg?.styleId) {
      if (dto.photoUrl)
        throw new BadRequestException(
          'To use another photo on this style, send the photo in the chat, say who it is, and press 1-Click Generate on that style.',
        );
      return this.redrawStyleImage(threadId, matchedImg, {
        lines: twoLines(newText),
        quoted: false,
        tag: matchedImg.styleTag,
        selectedHost,
        logoPosition,
        customHostUrl: dto.customHostUrl,
        conceptTitle: `${STYLE_TITLES[matchedImg.styleId as ThumbnailStyleId]} (reworded)`,
        message: `Reworded thumbnail: ${newText}`,
        extra: { rewordedFrom: matchedImg.id },
      });
    }
    // Safety-fallback image (headline is live text over a text-free picture): reword it locally.
    if (matchedImg?.localHeadline === true && !dto.photoUrl) {
      return this.redrawLocalHeadline(threadId, matchedImg, {
        text: newText,
        base,
        aspectRatio,
        selectedHost,
        excludeHost,
        excludeLogo,
        logoPosition,
        customHostUrl: dto.customHostUrl,
        conceptTitle: matchedImg?.conceptTitle ? `${matchedImg.conceptTitle} (reworded)` : 'Reworded',
        message: `Reworded thumbnail: ${newText}`,
        extra: { rewordedFrom: matchedImg?.id },
      });
    }
    const zones = layoutZones({ aspectRatio, logoPosition, excludeLogo, excludeHost });
    const editOptions = {
      referenceImageUrls: dto.photoUrl ? [dto.photoUrl] : ([] as string[]),
      mode: 'thumbnail' as const,
      selectedHostImage: selectedHost,
      customHostUrl: dto.customHostUrl,
      excludeHost,
      excludeLogo,
      logoPosition,
      aspectRatio,
    };

    let result = await this.openaiService.editImageWithReference(
      base,
      rewordPrompt({
        oldText: matchedImg?.textOverlay,
        newText,
        zoneRules: zonePrompt(zones, newText),
        hasNewPhoto: !!dto.photoUrl,
      }),
      editOptions,
    );

    let reviewIssues: string[] = [];
    const check = await this.openaiService.reviewThumbnailText({
      imageUrl: result.imageUrl,
      headline: newText,
      excludeLogo,
      excludeHost,
    });
    if (!check.ok) {
      try {
        const fixed = await this.openaiService.editImageWithReference(
          result.cleanBackgroundUrl || result.imageUrl,
          'Fix ONLY the headline lettering. Problems: ' +
            check.issues.join('; ') +
            '. Keep the people, faces, expressions, setting, colors and composition exactly the same.\n' +
            zonePrompt(zones, newText),
          editOptions,
        );
        const recheck = await this.openaiService.reviewThumbnailText({
          imageUrl: fixed.imageUrl,
          headline: newText,
          excludeLogo,
          excludeHost,
        });
        result = fixed;
        reviewIssues = recheck.issues;
      } catch (fixErr: any) {
        this.logger.warn(`[Thumbnail Reword] Headline fix failed: ${fixErr.message}`);
        reviewIssues = check.issues;
      }
    }

    const imageObj = {
      id: new Types.ObjectId().toString(),
      url: result.imageUrl,
      cleanBackgroundUrl: result.cleanBackgroundUrl || result.imageUrl,
      prompt: result.revisedPrompt,
      conceptTitle: matchedImg?.conceptTitle
        ? `${matchedImg.conceptTitle} (reworded)`
        : 'Reworded',
      textOverlay: newText,
      visualDescription: matchedImg?.visualDescription || '',
      selectedHostImage: selectedHost,
      logoPosition,
      aspectRatio,
      mode: 'thumbnail',
      reviewIssues,
      rewordedFrom: matchedImg?.id,
      createdAt: new Date(),
    };
    await this.threadModel.findByIdAndUpdate(threadId, {
      $push: {
        messages: {
          role: 'assistant',
          content: `Reworded thumbnail: ${newText}`,
          metadata: { category: 'image', images: [imageObj] },
          createdAt: new Date(),
        } as Message,
      },
      $set: { updatedAt: new Date() },
    });
    return { imageUrl: result.imageUrl, image: imageObj };
  }

  /**
   * "Remove the words": the same finished thumbnail with no lettering, to use as a background picture.
   * The AI draws the headline, so the AI takes it off; the photo, scene and layout stay.
   */
  async removeThumbnailText(
    threadId: string,
    dto: {
      baseImageUrl: string;
      photoUrl?: string;
      aspectRatio?: '16:9' | '9:16';
      selectedHostImage?: string;
      customHostUrl?: string;
      logoPosition?: 'top-left' | 'top-right' | 'none';
    },
  ) {
    const thread = await this.threadModel.findById(threadId);
    if (!thread) throw new NotFoundException(`Thread ${threadId} not found`);

    let matchedImg: any = null;
    const cleanBase = (dto.baseImageUrl || '').split('?')[0];
    for (const msg of (thread.messages || []).slice().reverse()) {
      const found = (msg as any).metadata?.images?.find(
        (img: any) =>
          (img.url && img.url.split('?')[0] === cleanBase) ||
          (img.cleanBackgroundUrl && img.cleanBackgroundUrl.split('?')[0] === cleanBase),
      );
      if (found) {
        matchedImg = found;
        break;
      }
    }

    const aspectRatio: '16:9' | '9:16' =
      dto.aspectRatio || (matchedImg?.aspectRatio === '9:16' ? '9:16' : '16:9');
    const selectedHost: string = dto.selectedHostImage || matchedImg?.selectedHostImage || 'default';
    const excludeHost = selectedHost === 'none';
    const logoPosition: 'top-left' | 'top-right' | 'none' =
      dto.logoPosition ||
      (['top-left', 'top-right', 'none'].includes(matchedImg?.logoPosition) ? matchedImg.logoPosition : 'top-right');
    const excludeLogo = logoPosition === 'none';
    const base = matchedImg?.cleanBackgroundUrl || dto.baseImageUrl;
    if (matchedImg?.styleId && !dto.photoUrl) {
      return this.redrawStyleImage(threadId, matchedImg, {
        lines: [],
        quoted: false,
        selectedHost,
        logoPosition,
        customHostUrl: dto.customHostUrl,
        conceptTitle: `${STYLE_TITLES[matchedImg.styleId as ThumbnailStyleId]} (no words)`,
        message: 'Thumbnail without words',
        extra: { textRemovedFrom: matchedImg.id },
      });
    }
    // Safety-fallback image: the words are live text over a text-free picture, so just draw it without them.
    if (matchedImg?.localHeadline === true && !dto.photoUrl) {
      return this.redrawLocalHeadline(threadId, matchedImg, {
        text: '',
        base,
        aspectRatio,
        selectedHost,
        excludeHost,
        excludeLogo,
        logoPosition,
        customHostUrl: dto.customHostUrl,
        conceptTitle: matchedImg?.conceptTitle ? `${matchedImg.conceptTitle} (no words)` : 'No words',
        message: 'Thumbnail without words',
        extra: { textRemovedFrom: matchedImg?.id },
      });
    }
    const zones = layoutZones({ aspectRatio, logoPosition, excludeLogo, excludeHost });

    const result = await this.openaiService.editImageWithReference(
      base,
      removeTextPrompt({
        oldText: matchedImg?.textOverlay,
        zoneRules: zonePrompt(zones),
        hasNewPhoto: !!dto.photoUrl,
      }),
      {
        referenceImageUrls: dto.photoUrl ? [dto.photoUrl] : [],
        mode: 'thumbnail',
        selectedHostImage: selectedHost,
        customHostUrl: dto.customHostUrl,
        excludeHost,
        excludeLogo,
        logoPosition,
        aspectRatio,
      },
    );

    const imageObj = {
      id: new Types.ObjectId().toString(),
      url: result.imageUrl,
      cleanBackgroundUrl: result.cleanBackgroundUrl || result.imageUrl,
      prompt: result.revisedPrompt,
      conceptTitle: matchedImg?.conceptTitle ? `${matchedImg.conceptTitle} (no words)` : 'No words',
      textOverlay: '',
      visualDescription: matchedImg?.visualDescription || '',
      selectedHostImage: selectedHost,
      logoPosition,
      aspectRatio,
      mode: 'thumbnail',
      textRemovedFrom: matchedImg?.id,
      createdAt: new Date(),
    };
    await this.threadModel.findByIdAndUpdate(threadId, {
      $push: {
        messages: {
          role: 'assistant',
          content: 'Thumbnail without words',
          metadata: { category: 'image', images: [imageObj] },
          createdAt: new Date(),
        } as Message,
      },
      $set: { updatedAt: new Date() },
    });
    return { imageUrl: result.imageUrl, image: imageObj };
  }

  /** Stores a composed PNG in MinIO, or on local disk when MinIO is unavailable (same as the other image paths). */
  private async storeComposedPng(buffer: Buffer, prefix: string): Promise<string> {
    const filename = `${prefix}_${Date.now()}.png`;
    const ready = await this.minioService.isAvailable().catch(() => false);
    if (ready) {
      try {
        return await this.minioService.uploadThumbnail('system', filename, buffer);
      } catch {
        /* save locally below */
      }
    }
    const genDir = path.join(process.cwd(), 'src', 'assets', 'generated');
    if (!fs.existsSync(genDir)) fs.mkdirSync(genDir, { recursive: true });
    fs.writeFileSync(path.join(genDir, filename), buffer);
    return `/api/assets/generated/${filename}`;
  }

  /**
   * Safety-fallback images keep their headline as live text over a text-free picture, so rewording or
   * removing the words is drawn locally with no AI call (the AI would refuse the person's face again).
   */
  private async redrawLocalHeadline(
    threadId: string,
    matchedImg: any,
    o: {
      text: string;
      base: string;
      aspectRatio: '16:9' | '9:16';
      selectedHost: string;
      excludeHost: boolean;
      excludeLogo: boolean;
      logoPosition: 'top-left' | 'top-right' | 'none';
      customHostUrl?: string;
      conceptTitle: string;
      message: string;
      extra: Record<string, any>;
    },
  ) {
    let customHostBuffer: Buffer | undefined;
    if (o.customHostUrl && !o.excludeHost) {
      try {
        customHostBuffer = await this.composerService.fetchBufferFromUrl(o.customHostUrl);
      } catch (e: any) {
        this.logger.warn(`Failed to fetch custom host buffer for local headline: ${e.message}`);
      }
    }
    const logoPosition = o.excludeLogo ? 'none' : o.logoPosition;
    const host = o.excludeHost ? 'none' : o.selectedHost;
    const hasText = !!o.text.trim();
    let buffer: Buffer;
    let issues: string[] = [];
    if (hasText) {
      const composed = await this.composerService.composeStudioThumbnail({
        backgroundInput: o.base,
        text: o.text,
        textSide: 'left',
        aspectRatio: o.aspectRatio,
        excludeHost: o.excludeHost,
        excludeLogo: o.excludeLogo,
        logoPosition,
        selectedHostImage: host,
        customHostBuffer,
      });
      buffer = composed.buffer;
      issues = composed.issues;
    } else {
      buffer = Buffer.from(
        await this.composerService.composeThumbnail({
          backgroundInput: o.base,
          selectedHostImage: host,
          customHostBuffer,
          excludeHost: o.excludeHost,
          logoPosition,
          excludeLogo: o.excludeLogo,
          aspectRatio: o.aspectRatio,
        }),
      );
    }
    const imageUrl = await this.storeComposedPng(buffer, hasText ? 'reworded' : 'no_words');
    const imageObj = {
      id: new Types.ObjectId().toString(),
      url: imageUrl,
      cleanBackgroundUrl: o.base,
      prompt: matchedImg?.prompt || 'Local headline',
      conceptTitle: o.conceptTitle,
      textOverlay: o.text,
      visualDescription: matchedImg?.visualDescription || '',
      selectedHostImage: host,
      logoPosition,
      aspectRatio: o.aspectRatio,
      mode: 'thumbnail',
      reviewIssues: issues,
      ...(hasText ? { localHeadline: true } : {}),
      ...o.extra,
      createdAt: new Date(),
    };
    await this.threadModel.findByIdAndUpdate(threadId, {
      $push: {
        messages: {
          role: 'assistant',
          content: o.message,
          metadata: { category: 'image', images: [imageObj] },
          createdAt: new Date(),
        } as Message,
      },
      $set: { updatedAt: new Date() },
    });
    return { imageUrl, image: imageObj };
  }

  /**
   * Direct image generation — takes a text prompt, generates image directly.
   * No concept cards, no intermediate steps. For "Generate Image" mode.
   */
  async generateImageDirect(
    threadId: string,
    dto: {
      prompt: string;
      videoTitle?: string;
      logoPosition?: 'top-right' | 'none';
    },
  ) {
    const thread = await this.threadModel.findById(threadId);
    if (!thread) throw new NotFoundException(`Thread ${threadId} not found`);

    // Auto-name thread if first message
    this.handleFirstMessage(threadId, thread, dto.prompt);

    let videoDoc: any = null;
    let videoContextTitle = dto.videoTitle || thread.title;
    if (thread.videoId) {
      try {
        videoDoc = await this.videoModel.findById(thread.videoId).lean();
        if (videoDoc)
          videoContextTitle =
            videoDoc.youtubeTitle || videoDoc.title || videoContextTitle;
      } catch {
        /* optional */
      }
    }

    const storyContext = await this.openaiService.extractStoryContextFromThread(
      {
        videoTitle: videoContextTitle,
        videoDescription: videoDoc?.description,
        recentMessages: thread.messages,
        userPrompt: dto.prompt,
      },
    );

    const result = await this.openaiService.generateSceneImage({
      scene: dto.prompt,
      style: 'Cinematic, dramatic, realistic photography',
      colors: '',
      videoTitle: videoContextTitle,
      storyContext,
    });

    // Optionally composite logo only if explicitly requested
    let finalImageUrl = result.imageUrl;
    if (dto.logoPosition && dto.logoPosition !== 'none') {
      try {
        const composedBuffer = await this.composerService.composeThumbnail({
          backgroundInput: result.imageUrl,
          logoPosition: dto.logoPosition || 'top-right',
          selectedHostImage: 'none',
          excludeHost: true,
        });
        const isMinioReady = await this.minioService
          .isAvailable()
          .catch(() => false);
        if (isMinioReady) {
          try {
            finalImageUrl = await this.minioService.uploadThumbnail(
              'system',
              `direct_${Date.now()}.png`,
              composedBuffer,
            );
          } catch {
            const filename = `direct_${Date.now()}.png`;
            const genDir = path.join(
              process.cwd(),
              'src',
              'assets',
              'generated',
            );
            if (!fs.existsSync(genDir))
              fs.mkdirSync(genDir, { recursive: true });
            fs.writeFileSync(path.join(genDir, filename), composedBuffer);
            finalImageUrl = `/api/assets/generated/${filename}`;
          }
        } else {
          const filename = `direct_${Date.now()}.png`;
          const genDir = path.join(process.cwd(), 'src', 'assets', 'generated');
          if (!fs.existsSync(genDir)) fs.mkdirSync(genDir, { recursive: true });
          fs.writeFileSync(path.join(genDir, filename), composedBuffer);
          finalImageUrl = `/api/assets/generated/${filename}`;
        }
      } catch {
        /* use raw image */
      }
    }

    const imageObj = {
      id: new Types.ObjectId().toString(),
      url: finalImageUrl,
      cleanBackgroundUrl: result.imageUrl,
      prompt: result.revisedPrompt,
      conceptTitle: 'Generated',
      textOverlay: '',
      visualDescription: dto.prompt,
      mode: 'scene' as const,
      aspectRatio: '16:9' as const,
      createdAt: new Date(),
    };

    const assistantMessage: Message = {
      role: 'assistant',
      content: dto.prompt,
      metadata: {
        category: 'image',
        images: [imageObj],
      },
      createdAt: new Date(),
    };

    await this.threadModel.findByIdAndUpdate(threadId, {
      $push: { messages: assistantMessage },
      $set: { updatedAt: new Date() },
    });

    return { imageUrl: finalImageUrl, image: imageObj };
  }

  /**
   * Recompose thumbnail overlay instantly without diffusion (zero background drift).
   * Finds the target message in thread.messages matching dto.baseImageUrl,
   * extracts its cleanBackgroundUrl, applies host cutout and/or logo, and appends to thread.
   */
  async recomposeThumbnailOverlay(
    threadId: string,
    dto: {
      baseImageUrl: string;
      selectedHostImage?: string;
      customHostUrl?: string;
      excludeHost?: boolean;
      logoPosition?: 'top-right' | 'none';
      excludeLogo?: boolean;
      aspectRatio?: '16:9' | '9:16';
    },
  ) {
    const thread = await this.threadModel.findById(threadId);
    if (!thread) throw new NotFoundException(`Thread ${threadId} not found`);

    // Match image from thread to retrieve cleanBackgroundUrl
    let matchedImg: any = null;
    for (const msg of thread.messages) {
      if (msg.metadata?.images) {
        matchedImg = (msg.metadata.images as any[]).find(
          (img) =>
            img.url === dto.baseImageUrl ||
            img.cleanBackgroundUrl === dto.baseImageUrl,
        );
        if (matchedImg) break;
      }
    }

    if (matchedImg?.styleId) {
      const host = dto.excludeHost ? 'none' : dto.selectedHostImage || matchedImg.selectedHostImage || 'none';
      return this.redrawStyleImage(threadId, matchedImg, {
        lines: String(matchedImg.textOverlay || '').split(' / ').filter(Boolean),
        quoted: !!matchedImg.styleQuoted,
        tag: matchedImg.styleTag,
        selectedHost: host,
        logoPosition: dto.excludeLogo ? 'none' : dto.logoPosition || matchedImg.logoPosition || 'none',
        customHostUrl: dto.customHostUrl,
        conceptTitle: 'Recompose',
        message: 'Thumbnail with the new host and logo layout',
        extra: {},
      });
    }

    const cleanCanvas = matchedImg?.cleanBackgroundUrl || dto.baseImageUrl;
    const excludeHost = dto.excludeHost ?? dto.selectedHostImage === 'none';
    const excludeLogo = dto.excludeLogo ?? dto.logoPosition === 'none';
    const finalAspectRatio: '16:9' | '9:16' =
      dto.aspectRatio || matchedImg?.aspectRatio || '16:9';

    let customHostBuffer: Buffer | undefined;
    if (dto.customHostUrl && !excludeHost) {
      try {
        customHostBuffer = await this.composerService.fetchBufferFromUrl(
          dto.customHostUrl,
        );
      } catch (e: any) {
        this.logger.warn(
          `Failed to fetch custom host buffer in recompose: ${e.message}`,
        );
      }
    }

    const resolvedHostImage = excludeHost
      ? 'none'
      : dto.selectedHostImage || matchedImg?.selectedHostImage || 'default';

    // Safety-fallback images carry their headline as live text over a text-free picture, so a new
    // host/logo layout must draw it again. Every other image takes the original path below.
    const keepLocalHeadline =
      matchedImg?.localHeadline === true && !!String(matchedImg?.textOverlay || '').trim();
    const composedBuffer = keepLocalHeadline
      ? (
          await this.composerService.composeStudioThumbnail({
            backgroundInput: cleanCanvas,
            text: matchedImg.textOverlay,
            textSide: 'left',
            aspectRatio: finalAspectRatio,
            excludeHost,
            excludeLogo,
            logoPosition: excludeLogo ? 'none' : dto.logoPosition || 'top-right',
            selectedHostImage: resolvedHostImage,
            customHostBuffer,
          })
        ).buffer
      : await this.composerService.composeThumbnail({
          backgroundInput: cleanCanvas,
          selectedHostImage: resolvedHostImage,
          customHostBuffer,
          excludeHost,
          logoPosition: excludeLogo ? 'none' : dto.logoPosition || 'top-right',
          excludeLogo,
          aspectRatio: finalAspectRatio,
        });

    let finalUrl: string;
    const filename = `recomposed_${Date.now()}.png`;
    const isMinioReady = await this.minioService
      .isAvailable()
      .catch(() => false);
    if (isMinioReady) {
      try {
        finalUrl = await this.minioService.uploadThumbnail(
          'system',
          filename,
          composedBuffer,
        );
      } catch {
        const genDir = path.join(process.cwd(), 'src', 'assets', 'generated');
        if (!fs.existsSync(genDir)) fs.mkdirSync(genDir, { recursive: true });
        fs.writeFileSync(path.join(genDir, filename), composedBuffer);
        finalUrl = `/api/assets/generated/${filename}`;
      }
    } else {
      const genDir = path.join(process.cwd(), 'src', 'assets', 'generated');
      if (!fs.existsSync(genDir)) fs.mkdirSync(genDir, { recursive: true });
      fs.writeFileSync(path.join(genDir, filename), composedBuffer);
      finalUrl = `/api/assets/generated/${filename}`;
    }

    const imageObj = {
      id: new Types.ObjectId().toString(),
      url: finalUrl,
      cleanBackgroundUrl: cleanCanvas,
      prompt: matchedImg?.prompt || 'Recomposed overlay',
      conceptTitle: 'Recompose',
      textOverlay: matchedImg?.textOverlay || '',
      visualDescription: matchedImg?.visualDescription || 'Overlay modified',
      selectedHostImage: resolvedHostImage,
      logoPosition: excludeLogo ? 'none' : dto.logoPosition || 'top-right',
      aspectRatio: finalAspectRatio,
      mode: matchedImg?.mode || 'thumbnail',
      ...(keepLocalHeadline ? { localHeadline: true } : {}),
      createdAt: new Date(),
    };

    const assistantMessage: Message = {
      role: 'assistant',
      content: `Updated host & layout overlay`,
      metadata: {
        category: 'image',
        images: [imageObj],
      },
      createdAt: new Date(),
    };

    await this.threadModel.findByIdAndUpdate(threadId, {
      $push: { messages: assistantMessage },
      $set: { updatedAt: new Date() },
    });

    return { imageUrl: finalUrl, image: imageObj };
  }

  async suggestSubjects(
    threadId: string,
    dto: { videoTitle?: string; visualConcept?: string },
  ) {
    const thread = await this.threadModel.findById(threadId);
    let title = dto.videoTitle || thread?.title || '';
    const concept = dto.visualConcept || '';

    if (!title && thread?.videoId) {
      try {
        const video = await this.videoModel.findById(thread.videoId).lean();
        if (video) title = video.youtubeTitle || video.title || '';
      } catch {
        /* ignore */
      }
    }

    return this.subjectReferenceService.detectAndFetchSubjects(
      title,
      concept,
      await this.photoOverrides(thread?.channelId),
    );
  }

  async searchSubjectImage(query: string) {
    const found =
      await this.subjectReferenceService.searchSubjectPublicImage(query);
    return {
      name: query,
      imageUrl: found?.imageUrl,
      source: found?.source,
      photoStatus: found?.imageUrl ? 'verified' : 'missing',
    };
  }

  /**
   * Before thumbnail concepts are written, tell the model which real people have a
   * usable photo, so concepts never depend on a face the system would have to invent.
   * Results are cached, so the later image step reuses the same verified photos.
   */
  private async photoAvailabilityContext(
    thread: any,
    content: string,
    skill: string,
  ): Promise<string> {
    const recommendation = RECOMMENDATION.test(content);
    if (!['package', 'thumbnail'].includes(skill) && !recommendation) return '';
    if (recommendation && skill === 'general')
      return (
        '\n\nREAL-PERSON PHOTO RULE: When you recommend a topic, judge thumbnail potential by whether viewers will RECOGNIZE the face. ' +
        'A well-known person with widely published photos scores high; a little-known defendant or victim scores lower. ' +
        'If the main person may have no widely published photo, say in one line that the client may need to upload one for the thumbnail.'
      );
    try {
      const recent = (thread.messages || [])
        .slice(-4)
        .map((m: any) => String(m.content || '').slice(0, 1500))
        .join('\n');
      const people = await this.subjectReferenceService.resolveSubjects({
        title: thread.title || '',
        concept: `${content}\n${recent}`,
        overrides: await this.photoOverrides(thread.channelId),
        focus: 'story',
      });
      if (!people.length) return '';
      return (
        '\n\nREAL-PERSON PHOTO AVAILABILITY (checked just now):\n' +
        people
          .map(
            (p) =>
              `- ${p.name} (${p.role}): ` +
              (p.photoStatus === 'missing'
                ? 'NO verified photo'
                : p.photoStatus === 'client_upload'
                  ? 'client-supplied photo available'
                  : 'verified, recognizable public photo available'),
          )
          .join('\n') +
        '\nThumbnail rules: feature only people who have a photo above. Never ask the image to draw the host Unique; his real photo is added automatically. ' +
        'If a concept needs a person with NO verified photo, say in one line that the client should upload a clear photo of that person before generating. ' +
        'Otherwise build that concept around a person who has a photo, a strong symbolic scene, or the headline.'
      );
    } catch (err: any) {
      this.logger.warn(`[PhotoCheck] skipped: ${err.message}`);
      return '';
    }
  }

  /**
   * The client asked for a thumbnail and the reply refused ("I can't render images here") or held no
   * concept block, so no image would ever be drawn. Rewrites the reply as the two-concept block (the
   * page draws the images from it). Returns null when the rewrite fails, so the original reply stays.
   */
  private async rescueThumbnailReply(params: {
    userText: string;
    history: Array<{ role: 'user' | 'assistant'; content: string }>;
    channel: any;
    threadId: string;
  }): Promise<{ content: string; usage?: TokenUsage } | null> {
    try {
      const res = await this.openaiService.chat({
        messages: [{ role: 'user', content: params.userText }],
        channel: params.channel || undefined,
        conversationHistory: scrubImageRefusals(params.history).slice(-8),
        threadId: params.threadId,
        systemPromptOverride:
          "You write thumbnail concepts for Unique Mecca Audio's YouTube videos.\n" +
          THUMBNAIL_MARKDOWN +
          '\n\nWrite ONE short sentence saying what you made, then the two-concept block, nothing else. Use the client\'s exact wording and every look he asked for. The client has already supplied any photos in this chat.',
        temperature: 0.7,
        maxCompletionTokens: 3000,
      } as any);
      const content = String(res.content || '');
      if (!hasConceptBlock(content)) {
        this.logger.warn(`[ThumbnailRescue] thread ${params.threadId}: rewrite still had no concept block; keeping the reply`);
        return null;
      }
      this.logger.log(`[ThumbnailRescue] thread ${params.threadId}: a reply with no images was rewritten as concepts`);
      return { content, usage: res.usage };
    } catch (err: any) {
      this.logger.warn(`[ThumbnailRescue] thread ${params.threadId}: failed (${err?.message || err}); keeping the reply`);
      return null;
    }
  }

  /**
   * Short look Concept 1 ("the claim") or Concept 2 ("the reaction", the host drawn large from one of his photos).
   * Returns null when the new way could not make an image, so the caller makes the classic one.
   * At most one extra image is made to fix a face that does not match or a misspelled headline.
   */
  private async runShortConcept(
    threadId: string,
    thread: any,
    dto: Parameters<ChatService['runThumbnailGeneration']>[1],
    ctx: {
      videoDoc: any;
      referenceImageUrls: string[];
      aspectRatio: '16:9' | '9:16';
      excludeHost: boolean;
      excludeLogo: boolean;
      customHostUrl?: string;
    },
  ) {
    const reaction = /^concept\s*2\b/i.test(dto.conceptTitle || '');
    const live = this.thumbnailIsLive(thread, dto, ctx.videoDoc);
    let hostFile: string | undefined;
    let hostBuffer: Buffer | undefined;
    if (reaction && !ctx.excludeHost) {
      if (ctx.customHostUrl) hostBuffer = await this.openaiService.loadImage(ctx.customHostUrl).catch(() => undefined);
      if (!hostBuffer) hostFile = chosenHostFile(dto.selectedHostImage) || reactionHostFor(`${threadId}:${dto.messageId || dto.text}`);
    }
    const logoPosition = ctx.excludeLogo ? 'none' : dto.logoPosition || 'top-right';
    const extra = [
      dto.customLayoutInstructions,
      dto.omitPeople?.length
        ? `Do not show ${dto.omitPeople.join(' or ')}; carry the same feeling with a symbolic scene (an empty chair, a closed door, a shadow) instead of drawing anyone's face`
        : '',
    ]
      .filter(Boolean)
      .join('. ');
    const params = {
      variant: (reaction ? 'reaction' : 'claim') as 'reaction' | 'claim',
      text: dto.text || '',
      visual: dto.visual || '',
      colors: dto.colors,
      referenceImageUrls: ctx.referenceImageUrls,
      hostFile,
      hostBuffer,
      aspectRatio: ctx.aspectRatio,
      logoPosition: logoPosition as 'top-left' | 'top-right' | 'none',
      excludeLogo: ctx.excludeLogo,
      live,
      extra: extra || undefined,
    };

    let result: Awaited<ReturnType<OpenAIService['generateShortThumbnail']>>;
    try {
      result = await this.openaiService.generateShortThumbnail(params);
    } catch (err: any) {
      this.logger.warn(`[Thumbnail] short look failed for ${dto.conceptTitle} (${err.message}); making the classic image`);
      return null;
    }

    // One extra image at most: for a face that does not match the photo, or a headline the reader got wrong.
    let retryLeft = true;
    const remake = async (fix: string) => {
      retryLeft = false;
      try {
        result = await this.openaiService.generateShortThumbnail({ ...params, extra: [params.extra, fix].filter(Boolean).join('. ') });
        return true;
      } catch (err: any) {
        this.logger.warn(`[Thumbnail] short look retry failed: ${err.message}`);
        return false;
      }
    };
    const notes: string[] = [];
    const subjectPhoto = ctx.referenceImageUrls[0];
    if (subjectPhoto) {
      const anyFace = reaction && !!(hostFile || hostBuffer);
      let likeness = await this.openaiService.reviewThumbnailLikeness({ imageUrl: result.imageUrl, referenceUrl: subjectPhoto, anyFace });
      if (!likeness.ok) {
        this.logger.warn(`[Thumbnail] short look likeness check failed (${likeness.issue}); retrying once`);
        if (
          await remake(
            'IDENTITY: the story subject must match reference photo 1 exactly (same face shape, nose, eyes, jawline, age, skin tone, hair and facial hair) even though the expression is different',
          )
        ) {
          likeness = await this.openaiService.reviewThumbnailLikeness({ imageUrl: result.imageUrl, referenceUrl: subjectPhoto, anyFace });
        }
        if (!likeness.ok) notes.push('The face may not match the photo closely. Compare it with the original before using it.');
      }
    }
    if (dto.text?.trim()) {
      const ignoreLabels = [result.nameTag, live ? 'LIVE' : ''].filter((l): l is string => !!l);
      const read = () =>
        this.openaiService.reviewThumbnailText({
          imageUrl: result.imageUrl,
          headline: dto.text,
          excludeLogo: ctx.excludeLogo,
          excludeHost: true,
          ignoreLabels,
        });
      let check = await read();
      if (!check.ok && retryLeft && (await remake(`SPELLING: the headline must read exactly "${dto.text.replace(/\s+\/\s+/g, ' ')}", every letter`))) {
        check = await read();
      }
      if (!check.ok) notes.push(...check.issues);
    }

    const imageObj = {
      id: new Types.ObjectId().toString(),
      url: result.imageUrl,
      cleanBackgroundUrl: result.cleanBackgroundUrl,
      prompt: result.revisedPrompt,
      conceptTitle: dto.conceptTitle || 'Concept',
      textOverlay: dto.text || '',
      visualDescription: dto.visual || '',
      // No pasted host photo: in Concept 2 he is part of the picture, so edits must not paste a second one.
      selectedHostImage: 'none',
      logoPosition,
      aspectRatio: ctx.aspectRatio,
      mode: 'thumbnail',
      reviewIssues: notes,
      look: 'short' as const,
      live,
      ...(reaction && (hostFile || hostBuffer) ? { reactionHost: hostFile || 'custom' } : {}),
      createdAt: new Date(),
    };

    const messageId =
      dto.messageId && Types.ObjectId.isValid(dto.messageId)
        ? new Types.ObjectId(dto.messageId)
        : [...(thread.messages || [])].reverse().find((m: any) => m.role === 'assistant' && String(m.content || '').includes('Concept'))?._id;
    if (messageId) {
      await this.threadModel.updateOne(
        { _id: threadId, 'messages._id': messageId },
        {
          $push: { 'messages.$.metadata.images': imageObj },
          $unset: { [`messages.$.metadata.waitingPhotos.${this.conceptKey(dto.conceptTitle)}`]: 1 },
        },
      );
    }
    return { imageUrl: result.imageUrl, cleanBackgroundUrl: result.cleanBackgroundUrl, revisedPrompt: result.revisedPrompt, image: imageObj };
  }

  /**
   * Is this thumbnail for a live video? The card's switch wins; otherwise YouTube says the video is live or
   * scheduled, or the client's asks around this reply talk about a live ("I want to do a live video on ...").
   */
  private thumbnailIsLive(thread: any, dto: { live?: boolean; messageId?: string; text?: string; videoTitle?: string }, videoDoc: any): boolean {
    if (typeof dto.live === 'boolean') return dto.live;
    if (isLiveBroadcast(videoDoc?.liveBroadcastContent)) return true;
    const messages: any[] = thread.messages || [];
    const at = dto.messageId ? messages.findIndex((m) => String(m._id) === dto.messageId) : -1;
    const asks = messages
      .slice(0, at === -1 ? messages.length : at)
      .filter((m) => m.role === 'user')
      .slice(-3)
      .map((m) => m.content);
    return asksForLive([...asks, thread.title, dto.videoTitle, dto.text]);
  }

  /** The LIVE switch on a short-look card: the same picture with the badge added or removed (no AI call). */
  async setThumbnailLive(threadId: string, body: { messageId: string; imageId: string; live: boolean }) {
    if (!Types.ObjectId.isValid(threadId) || !Types.ObjectId.isValid(body?.messageId || '') || !body?.imageId) {
      throw new BadRequestException('messageId and imageId are required');
    }
    const thread: any = await this.threadModel.findById(threadId).lean();
    if (!thread) throw new NotFoundException(`Thread ${threadId} not found`);
    const message = (thread.messages || []).find((m: any) => String(m._id) === body.messageId);
    const image = (message?.metadata?.images || []).find((img: any) => img?.id === body.imageId);
    if (!image) throw new NotFoundException('Image not found');
    if (image.look !== 'short' || !image.cleanBackgroundUrl) {
      throw new BadRequestException('The LIVE badge can be switched only on new-look Concept 1 and 2 images.');
    }
    const live = body.live === true;
    const url = await this.openaiService.composeShortThumbnail({
      backgroundInput: image.cleanBackgroundUrl,
      logoPosition: image.logoPosition,
      aspectRatio: image.aspectRatio,
      live,
    });
    await this.threadModel.updateOne(
      { _id: threadId },
      { $set: { 'messages.$[m].metadata.images.$[i].url': url, 'messages.$[m].metadata.images.$[i].live': live } },
      { arrayFilters: [{ 'm._id': new Types.ObjectId(body.messageId) }, { 'i.id': body.imageId }] },
    );
    return { url, live, image: { ...image, url, live } };
  }

  /** "Concept 1" -> "concept_1": a safe key for a concept inside message metadata. */
  private imageJobsListener?: () => void;

  /** The image worker asks to be told when a saved reply is waiting for its thumbnails. */
  onImageJobsQueued(listener: () => void) {
    this.imageJobsListener = listener;
  }

  private conceptKey(conceptTitle?: string): string {
    return String(conceptTitle || 'concept').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'concept';
  }

  /** Saves, on the concept's own message, who it is waiting a photo for (best effort, never blocks the reply). */
  private async markWaitingPhotos(
    threadId: string,
    messageId: string | undefined,
    conceptTitle: string | undefined,
    people: Array<{ name: string; role: string }>,
  ) {
    if (!messageId || !Types.ObjectId.isValid(messageId)) return;
    try {
      await this.threadModel.updateOne(
        { _id: threadId, 'messages._id': new Types.ObjectId(messageId) },
        { $set: { [`messages.$.metadata.waitingPhotos.${this.conceptKey(conceptTitle)}`]: people } },
      );
    } catch (err: any) {
      this.logger.warn(`[Thumbnail] could not save the waiting-for-photo note: ${err.message}`);
    }
  }

  /** Face photos the client uploaded for named people (channel creative preferences). */
  private async photoOverrides(channelId: any) {
    if (!channelId) return [];
    try {
      const prefs: any = await this.creatorPreferencesModel
        .findOne({ channelId })
        .select('identityReferences')
        .lean();
      return Array.isArray(prefs?.identityReferences)
        ? prefs.identityReferences.filter(
            (r: any) => typeof r?.name === 'string' && typeof r?.url === 'string',
          )
        : [];
    } catch {
      return [];
    }
  }

  async previewCutout(
    threadId: string,
    dto: {
      imageBase64: string;
      mode?: 'green_screen' | 'ai';
      tolerance?: number;
      smoothness?: number;
    },
  ) {
    if (!dto.imageBase64) throw new BadRequestException('No image provided');
    const rawB64 = dto.imageBase64.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(rawB64, 'base64');

    // Run automatic transparent cutout detection & keying (green screen, black, white, or PNG)
    const resultBuffer =
      await this.composerService.ensureTransparentCutout(buffer);

    return {
      previewUrl: `data:image/png;base64,${resultBuffer.toString('base64')}`,
    };
  }

  async saveCustomHost(
    threadId: string,
    dto: { imageBase64: string; filename?: string },
  ) {
    if (!dto.imageBase64) throw new BadRequestException('No image provided');
    const rawB64 = dto.imageBase64.replace(/^data:image\/\w+;base64,/, '');
    const inputBuffer = Buffer.from(rawB64, 'base64');

    // Automatically ensure transparent cutout in Node before saving to storage
    const buffer =
      await this.composerService.ensureTransparentCutout(inputBuffer);

    const filename = dto.filename || `custom_host_${Date.now()}.png`;
    let finalUrl: string;

    const isMinioReady = await this.minioService
      .isAvailable()
      .catch(() => false);
    if (isMinioReady) {
      try {
        finalUrl = await this.minioService.uploadThumbnail(
          'system',
          filename,
          buffer,
        );
      } catch {
        const uniqueDir = path.join(
          process.cwd(),
          'src',
          'assets',
          'unique_images',
        );
        if (!fs.existsSync(uniqueDir))
          fs.mkdirSync(uniqueDir, { recursive: true });
        fs.writeFileSync(path.join(uniqueDir, filename), buffer);
        finalUrl = `/api/assets/unique-images/${filename}`;
      }
    } else {
      const uniqueDir = path.join(
        process.cwd(),
        'src',
        'assets',
        'unique_images',
      );
      if (!fs.existsSync(uniqueDir))
        fs.mkdirSync(uniqueDir, { recursive: true });
      fs.writeFileSync(path.join(uniqueDir, filename), buffer);
      finalUrl = `/api/assets/unique-images/${filename}`;
    }

    return { url: finalUrl, filename };
  }

  async deleteCustomHost(threadId: string, filename: string) {
    if (!filename) return { success: true };
    const cleanFilename = path.basename(filename);
    const uniqueDir = path.join(
      process.cwd(),
      'src',
      'assets',
      'unique_images',
    );
    const filePath = path.join(uniqueDir, cleanFilename);
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch {}
    }
    return { success: true };
  }
}

/**
 * Auto-generate the thumbnail images for a reply: a confident package/thumbnail routing, or the
 * client's own words asking for thumbnails / a package. One rule for every way a message arrives.
 */
export function shouldAutoGenerateImages(
  intent: string,
  confidence: number,
  content: string,
): boolean {
  return (
    ((intent === 'package' || intent === 'thumbnail') &&
      confidence >= AUTO_IMAGE_MIN_CONFIDENCE) ||
    explicitlyAsksForThumbnails(content)
  );
}

/** True when the client's own words ask for thumbnails or a full package. */
export function explicitlyAsksForThumbnails(content: string): boolean {
  return /\bthumb\w*|\bpackage\b/i.test(String(content || '')) || asksToMakeImage(content);
}
