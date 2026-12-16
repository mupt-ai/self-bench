import { useEffect, useState } from "react";
import { isEvalName } from "../../../../src/contracts/evals";
import { fetchConnectedRepos } from "../api";
import { BatchProvider } from "../batches/BatchProvider";
import { useRepoParams } from "../paths";
import { ScopeLayout } from "./ScopeLayout";
import { useOrg } from "./SiteLayout";

/**
 * A repository's pages: a benchmark's, plus the tabs that generate, publish, and tune its tasks,
 * and its environments. An eval has no pull requests to batch and is never released.
 */
export function RepoLayout() {
  const { owner, name } = useRepoParams();
  const { org } = useOrg();
  const repo = `${owner}/${name}`;
  const evalScope = isEvalName(repo);
  const scope = `${org.login}/${repo}`;
  const [eligible, setEligible] = useState<string>();
  useEffect(() => {
    if (evalScope) return;
    let live = true;
    setEligible(undefined);
    fetchConnectedRepos(org.login).then(
      (repos) => {
        if (
          live &&
          repos.some((r) => r.prBenchmark && r.fullName.toLowerCase() === repo.toLowerCase())
        )
          setEligible(scope);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [org.login, repo, scope, evalScope]);
  return (
    <BatchProvider key={`${org.login}/${repo}`} repoId={{ org: org.login, fullName: repo }}>
      <ScopeLayout
        afterDataset={[
          ...(evalScope
            ? []
            : [
                ...(eligible === scope ? [{ path: "/code-review", label: "Code Review" }] : []),
                { path: "/batches", label: "Batch Generation" },
              ]),
          { path: "/environments", label: "Repo Ablations" },
        ]}
        afterResults={[
          ...(evalScope ? [] : [{ path: "/releases", label: "Releases" }]),
          { path: "/settings", label: "Settings" },
        ]}
      />
    </BatchProvider>
  );
}
