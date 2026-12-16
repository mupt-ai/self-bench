import React from "react";
import { isEvalName } from "../../../../src/contracts/evals";
import { groupsUrl } from "../groups/api";
import { publicPagePath, repoPagePath, useRepoParams } from "../paths";
import { useOrg } from "../shell/SiteLayout";
import { benchmarkUrl, evaluationUrl } from "./api";

/**
 * Whose evaluations a page shows: a connected repository's, or a benchmark's (a Harbor registry
 * dataset the org added). Both have the same Dataset, Run, and Results pages; a repository also
 * edits its tasks, which is all `repo` is for.
 */
export interface EvaluationScope {
  kind: "repository" | "benchmark" | "group";
  /** `owner/name`, for a repository's evaluations: what only a repository has reads it. */
  repo?: string;
  /** The API the evaluations are under. */
  url: string;
  /** Where their pages live: `/repos/<owner>/<name>`, `/benchmarks/<org>/<name>`, `/groups/<slug>`. */
  pages: string;
  /** What page titles and breadcrumbs name them by. */
  label: string;
  /** The list the scope belongs to, for breadcrumbs. */
  parent: { label: string; to: string };
}

// Docs Checks have their own pages but store tasks and runs in a custom dataset.
export const DocsContext = React.createContext<string | null>(null);
const BenchmarkContext = React.createContext(false);
const GroupContext = React.createContext(false);

/** Puts the pages under it in the benchmark the route names, rather than a repository. */
export function BenchmarkScope({ children }: { children: React.ReactNode }) {
  return <BenchmarkContext.Provider value={true}>{children}</BenchmarkContext.Provider>;
}

/** Puts the pages under it in the repository group the route names (`:slug`). */
export function GroupScope({ children }: { children: React.ReactNode }) {
  return <GroupContext.Provider value={true}>{children}</GroupContext.Provider>;
}

export function useEvaluationScope(): EvaluationScope {
  const { org } = useOrg();
  const { owner = "", name = "", slug = "" } = useRepoParams();
  const benchmark = React.useContext(BenchmarkContext);
  const group = React.useContext(GroupContext);
  const full = `${owner}/${name}`;
  const dataset = React.useContext(DocsContext);
  if (dataset)
    return {
      kind: "repository",
      repo: dataset,
      url: evaluationUrl(org.login, dataset),
      pages: `/docs-checks/${full}`,
      label: full,
      parent: { label: "Docs Checks", to: "/docs-checks" },
    };
  if (group)
    return {
      kind: "group",
      url: groupsUrl(org.login, slug, "/evaluations"),
      pages: `/groups/${slug}`,
      label: slug,
      parent: { label: "Repositories", to: "/groups" },
    };
  return benchmark
    ? {
        kind: "benchmark",
        url: benchmarkUrl(org.login, full),
        pages: publicPagePath(full),
        label: full,
        parent: { label: "Harbor Benchmarks", to: "/public" },
      }
    : {
        kind: "repository",
        repo: full,
        url: evaluationUrl(org.login, full),
        pages: repoPagePath(full),
        label: full,
        // An eval's pages are a repository's, but it is listed under Harbor Benchmarks.
        parent: isEvalName(full)
          ? { label: "Harbor Benchmarks", to: "/custom" }
          : { label: "Repositories", to: "/repos" },
      };
}
