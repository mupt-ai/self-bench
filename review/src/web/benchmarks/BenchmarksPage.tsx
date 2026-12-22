import React from "react";
import { PRIVATE_IMPORT_REF } from "../../../../src/contracts/harbor-registry";
import { CardGridSkeleton } from "../primitives/LoadingSkeleton";
import { Notice, PageFrame } from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { useOrg } from "../shell/SiteLayout";
import { addBenchmark, fetchRegistryDatasets, type RegistryDataset } from "./api";
import { BenchmarkList } from "./BenchmarkList";
import { HarborHeader } from "./HarborHeader";
import { useBenchmarks } from "./useBenchmarks";

/** The org's benchmarks: Harbor registry datasets it runs models on, apart from its repositories. */
export function BenchmarksPage() {
  const { org } = useOrg();
  return <WorkspaceBenchmarks key={org.login} org={org} />;
}

function WorkspaceBenchmarks({ org }: { org: { login: string } }) {
  useDocumentTitle(`Harbor Benchmarks · ${org.login}`);
  const { benchmarks, remember, remove, error } = useBenchmarks(org.login, "registry");
  // Harbor's registry, fetched once the add box first opens and kept for the visit; a failure
  // is not kept, so opening the box again retries.
  const registry = React.useRef<{ org: string; datasets: Promise<RegistryDataset[]> }>(undefined);
  const loadRegistry = React.useCallback(() => {
    if (registry.current?.org !== org.login) {
      const datasets = fetchRegistryDatasets(org.login);
      registry.current = { org: org.login, datasets };
      datasets.catch(() => {
        if (registry.current?.datasets === datasets) registry.current = undefined;
      });
    }
    return registry.current.datasets;
  }, [org.login]);
  const add = async (reference: string) => {
    const entry = await addBenchmark(org.login, reference);
    if (entry.ref === PRIVATE_IMPORT_REF)
      throw new Error(`${entry.name} already exists in Custom Benchmarks.`);
    remember(entry);
  };
  return (
    <PageFrame>
      <HarborHeader />
      {error && <Notice className="mb-4">{error}</Notice>}
      {!benchmarks && !error && <CardGridSkeleton label="Loading Benchmarks" />}
      {benchmarks && (
        <BenchmarkList
          benchmarks={benchmarks}
          onAdd={add}
          onRemove={remove}
          loadRegistry={loadRegistry}
        />
      )}
    </PageFrame>
  );
}
