import { Global, Module } from '@nestjs/common';
import { ConfigModule } from './config/config.module';
import { DbModule } from './db/db.module';
import { StorageService } from './storage/storage.service';
import { ArchiveService } from './storage/archive.service';
import { AiService } from './ai/ai.service';
import { QueueService } from './queue/queue.service';
import { OrchestratorService } from './queue/orchestrator.service';
import { YouTubeSessionService } from './pipeline/youtube-session.service';
import { DownloaderService } from './pipeline/downloader.service';
import { AnalyzerService } from './pipeline/analyzer.service';
import { EntityService } from './pipeline/entity.service';
import { ResearchService } from './pipeline/research.service';
import { SourcingService } from './pipeline/sourcing.service';
import { ComposerService } from './pipeline/composer.service';
import { TemplateStoreService } from './pipeline/template-store.service';
import { RendererService } from './pipeline/renderer.service';
import { CampaignRunnerService } from './pipeline/campaign-runner.service';
import { MaintenanceService } from './pipeline/maintenance.service';
import { AnalyticsService } from './publishing/analytics.service';
import { ImageGenService } from './ai/image-gen.service';
import { PeopleService } from './pipeline/people.service';
import { LayoutService } from './pipeline/layout.service';
import { ThumbnailService } from './pipeline/thumbnail.service';
import { DailyService } from './pipeline/daily.service';
import { LanesService } from './pipeline/lanes.service';
import { OpsReportService } from './pipeline/ops-report.service';
import { AlertService } from './pipeline/alert.service';
import { PillarService } from './pipeline/pillars.service';
import { StoryFactsService } from './pipeline/story-facts.service';
import { SignalsService } from './pipeline/signals.service';
import { GoogleTokenProvider } from './publishing/google-token.provider';
import { MetricsService } from './publishing/metrics.service';
import { PublishQuotaService } from './publishing/publish-quota.service';
import { PublishService } from './publishing/publish.service';
import { AutoPublishService } from './publishing/auto-publish.service';
import { LearningService } from './publishing/learning.service';
import { PublisherRegistry } from './publishing/registry';
import { YouTubePublisher } from './publishing/youtube.publisher';
import { MetaTokenProvider } from './publishing/meta-token.provider';
import { FacebookPublisher } from './publishing/facebook.publisher';
import { FacebookLaneService } from './publishing/facebook-lane.service';
import { InstagramPublisher } from './publishing/instagram.publisher';
import { FacebookReplyService } from './publishing/facebook-reply.service';
import { InstagramLaneService } from './publishing/instagram-lane.service';

const providers = [
  StorageService,
  ArchiveService,
  AiService,
  QueueService,
  OrchestratorService,
  YouTubeSessionService,
  DownloaderService,
  AnalyzerService,
  EntityService,
  ResearchService,
  SourcingService,
  ComposerService,
  TemplateStoreService,
  RendererService,
  CampaignRunnerService,
  MaintenanceService,
  ImageGenService,
  PeopleService,
  LayoutService,
  ThumbnailService,
  PillarService,
  SignalsService,
  LanesService,
  StoryFactsService,
  DailyService,
  OpsReportService,
  AlertService,
  // publishing (manual, YouTube first)
  PublisherRegistry,
  GoogleTokenProvider,
  PublishQuotaService,
  YouTubePublisher,
  MetaTokenProvider,
  FacebookPublisher, // registers itself with the PublisherRegistry on module init
  PublishService,
  AutoPublishService,
  FacebookLaneService, // the Facebook mirror / extra / backlog lanes (does nothing with FACEBOOK_AUTO=off)
  FacebookReplyService, // automatic replies to Facebook comments (does nothing with FACEBOOK_REPLY_AUTO=off)
  InstagramPublisher, // registers itself with the PublisherRegistry on module init
  InstagramLaneService, // the Instagram mirror / extra / backlog lanes (does nothing unless INSTAGRAM_AUTO=on)
  LearningService,
  MetricsService,
  AnalyticsService,
];

/** Everything shared by the API process, the worker process and the CLI. Nothing here starts work by itself. */
@Global()
@Module({
  imports: [ConfigModule, DbModule],
  providers,
  exports: providers,
})
export class CoreModule {}
