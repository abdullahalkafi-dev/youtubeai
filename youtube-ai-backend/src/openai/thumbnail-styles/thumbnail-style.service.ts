import { Injectable, Logger } from '@nestjs/common';
import { OpenAIService } from '../openai.service';
import { ThumbnailComposerService } from '../thumbnail-composer.service';
import { FaceBox, drawStyleText, quoteLayout, urbanLayout } from './style-compose';
import { StylePlan, StylePlanInput, ThumbnailStyleId, buildStylePlanPrompt, parseStylePlan } from './style-plan';
const sharp = require('sharp');

export interface StylePerson {
  name: string;
  role?: string;
  imageUrl: string;
}

export interface StyleBuildInput extends Omit<StylePlanInput, 'people'> {
  style: ThumbnailStyleId;
  people: StylePerson[];
  /** Photos the client sent in the chat that are not already a person's photo. */
  extraPhotos?: string[];
  /** Everything the client and the video supplied: a quote is only quoted when found here. */
  sourceText: string;
}

export interface StyleBuildResult {
  /** The layout without any words. */
  clean: Buffer;
  plan: StylePlan;
  lines: string[];
  quoted: boolean;
  tag?: StylePlan['tag'];
  issues: string[];
  prompt: string;
}

const LOOK =
  'Photo-real, punchy and saturated, hard key light, crisp detail, natural skin texture, like a frame from a real camera. ' +
  'One single continuous photograph: no collage, no split screen, no small inset pictures, no borders or dividing lines. ' +
  'No text, no letters, no captions, no logos, no watermarks, no app or live-stream interface.';

@Injectable()
export class ThumbnailStyleService {
  private readonly logger = new Logger(ThumbnailStyleService.name);

  constructor(
    private readonly openaiService: OpenAIService,
    private readonly composerService: ThumbnailComposerService,
  ) {}

  async build(input: StyleBuildInput): Promise<StyleBuildResult> {
    const plan = await this.plan(input);
    const photos = new Map<string, Buffer>();
    for (const p of input.people) {
      try {
        photos.set(p.name, await this.load(p.imageUrl));
      } catch (err: any) {
        this.logger.warn(`[ThumbnailStyle] photo of ${p.name} not loaded: ${err.message}`);
      }
    }
    if (!photos.size) throw new Error('None of the photos could be loaded');
    if (!photos.has(plan.lead)) plan.lead = [...photos.keys()][0];
    const issues: string[] = [];
    return input.style === 'urban' ? this.buildUrban(input, plan, photos, issues) : this.buildQuote(plan, photos, issues);
  }

  private async plan(input: StyleBuildInput): Promise<StylePlan> {
    const planInput: StylePlanInput = {
      videoTitle: input.videoTitle,
      headline: input.headline,
      clientAsk: input.clientAsk,
      storyContext: input.storyContext,
      people: input.people.map((p) => ({ name: p.name, role: p.role })),
    };
    const { system, user } = buildStylePlanPrompt(input.style, planInput);
    let raw = '';
    try {
      const res = await this.openaiService.chat({
        messages: [{ role: 'user', content: user }],
        systemPromptOverride: system,
        temperature: 0.8,
        maxCompletionTokens: 1500,
      } as any);
      raw = String(res.content || '');
    } catch (err: any) {
      this.logger.warn(`[ThumbnailStyle] planning failed, using the plain plan: ${err.message}`);
    }
    return parseStylePlan(raw, planInput, input.sourceText);
  }

  private async buildUrban(
    input: StyleBuildInput,
    plan: StylePlan,
    photos: Map<string, Buffer>,
    issues: string[],
  ): Promise<StyleBuildResult> {
    const left = photos.get(plan.lead)!;
    let right = plan.second && plan.second !== plan.lead ? photos.get(plan.second) : undefined;
    for (const url of input.extraPhotos || []) {
      if (right) break;
      right = await this.load(url).catch(() => undefined);
    }
    let prompt = `Real photos: ${plan.lead} + ${plan.second || 'story scene'}; cut-outs: ${plan.extras.join(', ') || 'none'}`;
    let rightIsPhoto = true;
    if (!right) {
      // only one person has a photo: the right side shows the story's setting, without any person
      const scenePrompt = `A dramatic real-world setting that fits this story: "${input.videoTitle}". No people. ${LOOK}`;
      right = (await this.openaiService.renderStylePanel({ prompt: scenePrompt, references: [] })).buffer;
      rightIsPhoto = false;
      prompt += `\n${scenePrompt}`;
      issues.push('Only one photo was available, so the right side is a scene. Send a second photo in the chat for the real look.');
    }
    const [leftFace, rightFace] = await Promise.all([
      this.locateFace(left),
      rightIsPhoto ? this.locateFace(right) : Promise.resolve(undefined),
    ]);
    const cutouts = (
      await Promise.all(plan.extras.filter((n) => photos.has(n)).map((n) => this.cutout(photos.get(n)!, n)))
    ).filter((b): b is Buffer => !!b);
    const clean = await urbanLayout({ left, leftFace, right, rightFace, cutouts });
    return { clean, plan, lines: [], quoted: false, issues, prompt };
  }

  private async buildQuote(plan: StylePlan, photos: Map<string, Buffer>, issues: string[]): Promise<StyleBuildResult> {
    const leadPhoto = photos.get(plan.lead)!;
    const leftPrompt =
      `Close-up of the person in the supplied photo: the same face, age, skin tone, hair and facial hair. ` +
      `Only the face identity comes from the photo: give a completely NEW expression, pose, clothing and background. ` +
      `Expression, strongly exaggerated and unmistakable: ${plan.leadEmotion}. One person only. The face is huge, centred, looking into the camera, in the upper two thirds of the frame. ` +
      `Softly blurred behind them, the place from this scene: ${plan.scene} ${LOOK}`;
    const names = plan.scenePeople.filter((n) => photos.has(n));
    const rightPrompt =
      `${plan.scene} ` +
      (names.length
        ? `The supplied photo${names.length > 1 ? 's show, in order,' : ' shows'} ${names.join(' and ')}: keep each face identity faithful but give each a new expression, pose and clothing that fit the scene. Draw only these people as the main subjects, each of them once. `
        : '') +
      `Wide, cinematic, one clear action readable on a phone; keep important things in the upper two thirds. Nobody is hurt and there are no weapons. ${LOOK}`;

    const [left, right] = await Promise.all([
      this.openaiService
        .renderStylePanel({ prompt: leftPrompt, references: [leadPhoto] })
        .then((r) => ({ buffer: r.buffer, real: false }))
        .catch((err) => this.realPhotoInstead(err, leadPhoto, issues, 'left face')),
      this.openaiService
        .renderStylePanel({ prompt: rightPrompt, references: names.map((n) => photos.get(n)!) })
        .then((r) => ({ buffer: r.buffer, real: false }))
        .catch(async (err) => {
          if (!this.openaiService.isImageSafetyRejection(err)) throw err;
          this.logger.warn(`[ThumbnailStyle] scene with people refused: ${err.message}`);
          // a real photo of another person in the story says more than a setting with nobody in it
          const other = [...names, ...photos.keys()].find((n) => n !== plan.lead && photos.has(n));
          if (other) {
            issues.push(`OpenAI refused to draw the scene, so the right side is the real photo of ${other}.`);
            return { buffer: photos.get(other)!, real: true };
          }
          issues.push('OpenAI refused to draw the people in the scene, so the right side shows the setting only.');
          const empty = `A dramatic real-world setting that fits a news story, empty of people: courthouse, jail corridor or city street at night. ${LOOK}`;
          return this.openaiService
            .renderStylePanel({ prompt: empty, references: [] })
            .then((r) => ({ buffer: r.buffer, real: false }))
            .catch((e) => this.realPhotoInstead(e, photos.get(names[0] || plan.lead)!, issues, 'scene'));
        }),
    ]);
    const inset = plan.inset ? photos.get(plan.inset) : undefined;
    const [leftFace, rightFace, insetFace] = await Promise.all([
      this.locateFace(left.buffer),
      right.real ? this.locateFace(right.buffer) : Promise.resolve(undefined),
      inset ? this.locateFace(inset) : Promise.resolve(undefined),
    ]);
    const clean = await quoteLayout({ left: left.buffer, leftFace, right: right.buffer, rightFace, inset, insetFace });
    return {
      clean,
      plan,
      lines: plan.lines,
      quoted: plan.quoted,
      tag: plan.tag,
      issues,
      prompt: `LEFT: ${leftPrompt}\nRIGHT: ${rightPrompt}`,
    };
  }

  private async realPhotoInstead(err: any, photo: Buffer, issues: string[], where: string) {
    if (!this.openaiService.isImageSafetyRejection(err)) throw err;
    this.logger.warn(`[ThumbnailStyle] ${where} refused: ${err.message}`);
    issues.push(`OpenAI refused to draw the ${where}, so the real photo is used there.`);
    return { buffer: photo, real: true };
  }

  /** Draws the words (if any) on a layout, then the host photo and logo when the client asked for them. */
  async finish(
    clean: Buffer,
    o: {
      lines: string[];
      quoted?: boolean;
      tag?: StylePlan['tag'];
      selectedHostImage?: string;
      customHostBuffer?: Buffer;
      excludeHost: boolean;
      logoPosition: 'top-left' | 'top-right' | 'none';
    },
  ): Promise<Buffer> {
    const worded = await drawStyleText(clean, {
      lines: o.lines,
      quoted: o.quoted,
      tag: o.tag,
      leaveHostRoom: !o.excludeHost,
    });
    if (o.excludeHost && o.logoPosition === 'none') return worded;
    return Buffer.from(
      await this.composerService.composeThumbnail({
        backgroundInput: worded,
        selectedHostImage: o.excludeHost ? 'none' : o.selectedHostImage || 'default',
        customHostBuffer: o.customHostBuffer,
        excludeHost: o.excludeHost,
        logoPosition: o.logoPosition,
        excludeLogo: o.logoPosition === 'none',
        aspectRatio: '16:9',
      }),
    );
  }

  async load(url: string): Promise<Buffer> {
    const raw = await this.openaiService.loadImage(url);
    return sharp(raw).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
  }

  /** Where the main face is, so panels crop around it. Undefined when the check is unavailable. */
  private async locateFace(photo: Buffer): Promise<FaceBox | undefined> {
    try {
      const small: Buffer = await sharp(photo).resize({ width: 768, height: 768, fit: 'inside' }).jpeg().toBuffer();
      const res = await this.openaiService.chat({
        messages: [{ role: 'user', content: 'Give the bounding box of the largest human head (hair to chin) in this picture.' }],
        systemPromptOverride:
          'This is only for cropping; do not identify anyone. Return JSON only: {"x":number,"y":number,"w":number,"h":number} as fractions 0..1 of the picture width and height, or {} when there is no head.',
        imageUrls: ['data:image/jpeg;base64,' + small.toString('base64')],
        temperature: 0,
        maxCompletionTokens: 600,
      } as any);
      const text = String(res.content || '');
      const box = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
      const ok = ['x', 'y', 'w', 'h'].every((k) => typeof box[k] === 'number' && box[k] >= 0 && box[k] <= 1);
      return ok && box.w > 0.02 && box.h > 0.02 ? (box as FaceBox) : undefined;
    } catch (err: any) {
      this.logger.warn(`[ThumbnailStyle] face position unavailable: ${err.message}`);
      return undefined;
    }
  }

  /** A transparent head cut-out. Left out (not faked) when it cannot be made cleanly. */
  private async cutout(photo: Buffer, name: string): Promise<Buffer | undefined> {
    try {
      const { buffer } = await this.openaiService.renderStylePanel({
        prompt:
          'Cut out the head and shoulders of the person in the supplied photo. Keep the face, hair, expression and clothing exactly as photographed. ' +
          'Place them on a perfectly flat, solid pure green (#00FF00) background that fills the whole frame. No shadow, no text, nothing else.',
        references: [photo],
        quality: 'medium',
      });
      const keyed = await this.composerService.chromaKeyWithDeSpill(buffer, 0.3);
      const stats = await sharp(keyed).extractChannel(3).stats();
      const solid = stats.channels[0].mean / 255;
      return solid > 0.15 && solid < 0.85 ? keyed : undefined;
    } catch (err: any) {
      this.logger.warn(`[ThumbnailStyle] cut-out of ${name} skipped: ${err.message}`);
      return undefined;
    }
  }
}
