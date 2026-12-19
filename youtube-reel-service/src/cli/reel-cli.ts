/* eslint-disable no-console */
import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { NestFactory } from '@nestjs/core';
import { getModelToken } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { CoreModule } from '../core.module';
import { loadConfig } from '../config/config';
import { campaignLength } from '../pipeline/reel-length';
import { RendererService } from '../pipeline/renderer.service';
import { parseTemplate } from '../pipeline/template';
import { TemplateStoreService } from '../pipeline/template-store.service';
import { YouTubeSessionService } from '../pipeline/youtube-session.service';
import { QueueService } from '../queue/queue.service';
import { DownloaderService } from '../pipeline/downloader.service';
import { AnalyzerService } from '../pipeline/analyzer.service';
import { ReelSource } from '../db/schemas/reel-source.schema';
import { ReelCampaign, ReelCampaignDocument, TERMINAL_CAMPAIGN_STATUSES } from '../db/schemas/reel-campaign.schema';
import { Reel, ReelDocument } from '../db/schemas/reel.schema';
import { ensureDir } from '../pipeline/media';
import { LayoutService } from '../pipeline/layout.service';
import { LanesService } from '../pipeline/lanes.service';
import { nyDate } from '../common/time';
import { OpsReportService } from '../pipeline/ops-report.service';
import { formatOpsReport } from '../pipeline/ops-report';
import { AlertService } from '../pipeline/alert.service';
import { FacebookLaneService } from '../publishing/facebook-lane.service';
import { InstagramLaneService } from '../publishing/instagram-lane.service';
import { FacebookReplyService } from '../publishing/facebook-reply.service';
import { MetaTokenProvider } from '../publishing/meta-token.provider';
import { alertsFor } from '../pipeline/alerts';

/**
 * Operator CLI (run inside the reel-worker container):
 *   node dist/cli/reel-cli.js template:upload <dir> [name]
 *   node dist/cli/reel-cli.js cookies:import <cookies.txt>
 *   node dist/cli/reel-cli.js hot:preview <channelId> [reels] [newVideoReelsAlreadyMade]   (the newest videos and how the day's reels would be shared)
 *   node dist/cli/reel-cli.js fb:preview <channelId>   (read-only: what the Facebook lanes would post in the next 24 hours, with the YouTube link of each reel, and the backlog size)
 *   node dist/cli/reel-cli.js fb:resume <channelId>   (clears a pause the Facebook lane put on itself; YouTube is never paused by it)
 *   node dist/cli/reel-cli.js ig:preview <channelId>   (read-only: what the Instagram lanes would post in the next 24 hours)
 *   node dist/cli/reel-cli.js ig:resume <channelId>   (clears a pause the Instagram lane put on itself)
 *   node dist/cli/reel-cli.js fbreply:log <channelId> [n]   (the Facebook comment replies: mode, pause, counts, and the newest n decisions with the comment and the reply)
 *   node dist/cli/reel-cli.js fbreply:run <channelId>   (one pass now: read comments, decide, queue; posts one queued reply when the mode is on)
 *   node dist/cli/reel-cli.js fbreply:resume <channelId>   (clears a pause the reply lane put on itself)
 *   node dist/cli/reel-cli.js session:check
 *   node dist/cli/reel-cli.js transcript:repair <youtubeId|all> [--apply]   (fix transcripts stored with the old chunk-offset bug)
 *   node dist/cli/reel-cli.js render:retry-failed <sinceDate> [--apply]   (re-queue reels whose render failed, e.g. killed for memory)
 *   node dist/cli/reel-cli.js ops:report [days] [--build [YYYY-MM-DD]] [--json]   (developer daily health record; see OPS-AUDIT.md)
 *   node dist/cli/reel-cli.js ops:alerts [--check]   (what the developer alerts see now, and what was pushed last; --check sends new ones)
 *   node dist/cli/reel-cli.js source:import <youtubeId> <video.mp4>   (manual fallback when YouTube blocks downloads)
 *   node dist/cli/reel-cli.js campaign:create <channelId> <userId> <targetReels> "<brief>"
 *   node dist/cli/reel-cli.js campaign:status <campaignId>
 *   node dist/cli/reel-cli.js render:refresh <sinceDate YYYY-MM-DD> [--apply]   (re-render the NOT-posted reels of campaigns created since that date, e.g. after a template change; dry run without --apply)
 *   node dist/cli/reel-cli.js lanes:preview <channelId>   (which videos the new-video and best-of-old lanes would use today; creates nothing)
 *   node dist/cli/reel-cli.js lanes:create <channelId> <userId>   (create today's new-video / best-of-old campaigns now, if they do not exist)
 *   node dist/cli/reel-cli.js uploads:check   (queue analysis of new uploads now)
 *   node dist/cli/reel-cli.js meta:check <channelId>   (read-only: does Facebook still accept the stored Page tokens? prints its answer, no token)
 *   node dist/cli/reel-cli.js look:refresh [--apply]   (re-make the To-do reels in the current REEL_LOOK; skips reels with a waiting/uploading post; dry run without --apply)
 *   node dist/cli/reel-cli.js look:test<youtubeId> <start> <duration> <outDir> ["<headline>"] [video.mp4]   (one moment in the full-screen look; stores its studio layout, posts nothing)
 *   node dist/cli/reel-cli.js render:local<video.mp4> <start> <duration> "<headline>" <outDir> [templateDir]   (no DB needed)
 */
async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'render:local') return renderLocal(args);

  const app = await NestFactory.createApplicationContext(CoreModule, { logger: ['warn', 'error'] });
  try {
    switch (cmd) {
      case 'template:upload': {
        const [dir, name = 'default'] = args;
        const t = await app.get(TemplateStoreService).upload(name, path.resolve(dir));
        console.log(`Template "${name}" uploaded. Window: ${JSON.stringify(t.window)}. Re-render existing reels to apply it.`);
        break;
      }
      case 'cookies:import': {
        const text = fs.readFileSync(path.resolve(args[0]), 'utf8');
        console.log(JSON.stringify(await app.get(YouTubeSessionService).saveCookies(text)));
        break;
      }
      case 'lanes:preview': {
        const { pickBank, pickFresh } = await import('../pipeline/lanes');
        const cat = await app.get(LanesService).catalog(new Types.ObjectId(args[0]));
        const show = (v: any) => `${v.publishedAt?.toISOString().slice(0, 10)} ${String(v.views).padStart(7)} views, ${v.analyzed ? 'analyzed' : 'not analyzed'}, ${v.strongMoments} strong moments: ${v.title}`;
        console.log('videos:', cat.length, '| analyzed:', cat.filter((v) => v.analyzed).length);
        console.log('FRESH'); for (const v of pickFresh(cat, new Date(), 3)) console.log('  ' + show(v));
        console.log('BANK'); for (const v of pickBank(cat, new Date(), 3)) console.log('  ' + show(v));
        break;
      }
      case 'hot:preview': {
        // What the daily run would give the newest videos right now (read-only): node dist/cli/reel-cli.js hot:preview <channelId> [reels]
        const { hotVideos } = await import('../pipeline/hot');
        const lanes = app.get(LanesService);
        const cid = new Types.ObjectId(args[0]);
        const now = new Date();
        const show = (v: any) => `${v.publishedAt?.toISOString().slice(0, 10)} ${String(v.views).padStart(7)} views, ${v.strongMoments} strong, entity ${v.entity ?? '-'}: ${v.title}`;
        console.log('HOT VIDEOS (best first)');
        for (const v of hotVideos(await lanes.catalog(cid), now)) console.log('  ' + show(v));
        const day = await lanes.hotPreview(cid, Number(args[1]) || 3, Number(args[2]) || 0);
        console.log(`ALLOCATION of the day's ${Number(args[1]) || 3} reels: ${day.hotTarget} from hot videos (strongly hot: ${day.strong}); relaxed rules ${day.settings.relaxedEnabled ? 'ON' : 'OFF (self-check)'}, views weight ${day.settings.interestWeight}`);
        for (const g of day.groups) {
          console.log(`  ${g.reels} reel(s) -> ${g.key} (score ${g.score.toFixed(2)}, capacity ${g.capacity})`);
          for (const v of g.videos) console.log('      ' + show(v));
        }
        break;
      }
      case 'fb:preview': {
        // Read-only: nothing is created. node dist/cli/reel-cli.js fb:preview <channelId>
        const lane = app.get(FacebookLaneService);
        const p = await lane.preview(args[0]);
        console.log(`FACEBOOK LANES: ${p.enabled ? 'on' : 'OFF (FACEBOOK_AUTO=off)'}${p.paused ? ` | PAUSED: ${p.paused}` : ''} | go-live ${p.goLiveAt ? new Date(p.goLiveAt).toISOString() : '(not started yet)'}`);
        console.log(`today so far: mirror ${p.todayCounts.mirror}, extra ${p.todayCounts.extra}, backlog ${p.todayCounts.backlog} (cap ${lane.lane.dailyCap}) | backlog waiting: ${p.backlogSize} reel(s) from the last ${lane.lane.backlogDays} days`);
        console.log('NEXT 24 HOURS (mirrors are not listed: each YouTube post that goes live is mirrored at once)');
        for (const i of p.items) console.log(`  ${i.date} ${i.time} ET  ${i.kind.padEnd(7)} ${i.reelId ? `${i.title.slice(0, 70)}  [${i.youtubeUrl ?? 'not on YouTube yet'}]` : `- ${i.note}`}`);
        if (!p.items.length) console.log('  (nothing due in the next 24 hours)');
        break;
      }
      case 'ig:preview': {
        const lane = app.get(InstagramLaneService);
        const p = await lane.preview(args[0]);
        console.log(`INSTAGRAM LANES: ${p.enabled ? 'on' : 'OFF (INSTAGRAM_AUTO=off)'}${p.paused ? ` | PAUSED: ${p.paused}` : ''} | go-live ${p.goLiveAt ? new Date(p.goLiveAt).toISOString() : '(not started yet)'}`);
        console.log(`today so far: mirror ${p.todayCounts.mirror}, extra ${p.todayCounts.extra}, backlog ${p.todayCounts.backlog} (cap ${lane.lane.dailyCap}) | backlog waiting: ${p.backlogSize} reel(s)`);
        for (const i of p.items) console.log(`  ${i.date} ${i.time} ET  ${i.kind.padEnd(7)} ${i.reelId ? `${i.title.slice(0, 70)}  [${i.youtubeUrl ?? 'not on YouTube yet'}]` : `- ${i.note}`}`);
        if (!p.items.length) console.log('  (nothing due in the next 24 hours)');
        break;
      }
      case 'meta:check': {
        // Read-only: asks Facebook whether the stored Page tokens (Facebook Page, Instagram's Page) still work, and prints its own answer. Prints no token.
        const meta = app.get(MetaTokenProvider);
        const probe = async (label: string, token: string) => {
          const res = await fetch(`https://graph.facebook.com/v26.0/me?fields=id,name&access_token=${encodeURIComponent(token)}`);
          const body: any = await res.json().catch(() => ({}));
          const e = body.error;
          console.log(`${label}: ${e ? `REJECTED code ${e.code} subcode ${e.error_subcode ?? '-'} (${String(e.message).replace(/\s+/g, ' ').slice(0, 160)}) trace ${e.fbtrace_id ?? '-'}` : `ok (${body.name})`}`);
        };
        await probe('Facebook Page token', (await meta.page(args[0])).accessToken);
        const ig = await meta.instagram(args[0]);
        if (ig) await probe(`Instagram (@${ig.username}) Page token`, ig.accessToken);
        else console.log('Instagram: no linked account found in the stored logins');
        break;
      }
      case 'links:check': {
        // Read-only, about 5 Graph calls: do the newest Facebook reels have the page's "full video" link comment, and does the Instagram bio carry a link (the captions say "link in bio")? Prints no token.
        const meta = app.get(MetaTokenProvider);
        const posts = app.get<Model<any>>(getModelToken('ReelPost'));
        const page = await meta.page(args[0]);
        const last = await posts.find({ channelId: new Types.ObjectId(args[0]), platform: 'facebook', status: 'published', externalId: { $type: 'string' } }).sort({ publishedAt: -1 }).limit(Number(args[1] ?? 4)).select('externalId publishedAt').lean();
        for (const p of last as any[]) {
          const res = await fetch(`https://graph.facebook.com/v26.0/${encodeURIComponent(p.externalId)}/comments?fields=message,from{name}&limit=10&access_token=${encodeURIComponent(page.accessToken)}`);
          const body: any = await res.json().catch(() => ({}));
          const rows: any[] = body.data ?? [];
          const mine = rows.find((c) => /youtu(\.be|be\.com)/i.test(String(c.message ?? '')));
          console.log(`FB reel ${new Date(p.publishedAt).toISOString().slice(0, 16)}: ${body.error ? 'READ FAILED ' + String(body.error.message).slice(0, 100) : mine ? 'link comment present (by ' + (mine.from?.name ?? '?') + ')' : 'NO link comment among ' + rows.length + ' comments'}`);
        }
        const ig = await meta.instagram(args[0]);
        if (ig) {
          const res = await fetch(`https://graph.facebook.com/v26.0/${encodeURIComponent(ig.igId)}?fields=biography,website&access_token=${encodeURIComponent(ig.accessToken)}`);
          const body: any = await res.json().catch(() => ({}));
          const host = (u: string) => { try { return new URL(/^https?:/i.test(u) ? u : 'https://' + u).host; } catch { return null; } };
          const links = [body.website, ...String(body.biography ?? '').split(/\s+/).filter((w) => /\.[a-z]{2,}\/?/i.test(w))].filter(Boolean).map(host).filter(Boolean);
          console.log(`Instagram @${ig.username}: ${body.error ? 'READ FAILED ' + String(body.error.message).slice(0, 100) : links.length ? 'bio/website link(s): ' + [...new Set(links)].join(', ') : 'NO link in bio or website field'}`);
        }
        break;
      }
      case 'fbreply:log': {
        const o = await app.get(FacebookReplyService).overview(args[0], new Date(), Number(args[1] ?? 30));
        console.log(`FACEBOOK REPLIES: mode ${o.mode} | cap ${o.dailyCap}/day${o.paused ? ` | PAUSED: ${o.paused.reason}${o.paused.until ? ` (until ${new Date(o.paused.until).toISOString()})` : ''}` : ''}`);
        console.log(`today: replied ${o.today.replied}, waiting ${o.today.queued}, dry-run ${o.today.dryRun}, skipped ${o.today.skipped} | all time: replied ${o.totals.replied}, skipped ${o.totals.skipped}, failed ${o.totals.failed}`);
        for (const r of o.recent) console.log(`  [${r.decision}${r.skipReason ? ':' + r.skipReason : ''}] ${JSON.stringify(r.comment.slice(0, 110))}${r.reply ? `
      -> ${JSON.stringify(r.reply)}` : ''}${r.error ? `
      !! ${r.error}` : ''}`);
        break;
      }
      case 'fbreply:run': {
        console.log(JSON.stringify(await app.get(FacebookReplyService).tick(args[0])));
        break;
      }
      case 'fbreply:resume': {
        await app.get(FacebookReplyService).resume(args[0]);
        console.log('Facebook reply lane resumed.');
        break;
      }
      case 'ig:resume': {
        await app.get(InstagramLaneService).resume(args[0]);
        console.log('Instagram lane resumed.');
        break;
      }
      case 'fb:resume': {
        await app.get(FacebookLaneService).resume(args[0]);
        console.log('Facebook lane resumed.');
        break;
      }
      case 'lanes:create': {
        const made = await app.get(LanesService).createForDay(new Types.ObjectId(args[0]), nyDate(), new Types.ObjectId(args[1]));
        console.log(JSON.stringify(made));
        break;
      }
      case 'uploads:check': {
        console.log('queued for analysis:', await app.get(LanesService).analyzeNewUploads(true));
        break;
      }
      case 'session:check': {
        const s = await app.get(YouTubeSessionService).check();
        console.log(JSON.stringify({ status: s.status, lastError: s.lastError ?? null }));
        break;
      }
      case 'transcript:repair': {
        const apply = args.includes('--apply');
        const analyzer = app.get(AnalyzerService);
        const model = app.get<Model<any>>(getModelToken(ReelSource.name));
        const ids = args[0] === 'all' ? (await model.find({ transcriptReady: true }).select('youtubeId').lean()).map((s: any) => s.youtubeId) : [args[0]];
        for (const id of ids) console.log(JSON.stringify(await analyzer.repairTranscript(id, apply)));
        break;
      }
      case 'source:import': {
        const [youtubeId, file] = args;
        await app.get(DownloaderService).importFile(youtubeId, path.resolve(file));
        console.log(`Imported ${youtubeId}; analysis queued`);
        break;
      }
      case 'campaign:create': {
        const [channelId, userId, target, ...brief] = args;
        const model = app.get<Model<ReelCampaignDocument>>(getModelToken(ReelCampaign.name));
        const c = await model.create({
          channelId: new Types.ObjectId(channelId),
          userId: new Types.ObjectId(userId),
          name: brief.join(' ').slice(0, 80),
          brief: brief.join(' '),
          status: 'queued',
          settings: { targetReels: Number(target) || 3, ...campaignLength(loadConfig()), allowCrossVideo: true, templateName: 'default', seedVideoIds: [] },
          log: [{ at: new Date(), level: 'info', msg: 'Campaign created from CLI' }],
        });
        await app.get(QueueService).campaign('research', String(c._id));
        console.log(`Campaign ${c._id} queued`);
        break;
      }
      case 'campaign:status': {
        const model = app.get<Model<ReelCampaignDocument>>(getModelToken(ReelCampaign.name));
        const c = await model.findById(args[0]).lean();
        console.log(JSON.stringify({ status: c?.status, progress: c?.progress, usage: c?.usage, stats: c?.stats, log: (c?.log ?? []).slice(-15) }, null, 2));
        break;
      }
      case 'render:refresh': {
        // Same effect as "Refresh look" in the app, for several campaigns at once. Only reels still in To-do are re-made:
        // posted/rejected/failed reels, published videos and finished campaigns' other data are never touched.
        const since = new Date(`${args[0] ?? ''}T00:00:00Z`);
        if (Number.isNaN(since.getTime())) throw new Error('Usage: render:refresh <sinceDate YYYY-MM-DD> [--apply]');
        const apply = args.includes('--apply');
        const campaigns = app.get<Model<ReelCampaignDocument>>(getModelToken(ReelCampaign.name));
        const reels = app.get<Model<ReelDocument>>(getModelToken(Reel.name));
        const queues = app.get(QueueService);
        const list = await campaigns.find({ createdAt: { $gte: since } }).sort({ createdAt: 1 }).lean();
        let total = 0;
        for (const c of list) {
          const todo = await reels.find({ campaignId: c._id, status: 'todo' }).select('_id').lean();
          if (!todo.length) continue;
          if (!TERMINAL_CAMPAIGN_STATUSES.includes(c.status)) {
            console.log(`skip  ${c.name} (${c.status}: still working)`);
            continue;
          }
          console.log(`${apply ? 'queue' : 'would queue'} ${todo.length} reel(s)  ${c.name}`);
          total += todo.length;
          if (!apply) continue;
          await campaigns.updateOne({ _id: c._id }, { $set: { status: 'rendering', finishedAt: null, cancelRequested: false, 'progress.stage': 'rendering', 'progress.message': `Refreshing ${todo.length} reels with the latest template` } });
          for (const r of todo) {
            await reels.updateOne({ _id: r._id }, { $set: { status: 'queued', error: null } });
            await queues.render(String(r._id));
          }
        }
        console.log(`${apply ? 'Queued' : 'Dry run:'} ${total} reel(s).${apply ? '' : ' Add --apply to re-render them.'}`);
        break;
      }
      case 'look:refresh': {
        // Re-makes the To-do reels in the current look (REEL_LOOK). Leaves alone reels that already have the current look, reels with a post that is
        // waiting or uploading (their video must not change under it) and the imported format-test reels. Dry run without --apply.
        const apply = args.includes('--apply');
        const want = loadConfig().REEL_LOOK;
        const reels = app.get<Model<ReelDocument>>(getModelToken(Reel.name));
        const campaigns = app.get<Model<ReelCampaignDocument>>(getModelToken(ReelCampaign.name));
        const posts = app.get<Model<any>>(getModelToken('ReelPost'));
        const queues = app.get(QueueService);
        const busy = new Set((await posts.find({ status: { $in: ['queued', 'uploading', 'processing'] } }).select('reelId').lean()).map((p: any) => String(p.reelId)));
        const todo = await reels.find({ status: 'todo', deletedAt: null }).select('_id campaignId look templateName').lean();
        const pick = todo.filter((r) => r.look !== want && r.templateName !== 'fullscreen-v1-test' && !busy.has(String(r._id)));
        console.log(`${todo.length} To-do reels; ${pick.length} to re-make in the "${want}" look (${todo.length - pick.length} left alone)`);
        if (!apply) break;
        for (const cid of new Set(pick.map((r) => String(r.campaignId)))) {
          const mine = pick.filter((r) => String(r.campaignId) === cid);
          await campaigns.updateOne({ _id: cid }, { $set: { status: 'rendering', finishedAt: null, cancelRequested: false, 'progress.stage': 'rendering', 'progress.message': `Re-making ${mine.length} reels in the ${want} look` } });
          for (const r of mine) {
            await reels.updateOne({ _id: r._id }, { $set: { status: 'queued', error: null } });
            await queues.render(String(r._id));
          }
        }
        console.log(`Queued ${pick.length} reel(s).`);
        break;
      }
      case 'look:test': {
        // Cuts one moment of a source video in the full-screen look: finds the studio layout (and stores it), renders to <outDir>, posts nothing.
        const [youtubeId, start, duration, outDir, headline = '', videoFile] = args;
        if (!youtubeId || !outDir) throw new Error('Usage: look:test <youtubeId> <start> <duration> <outDir> ["<headline>"] [video.mp4]');
        const transcripts = app.get<Model<any>>(getModelToken('ReelTranscript'));
        const t = (await transcripts.findOne({ youtubeId }).lean()) as { words?: Array<{ w: string; s: number; e: number }> } | null;
        const s0 = Number(start);
        const dur = Number(duration);
        const words = (t?.words ?? []).filter((w: any) => w.s >= s0 && w.e <= s0 + dur).map((w: any, i: number, all: any[]) => ({ w: w.w, s: +(w.s - s0).toFixed(3), e: +(w.e - s0).toFixed(3), eos: i === all.length - 1 }));
        const src = videoFile ? path.resolve(videoFile) : await app.get(RendererService).sourceUrl(youtubeId);
        const dir = ensureDir(path.resolve(outDir));
        const found = await app.get(LayoutService).resolve({ clips: [{ youtubeId, src, start: s0, duration: dur }], dir, wide: true });
        console.log(JSON.stringify(found.ok ? { ok: true, shots: found.shots } : found, null, 1));
        if (!found.ok) break;
        const tpl = await app.get(TemplateStoreService).get('default');
        const renderer = app.get(RendererService);
        const res = await renderer.renderToDir({ dir, clips: found.clips, words, headline, template: tpl.template, canvasPath: tpl.canvasPath, expectedDuration: dur, pace: renderer.pace(), look: 'fullscreen', sfx: await renderer.endSfx() });
        console.log(`rendered ${res.file} (${res.duration.toFixed(1)}s, ${res.lufs} LUFS) cover ${res.cover}; warnings: ${JSON.stringify(res.warnings)}`);
        break;
      }
      case 'look:reel': {
        // Re-makes ONE existing reel in the full-screen look with the wide layout for non-studio shots, into <outDir>. Posts nothing and does not touch the reel.
        const [reelId, outDir] = args;
        if (!reelId || !outDir) throw new Error('Usage: look:reel <reelId> <outDir>');
        const reels = app.get<Model<ReelDocument>>(getModelToken(Reel.name));
        const reel = await reels.findById(reelId).select('+words').lean();
        if (!reel) throw new Error(`No reel ${reelId}`);
        const renderer = app.get(RendererService);
        const dir = ensureDir(path.resolve(outDir));
        const clips = [];
        for (const c of reel.clips) clips.push({ youtubeId: c.youtubeId, src: await renderer.sourceUrl(c.youtubeId), start: c.start, duration: c.end - c.start });
        const found = await app.get(LayoutService).resolve({ clips, dir, wide: true });
        console.log(JSON.stringify(found.ok ? { ok: true, shots: found.shots.map((s) => ({ ...s, host: undefined, picture: undefined })) } : found, null, 1));
        if (!found.ok) break;
        const tpl = await app.get(TemplateStoreService).get(reel.templateName || 'default');
        const res = await renderer.renderToDir({ dir, clips: found.clips, words: reel.words, headline: reel.packaging?.headline ?? null, template: tpl.template, canvasPath: tpl.canvasPath, expectedDuration: reel.durationSec, pace: renderer.pace(), look: 'fullscreen', sfx: await renderer.endSfx() });
        console.log(`rendered ${res.file} (${res.duration.toFixed(1)}s) cover ${res.cover}; warnings: ${JSON.stringify(res.warnings)}`);
        break;
      }
      case 'render:retry-failed': {
        // Re-queues reels whose render failed (for example killed for memory) since a date. Reels that were cancelled are left alone.
        const since = new Date(`${args[0] ?? ''}T00:00:00Z`);
        if (Number.isNaN(since.getTime())) throw new Error('Usage: render:retry-failed <sinceDate YYYY-MM-DD> [--apply]');
        const apply = args.includes('--apply');
        const reels = app.get<Model<ReelDocument>>(getModelToken(Reel.name));
        const campaigns = app.get<Model<ReelCampaignDocument>>(getModelToken(ReelCampaign.name));
        const queues = app.get(QueueService);
        const failed = await reels.find({ status: 'failed', error: { $ne: 'Campaign cancelled' }, updatedAt: { $gte: since } }).select('_id campaignId').lean();
        console.log(`${apply ? 'Queueing' : 'Would queue'} ${failed.length} failed reel(s).`);
        if (!apply) break;
        for (const campaignId of new Set(failed.map((r) => String(r.campaignId)))) {
          await campaigns.updateOne({ _id: campaignId }, { $set: { status: 'rendering', finishedAt: null, cancelRequested: false, 'progress.stage': 'rendering', 'progress.message': 'Retrying failed renders' } });
        }
        for (const r of failed) {
          await reels.updateOne({ _id: r._id }, { $set: { status: 'queued', error: null } });
          await queues.render(String(r._id));
        }
        break;
      }
      case 'ops:report': {
        // Developer health record (never shown to the client). `--build [YYYY-MM-DD]` refreshes that day first (default today).
        const ops = app.get(OpsReportService);
        const bi = args.indexOf('--build');
        if (bi >= 0) {
          const day = args[bi + 1] && /^\d{4}-\d{2}-\d{2}$/.test(args[bi + 1]) ? args[bi + 1] : nyDate();
          await ops.buildAll(day);
        }
        const days = Number(args.find((a) => /^\d+$/.test(a)) ?? 7);
        const rows = await ops.latest(days);
        if (args.includes('--json')) console.log(JSON.stringify(rows, null, 2));
        else for (const r of rows) console.log(formatOpsReport(r));
        if (!rows.length) console.log('No reports yet. Run: ops:report --build');
        break;
      }
      case 'ops:alerts': {
        // Developer push alerts: what is wrong right now (`--check` runs the check and sends what is new) and what was sent last.
        const alerts = app.get(AlertService);
        if (args.includes('--check')) console.log('sent now:', JSON.stringify(await alerts.check(), null, 2));
        const ids = (await app.get(OpsReportService).latest(1)).map((r) => r.channelId);
        for (const id of ids) console.log('current problems for', String(id), JSON.stringify(alertsFor(await alerts.state(id)), null, 2));
        console.log('last sent:', JSON.stringify(await alerts.latest(), null, 2));
        break;
      }
      default:
        console.log('Unknown command. See header of src/cli/reel-cli.ts');
    }
  } finally {
    await app.close();
  }
}

/** Render a test reel from a local file — verifies ffmpeg, fonts, template and captions without any services. */
async function renderLocal(args: string[]) {
  const [video, start, duration, headline, outDir, templateDir] = args;
  const cfg = loadConfig();
  const tplDir = path.resolve(templateDir ?? path.join(cfg.assetsDir, 'templates', 'default'));
  const template = parseTemplate(JSON.parse(fs.readFileSync(path.join(tplDir, 'template.json'), 'utf8')));
  const renderer = new RendererService(cfg, null as any, null as any,null as any, null as any, null as any, null as any, null as any, null as any, null as any, null);
  const dur = Number(duration);
  const sample = 'the first night inside nobody tells you the rules you learn them the hard way and that is the jewel'.split(' ');
  const words = sample.map((w, i) => ({ w, s: (i * dur) / sample.length, e: ((i + 0.85) * dur) / sample.length, eos: i === 8 || i === sample.length - 1 }));
  const dir = ensureDir(path.resolve(outDir));
  const res = await renderer.renderToDir({
    dir,
    clips: [{ src: path.resolve(video), start: Number(start), duration: dur }],
    words,
    headline,
    template,
    canvasPath: path.join(tplDir, template.canvas),
    expectedDuration: dur,
    pace: renderer.pace(),
  });
  console.log(JSON.stringify(res, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
