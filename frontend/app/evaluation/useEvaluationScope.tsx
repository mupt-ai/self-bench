import React from "react";
import { isEvalName } from "../../../src/contracts/evals";
import { benchmarkUrl, evaluationUrl } from "../../shared/api/evaluation";
import { useBenchmarkParent } from "../benchmarks/useBenchmarks";
import { groupsUrl } from "../groups/api";
import { publicPagePath, repoPagePath, useRepoParams } from "../paths";
import { useOrg } from "../shell/SiteLayout";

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
  parent: { label: string; to?: string };
}

// Documentation Review has its own pages but stores tasks and runs in a custom dataset.
export const DocsContext = React.createContext<string | null>(null);
const BenchmarkContext = React.createContext<EvaluationScope["parent"] | null>(null);
const GroupContext = React.createContext(false);
const CodeReviewContext = React.createContext(false);

/** Puts the pages under it in the benchmark the route names, rather than a repository. */
export function BenchmarkScope({ children }: { children: React.ReactNode }) {
  const { org } = useOrg();
  const { owner, name } = useRepoParams();
  const parent = useBenchmarkParent(org.login, `${owner}/${name}`);
  return <BenchmarkContext.Provider value={parent}>{children}</BenchmarkContext.Provider>;
}

/** Puts the pages under it in the route's repository on Code Review, apart from its Code Generation benchmark. */
export function CodeReviewScope({ children }: { children: React.ReactNode }) {
  return <CodeReviewContext.Provider value={true}>{children}</CodeReviewContext.Provider>;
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
  const codeReview = React.useContext(CodeReviewContext);
  const full = `${owner}/${name}`;
  const dataset = React.useContext(DocsContext);
  if (dataset)
    return {
      kind: "repository",
      repo: dataset,
      url: evaluationUrl(org.login, dataset),
      pages: `/docs-checks/${full}`,
      label: full,
      parent: { label: "Documentation Review", to: "/docs-checks" },
    };
  if (codeReview)
    return {
      kind: "repository",
      repo: full,
      url: evaluationUrl(org.login, full),
      pages: `/code-review/${full}`,
      label: full,
      parent: { label: "Code Review", to: "/code-review" },
    };
  if (group)
    return {
      kind: "group",
      url: groupsUrl(org.login, slug, "/evaluations"),
      pages: `/groups/${slug}`,
      label: slug,
      parent: { label: "Release", to: "/releases" },
    };
  return benchmark
    ? {
        kind: "benchmark",
        url: benchmarkUrl(org.login, full),
        pages: publicPagePath(full),
        label: full,
        parent: benchmark,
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
          : { label: "Code Generation", to: "/repos" },
      };
}
