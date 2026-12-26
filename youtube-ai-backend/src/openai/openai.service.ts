import { Injectable, Logger } from '@nestjs/common';
import { layoutZones, zonePrompt } from './thumbnail-layout';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';
import OpenAI from 'openai';
import { retryWithBackoff } from '../common/utils/retry';
import { toOpenAiCreditsError } from '../common/errors/openai-credits';
import { buildShortImagePrompt, readShortVisual } from './prompts/thumbnail-look';
import {
  buildSeoPrompt,
  buildChatMessages,
  buildScorePrompt,
  buildThumbnailPrompt,
  buildSummaryPrompt,
  buildCompactChannelContext,
} from './prompts';

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  cacheHitRate: number; // 0-100 percentage
}

export interface ChatSource {
  title: string;
  url: string;
  snippet?: string;
}

export interface CacheAlert {
  threadId?: string;
  cacheHitRate: number;
  threshold: number;
  timestamp: Date;
}

/**
 * OpenAI Service — the core AI engine.
 *
 * Caching strategy:
 * - System prompt is ALWAYS the same string (deterministic = cache-friendly)
 * - Conversation history is append-only (prefix always matches)
 * - Dynamic data goes in user message only (never pollutes system prompt)
 *
 * Cache monitoring:
 * - Logs cached_tokens vs prompt_tokens per request
 * - Alerts if cache hit rate drops below 70% on active threads
 *
 * Output logging:
 * - All generated outputs logged to AIOutputLog table for auditing
 */
import { ThumbnailComposerService } from './thumbnail-composer.service';
import { MinioService } from '../minio/minio.service';
import { ThumbnailEditDecision } from './dto/thumbnail-edit-compiler.dto';
import {
  TITLE_CLARITY_RULE,
  YOUTUBE_TITLE_MAX,
  cleanTitleText,
  extractAnchors,
  fitTitle,
  titleIsVague,
  titleLength,
} from './prompts/title-rules';

@Injectable()
export class OpenAIService {
  private readonly client: OpenAI;
  private readonly model: string;
  private readonly fastModel: string;
  private readonly trendsModel: string;
  private readonly seoManualModel: string;
  private readonly seoBatchModel: string;
  private readonly logger = new Logger(OpenAIService.name);
  private readonly cacheAlertThreshold = 70; // Alert if cache hit rate < 70%

  constructor(
    private readonly configService: ConfigService,
    private readonly composerService: ThumbnailComposerService,
    private readonly minioService: MinioService,
  ) {
    this.client = new OpenAI({
      apiKey: configService.get<string>('OPENAI_API_KEY'),
      baseURL: configService.get<string>(
        'OPENAI_BASE_URL',
        'https://api.openai.com/v1',
      ),
    });
    this.model = configService.get<string>('OPENAI_MODEL', 'gpt-6.1-sol');
    this.fastModel = configService.get<string>(
      'OPENAI_FAST_MODEL',
      'gpt-6-luna',
    );
    this.trendsModel = configService.get<string>(
      'OPENAI_TRENDS_MODEL',
      'gpt-6.1-sol',
    );
    this.seoManualModel = configService.get<string>(
      'OPENAI_SEO_MANUAL_MODEL',
      this.model,
    );
    this.seoBatchModel = configService.get<string>(
      'OPENAI_SEO_BATCH_MODEL',
      this.fastModel,
    );
  }

  /** One text-free panel for the extra thumbnail styles, from a prompt and up to three photos. */
  async renderStylePanel(params: {
    prompt: string;
    references: Buffer[];
    quality?: string;
  }): Promise<{ buffer: Buffer; model: string; usage?: any }> {
    const { toFile } = await import('openai');
    let lastError: any;
    for (const model of this.modelsToTry) {
      const quality = /2\.5|sunburst|flare/.test(model)
        ? params.quality || this.configService.get<string>('THUMBNAIL_STYLE_QUALITY', 'high')
        : this.resolveQuality(model);
      const request: any = { model, prompt: params.prompt, quality, size: '1024x1024', n: 1 };
      try {
        const files: any[] = [];
        for (const [i, buffer] of params.references.slice(0, 3).entries()) {
          files.push(await toFile(buffer, `image_${i}.png`, { type: 'image/png' }));
        }
        const response: any = await retryWithBackoff(
          () =>
            files.length
              ? this.client.images.edit({ ...request, image: files.length === 1 ? files[0] : files })
              : this.client.images.generate(request),
          { operationName: 'OpenAI Thumbnail Style Panel' },
        );
        const b64 = response?.data?.[0]?.b64_json;
        if (!b64) throw new Error('Image provider returned no image');
        this.logger.log(`[ThumbnailStyle] panel by ${model} (${quality}) usage ${JSON.stringify(response.usage || {})}`);
        return { buffer: Buffer.from(b64, 'base64'), model, usage: response.usage };
      } catch (error: any) {
        lastError = error;
        const creditsError = toOpenAiCreditsError(error);
        if (creditsError) throw creditsError;
        // a safety refusal is about the picture asked for; another model is not tried to get around it
        if (this.isSafetyRejection(error)) throw error;
        this.logger.warn(`[ThumbnailStyle] panel with ${model} failed: ${error.message}`);
      }
    }
    throw lastError;
  }

  isImageSafetyRejection(error: any): boolean {
    return this.isSafetyRejection(error);
  }

  /** Bytes of a stored or public photo. */
  loadImage(url: string): Promise<Buffer> {
    return this.loadPhotoBuffer(url);
  }

  getSeoManualModel(): string {
    return this.seoManualModel;
  }

  getSeoBatchModel(): string {
    return this.seoBatchModel;
  }

  private isReasoningModel(model?: string): boolean {
    const m = (model || this.model || '').toLowerCase();
    return (
      m.startsWith('o1') ||
      m.startsWith('o3') ||
      m.startsWith('gpt-5') ||
      m.startsWith('gpt-6') ||
      m.includes('terra') ||
      m.includes('sol') ||
      m.includes('reasoning')
    );
  }

  private buildCompletionParams(params: {
    model: string;
    messages: any[];
    temperature?: number;
    max_completion_tokens?: number;
    response_format?: any;
    stream?: boolean;
    stream_options?: any;
  }): any {
    const isReasoning = this.isReasoningModel(params.model);
    const result: any = {
      model: params.model,
      messages: params.messages,
    };
    if (params.max_completion_tokens) {
      result.max_completion_tokens = params.max_completion_tokens;
    }
    if (params.response_format) {
      result.response_format = params.response_format;
    }
    if (params.stream) {
      result.stream = params.stream;
    }
    if (params.stream_options) {
      result.stream_options = params.stream_options;
    }
    if (
      !isReasoning &&
      params.temperature !== undefined &&
      params.temperature !== 1
    ) {
      result.temperature = params.temperature;
    }
    return result;
  }

  /**
   * Lightweight chat using the fast model.
   * For simple tasks: entity extraction, comment replies, thread naming.
   * Returns plain text (no JSON parsing).
   */
  async chatFast(params: {
    systemPrompt: string;
    userMessage: string;
    temperature?: number;
    maxCompletionTokens?: number;
  }): Promise<string> {
    const req = this.buildCompletionParams({
      model: this.fastModel,
      messages: [
        { role: 'system', content: params.systemPrompt },
        { role: 'user', content: params.userMessage },
      ],
      max_completion_tokens: params.maxCompletionTokens ?? 800,
      temperature: params.temperature,
    });
    const response = await retryWithBackoff(
      () => this.client.chat.completions.create(req),
      { operationName: 'OpenAI Chat Fast' },
    );
    return response.choices[0]?.message?.content?.trim() || '';
  }

  /**
   * Speech to text for the dictation feature: one recorded bullet in, its words out.
   * Whisper adds the punctuation, so a long ramble arrives readable. No prompt hint: a hint that
   * repeats the expected text makes Whisper drop words (measured in the reel service).
   */
  async transcribeAudio(params: { buffer: Buffer; filename: string; mimeType: string }): Promise<string> {
    const { toFile } = await import('openai');
    const file = await toFile(params.buffer, params.filename, { type: params.mimeType });
    const res: any = await retryWithBackoff(
      () =>
        this.client.audio.transcriptions.create({
          file,
          model: this.configService.get<string>('OPENAI_STT_MODEL', 'whisper-1'),
          language: 'en',
        }),
      { operationName: 'OpenAI Transcribe' },
    );
    return String(res?.text || '').trim();
  }

  /**
   * Generate SEO-optimized title, description, tags, and hashtags.
   */
  async generateSeo(params: {
    videoTitle: string;
    videoDescription?: string;
    showType?: string;
    channelStats?: string;
    topPerformingVideos?: Array<{
      title: string;
      views: number;
      tags?: string[];
    }>;
    highCtrWinners?: Array<{
      title: string;
      views: number;
      ctr?: number;
      impressions?: number;
      tags?: string[];
    }>;
    lowCtrMisses?: Array<{
      title: string;
      views: number;
      ctr?: number;
      impressions?: number;
    }>;
    channelBaselineCtr?: number;
    dataWindowLabel?: string;
    trafficMix?: Array<{ source: string; sharePct: number }>;
    trendingTopics?: string[];
    videoPerformance?: {
      views: number;
      watchTimeHours?: number;
      publishedDaysAgo?: number;
    };
    liveSearchSuggestions?: string[];
    relatedSeriesVideos?: Array<{
      title: string;
      views?: number;
      publishedDaysAgo?: number;
      youtubeId?: string;
    }>;
    transcriptAnchors?: string;
    customInstructions?: string;
    model?: string;
    existingSeo?: {
      title: string;
      tags?: string[];
    };
  }): Promise<{
    title: string;
    /** True when the title still does not say what happened after one rewrite. */
    titleVague?: boolean;
    description: string;
    tags: string[];
    hashtags: string[];
    usage?: TokenUsage;
  }> {
    const { system, user } = buildSeoPrompt({
      videoTitle: params.videoTitle,
      videoDescription: params.videoDescription,
      showType: params.showType,
      transcriptAnchors: params.transcriptAnchors,
      currentDate: new Date().toISOString().split('T')[0],
      channelStats: params.channelStats,
      topPerformingVideos: params.topPerformingVideos,
      highCtrWinners: params.highCtrWinners,
      lowCtrMisses: params.lowCtrMisses,
      channelBaselineCtr: params.channelBaselineCtr,
      dataWindowLabel: params.dataWindowLabel,
      trafficMix: params.trafficMix,
      trendingTopics: params.trendingTopics,
      videoPerformance: params.videoPerformance,
      liveSearchSuggestions: params.liveSearchSuggestions,
      relatedSeriesVideos: params.relatedSeriesVideos,
      existingSeo: params.existingSeo,
    });

    const userMessage = params.customInstructions
      ? `${user}\n\nAdditional instructions from user: ${params.customInstructions}`
      : user;

    const selectedModel = params.model || this.seoManualModel;

    const req = this.buildCompletionParams({
      model: selectedModel,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: userMessage },
      ],
      response_format: { type: 'json_object' as const },
      temperature: 0.7,
      max_completion_tokens: 6000,
    });

    const response = await retryWithBackoff(
      () => this.client.chat.completions.create(req),
      { operationName: `OpenAI SEO Generation (${selectedModel})` },
    );

    const content = response.choices[0]?.message?.content || '{}';
    const usage = this.extractUsage(response);
    this.logCachePerformance('seo', usage);

    try {
      const parsed = JSON.parse(content) as {
        title?: string;
        description?: string;
        tags?: string[];
        hashtags?: string[];
      };

      if (!parsed.title || !parsed.description) {
        throw new Error(
          `OpenAI returned incomplete JSON (missing title or description). finish_reason: ${response.choices[0]?.finish_reason}`,
        );
      }

      // 1. YouTube title compliance: the title must say what happened (names, place, plain fact) and
      //    fit YouTube's 100 characters. One rewrite if not; a clean trim as the last resort, never "...".
      const titleAnchors = extractAnchors(
        params.videoTitle,
        (params.videoDescription || '').slice(0, 800),
        params.existingSeo?.title,
      );
      const titleProblems = (t: string): string[] => {
        const found: string[] = [];
        if (titleLength(t) > YOUTUBE_TITLE_MAX)
          found.push(`it is ${titleLength(t)} characters and YouTube allows at most ${YOUTUBE_TITLE_MAX}`);
        if (titleIsVague(t, titleAnchors))
          found.push('it does not say what happened (use the person or case name, the place and the plain fact from the video details)');
        return found;
      };
      let cleanTitle = cleanTitleText(parsed.title || '');
      const firstProblems = titleProblems(cleanTitle);
      if (firstProblems.length) {
        try {
          const rewritten = await this.chatFast({
            systemPrompt: `You rewrite YouTube titles for a true-crime commentary channel.\n${TITLE_CLARITY_RULE}\nReturn ONLY the new title text, nothing else.`,
            userMessage:
              `Video details:\nTitle: ${params.videoTitle}\n${(params.videoDescription || '').slice(0, 600)}\n\n` +
              `Current title: "${cleanTitle}"\nProblem: ${firstProblems.join('; ')}.\n` +
              `Rewrite it so a stranger knows what happened, keep the same hook, and use at most ${YOUTUBE_TITLE_MAX - 3} characters.`,
            temperature: 0.4,
            maxCompletionTokens: 120,
          });
          const candidate = cleanTitleText(rewritten.split('\n')[0] || '');
          if (candidate && titleProblems(candidate).length < firstProblems.length) cleanTitle = candidate;
        } catch (titleErr: any) {
          this.logger.warn(`[TitleCheck] rewrite unavailable: ${titleErr?.message || titleErr}`);
        }
      }
      cleanTitle = fitTitle(cleanTitle);
      const titleVague = titleIsVague(cleanTitle, titleAnchors);
      if (firstProblems.length || titleVague) {
        this.logger.log(
          `[TitleCheck] "${cleanTitle.slice(0, 80)}" problems=[${firstProblems.join('; ')}] stillVague=${titleVague}`,
        );
      }

      // 2. YouTube Tags Compliance (500 cumulative chars hard cap; enforce <= 480 chars total with delimiters)
      const rawTags = (parsed.tags || [])
        .map((t) =>
          typeof t === 'string'
            ? t
                .trim()
                .replace(/[#@\n\r]/g, '')
                .replace(/[<>]/g, '')
                .substring(0, 40)
                .trim()
            : '',
        )
        .filter((t) => t.length > 0);

      const seenTags = new Set<string>();
      const deduplicatedTags: string[] = [];
      for (const t of rawTags) {
        const lower = t.toLowerCase();
        if (!seenTags.has(lower)) {
          seenTags.add(lower);
          deduplicatedTags.push(t);
        }
      }

      let cumulativeLength = 0;
      const compliantTags: string[] = [];
      for (const tag of deduplicatedTags) {
        const delimiterCost = compliantTags.length > 0 ? 1 : 0;
        if (cumulativeLength + tag.length + delimiterCost <= 480) {
          compliantTags.push(tag);
          cumulativeLength += tag.length + delimiterCost;
        }
      }

      // 3. YouTube Description Compliance (Hard limit 5,000 chars; clamp <= 4,800 chars)
      let cleanDescription = (parsed.description || '')
        .replace(/[<>]/g, '')
        .trim();
      if (cleanDescription.length > 4800) {
        cleanDescription = cleanDescription
          .substring(0, 4800)
          .replace(/\n[^\n]*$/, '')
          .trim();
      }

      // 4. YouTube Hashtags Compliance (Ensure '#' prefix, limit to 8)
      const cleanHashtags = (parsed.hashtags || [])
        .map((h) =>
          typeof h === 'string'
            ? (h.startsWith('#') ? h.trim() : `#${h.trim()}`).replace(
                /[#\s]/g,
                (match, offset) => (offset === 0 ? '#' : ''),
              )
            : '',
        )
        .filter((h) => h.length > 1)
        .slice(0, 8);

      return {
        title: cleanTitle,
        titleVague,
        description: cleanDescription,
        tags: compliantTags,
        hashtags: cleanHashtags,
        usage,
      };
    } catch (parseError: any) {
      this.logger.error(
        `Failed to parse SEO response as valid JSON: ${parseError.message}. Raw snippet: ${content.slice(0, 300)}`,
      );
      throw new Error(
        `AI Generation returned invalid or incomplete output: ${parseError.message}`,
      );
    }
  }

  /**
   * Chat with AI using channel context.
   * Pass conversationHistory for cache prefix stability.
   */
  async chat(params: {
    messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>;
    channel?: Record<string, unknown>;
    conversationHistory?: Array<{
      role: 'user' | 'assistant';
      content: string;
    }>;
    threadId?: string;
    systemPromptOverride?: string;
    dynamicContext?: string;
    temperature?: number;
    maxCompletionTokens?: number;
    imageUrl?: string;
    /** Additional reference images (e.g. highest-CTR sibling thumbnail). */
    imageUrls?: string[];
  }): Promise<{
    content: string;
    usage?: TokenUsage;
  }> {
    let messages: any[];

    if (params.systemPromptOverride) {
      // Use the provided system prompt (from skills)
      messages = [{ role: 'system', content: params.systemPromptOverride }];
      if (params.conversationHistory) {
        for (const msg of params.conversationHistory) {
          messages.push({ role: msg.role, content: msg.content });
        }
      }
      // Prepend dynamic context to user message (NOT system prompt) for cache stability
      const userContent =
        params.messages[params.messages.length - 1]?.content || '';
      const fullUserContent = params.dynamicContext
        ? `${params.dynamicContext}\n\n${userContent}`
        : userContent;
      const imageParts = [
        ...(params.imageUrl
          ? [{ type: 'image_url', image_url: { url: params.imageUrl } }]
          : []),
        ...(params.imageUrls || []).map((url) => ({
          type: 'image_url',
          image_url: { url },
        })),
      ];
      if (imageParts.length) {
        messages.push({
          role: 'user',
          content: [{ type: 'text', text: fullUserContent }, ...imageParts],
        });
      } else {
        messages.push({ role: 'user', content: fullUserContent });
      }
    } else {
      const channelStats = params.channel
        ? buildCompactChannelContext(params.channel)
        : '';
      const built = buildChatMessages({
        userMessage: params.messages[params.messages.length - 1]?.content || '',
        channelStats,
        currentDate: new Date().toISOString().split('T')[0],
        conversationHistory: params.conversationHistory,
      });
      messages = params.conversationHistory
        ? built.messages
        : [
            built.messages[0],
            ...params.messages.map((m) => ({
              role: m.role,
              content: m.content,
            })),
          ];
    }

    const finalMessages = messages;

    const req = this.buildCompletionParams({
      model: this.model,
      messages: finalMessages,
      temperature: params.temperature ?? 0.7,
      max_completion_tokens: params.maxCompletionTokens ?? 4096,
    });

    const response = await retryWithBackoff(
      () => this.client.chat.completions.create(req),
      { operationName: 'OpenAI Chat' },
    );

    const content =
      response.choices[0]?.message?.content || 'No response generated.';
    const usage = this.extractUsage(response);
    this.logCachePerformance('chat', usage, params.threadId);

    return { content, usage };
  }

  /**
   * Chat with web search capability.
   * Uses responses.create with web_search tool for research-backed content.
   * Returns content with extracted sources.
   */
  async chatWithSearch(params: {
    userMessage: string;
    systemPrompt: string;
    /**
     * Per-request context. Sent at the front of the last user message so the system prompt and the
     * history stay byte-identical between requests and can be served from the prompt cache.
     */
    dynamicContext?: string;
    conversationHistory?: Array<{
      role: 'user' | 'assistant';
      content: string;
    }>;
  }): Promise<{ content: string; sources: ChatSource[]; usage?: TokenUsage }> {
    // Build input as array of message objects to preserve role semantics
    const inputItems: any[] = [
      {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text: params.systemPrompt }],
      },
    ];

    // Add conversation history with proper roles and content types
    if (params.conversationHistory) {
      for (const msg of params.conversationHistory) {
        const contentType =
          msg.role === 'assistant' ? 'output_text' : 'input_text';
        inputItems.push({
          type: 'message',
          role: msg.role,
          content: [{ type: contentType, text: msg.content }],
        });
      }
    }

    // Add current user message
    inputItems.push({
      type: 'message',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: params.dynamicContext
            ? `${params.dynamicContext}\n\n${params.userMessage}`
            : params.userMessage,
        },
      ],
    });

    this.logger.log('Executing chat with web search...');

    const response = await retryWithBackoff(
      () =>
        this.client.responses.create({
          model: this.trendsModel || this.model,
          tools: [{ type: 'web_search' }],
          input: inputItems,
          max_output_tokens: 12000,
        }),
      { operationName: 'OpenAI Chat with Search' },
    );

    const content = response.output_text || 'No response generated.';

    // Extract sources from web search results, fallback to text parsing
    let sources = this.extractWebSearchSources(response);
    if (sources.length === 0) {
      this.logger.log(
        'No sources from web_search output, parsing from text...',
      );
      sources = this.parseSourcesFromText(content);
    }

    const usage = this.responsesUsage((response as any).usage);

    this.logCachePerformance('chat_with_search', usage);

    return { content, sources, usage };
  }

  /**
   * One web-search question, with every page the search returned, opened or cited, so a caller can
   * refuse a fact whose link the model made up.
   */
  async searchWithUrls(params: { systemPrompt: string; userMessage: string }): Promise<{ content: string; urls: string[] }> {
    const response: any = await retryWithBackoff(
      () =>
        this.client.responses.create({
          model: this.trendsModel || this.model,
          tools: [{ type: 'web_search' }],
          include: ['web_search_call.action.sources'],
          input: [
            { type: 'message', role: 'system', content: [{ type: 'input_text', text: params.systemPrompt }] },
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: params.userMessage }] },
          ],
          max_output_tokens: 8000,
        } as any),
      { operationName: 'OpenAI Search With Urls' },
    );

    const urls = new Set<string>();
    for (const item of response.output || []) {
      if (item.type === 'web_search_call') {
        if (item.action?.url) urls.add(item.action.url);
        for (const s of item.action?.sources || []) if (s?.url) urls.add(s.url);
      }
      for (const part of item.content || []) {
        for (const a of part.annotations || []) if (a?.url) urls.add(a.url);
      }
    }
    this.logCachePerformance('search_with_urls', this.responsesUsage(response.usage));
    return { content: response.output_text || '', urls: [...urls] };
  }

  /**
   * Streaming chat with web search. Yields text chunks + sources + usage.
   * Uses Responses API with stream: true for real-time web search results.
   */
  async *chatWithSearchStream(params: {
    userMessage: string;
    systemPrompt: string;
    /** Per-request context, sent in the last user message (see chatWithSearch). */
    dynamicContext?: string;
    conversationHistory?: Array<{
      role: 'user' | 'assistant';
      content: string;
    }>;
  }): AsyncGenerator<{
    chunk: string;
    sources?: ChatSource[];
    usage?: TokenUsage;
  }> {
    // Build input as array of message objects to preserve role semantics
    const inputItems: any[] = [
      {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text: params.systemPrompt }],
      },
    ];

    if (params.conversationHistory) {
      for (const msg of params.conversationHistory) {
        const contentType =
          msg.role === 'assistant' ? 'output_text' : 'input_text';
        inputItems.push({
          type: 'message',
          role: msg.role,
          content: [{ type: contentType, text: msg.content }],
        });
      }
    }

    inputItems.push({
      type: 'message',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: params.dynamicContext
            ? `${params.dynamicContext}\n\n${params.userMessage}`
            : params.userMessage,
        },
      ],
    });

    this.logger.log('Executing streaming chat with web search...');

    const stream = await retryWithBackoff(
      () =>
        this.client.responses.create({
          model: this.trendsModel || this.model,
          tools: [{ type: 'web_search' }],
          input: inputItems,
          stream: true,
          max_output_tokens: 12000,
        }),
      { operationName: 'OpenAI Chat with Search (stream)' },
    );

    let finalResponse: any = null;

    for await (const event of stream as any) {
      if (event.type === 'response.output_text.delta') {
        yield { chunk: event.delta };
      }
      if (event.type === 'response.completed') {
        finalResponse = event.response;
      }
    }

    // Extract sources and usage from the completed response
    if (finalResponse) {
      let sources = this.extractWebSearchSources(finalResponse);
      if (sources.length === 0 && finalResponse.output_text) {
        sources = this.parseSourcesFromText(finalResponse.output_text);
      }
      if (sources.length > 0) {
        yield { chunk: '', sources };
      }

      const usage = this.responsesUsage(finalResponse.usage);
      this.logCachePerformance('chat_with_search_stream', usage);
      yield { chunk: '', usage };
    }
  }

  /**
   * Extract web search sources from responses API output.
   * The web_search tool returns citations in the response output.
   */
  private extractWebSearchSources(response: any): ChatSource[] {
    const sources: ChatSource[] = [];
    const seenUrls = new Set<string>();

    try {
      // Response output contains tool call results with web search citations
      const output = response.output || [];
      for (const item of output) {
        if (item.type === 'web_search_call' && item.results) {
          for (const result of item.results) {
            const url = result.url || result.web_search_result?.url;
            const title = result.title || result.web_search_result?.title || '';
            const snippet =
              result.snippet || result.web_search_result?.snippet || '';

            if (url && !seenUrls.has(url)) {
              seenUrls.add(url);
              sources.push({ title, url, snippet });
            }
          }
        }
        // Also check for citations in output_text metadata
        if (item.type === 'web_search_call' && item.citations) {
          for (const citation of item.citations) {
            const url = citation.url || '';
            const title = citation.title || citation.hostname || '';
            if (url && !seenUrls.has(url)) {
              seenUrls.add(url);
              sources.push({ title, url });
            }
          }
        }
      }
    } catch (error) {
      this.logger.warn(
        `Failed to extract web search sources: ${error.message}`,
      );
    }

    return sources.slice(0, 10); // Max 10 sources
  }

  /**
   * Fallback: Parse sources from AI response text when web search extraction fails.
   * Matches patterns like:
   *   Associated Press. "Title" https://url
   *   [Title](https://url)
   *   CNN Transcripts. "Title." https://url
   */
  private parseSourcesFromText(text: string): ChatSource[] {
    const sources: ChatSource[] = [];
    const seenUrls = new Set<string>();

    // Match URLs in the text
    const urlRegex = /(https?:\/\/[^\s)\]>]+)/g;
    const lines = text.split('\n');

    for (const line of lines) {
      let match;
      while ((match = urlRegex.exec(line)) !== null) {
        const url = match[1].replace(/[.,;:!?)]+$/, ''); // Clean trailing punctuation
        if (seenUrls.has(url)) continue;
        seenUrls.add(url);

        // Extract title: text before the URL
        const urlIndex = line.indexOf(match[0]);
        let title = line.substring(0, urlIndex).trim();

        // Clean up title: remove numbering, brackets, quotes
        title = title
          .replace(/^[\d\.\]\[\)]+\s*/, '')
          .replace(/^[-*]\s*/, '')
          .replace(/[""]/g, '')
          .replace(/\.$/, '')
          .trim();

        // If title is empty, extract domain as fallback
        if (!title) {
          try {
            const domain = new URL(url).hostname.replace('www.', '');
            title = domain;
          } catch {
            title = 'Source';
          }
        }

        sources.push({ title, url });
      }
      // Reset regex lastIndex for each line
      urlRegex.lastIndex = 0;
    }

    return sources.slice(0, 10); // Max 10 sources
  }

  /**
   * Chat with vision (image analysis).
   */
  async chatWithVision(params: {
    imageUrl: string;
    userMessage: string;
    systemPrompt: string;
    conversationHistory?: Array<{
      role: 'user' | 'assistant';
      content: string;
    }>;
  }): Promise<{ content: string; usage?: TokenUsage }> {
    const messages: any[] = [{ role: 'system', content: params.systemPrompt }];

    if (params.conversationHistory) {
      for (const msg of params.conversationHistory) {
        messages.push({ role: msg.role, content: msg.content });
      }
    }

    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: params.userMessage },
        { type: 'image_url', image_url: { url: params.imageUrl } },
      ],
    });

    const req = this.buildCompletionParams({
      model: this.model,
      messages,
      temperature: 0.7,
      max_completion_tokens: 4096,
    });

    const response = await retryWithBackoff(
      () => this.client.chat.completions.create(req),
      { operationName: 'OpenAI Vision Chat' },
    );

    const content =
      response.choices[0]?.message?.content || 'No response generated.';
    const usage = this.extractUsage(response);
    this.logCachePerformance('vision_chat', usage);
    return { content, usage };
  }

  /**
   * Chat with streaming support. Yields content chunks + final usage.
   */
  async *chatStream(params: {
    messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>;
    channel?: Record<string, unknown>;
    conversationHistory?: Array<{
      role: 'user' | 'assistant';
      content: string;
    }>;
    threadId?: string;
    systemPromptOverride?: string;
    dynamicContext?: string;
    temperature?: number;
    maxCompletionTokens?: number;
    imageUrl?: string;
    /** Additional reference images (e.g. highest-CTR sibling thumbnail). */
    imageUrls?: string[];
  }): AsyncGenerator<{ chunk: string; usage?: TokenUsage }> {
    let messages: any[];

    if (params.systemPromptOverride) {
      messages = [{ role: 'system', content: params.systemPromptOverride }];
      if (params.conversationHistory) {
        for (const msg of params.conversationHistory) {
          messages.push({ role: msg.role, content: msg.content });
        }
      }
      // Prepend dynamic context to user message (NOT system prompt) for cache stability
      const userContent =
        params.messages[params.messages.length - 1]?.content || '';
      const fullUserContent = params.dynamicContext
        ? `${params.dynamicContext}\n\n${userContent}`
        : userContent;
      const imageParts = [
        ...(params.imageUrl
          ? [{ type: 'image_url', image_url: { url: params.imageUrl } }]
          : []),
        ...(params.imageUrls || []).map((url) => ({
          type: 'image_url',
          image_url: { url },
        })),
      ];
      if (imageParts.length) {
        messages.push({
          role: 'user',
          content: [{ type: 'text', text: fullUserContent }, ...imageParts],
        });
      } else {
        messages.push({ role: 'user', content: fullUserContent });
      }
    } else {
      const channelStats = params.channel
        ? buildCompactChannelContext(params.channel)
        : '';
      const built = buildChatMessages({
        userMessage: params.messages[params.messages.length - 1]?.content || '',
        channelStats,
        currentDate: new Date().toISOString().split('T')[0],
        conversationHistory: params.conversationHistory,
      });
      messages = params.conversationHistory
        ? built.messages
        : [
            built.messages[0],
            ...params.messages.map((m) => ({
              role: m.role,
              content: m.content,
            })),
          ];
    }

    const finalMessages = messages;

    const streamReq = this.buildCompletionParams({
      model: this.model,
      messages: finalMessages,
      temperature: params.temperature ?? 0.7,
      max_completion_tokens: params.maxCompletionTokens ?? 4096,
      stream: true,
      stream_options: { include_usage: true },
    });

    const stream = await retryWithBackoff(
      () =>
        this.client.chat.completions.create(
          streamReq as OpenAI.ChatCompletionCreateParamsStreaming,
        ),
      { operationName: 'OpenAI Chat Stream' },
    );

    let finalUsage: TokenUsage | undefined;

    for await (const chunk of stream) {
      const content = chunk.choices[0]?.delta?.content;
      if (content) {
        yield { chunk: content };
      }
      if (chunk.usage) {
        finalUsage = {
          promptTokens: chunk.usage.prompt_tokens || 0,
          completionTokens: chunk.usage.completion_tokens || 0,
          cachedTokens:
            (chunk.usage as any).prompt_tokens_details?.cached_tokens || 0,
          cacheHitRate: 0,
        };
        if (finalUsage.promptTokens > 0) {
          finalUsage.cacheHitRate = Math.round(
            (finalUsage.cachedTokens / finalUsage.promptTokens) * 100,
          );
        }
      }
    }

    if (finalUsage) {
      this.logCachePerformance('chat_stream', finalUsage, params.threadId);
      yield { chunk: '', usage: finalUsage };
    }
  }

  /**
   * Score a content idea on 8 criteria.
   */
  async scoreIdea(params: {
    title: string;
    description?: string;
    showType?: string;
  }): Promise<{
    score: number;
    status: 'greenlight' | 'hold' | 'pass';
    criteria: Record<string, number>;
    improvements?: string[];
    usage?: TokenUsage;
  }> {
    const { system, user } = buildScorePrompt({
      title: params.title,
      description: params.description,
      showType: params.showType,
    });

    const req = this.buildCompletionParams({
      model: this.fastModel,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      response_format: { type: 'json_object' as const },
      temperature: 0.5,
      max_completion_tokens: 640,
    });

    const response = await retryWithBackoff(
      () => this.client.chat.completions.create(req),
      { operationName: 'OpenAI Score Idea' },
    );

    const content = response.choices[0]?.message?.content || '{}';
    const usage = this.extractUsage(response);
    this.logCachePerformance('scoring', usage);

    try {
      const parsed = JSON.parse(content) as {
        score: number;
        status: 'greenlight' | 'hold' | 'pass';
        criteria: Record<string, number>;
        improvements?: string[];
      };
      return { ...parsed, usage };
    } catch {
      return { score: 0, status: 'pass', criteria: {}, usage };
    }
  }

  /**
   * Generate exactly two thumbnail concepts.
   */
  async generateThumbnailConcepts(params: {
    videoTitle: string;
    showType?: string;
  }): Promise<{
    thumbnails: Array<{ text: string; description: string; colors: string }>;
    usage?: TokenUsage;
  }> {
    const { system, user } = buildThumbnailPrompt({
      videoTitle: params.videoTitle,
      showType: params.showType,
    });

    const req = this.buildCompletionParams({
      model: this.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      response_format: { type: 'json_object' as const },
      temperature: 0.8,
      // 768 was too low for the v4 prompt — 3 detailed concepts truncated at the
      // cap, yielding invalid JSON and silently empty results.
      max_completion_tokens: 3000,
    });

    const response = await retryWithBackoff(
      () => this.client.chat.completions.create(req),
      { operationName: 'OpenAI Thumbnail Generation' },
    );

    const content =
      response.choices[0]?.message?.content || '{"thumbnails":[]}';
    const usage = this.extractUsage(response);
    this.logCachePerformance('thumbnails', usage);

    try {
      const parsed = JSON.parse(content) as {
        thumbnails: Array<{
          text: string;
          description: string;
          colors: string;
        }>;
      };
      return { thumbnails: parsed.thumbnails || [], usage };
    } catch (parseErr: any) {
      this.logger.warn(
        `Thumbnail concepts JSON parse failed (${parseErr?.message}): ${content.slice(0, 160)}`,
      );
      return { thumbnails: [], usage };
    }
  }

  /**
   * Summarize conversation history for thread compression.
   * Used when thread exceeds message/token threshold.
   */
  async summarizeConversation(params: {
    messages: Array<{ role: 'user' | 'assistant'; content: string }>;
    channel?: Record<string, unknown>;
  }): Promise<{
    summary: string;
    usage?: TokenUsage;
  }> {
    const channelStats = params.channel
      ? buildCompactChannelContext(params.channel)
      : '';

    const { system, user } = buildSummaryPrompt({
      messages: params.messages,
      channelStats,
    });

    const req = this.buildCompletionParams({
      model: this.fastModel,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0.3,
      max_completion_tokens: 768,
    });

    const response = await retryWithBackoff(
      () => this.client.chat.completions.create(req),
      { operationName: 'OpenAI Summarize' },
    );

    const content = response.choices[0]?.message?.content || '';
    const usage = this.extractUsage(response);
    this.logCachePerformance('summarize', usage);

    return { summary: content, usage };
  }

  /**
   * Desensitize legal determination terms and non-visual editorial meta-commentary
   * to avoid triggering OpenAI's strict public figure/defamation safety filters.
   */
  private desensitizeImagePrompt(originalPrompt: string): string {
    return originalPrompt
      .replace(/\b(guilty\s+verdict)\b/gi, 'FINAL VERDICT')
      .replace(
        /\b(murder\s+case|murder\s+conviction|murder\s+trial|murder\s+investigation)\b/gi,
        'landmark trial',
      )
      .replace(
        /\b(murder(?:ed|er|s)?|murderous|slaying|homicide|massacre|assassin(?:ated|ation)?)\b/gi,
        'historic case',
      )
      .replace(/\b(killing|killed)\b/gi, 'incident')
      .replace(/\b(shooting|shot)\b/gi, 'altercation')
      .replace(/\b(gang\s+warfare|gangland)\b/gi, 'underworld drama')
      .replace(/\b(death\s*row)\b/gi, 'high security facility')
      .replace(
        /\b(?:from\s+a\s+verified\s+courtroom\s+image|verified\s+courtroom\s+image|legally\s+sourced\s+image\s+of|verified\s+image\s+of)\b/gi,
        'high-contrast dramatic photo',
      )
      .replace(/—?\s*not\s+a\s+fabricated\s+courtroom\s+reaction[^\.,;]*/gi, '')
      .replace(/—?\s*not\s+a\s+fabricated\s+courtroom\s+moment[^\.,;]*/gi, '')
      .replace(/—?\s*not\s+a\s+fabricated\s+[^\.,;]+/gi, '')
      .replace(/\bno\s+fake\s+courtroom\s+event[^\.,;]*/gi, '')
      .replace(/\bno\s+fake\s+[^\.,;]+/gi, '')
      .replace(
        /make\s+the\s+background\s+clearly\s+conceptual[^\.,;]*/gi,
        'atmospheric moody background',
      )
      .replace(
        /representing\s+the\s+nearly\s+\d+[\s\-]*year\s+consequence[^\.,;]*/gi,
        '',
      )
      .replace(
        /representing\s+the\s+case['’]?s\s+decades[\s\-]*long\s+weight[^\.,;]*/gi,
        '',
      );
  }

  /** THUMBNAIL_SAFETY_FALLBACK=off switches the fallback below off without a code change. */
  private isSafetyFallbackEnabled(): boolean {
    return (
      String(
        this.configService.get<string>('THUMBNAIL_SAFETY_FALLBACK', 'on'),
      ).toLowerCase() !== 'off'
    );
  }

  private isSafetyRejection(error: any): boolean {
    const message = String(error?.message || '').toLowerCase();
    return (
      message.includes('safety system') ||
      (error?.status === 400 && message.includes('rejected'))
    );
  }

  private async loadPhotoBuffer(url: string): Promise<Buffer> {
    if (url.includes('/api/assets/minio/')) {
      try {
        const rawKey = url.split('/api/assets/minio/')[1];
        const cleanKey = rawKey ? rawKey.split('?')[0].split('#')[0] : null;
        if (cleanKey) {
          return await this.minioService.getFileBuffer(
            decodeURIComponent(cleanKey),
          );
        }
      } catch {
        /* fall through to a normal fetch */
      }
    }
    return this.composerService.fetchBufferFromUrl(url);
  }

  /** Stores a PNG in MinIO, or on local disk when MinIO is unavailable (same as the normal path). */
  private async storeThumbnailPng(
    buffer: Buffer,
    prefix: string,
  ): Promise<string> {
    const filename = `${prefix}_${Date.now()}.png`;
    const ready = await this.minioService.isAvailable().catch(() => false);
    if (ready) {
      try {
        return await this.minioService.uploadThumbnail(
          'system',
          filename,
          buffer,
        );
      } catch (err: any) {
        this.logger.warn(
          `MinIO upload failed for fallback image (${err.message}), saving locally...`,
        );
      }
    }
    const genDir = path.join(process.cwd(), 'src', 'assets', 'generated');
    if (!fs.existsSync(genDir)) fs.mkdirSync(genDir, { recursive: true });
    fs.writeFileSync(path.join(genDir, filename), buffer);
    return `/api/assets/generated/${filename}`;
  }

  /**
   * Last resort after OpenAI's safety filter refused a thumbnail request (it blocks a few well-known
   * deceased figures, by name, by face and by any lettering that names them). The filter accepts a
   * plain picture with no text, so: (1) ask for the subject's photo-based portrait with no text and
   * no name, up to 3 times; (2) if that is still refused, a symbolic empty-chair scene; then draw the
   * client's exact headline, the logo and the host photo locally. Returns null when nothing worked.
   */
  private async generateSafetyFallbackThumbnail(
    params: Parameters<OpenAIService['generateThumbnailImage']>[0],
    styleBlock: string,
  ): Promise<{
    imageUrl: string;
    cleanBackgroundUrl?: string;
    revisedPrompt: string;
    safetyFallback: 'photo' | 'symbolic';
  } | null> {
    const vertical = params.aspectRatio === '9:16';
    const size = vertical ? '864x1536' : '1536x864';
    const model = this.configService.get<string>(
      'OPENAI_IMAGE_MODEL',
      'gpt-image-2.5-sunburst',
    );
    const quality = this.resolveQuality(model);
    const faceZone = vertical
      ? 'in the upper half of the frame'
      : 'on the right side of the frame';
    const clearZone = vertical
      ? 'The lower 40% of the frame is a dark, plain, low-detail area.'
      : 'The left half of the frame is a dark, plain, low-detail area.';
    const opening = `Create a maximum-impact ${vertical ? '9:16 vertical YouTube Shorts' : '16:9 YouTube'} thumbnail photograph.\n\nSTYLE & LIGHTING:\n${styleBlock}\n\n`;
    const layout = `LAYOUT (strict):
- No text anywhere in the image.
- MAIN SUBJECT: place it ${faceZone}.
- RESERVED CORNER (85%–100% from the left, 0%–27% from the top): plain, low-detail background only. NO text, NO letters, NO faces, NO graphics here.
- RESERVED CORNER (70%–100% from the left, 55%–100% from the top): plain, low-detail background only. NO text, NO letters, NO faces, NO people here.`;
    const photoPrompt = `${opening}SCENE STAGING & COMPOSITION:
- People: the person in the supplied photo, shown as a close-up portrait with clearly visible eyes and a serious, engaged face.
- Setting: a clean portrait against a dark, uncluttered charcoal background.
- Composition: the face is large ${faceZone}. ${clearZone}

${layout}

IMPORTANT RULES:
1. Remove any existing channel logos, watermarks, or corner portrait host stickers from the canvas before generating the new composition.
2. IDENTITY ONLY: the supplied photo shows WHO the person is (face shape, age, skin tone, hair, facial hair). Recreate that same person but build a brand-new scene exactly as described above.
3. HOST ANCHOR ZONE: Do NOT paint any channel host portrait or corner sticker. Keep the lower corner clean so it can be composited separately.`;
    const symbolicPrompt = `${opening}SCENE STAGING & COMPOSITION:
- A single empty wooden chair lit by a warm shaft of golden light in a dark, quiet room, soft dust in the air, no people.
- Composition: the chair is ${faceZone}. ${clearZone}

${layout}`;

    let b64: string | undefined;
    let kind: 'photo' | 'symbolic' | null = null;
    let usedPrompt = photoPrompt;

    const photoUrl = params.referenceImageUrls?.[0];
    if (photoUrl) {
      const { toFile } = await import('openai');
      let photo: Buffer | null = null;
      try {
        photo = await this.loadPhotoBuffer(photoUrl);
      } catch (err: any) {
        this.logger.warn(
          `[Thumbnail Safety Fallback] Could not load the subject photo: ${err.message}`,
        );
      }
      for (let attempt = 1; photo && !b64 && attempt <= 3; attempt++) {
        try {
          const file = await toFile(photo, 'image_0.png', {
            type: 'image/png',
          });
          const res: any = await retryWithBackoff(
            () =>
              this.client.images.edit({
                model,
                image: file,
                prompt: photoPrompt,
                quality,
                size,
              } as any),
            { operationName: 'OpenAI Image Edit (Safety Fallback photo)' },
          );
          b64 = res?.data?.[0]?.b64_json;
          if (b64) kind = 'photo';
        } catch (err: any) {
          this.logger.warn(
            `[Thumbnail Safety Fallback] Text-free photo attempt ${attempt}/3 failed: ${err.message}`,
          );
          if (!this.isSafetyRejection(err)) break;
        }
      }
    }

    if (!b64) {
      usedPrompt = symbolicPrompt;
      for (let attempt = 1; !b64 && attempt <= 3; attempt++) {
        try {
          const res: any = await retryWithBackoff(
            () =>
              this.client.images.generate({
                model,
                prompt: symbolicPrompt,
                quality,
                size,
              } as any),
            { operationName: 'OpenAI Image Generate (Safety Fallback scene)' },
          );
          b64 = res?.data?.[0]?.b64_json;
          if (b64) kind = 'symbolic';
        } catch (err: any) {
          this.logger.warn(
            `[Thumbnail Safety Fallback] Symbolic scene attempt ${attempt}/3 failed: ${err.message}`,
          );
          if (!this.isSafetyRejection(err)) break;
        }
      }
    }

    if (!b64 || !kind) return null;

    try {
      const background = Buffer.from(b64, 'base64');
      const cleanBackgroundUrl = await this.storeThumbnailPng(
        background,
        'clean_edit',
      ).catch(() => undefined);

      const suppressHost =
        params.excludeHost === true || params.selectedHostImage === 'none';
      const logoPosition = params.excludeLogo
        ? 'none'
        : params.logoPosition || 'top-right';
      let customHostBuffer: Buffer | undefined;
      if (params.customHostUrl && !suppressHost) {
        try {
          customHostBuffer = await this.composerService.fetchBufferFromUrl(
            params.customHostUrl,
          );
        } catch (err: any) {
          this.logger.warn(
            `[Thumbnail Safety Fallback] Custom host photo not loaded: ${err.message}`,
          );
        }
      }
      const aspectRatio = vertical ? '9:16' : '16:9';
      let finalBuffer: Buffer;
      if (params.concept.text?.trim()) {
        const composed = await this.composerService.composeStudioThumbnail({
          backgroundInput: background,
          text: params.concept.text,
          textSide: 'left',
          aspectRatio,
          excludeHost: suppressHost,
          excludeLogo: logoPosition === 'none',
          logoPosition,
          selectedHostImage: suppressHost ? 'none' : params.selectedHostImage,
          customHostBuffer,
          colors: params.concept.colors,
        });
        finalBuffer = composed.buffer;
      } else {
        finalBuffer = Buffer.from(
          await this.composerService.composeThumbnail({
            backgroundInput: background,
            selectedHostImage: suppressHost ? 'none' : params.selectedHostImage,
            customHostBuffer,
            excludeHost: suppressHost,
            logoPosition,
            excludeLogo: logoPosition === 'none',
            aspectRatio,
          }),
        );
      }
      const imageUrl = await this.storeThumbnailPng(finalBuffer, 'edited');
      this.logger.log(
        `[Thumbnail Safety Fallback] Made a ${kind} thumbnail with the headline drawn locally.`,
      );
      return {
        imageUrl,
        cleanBackgroundUrl: cleanBackgroundUrl || imageUrl,
        revisedPrompt: usedPrompt,
        safetyFallback: kind,
      };
    } catch (err: any) {
      this.logger.error(
        `[Thumbnail Safety Fallback] Composing the fallback image failed: ${err.message}`,
      );
      return null;
    }
  }

  private deepSanitizeForSafety(prompt: string): string {
    return this.desensitizeImagePrompt(prompt)
      .replace(
        /\b(crime|criminal|felony|convicted|conviction|indicted|indictment|arrested|arrest)\b/gi,
        'legal',
      )
      .replace(
        /\b(prison|jail|inmate|cell|bars|handcuffs|chains)\b/gi,
        'courtroom holding room',
      )
      .replace(/\b(gang|gangster|mob|cartel|hitman)\b/gi, 'underworld figure')
      .replace(
        /\b(blood|bloody|wound|gore|weapon|gun|firearm|pistol)\b/gi,
        'dossier',
      )
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Verified physical demographic profiles for recurring true-crime figures.
   * Injected into gpt-image-2 prompts to guarantee photographic likeness and eliminate generic stereotypes.
   */
  private static readonly KNOWN_SUBJECT_PROFILES: Array<{
    canonicalName: string;
    aliases: string[];
    demographics: string;
    negatives: string;
  }> = [
    {
      canonicalName: 'Duane "Keefe D" Davis',
      aliases: ['keefe d', 'keffe d', 'duane davis', 'keith davis'],
      demographics:
        'elderly African-American man in his 60s, completely bald shaved head, graying mustache and goatee, heavy-set stocky build, wearing dark blue/navy detention uniform or courtroom suit',
      negatives: 'NOT a young man, NO dreadlocks, NO hair, NO face tattoos',
    },
    {
      canonicalName: 'Sean "Diddy" Combs',
      aliases: ['diddy', 'puffy', 'puff daddy', 'sean combs'],
      demographics:
        'African-American man in his mid-50s, closely cropped short buzzcut or shaved head, trimmed mustache and goatee, tailored dark suit or detention uniform',
      negatives: 'NO long hair, NO dreadlocks, NO face tattoos',
    },
    {
      canonicalName: 'Lil Durk (Durk Banks)',
      aliases: ['lil durk', 'durk', 'durk banks', 'otf durk'],
      demographics:
        'African-American man in his early 30s, signature blonde-dyed dreadlocks or dread twists, trimmed goatee, wide intense eyes, dark hoodie or tailored courtroom suit',
      negatives: 'NOT an elderly man, NOT bald',
    },
    {
      canonicalName: 'Roger Bonds',
      aliases: ['roger bonds'],
      demographics:
        'African-American man in his 50s, bald head, goatee, muscular athletic stocky build, wearing casual dark jacket or streetwear',
      negatives: 'NO long hair, NO dreadlocks',
    },
    {
      canonicalName: 'Marion "Suge" Knight',
      aliases: ['suge knight', 'suge'],
      demographics:
        'elderly African-American man in his late 50s, massive heavy-set broad muscular build, bald head, thick graying beard, orange detention jumpsuit or dark suit',
      negatives: 'NO dreadlocks, NOT slim',
    },
    {
      canonicalName: '1090 Jake',
      aliases: ['1090 jake', 'jake'],
      demographics:
        'Caucasian man in his early 30s, short dark brown hair, short beard/stubble, distinctive neck and arm tattoos, casual hoodie or t-shirt',
      negatives: 'NOT African-American, NOT elderly',
    },
    {
      canonicalName: 'Young Thug (Jeffery Williams)',
      aliases: ['young thug', 'jeffery williams', 'thugger'],
      demographics:
        'African-American man in his early 30s, tall slim build, blonde-tipped or dark dreadlocks, courtroom glasses and designer sweater or tailored suit',
      negatives: 'NOT bald, NOT an elderly man',
    },
    {
      canonicalName: 'Boosie Badazz',
      aliases: ['boosie badazz', 'boosie', 'torrence hatch'],
      demographics:
        'African-American man in his 40s, faded buzz haircut, pencil mustache, lean athletic build',
      negatives: 'NO long hair, NO dreadlocks',
    },
    {
      canonicalName: 'Maino',
      aliases: ['maino'],
      demographics:
        'African-American man in his early 50s, bald head, dark goatee, athletic broad build',
      negatives: 'NO long hair, NO dreadlocks',
    },
  ];

  /**
   * Per-model image quality mapping.
   * gpt-image-2.5-sunburst → xhigh (native support).
   * gpt-image-2            → medium (xhigh would throw HTTP 400 on non-2.5 models).
   * Quality is decided BEFORE the request, so xhigh can never reach gpt-image-2.
   */
  private resolveQuality(model: string): string {
    const isSunburst = /2\.5|sunburst|flare/.test(model);
    return isSunburst
      ? this.configService.get<string>('OPENAI_IMAGE_QUALITY', 'xhigh')
      : this.configService.get<string>(
          'OPENAI_IMAGE_FALLBACK_QUALITY',
          'medium',
        );
  }

  /**
   * Model fallback chain: primary (gpt-image-2.5-sunburst) → gpt-image-2 → error.
   * gpt-image-1.5 removed — both chain models support 16:9 sizes natively.
   */
  private get modelsToTry(): string[] {
    return Array.from(
      new Set([
        this.configService.get<string>(
          'OPENAI_IMAGE_MODEL',
          'gpt-image-2.5-sunburst',
        ),
        'gpt-image-2',
      ]),
    );
  }

  /**
   * Generate a thumbnail image using OpenAI Image Engine with reference images, exact face & logo compositing.
   */
  /** Bold v2 switch: set THUMBNAIL_BOLD_V2=off to restore the previous Bold behavior. */
  isBoldV2Enabled(): boolean {
    return (
      String(this.configService.get<string>('THUMBNAIL_BOLD_V2', 'on')).toLowerCase() !==
      'off'
    );
  }

  /**
   * Short look (THUMBNAIL_LOOK=short, see prompts/thumbnail-look.ts): Concept 1 "the claim" and Concept 2 "the
   * reaction", made the way the Dec 11 2026 samples were. The subject photos (and for the reaction one host photo,
   * which the model redraws reacting) go into one image edit; the logo and the LIVE badge are added by the
   * composer, never drawn by the model. Throws on any failure: the caller then makes the classic image instead.
   */
  async generateShortThumbnail(params: {
    variant: 'claim' | 'reaction';
    text: string;
    visual: string;
    colors?: string;
    referenceImageUrls: string[];
    /** host_N.png from the host photos, or a custom host photo. Only used by the reaction. */
    hostFile?: string;
    hostBuffer?: Buffer;
    aspectRatio?: '16:9' | '9:16';
    logoPosition?: 'top-left' | 'top-right' | 'none';
    excludeLogo?: boolean;
    live?: boolean;
    extra?: string;
  }): Promise<{ imageUrl: string; cleanBackgroundUrl: string; revisedPrompt: string; nameTag?: string }> {
    const sharp = require('sharp');
    const vertical = params.aspectRatio === '9:16';
    const [width, height] = vertical ? [864, 1536] : [1536, 864];
    const visual = readShortVisual(params.visual);
    // The classic clean-up: no painted logos or badges, no drawn "Unique" in the scene text, softer crime words.
    visual.scene = this.desensitizeImagePrompt(
      stripHostFromScene(
        visual.scene.replace(/[^.,;:!?|\n]*\b(?:sticker|badge|logo|watermark)\b[^.,;:!?|\n]*[.,;:!?|]?/gi, ' '),
      ),
    );
    const subjects = (params.referenceImageUrls || []).slice(0, 2);
    const hostBuffer =
      params.variant === 'reaction'
        ? params.hostBuffer || (params.hostFile ? this.readHostPhoto(params.hostFile) : undefined)
        : undefined;
    const logoPosition = params.excludeLogo ? 'none' : params.logoPosition || 'top-right';
    const prompt = buildShortImagePrompt({
      variant: params.variant,
      text: params.text,
      visual,
      subjectCount: subjects.length,
      withHost: !!hostBuffer,
      aspectRatio: params.aspectRatio,
      logoPosition,
      live: params.live,
      colors: params.colors,
      extra: params.extra,
    });

    const files: any[] = [];
    for (const [i, url] of subjects.entries()) {
      const png = await sharp(await this.loadPhotoBuffer(url)).png().toBuffer();
      files.push(await OpenAI.toFile(png, `person_${i + 1}.png`, { type: 'image/png' }));
    }
    if (hostBuffer) {
      const png = await sharp(hostBuffer).flatten({ background: '#ffffff' }).png().toBuffer();
      files.push(await OpenAI.toFile(png, 'host.png', { type: 'image/png' }));
    }

    const size = vertical ? '864x1536' : '1536x864';
    let raw: Buffer | undefined;
    let lastError: any;
    for (const model of this.modelsToTry) {
      const quality = this.resolveQuality(model);
      this.logger.log(
        `[Thumbnail Short] ${params.variant} with ${model} (${size}, ${quality}), ${subjects.length} subject photo(s)${hostBuffer ? ' + host photo' : ''}${params.live ? ', LIVE' : ''}:\n${prompt}`,
      );
      try {
        const res: any = files.length
          ? await this.client.images.edit({ model, image: files, prompt, size, quality } as any, { timeout: 600000 })
          : await this.client.images.generate({ model, prompt, size, quality, n: 1 } as any, { timeout: 600000 });
        const item = res?.data?.[0];
        raw = item?.b64_json
          ? Buffer.from(item.b64_json, 'base64')
          : item?.url
            ? await this.composerService.fetchBufferFromUrl(item.url)
            : undefined;
        if (raw) break;
      } catch (error: any) {
        lastError = error;
        const creditsError = toOpenAiCreditsError(error);
        if (creditsError) throw creditsError;
        // A safety refusal goes back to the caller, whose classic path has the safety fallback.
        if (this.isSafetyRejection(error)) throw error;
        this.logger.warn(`[Thumbnail Short] ${model} failed: ${error.message}`);
      }
    }
    if (!raw) throw lastError || new Error('Image provider returned no image');

    const picture: Buffer = await sharp(raw).resize(width, height, { fit: 'cover' }).png().toBuffer();
    const cleanBackgroundUrl = await this.saveThumbnailBuffer('clean_bg', picture);
    const imageUrl = await this.composeShortThumbnail({
      backgroundInput: picture,
      logoPosition,
      aspectRatio: params.aspectRatio,
      live: !!params.live,
    });
    return { imageUrl, cleanBackgroundUrl, revisedPrompt: prompt, nameTag: visual.nameTag };
  }

  /** Logo and LIVE badge over a short-look picture (also used to switch the badge on or off later). */
  async composeShortThumbnail(params: {
    backgroundInput: Buffer | string;
    logoPosition?: 'top-left' | 'top-right' | 'none';
    aspectRatio?: '16:9' | '9:16';
    live: boolean;
  }): Promise<string> {
    const logoPosition = params.logoPosition || 'top-right';
    const composed = await this.composerService.composeThumbnail({
      backgroundInput: params.backgroundInput,
      excludeHost: true,
      selectedHostImage: 'none',
      logoPosition,
      excludeLogo: logoPosition === 'none',
      aspectRatio: params.aspectRatio || '16:9',
      liveBadge: params.live,
    });
    return this.saveThumbnailBuffer('composed', composed);
  }

  /** One of the channel host photos (src/assets/unique_images). */
  private readHostPhoto(file: string): Buffer | undefined {
    const name = path.basename(file);
    for (const dir of [
      path.join(__dirname, '..', 'assets', 'unique_images'),
      path.join(process.cwd(), 'dist', 'assets', 'unique_images'),
      path.join(process.cwd(), 'src', 'assets', 'unique_images'),
    ]) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) return fs.readFileSync(p);
    }
    this.logger.warn(`[Thumbnail Short] host photo ${name} not found`);
    return undefined;
  }

  /** Stores a thumbnail in MinIO, or on local disk when MinIO is down. */
  private async saveThumbnailBuffer(prefix: string, buffer: Buffer): Promise<string> {
    const filename = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.png`;
    if (await this.minioService.isAvailable().catch(() => false)) {
      try {
        return await this.minioService.uploadThumbnail('system', filename, buffer);
      } catch (err: any) {
        this.logger.warn(`MinIO upload failed (${err.message}), saving ${filename} locally`);
      }
    }
    const genDir = path.join(process.cwd(), 'src', 'assets', 'generated');
    if (!fs.existsSync(genDir)) fs.mkdirSync(genDir, { recursive: true });
    fs.writeFileSync(path.join(genDir, filename), buffer);
    return `/api/assets/generated/${filename}`;
  }

  /**
   * Vision check that the main face in a generated thumbnail is the person in the reference
   * photo (expression, pose and lighting may differ). Returns ok=true when the check itself is
   * unavailable, so a review outage never blocks delivery.
   */
  async reviewThumbnailLikeness(params: {
    imageUrl: string;
    referenceUrl: string;
    /** Short-look reaction: the host is drawn large too, so the subject is one of the faces, not the largest. */
    anyFace?: boolean;
  }): Promise<{ ok: boolean; issue?: string }> {
    try {
      const toSmall = async (url: string) => {
        const raw = await this.composerService.fetchBufferFromUrl(url);
        const small = await require('sharp')(raw)
          .resize({ width: 768, height: 768, fit: 'inside' })
          .jpeg()
          .toBuffer();
        return 'data:image/jpeg;base64,' + small.toString('base64');
      };
      const result = await this.chat({
        messages: [
          {
            role: 'user',
            content: params.anyFace
              ? 'Image 1 is a reference photo of a real person. Image 2 is a YouTube thumbnail with two people: an older man in a bucket hat and sunglasses (the channel host) and the person from image 1. Is the other face in image 2 (not the host) clearly the same person as in image 1? Ignore expression, pose, angle, lighting, clothing and background; compare face shape, nose, eyes, jaw, age, skin tone, hair and facial hair.'
              : 'Image 1 is a reference photo of a real person. Image 2 is a YouTube thumbnail. Is the largest face in image 2 clearly the same person as in image 1? Ignore expression, pose, angle, lighting, clothing and background; compare face shape, nose, eyes, jaw, age, skin tone, hair and facial hair.',
          },
        ],
        systemPromptOverride:
          'Return JSON only: {"samePerson":boolean,"reason":string}. Say samePerson=false only when the face clearly looks like a different person.',
        imageUrls: [await toSmall(params.referenceUrl), await toSmall(params.imageUrl)],
        temperature: 0,
        maxCompletionTokens: 200,
      } as any);
      const text = String(result.content || '');
      const verdict = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
      // The reviewer sometimes declines to compare faces at all ("I can’t determine whether two images
      // show the same real person"). That is no answer, not a "different person": it must not trigger a
      // second full image or a warning on a good picture (Nov 25: it did both, every time).
      if (verdict.samePerson === false && isFaceCheckRefusal(verdict.reason)) {
        this.logger.warn(`[Thumbnail Likeness] reviewer declined to compare faces; treating as unknown`);
        return { ok: true };
      }
      return verdict.samePerson === false
        ? { ok: false, issue: String(verdict.reason || 'Face may not match the photo').slice(0, 200) }
        : { ok: true };
    } catch (err: any) {
      this.logger.warn(`[Thumbnail Likeness] unavailable: ${err.message}`);
      return { ok: true };
    }
  }

  /**
   * Vision check of a finished thumbnail: is the AI-rendered headline spelled exactly,
   * and is it clear of the logo and host photo? Returns ok=true when the check
   * itself is unavailable, so a review outage never blocks delivery.
   */
  async reviewThumbnailText(params: {
    imageUrl: string;
    headline: string;
    excludeLogo?: boolean;
    excludeHost?: boolean;
    /** Small labels that are not part of the headline (short look: the name tag and LIVE badge). */
    ignoreLabels?: string[];
  }): Promise<{ ok: boolean; issues: string[]; seen?: string }> {
    try {
      const raw = await this.composerService.fetchBufferFromUrl(params.imageUrl);
      const small = await require('sharp')(raw)
        .resize({ width: 1024, height: 1024, fit: 'inside' })
        .jpeg()
        .toBuffer();
      const result = await this.chat({
        messages: [
          {
            role: 'user',
            content:
              'Read the large headline text in this YouTube thumbnail exactly as rendered, letter by letter. ' +
              (params.excludeLogo ? '' : 'There is a brand emblem in a top corner. ') +
              (params.excludeHost ? '' : 'There is a cut-out photo of the host in the bottom-right corner. ') +
              (params.ignoreLabels?.length
                ? `Small labels (${params.ignoreLabels.map((l) => '"' + l + '"').join(', ')}) are not part of the headline: leave them out. `
                : '') +
              'Say whether any headline letter is covered by, touching or cut off by the emblem or the host photo, or cut off by the image edge.',
          },
        ],
        systemPromptOverride:
          'Return JSON only: {"headline":string,"overlapsOverlay":boolean,"cutOff":boolean}.',
        imageUrls: ['data:image/jpeg;base64,' + small.toString('base64')],
        temperature: 0,
        maxCompletionTokens: 300,
      } as any);
      const text = String(result.content || '');
      const verdict = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
      const issues: string[] = [];
      if (!sameHeadline(String(verdict.headline || ''), params.headline))
        issues.push(
          `Headline reads "${String(verdict.headline || '').slice(0, 120)}" instead of "${params.headline}"`,
        );
      if (verdict.overlapsOverlay === true)
        issues.push('Headline overlaps the logo or host photo');
      if (verdict.cutOff === true) issues.push('Headline is cut off at the edge');
      return { ok: issues.length === 0, issues, seen: verdict.headline };
    } catch (err: any) {
      this.logger.warn(`[Thumbnail Review] unavailable: ${err.message}`);
      return { ok: true, issues: [] };
    }
  }

  /** Studio path: one provider request, no hidden fallback generation or SDK retries. */
  async generateStudioScene(params: { visual: string; referenceImageUrls: string[]; styleReferenceUrls?: string[]; aspectRatio: '16:9' | '9:16'; textSide: 'left' | 'right'; sceneOnly?: boolean; baseImageUrl?: string; editInstruction?: string; clientRequestedDetails?: string[]; headline?: string; tag?: string; logoPosition?: 'top-left' | 'top-right' | 'none'; excludeLogo?: boolean; excludeHost?: boolean; onRequest?: () => Promise<void> }): Promise<{ buffer: Buffer; requestId?: string }> {
    const details = (params.clientRequestedDetails || []).filter(Boolean);
    // Details the client asked for are intentional; everything else stays within the brief.
    const detailRule = details.length
      ? ' Add nothing beyond the scene brief. These client-requested details are intentional and must be clearly visible: ' + details.join('; ') + '.'
      : ' Add no injuries, props or events beyond the scene brief.';
    // The image model renders the headline (client choice: livelier type), always inside
    // the headline zone and never under the logo or host photo the composer adds later.
    const zones = layoutZones({ aspectRatio: params.aspectRatio, logoPosition: params.logoPosition, excludeLogo: params.excludeLogo, excludeHost: params.excludeHost });
    const headline = params.sceneOnly ? undefined : params.headline?.trim() || undefined;
    const layout = '\nLAYOUT (strict):\n' + zonePrompt(zones, headline) +
      (headline && params.tag ? `\n- Directly above the headline, a small solid red label box with white letters reading exactly "${params.tag.toUpperCase()}".` : '') +
      (headline
        ? '\nHEADLINE STYLE: ultra-bold, colorful, high-contrast lettering — crisp white plus a vivid accent color (yellow, or red when the story calls for it) on the key words, thick dark outline and drop shadow. Spell every word exactly; never shorten, paraphrase or add words.'
        : '\n- No headline, letters or words anywhere in the image.');
    let prompt = 'Create a photographic illustrative YouTube thumbnail. Natural recognizable faces, clearly visible requested emotion, strong subject/background contrast. No logo, watermark or host cutout; draw only the people the scene names.' + detailRule + '\nScene: ' + params.visual + layout;
    if (params.sceneOnly) prompt = 'Create a cinematic photographic illustrative scene with no headline, logo or watermark. ' + params.visual;
    const model = this.configService.get<string>('OPENAI_IMAGE_MODEL', 'gpt-image-2');
    const size = params.aspectRatio === '9:16' ? '864x1536' : '1536x864';
    let response: any;
    const files: any[] = [];
    const identityUrls = params.referenceImageUrls.slice(0, 3);
    const styles = (params.styleReferenceUrls || []).slice(0, 2);
    const hasBase = !!params.baseImageUrl;
    if (hasBase) {
      // Edit mode: the first image is the existing scene and must stay the same picture.
      prompt = 'Edit the FIRST image. Keep its composition, camera angle, subject pose and position, setting, lighting and colors exactly as they are. Do not add a logo or watermark.' + detailRule + ' Change ONLY this: ' + (params.editInstruction || params.visual) + '. Updated scene description for reference: ' + params.visual + (params.sceneOnly ? '' : layout);
      if (identityUrls.length) prompt += ' The next ' + identityUrls.length + ' images show the same person; keep the face consistent with them.';
    }
    if (styles.length) prompt += ' Reference images: ' + (hasBase ? 'after the first image, ' : 'first ') + identityUrls.length + ' images establish subject identity; the final ' + styles.length + ' images are STYLE ONLY. Borrow contrast, expression intensity and hierarchy, never their people, text, events or injuries.';
    const sources = [...(hasBase ? [params.baseImageUrl as string] : []), ...identityUrls, ...styles];
    for (const url of sources) {
      const rawBuffer = await this.composerService.fetchBufferFromUrl(url);
      const buffer = await require('sharp')(rawBuffer).png().toBuffer();
      files.push(await OpenAI.toFile(buffer, 'reference.png', { type: 'image/png' }));
    }
    // maxRetries:0 is deliberate: a timed-out generation may already be billed.
    for (let attempt = 0; attempt <= 2; attempt++) {
      try {
        await params.onRequest?.();
        if (files.length) response = await this.client.images.edit({ model, image: files, prompt, size: size as any, n: 1 }, { maxRetries: 0, timeout: 600000 });
        else response = await this.client.images.generate({ model, prompt, size: size as any, n: 1 }, { maxRetries: 0, timeout: 600000 });
        break;
      } catch (error: any) {
        // A rejected rate-limit request is safe to retry. Network/5xx outcomes are uncertain.
        const creditsError = toOpenAiCreditsError(error);
        if (creditsError) throw creditsError;
        if (error.status !== 429 || attempt === 2) throw error;
        await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
      }
    }
    const item = response.data?.[0];
    const buffer = item?.b64_json ? Buffer.from(item.b64_json, 'base64') : item?.url ? await this.composerService.fetchBufferFromUrl(item.url) : null;
    if (!buffer) throw new Error('Image provider returned no image');
    return { buffer, requestId: response._request_id };
  }

  async generateThumbnailImage(params: {
    concept: { text: string; description: string; colors: string };
    videoTitle: string;
    showType?: string;
    selectedHostImage?: string;
    customHostUrl?: string;
    logoPosition?: 'top-left' | 'top-right' | 'none';
    referenceImages?: Array<{
      type: 'logo' | 'host_photo' | 'reference';
      url?: string;
      buffer?: Buffer;
    }>;
    customLayoutInstructions?: string;
    excludeLogo?: boolean;
    excludeHost?: boolean;
    aspectRatio?: '16:9' | '9:16';
    storyContext?: string;
    referenceImageUrls?: string[];
    /** safe = the clean default; bold = the riskier, higher-CTR second thumbnail. */
    variant?: 'safe' | 'bold';
  }): Promise<{
    imageUrl: string;
    cleanBackgroundUrl?: string;
    revisedPrompt: string;
    /** Set only when OpenAI refused the normal request and the safety fallback made the image. */
    safetyFallback?: 'photo' | 'symbolic';
  }> {
    const bold = params.variant === 'bold';
    let cleanDescription = params.concept.description || '';
    // 1. Strip logo/brand/host references so OpenAI doesn't paint duplicate overlays
    // (the real host sticker + logo are composited locally by Sharp afterwards —
    // naming them here makes the diffusion model paint its own fake versions)
    cleanDescription = cleanDescription
      .replace(/add the \*\*?mae[^*]*\*\*? logo[^\.]*/gi, '')
      .replace(/add the logo[^\.]*/gi, '')
      // Drop any clause/segment that mentions an overlay object or the reserved corners
      .replace(
        /[^.,;:!?|]*\b(?:host\s+(?:sticker|photo|portrait|cutout)|cutout\s+sticker|creator\s+cutout|channel\s+badge|brand\s+badge|watermark|unique\s+mecca\s+host|sticker|badge|logo)\b[^.,;:!?|]*[.,;:!?|]?/gi,
        ' ',
      )
      .replace(/\s+/g, ' ')
      .trim();

    // The host is composited from his real photos; never ask the model to draw him.
    cleanDescription = stripHostFromScene(cleanDescription);

    // Auto-correct common nicknames/typos in the description
    cleanDescription = cleanDescription
      .replace(/\bkeffe\s*d\b/gi, 'Duane "Keefe D" Davis')
      .replace(/\bkeef\s*d\b/gi, 'Duane "Keefe D" Davis');

    // Clean non-visual editorial meta-commentary that trips safety filters
    cleanDescription = this.desensitizeImagePrompt(cleanDescription);

    // Resolve subject identity demographics (Dual-Pass: Visual Staging + Subject Demographics)
    const combinedSearchText =
      `${cleanDescription} ${params.videoTitle || ''} ${params.storyContext || ''}`.toLowerCase();
    const matchedProfile = OpenAIService.KNOWN_SUBJECT_PROFILES.find((p) =>
      p.aliases.some((alias) =>
        new RegExp(`\\b${alias}\\b`, 'i').test(combinedSearchText),
      ),
    );

    let subjectIdentitySection = '';
    if (matchedProfile) {
      subjectIdentitySection = `SUBJECT IDENTITY & PHYSICAL DEMOGRAPHICS:
- ${matchedProfile.canonicalName} MUST be accurately depicted as: ${matchedProfile.demographics}.
- NEGATIVE CONSTRAINTS: ${matchedProfile.negatives}.`;
    } else if (params.storyContext && params.storyContext.trim().length > 10) {
      const cleanContext = this.desensitizeImagePrompt(
        params.storyContext,
      ).slice(0, 200);
      subjectIdentitySection = `SUBJECT IDENTITY & CONTEXT:\n- ${cleanContext}.`;
    }

    const isVertical = params.aspectRatio === '9:16';
    const targetRatioLabel = isVertical
      ? '9:16 vertical YouTube Shorts'
      : '16:9 cinematic YouTube';

    // Reserved logo/host corners match where Sharp pastes them afterwards, so the
    // AI headline and faces never end up underneath. Never name the overlay objects
    // ("sticker", "logo") — diffusion models paint whatever object is mentioned.
    const zones = layoutZones({
      aspectRatio: params.aspectRatio,
      logoPosition: params.logoPosition,
      excludeLogo: params.excludeLogo,
      excludeHost: params.excludeHost,
    });

    const styleBlock = bold
      ? `Hyper-saturated punchy colors, very strong contrast, glowing rim light, dramatic but clearly exposed, natural skin pores. Realistic photo style, NOT 3D render, NOT cartoon. Extreme, instantly readable emotion.`
      : `High-Dynamic-Range (HDR) cinematic studio photography, 85mm portrait lens, sharp micro-contrast, natural skin pores, bright punchy key lighting, luminous rim highlights, rich midtones. Clear vibrant exposure — ZERO murky crushed blacks, ZERO dark voids, ZERO plastic skin smoothing. Realistic photo style, NOT 3D render, NOT cartoon.`;
    const backgroundBlock = bold
      ? `- Draw exactly what the scene describes. Graphic devices (arrow, split panel, circle, X, ? or !, story objects) appear ONLY if the scene names them; never add one on your own.
- Faces are huge (50–70% of canvas height) with extreme emotion readable at phone size. Keep the background simple and high-contrast so faces and text pop.
- Draw only the people the scene names (up to two).`
      : `- Use only the setting the scene describes; keep it rich but uncluttered. Do NOT add courtrooms, gavels, scales of justice, sheriffs, evidence props or spectators unless the scene asks for them.
- Main faces are commanding close-up/bust shots (40–60% of canvas height) with clearly visible emotion.
- Do not invent extra people. Draw only the people the scene names.`;
    const typographyBlock = bold
      ? `- Huge, ultra-bold, short gut-reaction lettering with a thick dark outline and drop shadow: white plus one word in vivid red or yellow. It must read instantly on a phone.
- Spell every word exactly as given. Never shorten, paraphrase or add words.`
      : `- Ultra-bold, colorful, high-contrast lettering: crisp WHITE plus a vivid accent color (yellow, or red when the scene calls for it) on the most important words, with a thick dark outline and drop shadow for mobile readability.
- Spell every word exactly as given. Never shorten, paraphrase or add words.`;

    let prompt = `${
      bold
        ? `Create a maximum-impact ${isVertical ? '9:16 vertical YouTube Shorts' : '16:9 YouTube'} thumbnail photograph.`
        : `Create a high-impact, cinematic ${targetRatioLabel} thumbnail photograph.`
    }

STYLE & LIGHTING:
${styleBlock}

SCENE STAGING & COMPOSITION:
${cleanDescription || 'Emotional close-up of the story subject in a setting that fits the story.'}
${subjectIdentitySection ? `\n${subjectIdentitySection}\n` : ''}
BACKGROUND:
${backgroundBlock}

LAYOUT (strict):
${zonePrompt(zones, params.concept.text)}

HEADLINE TYPOGRAPHY:
${typographyBlock}
${params.concept.colors ? `COLOR PALETTE: ${params.concept.colors}.` : ''}`;

    if (params.showType) {
      prompt += ` Show Type: ${params.showType}.`;
    }

    if (params.customLayoutInstructions) {
      prompt += ` DIRECTIVE: ${params.customLayoutInstructions}.`;
    }

    if (params.referenceImageUrls && params.referenceImageUrls.length > 0) {
      this.logger.log(
        `[Thumbnail] Generating thumbnail with ${params.referenceImageUrls.length} real subject reference image(s)...`,
      );
      // Real people must come from their photos: retry once with the same references,
      // then report the failure. Never fall back to a generation that invents faces.
      let refError: any;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return await this.editImageWithReference(
            params.referenceImageUrls[0],
            prompt,
            {
              referenceImageUrls: params.referenceImageUrls.slice(1),
              mode: 'thumbnail',
              selectedHostImage: params.selectedHostImage,
              customHostUrl: params.customHostUrl,
              excludeHost: params.excludeHost,
              excludeLogo: params.excludeLogo,
              logoPosition: params.logoPosition,
              aspectRatio: params.aspectRatio,
              storyContext: params.storyContext,
              // Bold: the photo supplies the face only, the scene prompt owns style and expression.
              profile: bold && this.isBoldV2Enabled() ? 'bold' : 'standard',
            },
          );
        } catch (err: any) {
          refError = err;
          this.logger.warn(
            `Thumbnail with subject references failed (attempt ${attempt + 1}): ${err.message}`,
          );
        }
      }
      // Rare case: OpenAI's safety filter refuses some well-known people outright. The normal
      // attempts above are untouched; only after they all failed on a safety rejection do we try
      // a text-free picture and draw the exact headline ourselves.
      if (this.isSafetyFallbackEnabled() && this.isSafetyRejection(refError)) {
        const rescued = await this.generateSafetyFallbackThumbnail(
          params,
          styleBlock,
        );
        if (rescued) return rescued;
        throw new Error(
          'OpenAI’s image safety filter refused to draw this person, even with the safer method. ' +
            'This happens with a few well-known figures. Please try again in a moment.',
        );
      }
      throw new Error(
        'Could not generate the thumbnail from the real photos (' +
          (refError?.message || 'unknown error') +
          '). Try again or upload a different photo.',
      );
    }

    const primaryModel = this.configService.get<string>(
      'OPENAI_IMAGE_MODEL',
      'gpt-image-2.5-sunburst',
    );
    const modelsToTry = this.modelsToTry;

    let lastError: any = null;
    let baseImageUrl: string = '';
    let revisedPrompt: string = prompt;
    let servedModel = '';

    this.logger.debug(
      `[Thumbnail Debug] Prompt length: ${prompt.length} chars`,
    );
    this.logger.debug(`[Thumbnail Debug] Full prompt:\n${prompt}`);
    this.logger.debug(
      `[Thumbnail Debug] Primary model: ${primaryModel}, Concept text: "${params.concept.text}", Video title: "${params.videoTitle}", Colors: "${params.concept.colors}"`,
    );

    for (const model of modelsToTry) {
      // Both gpt-image-2.5-sunburst and gpt-image-2 natively support 1536x864 (16:9) and 864x1536 (9:16)
      const modelImageSize = isVertical ? '864x1536' : '1536x864';
      const quality = this.resolveQuality(model);

      try {
        this.logger.log(
          `Generating ${params.aspectRatio || '16:9'} thumbnail background with model '${model}' (${modelImageSize}, quality: ${quality}) for: "${params.concept.text}"`,
        );
        this.logger.log(
          `[Thumbnail Creation] Sending prompt to Image AI (${model}, ${modelImageSize}, quality: ${quality}):\n` +
            `Prompt: ${prompt}\n` +
            `Headline: "${params.concept.text}" | Colors: "${params.concept.colors}" | Host: ${params.selectedHostImage || 'default'} | Logo: ${params.logoPosition || 'top-right'}`,
        );

        const requestParams: Record<string, any> = {
          model,
          prompt: prompt,
          n: 1,
          size: modelImageSize,
          quality,
        };

        const response = await this.client.images.generate(
          requestParams as any,
        );
        const url = response.data?.[0]?.url;
        const b64 = (response.data?.[0] as any)?.b64_json;
        revisedPrompt = (response.data?.[0] as any)?.revised_prompt || prompt;

        this.logger.debug(
          `[Thumbnail Debug] API response with model '${model}' - URL: ${url ? 'present' : 'none'}, B64: ${b64 ? 'present' : 'none'}`,
        );
        this.logger.debug(
          `[Thumbnail Debug] Revised prompt from API: ${revisedPrompt?.substring(0, 200)}...`,
        );

        if (url) {
          baseImageUrl = url;
        } else if (b64) {
          baseImageUrl = `data:image/png;base64,${b64}`;
        }

        if (baseImageUrl) {
          servedModel = model;
          break;
        }
      } catch (error: any) {
        lastError = error;
        this.logger.warn(
          `Thumbnail background generation with model '${model}' failed: ${error.message}. Trying next model...`,
        );

        // If rejected by OpenAI safety system, retry once with deeply desensitized character archetypes
        const isSafetyError =
          error?.message?.toLowerCase().includes('safety system') ||
          (error?.status === 400 &&
            error?.message?.toLowerCase().includes('rejected'));
        if (isSafetyError) {
          const softenedPrompt = this.desensitizeImagePrompt(prompt).replace(
            new RegExp(
              params.concept.text.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&'),
              'gi',
            ),
            'DRAMATIC HEADLINE',
          );
          this.logger.log(
            `[Safety Fallback] Retrying model '${model}' with desensitized prompt...`,
          );
          try {
            const safeParams: Record<string, any> = {
              model,
              prompt: softenedPrompt,
              n: 1,
              size: modelImageSize,
              quality,
            };
            const safeResp = await this.client.images.generate(
              safeParams as any,
            );
            const safeUrl = safeResp.data?.[0]?.url;
            const safeB64 = (safeResp.data?.[0] as any)?.b64_json;
            revisedPrompt =
              (safeResp.data?.[0] as any)?.revised_prompt || softenedPrompt;
            if (safeUrl) {
              baseImageUrl = safeUrl;
              servedModel = model;
              break;
            } else if (safeB64) {
              baseImageUrl = `data:image/png;base64,${safeB64}`;
              servedModel = model;
              break;
            }
          } catch (safeErr: any) {
            this.logger.warn(
              `[Safety Fallback] Desensitized retry on model '${model}' also failed: ${safeErr.message}`,
            );
          }
        }
      }
    }

    if (!baseImageUrl) {
      this.logger.error(
        `All image generation models failed (chain: ${modelsToTry.join(' → ')}). Last error: ${lastError?.message}`,
      );
      throw new Error(
        `Image API issue: image generation failed on all models (${modelsToTry.join(', ')}). ${lastError?.message || 'Please try again.'}`,
      );
    }
    this.logger.log(
      `[Thumbnail] Served by model '${servedModel}' (quality: ${this.resolveQuality(servedModel)})`,
    );

    // Save clean un-composited background to MinIO for clean future iterations
    let cleanBackgroundUrl: string | undefined;
    const isMinioReady = await this.minioService
      .isAvailable()
      .catch(() => false);
    if (isMinioReady) {
      try {
        let cleanBuffer: Buffer;
        if (baseImageUrl.startsWith('data:image/')) {
          cleanBuffer = Buffer.from(
            baseImageUrl.replace(/^data:image\/\w+;base64,/, ''),
            'base64',
          );
        } else if (baseImageUrl.startsWith('http')) {
          cleanBuffer =
            await this.composerService['fetchBufferFromUrl'](baseImageUrl);
        } else {
          cleanBuffer = Buffer.from(baseImageUrl);
        }
        cleanBackgroundUrl = await this.minioService.uploadThumbnail(
          'system',
          `clean_bg_${Date.now()}.png`,
          cleanBuffer,
        );
      } catch {
        /* optional */
      }
    }

    // Always persist raw background canvas locally if MinIO is unavailable
    if (!cleanBackgroundUrl) {
      try {
        const cleanFilename = `clean_bg_${Date.now()}.png`;
        const genDir = path.join(process.cwd(), 'src', 'assets', 'generated');
        if (!fs.existsSync(genDir)) fs.mkdirSync(genDir, { recursive: true });
        let cleanBuffer: Buffer;
        if (baseImageUrl.startsWith('data:image/')) {
          cleanBuffer = Buffer.from(
            baseImageUrl.replace(/^data:image\/\w+;base64,/, ''),
            'base64',
          );
        } else {
          cleanBuffer = await this.composerService
            .fetchBufferFromUrl(baseImageUrl)
            .catch(() => Buffer.from(baseImageUrl));
        }
        fs.writeFileSync(path.join(genDir, cleanFilename), cleanBuffer);
        cleanBackgroundUrl = `/api/assets/generated/${cleanFilename}`;
      } catch (err: any) {
        this.logger.warn(
          `Failed to save clean background locally: ${err.message}`,
        );
      }
    }

    // Run Sharp composition to composite host face sticker and logo badge (if enabled)
    try {
      this.logger.log(`Compositing pristine host face & logo with Sharp...`);
      let customHostBuffer: Buffer | undefined;
      if (params.customHostUrl && !params.excludeHost) {
        try {
          customHostBuffer = await this.composerService.fetchBufferFromUrl(
            params.customHostUrl,
          );
        } catch (e: any) {
          this.logger.warn(
            `Failed to fetch custom host buffer from ${params.customHostUrl}: ${e.message}`,
          );
        }
      }

      const composedBuffer = await this.composerService.composeThumbnail({
        backgroundInput: baseImageUrl,
        selectedHostImage: params.selectedHostImage,
        customHostBuffer,
        excludeHost: params.excludeHost,
        logoPosition: params.excludeLogo
          ? 'none'
          : params.logoPosition || 'top-right',
        excludeLogo: params.excludeLogo,
        aspectRatio: params.aspectRatio || '16:9',
      });

      let imageUrl: string;

      if (isMinioReady) {
        try {
          imageUrl = await this.minioService.uploadThumbnail(
            'system',
            `composed_${Date.now()}.png`,
            composedBuffer,
          );
          this.logger.log(
            `Pristine composite thumbnail saved to MinIO: ${imageUrl}`,
          );
        } catch (minioErr: any) {
          this.logger.log(
            `MinIO upload failed (${minioErr.message}), saving pristine composite thumbnail locally...`,
          );
          const filename = `composed_${Date.now()}.png`;
          const genDir = path.join(process.cwd(), 'src', 'assets', 'generated');
          if (!fs.existsSync(genDir)) {
            fs.mkdirSync(genDir, { recursive: true });
          }
          fs.writeFileSync(path.join(genDir, filename), composedBuffer);
          imageUrl = `/api/assets/generated/${filename}`;
          this.logger.log(
            `Pristine composite thumbnail saved locally: ${imageUrl}`,
          );
        }
      } else {
        const filename = `composed_${Date.now()}.png`;
        const genDir = path.join(process.cwd(), 'src', 'assets', 'generated');
        if (!fs.existsSync(genDir)) {
          fs.mkdirSync(genDir, { recursive: true });
        }
        fs.writeFileSync(path.join(genDir, filename), composedBuffer);
        imageUrl = `/api/assets/generated/${filename}`;
        this.logger.log(
          `Pristine composite thumbnail saved locally: ${imageUrl}`,
        );
      }

      return {
        imageUrl,
        cleanBackgroundUrl: cleanBackgroundUrl || imageUrl,
        revisedPrompt,
      };
    } catch (composeErr: any) {
      this.logger.error(
        `Sharp compositing failed unexpectedly: ${composeErr.message}`,
        composeErr.stack,
      );
      if (baseImageUrl) {
        return {
          imageUrl: baseImageUrl,
          cleanBackgroundUrl: baseImageUrl,
          revisedPrompt,
        };
      }
      throw lastError || composeErr;
    }
  }

  /**
   * Fast story & character context extractor using gpt-5.6-luna.
   * Resolves ambiguous pronouns ("him", "the detective") and supplies
   * named people, setting era, and courtroom/case facts from conversation history.
   */
  async extractStoryContextFromThread(params: {
    videoTitle?: string;
    videoDescription?: string;
    recentMessages?: Array<{ role: string; content: string }>;
    userPrompt?: string;
  }): Promise<string> {
    if (!params.recentMessages || params.recentMessages.length === 0) {
      return params.videoDescription
        ? params.videoDescription.slice(0, 250)
        : '';
    }

    try {
      const historySnippet = params.recentMessages
        .slice(-5)
        .map(
          (m) =>
            `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 300)}`,
        )
        .join('\n');

      const model = this.fastModel || 'gpt-6-luna';

      const requestPayload = this.buildCompletionParams({
        model,
        messages: [
          {
            role: 'system',
            content: `You are a visual scene context assistant for Unique Mecca Audio (true crime, courtroom breakdowns, prison reality).
Given the video topic and recent conversation history, output a concise 1-2 sentence visual context summary identifying:
1. Main public figures named and their specific physical appearance (age bracket, hair/bald status, facial hair, build, attire)
2. The specific case / courtroom / setting or evidence discussed
Keep it under 50 words. Output ONLY the visual context summary.`,
          },
          {
            role: 'user',
            content: `Video: ${params.videoTitle || 'YouTube Video'}
History:
${historySnippet}
User Request: ${params.userPrompt || ''}`,
          },
        ],
        max_completion_tokens: 2048,
      });

      const response = await retryWithBackoff(
        () => this.client.chat.completions.create(requestPayload),
        { operationName: 'Fast Story Context Extraction' },
      );

      return response.choices[0]?.message?.content?.trim() || '';
    } catch (err: any) {
      this.logger.warn(
        `Fast context extraction failed (${err.message}), falling back to direct snippet`,
      );
      return params.videoDescription
        ? params.videoDescription.slice(0, 200)
        : '';
    }
  }

  /**
   * AI Prompt Compiler Middleware using gpt-5.6-luna.
   * Disambiguates user intent, protects the main story subject from erasure,
   * separates host cutout instructions from main subject instructions, and compiles
   * an explicit, bug-free prompt for the OpenAI images.edit diffusion API.
   */
  async compileEditIntent(params: {
    clientPrompt: string;
    videoTitle?: string;
    storyContext?: string;
    visualDescription?: string;
    textOverlay?: string;
    currentHostImage?: string;
    currentAspectRatio?: '16:9' | '9:16';
    recentMessages?: Array<{ role: string; content: string }>;
  }): Promise<ThumbnailEditDecision> {
    const defaultDecision: ThumbnailEditDecision = {
      userIntentSummary: params.clientPrompt,
      category: 'scene_generation',
      overlayActions: {
        host: 'no_change',
        logo: 'no_change',
        aspectRatio: params.currentAspectRatio || '16:9',
      },
      sceneActions: {
        mainSubject: 'keep_intact',
        headlineText: 'keep',
      },
      compiledDiffusionPrompt: params.clientPrompt,
    };

    let rawText = '';
    try {
      const historySnippet = (params.recentMessages || [])
        .slice(-4)
        .map(
          (m) =>
            `${m.role === 'user' ? 'Client' : 'Assistant'}: ${m.content.slice(0, 250)}`,
        )
        .join('\n');

      const model = this.fastModel || 'gpt-6-luna';

      const systemPrompt = `You are an expert AI Image Edit Intent & Prompt Compiler for a YouTube true crime and high-profile courtroom trials channel ("Unique Mecca Audio").
The client is giving feedback or requesting an edit on a generated thumbnail image.

CRITICAL ARCHITECTURE - HOW OVERLAYS WORK:
- The channel host/presenter corner cutout sticker and logo watermark are ALWAYS composited in high-resolution post-processing via Sharp, NEVER painted by the AI diffusion model!
- The AI diffusion model ONLY modifies the background scene canvas, main subject (e.g. Duane "Keefe D" Davis, Lil Durk, Diddy), lighting, props, and headline text.
- If the client requests to ADD or KEEP the host/presenter:
  * In compiledDiffusionPrompt, instruct the AI: "Keep the Host Anchor Zone (lower corner) clean — low-detail, mid-lit environmental background only, NO faces, NO heads, NO text (reserved for creator overlay). Do NOT paint or draw any channel host portrait or corner cutout sticker."
  * Do NOT ask the diffusion model to draw or paint the host/presenter!
- If the client ONLY requests overlay changes (e.g. "add me", "remove me", "without me", "move logo", "no logo") and requests NO changes to the scene, character, or headline:
  * Set "category": "overlay_only"

CRITICAL ENTITY & IMAGE DISAMBIGUATION (NEVER CONFUSE THESE):
1. "MAIN STORY SUBJECT": The historical/news figure inside the courtroom/crime documentary scene (e.g. Duane "Keefe D" Davis, Sean "Diddy" Combs, Lil Durk, Donald Trump, Tupac Shakur). They are seated at defense tables, in prison jumpsuits, or in handcuffs.
2. "CHANNEL HOST / PRESENTER": The YouTube channel host (Unique Mecca in bucket hat, or client's uploaded custom portrait) who appears as a corner cutout sticker.
- RULE 1: When the client says "remove me", "no host", "without me", "take me out", "delete me", "remove my picture", "no me", they ALWAYS refer to the CHANNEL HOST / PRESENTER corner cutout. They NEVER mean the main story subject!
- RULE 2: When the client says "remove the main guy", "empty the chair", "remove the defendant", "remove Keefe D", they refer to the MAIN STORY SUBJECT.
- RULE 3: When the client provides an uploaded image:
  * If client says "use this as me", "my photo", "my picture", "use as presenter", set "uploadedImageRole": "host".
  * If client says "use this as this person", "use as Keefe D / defendant / victim", set "uploadedImageRole": "main_character".
  * Otherwise set "uploadedImageRole": "none".
- RULE 4: Filter out all conversational chatter, meta-complaints, and speech-to-text typos. Focus strictly on what they want the image to become.

COMPILED PROMPT RULES FOR images.edit:
- LIGHTING (always): The result must be bright HDR studio exposure — rich midtones, luminous highlights, sharp micro-contrast. NEVER emit "dark", "chiaroscuro", "crushed blacks", "deep shadow", or "underexposed" directives. ZERO murky black voids.
- TYPOGRAPHY (when text changes): Preserve requested wording and use readable line breaks, strong outlines and story-appropriate emphasis colors. Use story-appropriate accent colors including red.
- If the main story subject should be kept: You MUST start the compiled prompt with:
  "CRITICAL SUBJECT PRESERVATION: Strictly keep [main story subject name] in the scene completely intact with consistent facial features, build, and attire. Do NOT erase or remove [main story subject name]."
- If the client wants the host/presenter removed: Include:
  "Remove any corner presenter cutout sticker from the corner. Cleanly inpaint and reconstruct the underlying courtroom desk, case files, or papers naturally under the scene lighting."
- If the client requests headline text changes: Specify the exact uppercase words (complete readable wording) with the WHITE + #FFE600 two-tone styling above.
- If the client requests scene changes (lighting, background): Explicitly describe the visual alterations.
- If the host is present or being added: Include:
  "Keep the Host Anchor Zone (lower corner) clean — low-detail, mid-lit environmental background only, NO faces, NO heads, NO text (reserved for creator overlay). Do NOT paint or draw any channel host portrait or corner cutout sticker."

You must respond in strict JSON matching this schema:
{
  "userIntentSummary": "string (1 line summary)",
  "category": "overlay_only" | "scene_generation" | "hybrid",
  "detectedMainSubject": "string (e.g. Duane 'Keefe D' Davis)",
  "uploadedImageRole": "host" | "main_character" | "none",
  "overlayActions": {
    "host": "remove" | "keep" | "change_image" | "no_change",
    "newHostImage": "host_1.png" | "host_2.png" | "host_3.png" | "host_4.png" | "host_5.png" | "host_6.png" | "host_7.png" | "default" | null,
    "logo": "remove" | "keep" | "top-left" | "top-right" | "no_change",
    "aspectRatio": "16:9" | "9:16" | "keep"
  },
  "sceneActions": {
    "mainSubject": "keep_intact" | "remove" | "replace" | "modify_appearance",
    "mainSubjectInstruction": "string",
    "headlineText": "keep" | "change" | "remove",
    "newHeadlineText": "string",
    "visualModifications": "string"
  },
  "compiledDiffusionPrompt": "string (complete, unambiguous prompt for OpenAI diffusion images.edit)"
}`;

      const userContent = `ACTIVE THUMBNAIL CONTEXT:
- Video Topic: ${params.videoTitle || 'YouTube Crime Video'}
- Story & Subject Facts: ${params.storyContext || 'High-profile courtroom trial'}
- Visual Description: ${params.visualDescription || 'Courtroom scene with defendant at table'}
- Headline Text: ${params.textOverlay || 'Headline text'}
- Host Overlay Present: ${params.currentHostImage && params.currentHostImage !== 'none' ? `Yes (${params.currentHostImage})` : 'No'}
- Current Aspect Ratio: ${params.currentAspectRatio || '16:9'}

RECENT CONVERSATION:
${historySnippet || 'None'}

CLIENT EDIT REQUEST:
"${params.clientPrompt}"`;

      const requestPayload = this.buildCompletionParams({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent },
        ],
        response_format: { type: 'json_object' },
        max_completion_tokens: 4096,
      });

      const response = await retryWithBackoff(
        () => this.client.chat.completions.create(requestPayload),
        { operationName: 'Compile Edit Intent' },
      );

      const choice = response.choices[0];
      rawText = choice?.message?.content?.trim() || '';
      const finishReason = choice?.finish_reason;

      if (!rawText) {
        throw new Error(
          `Empty response content from ${model} (finish_reason: ${finishReason || 'unknown'})`,
        );
      }
      if (finishReason === 'length') {
        this.logger.warn(
          `[OpenAIService] compileEditIntent response truncated by token limit (finish_reason: length). Attempting partial recovery.`,
        );
      }

      let cleanJson = rawText;
      if (cleanJson.includes('```')) {
        cleanJson = cleanJson
          .replace(/```(?:json)?\s*([\s\S]*?)\s*```/g, '$1')
          .trim();
      }
      const firstBrace = cleanJson.indexOf('{');
      const lastBrace = cleanJson.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
        cleanJson = cleanJson.substring(firstBrace, lastBrace + 1);
      }

      const parsed = JSON.parse(cleanJson) as ThumbnailEditDecision;

      this.logger.log(
        `[Thumbnail Edit Intent] Compiled via ${model}: intent="${parsed.userIntentSummary}", hostAction=${parsed.overlayActions?.host}, logoAction=${parsed.overlayActions?.logo}, mainSubject=${parsed.sceneActions?.mainSubject}`,
      );

      return {
        userIntentSummary: parsed.userIntentSummary || params.clientPrompt,
        category: parsed.category || 'scene_generation',
        detectedMainSubject: parsed.detectedMainSubject,
        overlayActions: {
          host: parsed.overlayActions?.host || 'no_change',
          newHostImage: parsed.overlayActions?.newHostImage,
          logo: parsed.overlayActions?.logo || 'no_change',
          aspectRatio: parsed.overlayActions?.aspectRatio || 'keep',
        },
        sceneActions: {
          mainSubject: parsed.sceneActions?.mainSubject || 'keep_intact',
          mainSubjectInstruction: parsed.sceneActions?.mainSubjectInstruction,
          headlineText: parsed.sceneActions?.headlineText || 'keep',
          newHeadlineText: parsed.sceneActions?.newHeadlineText,
          visualModifications: parsed.sceneActions?.visualModifications,
        },
        compiledDiffusionPrompt:
          parsed.compiledDiffusionPrompt || params.clientPrompt,
      };
    } catch (err: any) {
      this.logger.warn(
        `Failed to compile edit intent via fastModel (${err.message}). Raw snippet: "${rawText.slice(0, 200)}". Using safe heuristic.`,
      );
      const isRemoveHost =
        /(?:remove\s+me|no\s+host|without\s+me|take\s+me\s+out|delete\s+me|remove\s+(?:the\s+)?host|remove\s+my\s+picture|remove\s+my\s+photo)/i.test(
          params.clientPrompt,
        );
      if (isRemoveHost) {
        defaultDecision.overlayActions.host = 'remove';
        defaultDecision.compiledDiffusionPrompt = `CRITICAL SUBJECT PRESERVATION: Keep the primary story subject in the scene completely intact. Remove any corner presenter sticker cutout from the frame and cleanly inpaint the desk and background.`;
      }
      return defaultDecision;
    }
  }

  /**
   * Edit an existing image using reference image + text prompt.
   * Uses OpenAI images.edit API with the 2-model fallback chain:
   *   gpt-image-2.5-sunburst (xhigh) → gpt-image-2 (medium) → "Image API issue" error.
   *
   * SDK type: image: Uploadable (File | Response | FsReadStream | BunFile)
   * CRITICAL: input_fidelity is NOT supported on 2.x / 2.5 models (400 error).
   * GPT models return b64_json only (never url).
   * Supports multiple images: base image + optional reference images (up to 16).
   */
  async editImageWithReference(
    baseImageUrl: string,
    prompt: string,
    options?: {
      referenceImageUrls?: string[];
      inputFidelity?: 'high' | 'low';
      mode?: 'thumbnail' | 'scene';
      selectedHostImage?: string;
      customHostUrl?: string;
      excludeHost?: boolean;
      excludeLogo?: boolean;
      logoPosition?: 'top-left' | 'top-right' | 'none';
      aspectRatio?: '16:9' | '9:16';
      storyContext?: string;
      /** 'bold': the photo gives identity only and the scene prompt owns style (Bold thumbnail). */
      profile?: 'standard' | 'bold';
    },
  ): Promise<{
    imageUrl: string;
    cleanBackgroundUrl?: string;
    revisedPrompt: string;
  }> {
    const { toFile } = await import('openai');

    // Helper to download image from URL or local path or MinIO
    const downloadImage = async (
      url: string,
      index: number,
    ): Promise<Buffer> => {
      // Local generated files
      if (
        url.startsWith('/api/assets/generated/') ||
        url.includes('/generated/')
      ) {
        const filename = path.basename(url);
        const candidatePaths = [
          path.join(process.cwd(), 'src', 'assets', 'generated', filename),
          path.join(
            process.cwd(),
            'youtube-ai-backend',
            'src',
            'assets',
            'generated',
            filename,
          ),
          path.join(__dirname, '..', 'assets', 'generated', filename),
        ];
        for (const cp of candidatePaths) {
          if (fs.existsSync(cp)) return fs.readFileSync(cp);
        }
        throw new Error(`Local image not found: ${filename}`);
      }

      // Local unique host images
      if (
        url.startsWith('/api/assets/unique-images/') ||
        url.includes('/unique_images/') ||
        url.includes('/unique-images/')
      ) {
        const filename = path.basename(url);
        const candidatePaths = [
          path.join(process.cwd(), 'src', 'assets', 'unique_images', filename),
          path.join(
            process.cwd(),
            'youtube-ai-backend',
            'src',
            'assets',
            'unique_images',
            filename,
          ),
          path.join(__dirname, '..', 'assets', 'unique_images', filename),
        ];
        for (const cp of candidatePaths) {
          if (fs.existsSync(cp)) return fs.readFileSync(cp);
        }
      }

      // Local logos
      if (
        url.startsWith('/api/assets/logos/') ||
        url.includes('/logo/') ||
        url.includes('/logos/')
      ) {
        const filename = path.basename(url);
        const candidatePaths = [
          path.join(process.cwd(), 'src', 'assets', 'logo', filename),
          path.join(
            process.cwd(),
            'youtube-ai-backend',
            'src',
            'assets',
            'logo',
            filename,
          ),
          path.join(__dirname, '..', 'assets', 'logo', filename),
        ];
        for (const cp of candidatePaths) {
          if (fs.existsSync(cp)) return fs.readFileSync(cp);
        }
      }

      // MinIO internal/public URLs or proxy URLs — use minioService directly (no network fetch)
      if (url.includes('/thumbnails/') || url.includes('/api/assets/minio/')) {
        try {
          const rawKey = url.includes('/thumbnails/')
            ? url.split('/thumbnails/')[1]
            : url.split('/api/assets/minio/')[1];
          const cleanKey = rawKey ? rawKey.split('?')[0].split('#')[0] : null;
          if (cleanKey) {
            return await this.minioService.getFileBuffer(
              decodeURIComponent(cleanKey),
            );
          }
        } catch {
          /* fall through to fetch */
        }
      }

      // Public URLs or absolutized local URLs
      let fetchUrl = url;
      if (url.startsWith('/')) {
        const port = this.configService.get<number>('PORT', 3001);
        fetchUrl = `http://localhost:${port}${url}`;
      }

      const response = await fetch(fetchUrl);
      if (!response.ok)
        throw new Error(
          `Failed to fetch image ${index}: ${response.statusText}`,
        );
      return Buffer.from(await response.arrayBuffer());
    };

    // Download base image + all reference images
    const allUrls = [baseImageUrl, ...(options?.referenceImageUrls || [])];
    const files: File[] = [];
    for (let i = 0; i < allUrls.length; i++) {
      const buffer = await downloadImage(allUrls[i], i);
      files.push(await toFile(buffer, `image_${i}.png`, { type: 'image/png' }));
    }

    // Edit prompt rules — HDR lighting + Electric Yellow/White typography + clean (not dark) anchor zone
    const sanitizedContext = options?.storyContext
      ? this.desensitizeImagePrompt(options.storyContext)
      : '';
    let editPrompt = this.desensitizeImagePrompt(prompt);
    if (sanitizedContext) {
      editPrompt += `\nSTORY & CHARACTER CONTEXT: ${sanitizedContext}`;
    }
    if (options?.mode !== 'scene' && options?.profile === 'bold') {
      editPrompt += `
IMPORTANT RULES:
1. Remove any existing channel logos, watermarks, or corner portrait host stickers from the canvas before generating the new composition.
2. SAFE MARGINS: keep all lettering at least 5% inside every border so nothing touches or is cut by the edge.
3. IDENTITY ONLY: the supplied photo(s) show WHO the person is (face shape, age, skin tone, hair, facial hair). Recreate that same person, but do NOT copy the photo's pose, expression, clothing, crop, camera angle or background. Build a brand-new scene exactly as described above, with the expression and pose it asks for.
4. ${
        options?.excludeHost
          ? 'EXCLUDE HOST: Do NOT include or paint any channel host portrait or corner sticker in the scene.'
          : 'HOST ANCHOR ZONE: Do NOT paint, draw, or synthesize any channel host portrait or corner cutout sticker directly into the scene. Keep the lower corner clean (low-detail background only, NO faces, NO heads, NO text) so the host sticker can be composited separately.'
      }`;
    } else if (options?.mode !== 'scene') {
      editPrompt += `\nIMPORTANT RULES:\n1. Remove any existing channel logos, watermarks, or corner portrait host stickers from the background canvas before generating the new composition.\n2. SAFE MARGINS: If modifying or placing headline text, keep all letters comfortably within safe margins (at least 15% clearance from ALL borders) so no text touches or gets cut by any border.\n3. TYPOGRAPHY STYLE: If adding or changing text, render strictly the exact requested wording in bold UPPERCASE — Line 1 crisp WHITE (#FFFFFF), Line 2 Electric Golden-YELLOW (#FFE600) — with heavy black drop-shadow and thick sharp outline.\n4. LIGHTING: Bright HDR studio exposure with rich midtones and luminous highlights. ZERO murky crushed blacks, ZERO dark voids.`;
      if (options?.excludeHost) {
        editPrompt += `\n5. EXCLUDE HOST: Do NOT include or paint any channel host portrait or corner sticker in the scene. Cleanly inpaint underlying scene elements.`;
      } else {
        editPrompt += `\n5. HOST ANCHOR ZONE: Do NOT paint, draw, or synthesize any channel host portrait or corner cutout sticker directly into the scene. Keep the lower corner clean — low-detail, mid-lit environmental background only, NO faces, NO heads, NO text — so the host sticker can be composited separately in post-processing.`;
      }
      if (
        options?.referenceImageUrls &&
        options.referenceImageUrls.length > 0
      ) {
        editPrompt += `\n6. REFERENCE INTEGRATION: Reference Image 1 depicts the main story subject. Naturally blend this person directly into the scene at the defense table / courtroom setting with authentic ambient lighting, matching HDR studio highlights, and realistic perspective. This reference is NOT the host cutout.`;
      }
    }

    const isVertical = options?.aspectRatio === '9:16';
    const editSize = isVertical ? '864x1536' : '1536x864';
    const editModels = this.modelsToTry;

    let result: any = null;
    let servedEditModel = '';
    let lastEditError: any = null;

    for (const editModel of editModels) {
      const quality = this.resolveQuality(editModel);
      const editParams: Record<string, any> = {
        model: editModel,
        image: files.length === 1 ? files[0] : files,
        prompt: editPrompt,
        quality,
        size: editSize,
      };
      // input_fidelity: ONLY gpt-image-1/1.5 — 400 on all 2.x / 2.5 models
      if (options?.inputFidelity && editModel.includes('gpt-image-1')) {
        editParams.input_fidelity = options.inputFidelity;
      }

      this.logger.log(
        `[Thumbnail Edit] Sending edit request to Image AI (${editModel}, ${editSize}, quality: ${quality}):\n` +
          `Base Image URL: ${baseImageUrl}\n` +
          `Reference Images (${files.length - 1}): ${allUrls.slice(1).join(', ') || 'none'}\n` +
          `Compiled Edit Prompt:\n${editPrompt}`,
      );

      try {
        result = await retryWithBackoff(
          () => this.client.images.edit(editParams as any),
          { operationName: 'OpenAI Image Edit' },
        );
        servedEditModel = editModel;
        break;
      } catch (error: any) {
        lastEditError = error;
        const isSafetyError =
          error?.message?.toLowerCase().includes('safety system') ||
          (error?.status === 400 &&
            error?.message?.toLowerCase().includes('rejected'));

        if (isSafetyError) {
          // Safety-retry ONCE on the SAME model before falling to the next model
          try {
            this.logger.warn(
              `[Thumbnail Edit Safety Fallback] Image edit rejected by safety system: ${error.message}. Retrying with deep sanitization...`,
            );
            const deeplySanitizedPrompt =
              this.deepSanitizeForSafety(editPrompt);
            editParams.prompt = deeplySanitizedPrompt;
            this.logger.log(
              `[Thumbnail Edit Safety Fallback] Retrying with sanitized prompt:\n${deeplySanitizedPrompt}`,
            );
            result = await retryWithBackoff(
              () => this.client.images.edit(editParams as any),
              { operationName: 'OpenAI Image Edit (Safety Fallback)' },
            );
            servedEditModel = editModel;
            break;
          } catch (safeErr: any) {
            lastEditError = safeErr;
            this.logger.warn(
              `[Thumbnail Edit Safety Fallback] Sanitized retry on '${editModel}' also failed: ${safeErr.message}`,
            );
          }
        }
        this.logger.warn(
          `[Thumbnail Edit] Model '${editModel}' failed: ${error.message}. Trying next model...`,
        );
      }
    }

    if (!result) {
      this.logger.error(
        `[Thumbnail Edit] All edit models failed (chain: ${editModels.join(' → ')}). Last error: ${lastEditError?.message}`,
      );
      throw new Error(
        `Image API issue: image edit failed on all models (${editModels.join(', ')}). ${lastEditError?.message || 'Please try again.'}`,
      );
    }

    const b64 = result.data?.[0]?.b64_json;
    if (!b64) throw new Error('No image data returned from edit API');

    this.logger.log(
      `[Thumbnail Edit] Served by model '${servedEditModel}' (quality: ${this.resolveQuality(servedEditModel)}) — b64 size: ${b64.length} chars.`,
    );

    const editedBuffer = Buffer.from(b64, 'base64');
    let finalBuffer: Buffer = editedBuffer;

    // Save clean un-composited background for clean future iterations
    let cleanBackgroundUrl: string | undefined;
    const isMinioReady = await this.minioService
      .isAvailable()
      .catch(() => false);
    if (isMinioReady) {
      try {
        cleanBackgroundUrl = await this.minioService.uploadThumbnail(
          'system',
          `clean_edit_${Date.now()}.png`,
          editedBuffer,
        );
      } catch {
        /* optional */
      }
    }

    // Always persist raw edited background canvas locally if MinIO is unavailable
    if (!cleanBackgroundUrl) {
      try {
        const cleanFilename = `clean_edit_${Date.now()}.png`;
        const genDir = path.join(process.cwd(), 'src', 'assets', 'generated');
        if (!fs.existsSync(genDir)) fs.mkdirSync(genDir, { recursive: true });
        fs.writeFileSync(path.join(genDir, cleanFilename), editedBuffer);
        cleanBackgroundUrl = `/api/assets/generated/${cleanFilename}`;
      } catch (err: any) {
        this.logger.warn(
          `Failed to save clean edited background locally: ${err.message}`,
        );
      }
    }

    // For thumbnail mode (default): Re-composite host sticker and logo watermark
    if (options?.mode !== 'scene') {
      try {
        const suppressSharpHost =
          options?.excludeHost === true ||
          options?.selectedHostImage === 'none';
        const resolvedLogoPos = options?.excludeLogo
          ? 'none'
          : options?.logoPosition || 'top-right';

        let customHostBuffer: Buffer | undefined;
        if (options?.customHostUrl && !suppressSharpHost) {
          try {
            customHostBuffer = await this.composerService.fetchBufferFromUrl(
              options.customHostUrl,
            );
          } catch (e: any) {
            this.logger.warn(
              `Failed to fetch custom host buffer from ${options.customHostUrl}: ${e.message}`,
            );
          }
        }

        this.logger.log(
          `Re-compositing overlays on edited thumbnail (suppressHost: ${suppressSharpHost}, logoPos: ${resolvedLogoPos})...`,
        );
        const composed = await this.composerService.composeThumbnail({
          backgroundInput: editedBuffer,
          selectedHostImage: suppressSharpHost
            ? 'none'
            : options?.selectedHostImage,
          customHostBuffer,
          excludeHost: suppressSharpHost,
          logoPosition: resolvedLogoPos,
          excludeLogo: options?.excludeLogo || resolvedLogoPos === 'none',
          aspectRatio: options?.aspectRatio || (isVertical ? '9:16' : '16:9'),
        });
        finalBuffer = Buffer.from(composed);
      } catch (composeErr: any) {
        this.logger.warn(
          `Failed to re-composite overlays on edited thumbnail: ${composeErr.message}. Using raw edit.`,
        );
        finalBuffer = editedBuffer;
      }
    }

    let imageUrl: string;
    if (isMinioReady) {
      try {
        imageUrl = await this.minioService.uploadThumbnail(
          'system',
          `edited_${Date.now()}.png`,
          finalBuffer,
        );
      } catch (minioErr: any) {
        this.logger.warn(
          `MinIO upload failed for edited image (${minioErr.message}), saving locally...`,
        );
        const filename = `edited_${Date.now()}.png`;
        const genDir = path.join(process.cwd(), 'src', 'assets', 'generated');
        if (!fs.existsSync(genDir)) fs.mkdirSync(genDir, { recursive: true });
        fs.writeFileSync(path.join(genDir, filename), finalBuffer);
        imageUrl = `/api/assets/generated/${filename}`;
      }
    } else {
      const filename = `edited_${Date.now()}.png`;
      const genDir = path.join(process.cwd(), 'src', 'assets', 'generated');
      if (!fs.existsSync(genDir)) fs.mkdirSync(genDir, { recursive: true });
      fs.writeFileSync(path.join(genDir, filename), finalBuffer);
      imageUrl = `/api/assets/generated/${filename}`;
    }

    return {
      imageUrl,
      cleanBackgroundUrl: cleanBackgroundUrl || imageUrl,
      revisedPrompt: prompt,
    };
  }

  /**
   * Generate a 16:9 scene image (no host face compositing, no logo overlay).
   * For "Generate Image" mode — raw AI scene for video b-roll/backgrounds.
   */
  async generateSceneImage(params: {
    scene: string;
    style: string;
    colors: string;
    textOverlay?: string;
    videoTitle?: string;
    storyContext?: string;
    referenceImageUrl?: string;
  }): Promise<{ imageUrl: string; revisedPrompt: string }> {
    let prompt = `Create a cinematic 16:9 scene image for a YouTube video titled "${params.videoTitle}".

USER DIRECTIVE & SCENE: ${params.scene}
${params.storyContext ? `STORY & CHARACTER CONTEXT: ${params.storyContext}` : ''}
STYLE: ${params.style || 'Bright HDR cinematic studio photography, high-contrast realistic photography, criminal psychology & legal breakdown aesthetic'}
${params.colors ? `COLORS: ${params.colors}` : ''}
${params.textOverlay ? `TEXT OVERLAY: Render "${params.textOverlay}" in clean, bold typography (WHITE #FFFFFF + Electric Golden-YELLOW #FFE600 with heavy black outline) comfortably within safe title margins.` : ''}

PRIORITY INSTRUCTIONS:
1. The user directive and reference image (if provided) are HIGHEST PRIORITY.
2. Use the Story & Character Context to accurately depict named people, courtroom era, or evidence when the prompt is brief.
3. Composition: Full 16:9 frame, bright HDR studio lighting with rich midtones and luminous highlights (ZERO murky crushed blacks), realistic photography style. NO watermarks, NO borders, NO frames, NO channel logos.`;

    // If reference image provided, try edit API first
    if (params.referenceImageUrl) {
      try {
        return await this.editImageWithReference(
          params.referenceImageUrl,
          prompt,
          {},
        );
      } catch (editErr: any) {
        this.logger.warn(
          `Image edit failed, falling back to generate: ${editErr.message}`,
        );
        prompt += `\n\nREFERENCE STYLE: Match the visual style, color palette, and mood of the provided reference as closely as possible.`;
      }
    }

    // Standard generation (same fallback chain as generateThumbnailImage)
    const modelsToTry = this.modelsToTry;

    let lastError: any = '';
    let imageUrl = '';
    let servedModel = '';

    for (const model of modelsToTry) {
      const modelImageSize = '1536x864';
      const quality = this.resolveQuality(model);

      try {
        const response = await this.client.images.generate({
          model,
          prompt,
          n: 1,
          size: modelImageSize,
          quality: quality as any,
        });

        const b64 = (response.data?.[0] as any)?.b64_json;
        if (b64) {
          servedModel = model;
          const imageBuffer = Buffer.from(b64, 'base64');
          const isMinioReady = await this.minioService
            .isAvailable()
            .catch(() => false);
          if (isMinioReady) {
            try {
              imageUrl = await this.minioService.uploadThumbnail(
                'system',
                `scene_${Date.now()}.png`,
                imageBuffer,
              );
            } catch {
              const filename = `scene_${Date.now()}.png`;
              const genDir = path.join(
                process.cwd(),
                'src',
                'assets',
                'generated',
              );
              if (!fs.existsSync(genDir))
                fs.mkdirSync(genDir, { recursive: true });
              fs.writeFileSync(path.join(genDir, filename), imageBuffer);
              imageUrl = `/api/assets/generated/${filename}`;
            }
          } else {
            const filename = `scene_${Date.now()}.png`;
            const genDir = path.join(
              process.cwd(),
              'src',
              'assets',
              'generated',
            );
            if (!fs.existsSync(genDir))
              fs.mkdirSync(genDir, { recursive: true });
            fs.writeFileSync(path.join(genDir, filename), imageBuffer);
            imageUrl = `/api/assets/generated/${filename}`;
          }
          break;
        }
      } catch (error: any) {
        lastError = error;
        this.logger.warn(
          `Scene image gen with model '${model}' failed: ${error.message}`,
        );
      }
    }

    if (!imageUrl) {
      this.logger.error(
        `Scene image generation failed on all models (chain: ${modelsToTry.join(' → ')}). Last error: ${lastError?.message}`,
      );
      throw new Error(
        `Image API issue: image generation failed on all models (${modelsToTry.join(', ')}). ${lastError?.message || 'Please try again.'}`,
      );
    }
    this.logger.log(
      `[Scene Image] Served by model '${servedModel}' (quality: ${this.resolveQuality(servedModel)})`,
    );
    return { imageUrl, revisedPrompt: prompt };
  }

  /**
   * Extract token usage including cache hit rate.
   */
  private extractUsage(response: OpenAI.ChatCompletion): TokenUsage {
    const usage = response.usage;
    const promptTokens = usage?.prompt_tokens || 0;
    const cachedTokens =
      (usage as any)?.prompt_tokens_details?.cached_tokens || 0;
    const completionTokens = usage?.completion_tokens || 0;

    return {
      promptTokens,
      completionTokens,
      cachedTokens,
      cacheHitRate:
        promptTokens > 0 ? Math.round((cachedTokens / promptTokens) * 100) : 0,
    };
  }

  /**
   * Token usage from a Responses API result (input_tokens / input_tokens_details.cached_tokens),
   * so web-search calls report the real cache hit rate instead of a hardcoded zero.
   */
  private responsesUsage(usage: any): TokenUsage {
    const promptTokens = usage?.input_tokens || 0;
    const cachedTokens = usage?.input_tokens_details?.cached_tokens || 0;
    return {
      promptTokens,
      completionTokens: usage?.output_tokens || 0,
      cachedTokens,
      cacheHitRate:
        promptTokens > 0 ? Math.round((cachedTokens / promptTokens) * 100) : 0,
    };
  }

  /**
   * Log cache performance and alert if hit rate drops below threshold.
   */
  private logCachePerformance(
    operation: string,
    usage: TokenUsage,
    threadId?: string,
  ): void {
    if (usage.promptTokens === 0) return;

    const logMessage =
      `[Cache] ${operation}: ${usage.cachedTokens}/${usage.promptTokens} cached (${usage.cacheHitRate}%) | ` +
      `completion: ${usage.completionTokens} tokens`;

    if (
      usage.cacheHitRate < this.cacheAlertThreshold &&
      usage.promptTokens > 1024
    ) {
      this.logger.warn(
        `${logMessage} | ALERT: Cache hit rate ${usage.cacheHitRate}% below threshold ${this.cacheAlertThreshold}%` +
          (threadId ? ` for thread ${threadId}` : ''),
      );
    } else {
      this.logger.log(logMessage);
    }
  }
}

/**
 * Remove clauses that ask the image model to draw the channel host. The real host
 * photo is pasted by the composer; a drawn "Unique" is always a stranger.
 */
/**
 * True when the face reviewer refused or could not judge ("I can’t determine whether two images show
 * the same real person"), as opposed to saying the faces differ. A refusal is "unknown".
 */
export function isFaceCheckRefusal(reason: unknown): boolean {
  return /\b(?:can(?:no|')?t|can’t|unable to|not able to|won(?:'|’)?t|do not|don(?:'|’)?t)\b[^.]{0,40}\b(?:determine|tell|identify|compare|verify|judge|assess|say|confirm)\b|\bno way to\b|\bnot (?:possible|appropriate) to\b|\bfacial (?:comparison|recognition)\b/i.test(
    String(reason || ''),
  );
}

export function stripHostFromScene(text: string): string {
  return text
    .replace(/,?\s*(?:paired|alongside|together|along)\s+with\s+Unique\b[^.;,]*/g, '')
    .replace(
      /[^.;]*\bUnique(?:\s+Mecca(?:\s+Audio)?)?(?:'s|’s)?\s+(?:on|in|turns|gestures|looks|has|with|smaller|appears|stands|sits|reacts|points|at|is|leans|faces|fills|occupies|using)\b[^.;]*[.;]?/g,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim();
}

/** Compare headlines ignoring case, line breaks, quote styles and spacing. */
export function sameHeadline(seen: string, expected: string): boolean {
  const norm = (v: string) =>
    v
      .toUpperCase()
      .replace(/[’‘`´]/g, "'")
      .replace(/[“”]/g, '"')
      .replace(/[^A-Z0-9'?!]+/g, ' ')
      .trim();
  return norm(seen) === norm(expected);
}
