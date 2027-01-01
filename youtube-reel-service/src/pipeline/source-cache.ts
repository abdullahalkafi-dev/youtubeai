/** Which cached source videos may leave the server. Pure, so the rule can be tested. */
export interface CachedSource {
  youtubeId: string;
  sizeBytes?: number;
  archivedAt?: Date | null;
}

/** The most recently used videos always stay on the server: today's reels are cut from them. */
export const KEEP_NEWEST = 5;

/** 1.5 was reached on the very first day of shared storage, before the copies were made (Dec 31 2026). */
export const EMERGENCY_FACTOR = 2;

/**
 * Over the cap, the longest unused videos leave until the cache is at 85% of it. A video a waiting reel needs stays. With shared
 * storage on, a video only leaves when its copy is stored, except when the cache is over EMERGENCY_FACTOR times the cap (storage down for
 * days): then the disk matters more, and the video comes from YouTube again.
 */
export function videosToEvict(present: CachedSource[], opts: { capBytes: number; busy: Set<string>; storageOn: boolean }): string[] {
  let total = present.reduce((n, s) => n + (s.sizeBytes ?? 0), 0);
  if (total <= opts.capBytes) return [];
  const emergency = total > opts.capBytes * EMERGENCY_FACTOR;
  const out: string[] = [];
  for (const s of present.slice(0, Math.max(0, present.length - KEEP_NEWEST))) {
    if (total <= opts.capBytes * 0.85) break;
    if (opts.busy.has(s.youtubeId)) continue;
    if (opts.storageOn && !s.archivedAt && !emergency) continue;
    out.push(s.youtubeId);
    total -= s.sizeBytes ?? 0;
  }
  return out;
}
