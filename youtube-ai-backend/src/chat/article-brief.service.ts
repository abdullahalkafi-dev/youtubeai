import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { OpenAIService } from '../openai/openai.service';
import {
  ArticleBrief,
  BRIEF_SYSTEM,
  BriefExtra,
  buildBriefRequest,
  buildExtraRequest,
  cleanArticles,
  EXTRA_SYSTEM,
  markUnbacked,
  parseBrief,
  parseExtra,
} from './article-brief';

/**
 * "Read my article", the second tab of Dictate. Two steps so he can start reading early: the brief
 * comes from the pasted text alone, then outside facts are searched for and shown apart from it.
 */
@Injectable()
export class ArticleBriefService {
  private readonly logger = new Logger(ArticleBriefService.name);

  constructor(private readonly openai: OpenAIService) {}

  async brief(rawArticles: unknown): Promise<{ brief: ArticleBrief }> {
    const articles = cleanArticles(rawArticles);
    if (!articles.length) {
      throw new BadRequestException('Paste the words of the article, not only the link. Copy the whole article and paste it here.');
    }
    const started = Date.now();
    let brief: ArticleBrief | null = null;
    for (let attempt = 0; attempt < 2 && !brief; attempt++) {
      const { content } = await this.openai.chat({
        messages: [{ role: 'user', content: buildBriefRequest(articles) }],
        systemPromptOverride: BRIEF_SYSTEM,
        maxCompletionTokens: 12000,
      });
      brief = parseBrief(content);
    }
    if (!brief) throw new BadRequestException('I could not read this one. Please press the button again.');
    const marked = markUnbacked(brief, articles);
    this.logger.log(
      `Article brief: ${articles.length} article(s), ${articles.join('').length} chars, ${marked.timeline.length} events, ${Date.now() - started}ms`,
    );
    return { brief: marked };
  }

  /** Outside facts for a brief. A failure here costs him nothing: the brief is already on screen. */
  async extra(brief: any): Promise<{ extra: BriefExtra }> {
    const clean = parseBrief(JSON.stringify(brief ?? {}));
    if (!clean) throw new BadRequestException('There is no story to look up yet.');
    const started = Date.now();
    const { content, urls } = await this.openai.searchWithUrls({
      systemPrompt: EXTRA_SYSTEM,
      userMessage: buildExtraRequest(clean, new Date().toISOString().slice(0, 10)),
    });
    const extra = parseExtra(content, urls, clean);
    this.logger.log(
      `Article brief extra: ${extra.newer.length} newer, ${extra.facts.length} facts, ${extra.dates.length} dates, ${urls.length} pages seen, ${Date.now() - started}ms`,
    );
    return { extra };
  }
}
