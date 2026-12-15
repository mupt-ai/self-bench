/**
 * The app lists connected GitHub repositories in two places that are kept apart: PR Benchmarks
 * and Docs Checks. A repository joins each list on its own; connecting it to one never adds it to
 * the other. Both share one repository row, since a docs check runs on the repository's routes, and
 * the row goes only when no list holds it.
 */
export const REPO_LISTS = ["pr-benchmarks", "docs-checks"] as const;

export type RepoList = (typeof REPO_LISTS)[number];

export function isRepoList(value: unknown): value is RepoList {
  return REPO_LISTS.includes(value as RepoList);
}
