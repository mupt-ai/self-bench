import React from "react";
import { useParams } from "react-router";
import { BenchmarkScope } from "../evaluation/useEvaluationScope";
import { ScopeLayout } from "../shell/ScopeLayout";
import { useOrg } from "../shell/SiteLayout";
import { canReleaseBenchmark } from "./api";

/**
 * One benchmark: a Harbor registry dataset the org added, with a repository's Dataset, Run,
 * Results, and Releases pages. Its tasks are frozen from the registry, so it has none of the tabs
 * that edit them.
 */
export function BenchmarkLayout() {
  const { org } = useOrg();
  const { owner, name } = useParams();
  const full = `${owner}/${name}`;
  const key = `${org.login}/${full}`;
  const [releasable, setReleasable] = React.useState<string>();
  React.useEffect(() => {
    let active = true;
    setReleasable(undefined);
    canReleaseBenchmark(org.login, full).then(
      (allowed) => {
        if (active && allowed) setReleasable(key);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [org.login, full, key]);
  return (
    <BenchmarkScope>
      <ScopeLayout
        afterResults={releasable === key ? [{ path: "/releases", label: "Releases" }] : []}
      />
    </BenchmarkScope>
  );
}
