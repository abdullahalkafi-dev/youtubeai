/**
 * Old reel videos are deleted (client decision 2026-12-01): a 2-3 minute reel is about 100 MB, and a reel posted more than REEL_VIDEO_KEEP_DAYS
 * ago is not posted again (the Facebook and Instagram backlog only looks 30 days back). Only the video file goes: the cover, captions, thumbnails
 * and the reel's record (title, story, numbers) stay, so analytics and "do not repeat" keep working.
 */

export interface RetentionDeps {
  /** Finds posted reels that still have a video file and were posted before `cutoff` (oldest first, at most `limit`). */
  findOld(cutoff: Date, limit: number): Promise<Array<{ id: string; videoKey: string }>>;
  /** True when a post of this reel is still waiting, uploading or processing (its file must stay until that is over). */
  hasActivePost(reelId: string): Promise<boolean>;
  removeVideo(key: string): Promise<void>;
  /** Clears the video key on the reel so nothing tries to post a file that is gone. */
  markPurged(reelId: string): Promise<void>;
}

export const purgeCutoff = (now: Date, keepDays: number) => new Date(now.getTime() - keepDays * 86_400_000);

/** Deletes up to `limit` old reel videos; returns how many were removed. keepDays <= 0 switches it off. */
export async function purgeOldReelVideos(deps: RetentionDeps, now: Date, keepDays: number, limit = 25): Promise<number> {
  if (!(keepDays > 0)) return 0;
  let removed = 0;
  for (const r of await deps.findOld(purgeCutoff(now, keepDays), limit)) {
    if (!r.videoKey || (await deps.hasActivePost(r.id))) continue;
    await deps.removeVideo(r.videoKey);
    await deps.markPurged(r.id); // after the delete: a failed delete leaves the key, so the next pass tries again
    removed++;
  }
  return removed;
}
