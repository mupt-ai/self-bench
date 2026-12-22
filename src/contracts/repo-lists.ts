/**
 * The app lists connected GitHub repositories in three places that are kept apart: Code Generation,
 * Documentation Review, and Code Review. A repository joins each list on its own; connecting it to one never
 * adds it to another. All share one repository row, which goes only when no list holds it.
 */
export const REPO_LISTS = ["pr-benchmarks", "docs-checks", "code-review"] as const;

export type RepoList = (typeof REPO_LISTS)[number];

/** Which lists hold a repository: a flag for each. */
export interface RepoListFlags {
  /** Listed under Code Generation. */
  readonly prBenchmark: boolean;
  /** Listed under Documentation Review. */
  readonly docsCheck: boolean;
  /** Listed under Code Review. */
  readonly codeReview: boolean;
}

/** Each list's flag on a repository. */
export const LIST_FLAGS = {
  "pr-benchmarks": "prBenchmark",
  "docs-checks": "docsCheck",
  "code-review": "codeReview",
} as const satisfies Record<RepoList, keyof RepoListFlags>;

export function isRepoList(value: unknown): value is RepoList {
  return REPO_LISTS.includes(value as RepoList);
}

export const onList = (repo: RepoListFlags, list: RepoList) => repo[LIST_FLAGS[list]];

/** Whether any list still holds the repository. */
export const isListed = (repo: RepoListFlags) => REPO_LISTS.some((list) => onList(repo, list));
