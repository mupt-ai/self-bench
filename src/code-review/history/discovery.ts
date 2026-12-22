import { feedbackCandidates } from "./comments.js";
import { excluded, type GitHub, type Pull } from "./github.js";

/** The sources a dataset run can draw PRs from, besides the frozen list a person chose. */
export const pullSources = ["incident", "fix", "feedback"] as const;
export type PullSource = (typeof pullSources)[number];

const PAGES_OF_COMMENTS = 5;

/**
 * Recent merged PR numbers from one source, newest first, at most `limit`. A number is only a lead:
 * every PR is still reconstructed from its full history before it counts as evidence.
 *
 * - `incident`: PRs whose description says what they introduced or regressed (`"introduced"`).
 * - `fix`: PRs whose title says they fix something.
 * - `feedback`: PRs that received substantive inline review comments, bots included, from the
 *   repository's newest review comments.
 */
export async function discoverPulls(
  api: GitHub,
  repository: string,
  source: PullSource,
  limit: number,
): Promise<number[]> {
  if (source === "incident") return search(api, repository, '"introduced" in:body', limit);
  if (source === "fix") return search(api, repository, "fix in:title", limit);
  const numbers = new Set<number>();
  for (let page = 1; page <= PAGES_OF_COMMENTS && numbers.size < limit; page++) {
    const batch = await feedbackCandidates(api, page, true);
    for (const number of batch.numbers) numbers.add(number);
    if (!batch.more) break;
  }
  return [...numbers].slice(0, limit);
}

/** Up to two pages of GitHub's merged-PR search, minus anything the scope rules exclude. */
async function search(api: GitHub, repository: string, filter: string, limit: number) {
  const query = encodeURIComponent(`repo:${repository} is:pr is:merged ${filter}`);
  const numbers = new Set<number>();
  for (let page = 1; page <= 2 && numbers.size < limit; page++) {
    const result = await api.get<{
      items: Pick<Pull, "number" | "title" | "body">[];
      incomplete_results: boolean;
    }>(`/search/issues?q=${query}&sort=updated&order=desc&per_page=100&page=${page}`);
    if (result.incomplete_results) throw new Error("GitHub returned incomplete search results");
    for (const item of result.items) {
      if (!excluded(`${item.title} ${item.body ?? ""}`)) numbers.add(item.number);
    }
    if (result.items.length < 100) break;
  }
  return [...numbers].slice(0, limit);
}
