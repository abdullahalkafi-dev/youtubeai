// READ-ONLY export for the Dec 19 views audit. Writes /tmp/audit.json inside the worker container.
const { mongo } = require('/app/node_modules/mongoose');
const fs = require('fs');
(async () => {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI || process.env.MONGO_URL;
  const client = await mongo.MongoClient.connect(uri);
  const db = client.db();
  const cid = new mongo.ObjectId('6a81e0e956c00363be7b404e');
  const cols = (await db.listCollections().toArray()).map((c) => c.name);

  const posts = await db.collection('reel_posts').find({ channelId: cid, status: { $in: ['published', 'removed'] } })
    .project({ reelId: 1, campaignId: 1, platform: 1, source: 1, status: 1, publishedAt: 1, 'autoPlan.slot': 1, 'autoPlan.track': 1, 'autoPlan.score': 1, 'metadata.title': 1, latestMetrics: 1, externalId: 1 }).toArray();
  const postIds = posts.map((p) => p._id);
  const metrics = await db.collection('reel_post_metrics').find({ postId: { $in: postIds } })
    .project({ postId: 1, ageHours: 1, views: 1, likes: 1, comments: 1, shares: 1, saves: 1, avgViewPct: 1, avgViewDurationSec: 1, engagedViews: 1, subscribersGained: 1, impressions: 1 }).toArray();
  const reelIds = [...new Set(posts.map((p) => String(p.reelId)))].map((x) => new mongo.ObjectId(x));
  const reels = await db.collection('reels').find({ _id: { $in: reelIds } })
    .project({ campaignId: 1, shape: 1, concept: 1, hookText: 1, durationSec: 1, look: 1, pillar: 1, themes: 1, entityNames: 1, 'scores.overall': 1, 'scores.hook': 1, 'packaging.title': 1, 'packaging.headline': 1, 'timing.voice': 1, 'timing.speed': 1, postedAt: 1, createdAt: 1 }).toArray();
  const campIds = [...new Set(reels.map((r) => String(r.campaignId)))].map((x) => new mongo.ObjectId(x));
  const camps = await db.collection('reel_campaigns').find({ _id: { $in: campIds } })
    .project({ name: 1, origin: 1, track: 1, dailyDate: 1 }).toArray();
  const vcol = cols.includes('videos') ? 'videos' : cols.find((c) => /video/i.test(c) && !/reel/i.test(c));
  const videos = vcol ? await db.collection(vcol).find({ channelId: cid, deletedAt: { $in: [null, undefined] } })
    .project({ youtubeId: 1, title: 1, publishedAt: 1, durationSeconds: 1, viewCount: 1, likeCount: 1, commentCount: 1, retentionPercent: 1, avgWatchTime: 1, privacyStatus: 1 }).toArray() : [];
  fs.writeFileSync('/tmp/audit.json', JSON.stringify({ cols, vcol, posts, metrics, reels, camps, videos }));
  console.log('ok', { posts: posts.length, metrics: metrics.length, reels: reels.length, camps: camps.length, videos: videos.length, vcol });
  await client.close();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
