import { Package } from "lucide-react";
import { PRIVATE_IMPORT_REF } from "../../../src/contracts/harbor-registry";
import { formatAgo } from "../../shared/api/client";
import { publicPagePath } from "../paths";
import { ScopeCard } from "../shell/ScopeCard";
import { AddBenchmarkCard } from "./AddBenchmarkCard";
import type { Benchmark, RegistryDataset } from "./api";
import { benchmarksForView } from "./useBenchmarks";

/** The org's benchmarks as boxes, like its repositories, with a box to add another. */
export function BenchmarkList({
  benchmarks,
  onAdd,
  onRemove,
  loadRegistry,
}: {
  benchmarks: Benchmark[];
  onAdd(reference: string): Promise<void>;
  onRemove(benchmark: Benchmark): void;
  loadRegistry?: () => Promise<RegistryDataset[]>;
}) {
  return (
    <ul className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
      {benchmarksForView(benchmarks, "registry").map((benchmark) => (
        <li key={benchmark.name}>
          <BenchmarkCard benchmark={benchmark} onRemove={onRemove} />
        </li>
      ))}
      <li>
        {/* Private imports also reserve names. Only failed datasets can be retried. */}
        <AddBenchmarkCard
          added={benchmarks.flatMap((benchmark) =>
            benchmark.status === "failed" ? [] : [benchmark.name],
          )}
          onAdd={onAdd}
          {...(loadRegistry ? { loadRegistry } : {})}
        />
      </li>
    </ul>
  );
}

export function BenchmarkCard({
  benchmark,
  onRemove,
}: {
  benchmark: Benchmark;
  onRemove(benchmark: Benchmark): void;
}) {
  const imported = benchmark.ref === PRIVATE_IMPORT_REF;
  const ready = benchmark.status === "ready";
  return (
    <ScopeCard
      name={benchmark.name}
      {...(ready ? { to: publicPagePath(benchmark.name) } : {})}
      icon={<Package className="size-5 shrink-0 text-faint" aria-hidden="true" />}
      details={[
        imported ? "Private Import" : "Harbor Registry",
        benchmark.status === "adding"
          ? "Downloading and checking tasks…"
          : benchmark.status === "failed"
            ? "Couldn't be added"
            : `Added ${formatAgo(benchmark.addedAt)}`,
      ]}
      stats={[
        // Unknown until a worker has checked them; the box shows them loading meanwhile.
        { label: "Tasks", ...(ready ? { value: benchmark.tasks } : {}) },
        { label: "Runs", value: benchmark.runs },
        imported
          ? { label: "Access", value: "Workspace" }
          : { label: "Version", value: benchmark.ref },
      ]}
      {...(benchmark.status === "failed"
        ? { notice: benchmark.error ?? "Dataset could not be added" }
        : {})}
      removeLabel="Remove"
      onRemove={() => onRemove(benchmark)}
    />
  );
}
