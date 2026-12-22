import type { DiscoverySource } from "./types.js";

/** Honor explicit nominations first, then interleave sources so a busy feed cannot crowd out fixes. */
export function rankPulls(
  found: Partial<Record<DiscoverySource, readonly number[]>>,
  limit: number,
): number[] {
  const ranked = new Set<number>();
  function add(pull: number | undefined) {
    if (pull && Number.isSafeInteger(pull) && pull > 0 && ranked.size < limit) ranked.add(pull);
  }
  for (const pull of found.frozen ?? []) add(pull);
  const feeds = [found.feedback ?? [], found.fix ?? [], found.incident ?? []];
  for (let i = 0; ranked.size < limit && feeds.some((feed) => i < feed.length); i++) {
    for (const feed of feeds) add(feed[i]);
  }
  return [...ranked];
}
