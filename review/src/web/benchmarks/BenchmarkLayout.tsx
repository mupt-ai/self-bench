import { BenchmarkScope } from "../evaluation/useEvaluationScope";
import { ScopeLayout } from "../shell/ScopeLayout";

/**
 * One benchmark: a Harbor registry dataset the org added, with a repository's Dataset, Run, and
 * Results pages. Its tasks are frozen from the registry, so it has none of the tabs that edit
 * them. Its releases are under Release.
 */
export function BenchmarkLayout() {
  return (
    <BenchmarkScope>
      <ScopeLayout />
    </BenchmarkScope>
  );
}
