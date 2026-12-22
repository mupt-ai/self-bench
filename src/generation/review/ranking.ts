import type { DiscoverySource } from "./types.js";

/**
 * Order in which sources fill the scan. A PR a person froze comes first, then addressed feedback
 * (a reviewer's point that a later commit acted on, the strongest evidence), then fixes, then
 * incidents.
 */
const priority: readonly DiscoverySource[] = ["frozen", "feedback", "fix", "incident"];

/**
 * The PRs to reconstruct: deduplicated across sources, the first source in priority order keeping
 * each one, at most `limit`. Discovery returns numbers from GitHub, so anything that is not a
 * positive integer is dropped here rather than trusted.
 */
export function rankPulls(
  found: Partial<Record<DiscoverySource, readonly number[]>>,
  limit: number,
): number[] {
  const ranked = new Set<number>();
  for (const source of priority) {
    for (const pull of found[source] ?? []) {
      if (ranked.size >= limit) return [...ranked];
      if (Number.isSafeInteger(pull) && pull > 0) ranked.add(pull);
    }
  }
  return [...ranked];
}
