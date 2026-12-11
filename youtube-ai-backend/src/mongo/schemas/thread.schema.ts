import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

export type ThreadDocument = HydratedDocument<Thread>;

// Message subdocument (embedded in Thread)
@Schema({ _id: true, timestamps: false })
export class Message {
  _id?: Types.ObjectId;

  @Prop({ required: true, enum: ['user', 'assistant'] })
  role: string;

  @Prop({ required: true })
  content: string;

  @Prop({ type: Object })
  metadata?: {
    runId?: string; episodeId?: string; executionVersion?: number; artifactIds?: string[]; runStatus?: string;
    category?: string;
    /** Set when the package skill emitted a THUMBNAILS block at high routing
     *  confidence — the frontend auto-generates both images in parallel. */
    autoImages?: boolean;
    /** The server makes this reply's thumbnails: one job per card until its image exists. */
    serverImages?: boolean;
    imagesPending?: boolean;
    imageJobs?: Record<string, { title: string; status: string; attempts: number; note?: string; notBefore?: Date }>;
    /** Concepts that stopped because a real person has no photo yet, by concept key (concept_1): who is missing.
     *  Saved so the card still says why after a reload; cleared when that concept gets its image. */
    waitingPhotos?: Record<string, Array<{ name: string; role: string }>>;
    generatedSeo?: {
      title: string;
      description: string;
      tags: string[];
    };
    generatedScript?: string;
    /** Library id of the saved full script / saved bullet script (set when the client saves them). */
    scriptId?: string;
    bulletScriptId?: string;
    /** True when this reply carries both the full script and the bullet script. */
    dualScript?: boolean;
    /** Book memory chunks used for this reply, so the next script can pick different moments. */
    bookChunkIds?: string[];
    /** Footage-service job cutting real clips for this reply (youtube-footage-service, footage_jobs). */
    footageJob?: { id: string };
    images?: Array<{
      id: string;
      url: string;
      prompt?: string;
      createdAt: Date;
    }>;
    sources?: Array<{
      title: string;
      url: string;
      snippet?: string;
    }>;
    attachments?: Array<{
      type: 'pdf' | 'image';
      url: string;
      filename: string;
      extractedText?: string;
    }>;
  };

  @Prop({ type: [Number] })
  embedding?: number[];

  @Prop({ default: () => new Date() })
  createdAt: Date;
}

export const MessageSchema = SchemaFactory.createForClass(Message);

@Schema({ timestamps: true, collection: 'threads' })
export class Thread {
  createdAt?: Date;
  updatedAt?: Date;

  @Prop({ type: Types.ObjectId, ref: 'Channel', required: true, index: true })
  channelId: Types.ObjectId;

  @Prop({ required: true, enum: ['video', 'standalone'] })
  type: string;

  @Prop({ required: true })
  title: string;

  @Prop({ default: 'active', enum: ['active', 'archived'] })
  status: string;

  @Prop()
  videoId?: string;

  @Prop()
  videoTitle?: string;

  @Prop()
  videoThumbnail?: string;

  @Prop()
  summary?: string;

  @Prop({ default: 0 })
  totalPromptTokens: number;

  @Prop({ default: 0 })
  totalCompletionTokens: number;

  @Prop({ default: 0 })
  totalCachedTokens: number;

  @Prop({ default: 0 })
  lastCacheHitRate: number;

  @Prop({ type: [MessageSchema], default: [] })
  messages: Message[];

  @Prop({ default: false })
  isGenerating?: boolean;

  @Prop()
  generatingSkill?: string;

  @Prop()
  generationStartedAt?: Date;
}

export const ThreadSchema = SchemaFactory.createForClass(Thread);
ThreadSchema.index({ channelId: 1, status: 1, updatedAt: -1 });
ThreadSchema.index({ channelId: 1, videoId: 1 });
ThreadSchema.index({ 'messages.metadata.imagesPending': 1 }, { sparse: true });

