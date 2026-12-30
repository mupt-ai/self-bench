import { FIX_SCAN_LIMIT } from "../validation/contracts.js";
import type { GitHub, Pull } from "./github.js";
import { excluded } from "./share.js";

/** Reverts and pull requests that name a cause are the cheapest to trace, so they are read first. */
const signals = [
  [
    "revert in:title",
    '"This reverts commit" in:body',
    '("regression from" OR "introduced by" OR "broken by" OR "regressed") in:body',
  ],
  ["(fix OR bug OR broken OR crash) in:title", "label:bug"],
];

/** Newest merged pull requests that may correct an earlier one. A signal is a lead, not a verdict. */
export async function discoverFixes(api: GitHub, repository: string): Promise<number[]> {
  const found = new Set<number>();
  for (const group of signals) {
    const feeds = await Promise.all(group.map((signal) => search(api, repository, signal)));
    for (let i = 0; i < Math.max(...feeds.map((feed) => feed.length)); i++)
      for (const feed of feeds) if (feed[i] !== undefined) found.add(feed[i] as number);
  }
  return [...found].slice(0, FIX_SCAN_LIMIT);
}

async function search(api: GitHub, repository: string, signal: string) {
  const query = encodeURIComponent(`repo:${repository} is:pr is:merged ${signal}`);
  const { incomplete_results, items } = await api.get<{
    incomplete_results: boolean;
    items: Pick<Pull, "number" | "title" | "body">[];
  }>(`/search/issues?q=${query}&sort=created&order=desc&per_page=${FIX_SCAN_LIMIT}`);
  if (incomplete_results) throw new Error("GitHub returned incomplete search results");
  return items.filter((pr) => !excluded(`${pr.title} ${pr.body ?? ""}`)).map((pr) => pr.number);
}
