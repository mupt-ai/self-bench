import { BookOpen, GitPullRequest, type LucideIcon, ScanSearch } from "lucide-react";

export const CONNECT_LABELS = { public: "Connect Public Repo", mine: "Connect My Repo" };
export type ConnectMode = keyof typeof CONNECT_LABELS;

import type { RepoList } from "../../../src/contracts/repo-lists";

export type ReposView = "repositories" | "docs" | "review";

/** Each list's page, also shown on the login page, so the two describe the product alike. */
export const REPO_VIEWS: Record<
  ReposView,
  { list: RepoList; path: string; label: string; description: string; icon: LucideIcon }
> = {
  repositories: {
    list: "pr-benchmarks",
    path: "/repos",
    label: "Code Generation",
    description: "Benchmark coding agents on tasks from merged pull requests.",
    icon: GitPullRequest,
  },
  review: {
    list: "code-review",
    path: "/code-review",
    label: "Code Review",
    description: "Benchmark code reviewers on bugs your repository has already fixed.",
    icon: ScanSearch,
  },
  docs: {
    list: "docs-checks",
    path: "/docs-checks",
    label: "Documentation Review",
    description: "See whether your docs help agents use your tool in another project.",
    icon: BookOpen,
  },
};
export const REPO_VIEW_NAMES = Object.keys(REPO_VIEWS) as ReposView[];
