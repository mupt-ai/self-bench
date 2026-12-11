/**
 * The app's addresses for its two kinds of benchmark: Repo Benchmarks under `/repos`, and Public
 * Benchmarks under `/public`.
 */
const REPOS_PATH = "/repos";
const PUBLIC_PATH = "/public";

/** A repository's pages, from its `owner/name`. */
export function repoPagePath(fullName: string): string {
  return `${REPOS_PATH}/${fullName}`;
}

/** A public benchmark's pages, from its registry `org/name`. */
export function publicPagePath(fullName: string): string {
  return `${PUBLIC_PATH}/${fullName}`;
}
