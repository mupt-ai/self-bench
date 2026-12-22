import React from "react";
import { PRIVATE_IMPORT_REF } from "../../../../src/contracts/harbor-registry";
import { type Benchmark, fetchBenchmarks, removeBenchmark } from "./api";

/** How often boxes being added refresh. */
const POLL_MS = 3000;
const isAdding = (benchmark: Benchmark) => benchmark.status === "adding";

type View = "registry" | "imports";

export function benchmarksForView(benchmarks: Benchmark[], view: View) {
  return benchmarks.filter((entry) =>
    entry.ref === PRIVATE_IMPORT_REF ? view === "imports" : view === "registry",
  );
}

export function useBenchmarks(org: string, view: View) {
  const [benchmarks, setBenchmarks] = React.useState<Benchmark[]>();
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => {
    let cancelled = false;
    fetchBenchmarks(org).then(
      (found) => !cancelled && setBenchmarks(found),
      (cause: Error) => !cancelled && setError(cause.message),
    );
    return () => {
      cancelled = true;
    };
  }, [org]);
  // While a worker adds a dataset, its box refreshes until it is ready or says why it failed.
  const adding = view === "registry" && benchmarks?.some(isAdding);
  React.useEffect(() => {
    if (!adding) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      fetchBenchmarks(org).then(
        (found) => !cancelled && setBenchmarks(found),
        () => {},
      );
    }, POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [adding, org]);
  const remember = (benchmark: Benchmark) => {
    setBenchmarks((current = []) =>
      current.some((entry) => entry.name === benchmark.name)
        ? current.map((entry) => (entry.name === benchmark.name ? benchmark : entry))
        : [...current, benchmark],
    );
  };
  const remove = (benchmark: Benchmark) => {
    if (!window.confirm(`Remove ${benchmark.name}? Its runs stop showing here.`)) return;
    removeBenchmark(org, benchmark.name).then(
      () => setBenchmarks((current) => current?.filter((entry) => entry.name !== benchmark.name)),
      (cause: Error) => setError(cause.message),
    );
  };
  return { benchmarks, error, setError, remember, remove };
}

/** Both kinds share /public detail URLs, including links opened directly. */
export function useBenchmarkParent(org: string, name: string) {
  const [resolved, setResolved] = React.useState<{ org: string; name: string; to: string }>();
  React.useEffect(() => {
    let cancelled = false;
    fetchBenchmarks(org).then(
      (entries) => {
        const entry = entries.find((item) => item.name === name);
        if (!cancelled && entry)
          setResolved({ org, name, to: entry.ref === PRIVATE_IMPORT_REF ? "/custom" : "/public" });
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [org, name]);
  // Keep the breadcrumb as text until we know which list owns this dataset.
  return {
    label: "Harbor Benchmarks",
    ...(resolved?.org === org && resolved.name === name ? { to: resolved.to } : {}),
  };
}
