import React from "react";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "../primitives/Dialog";
import { CardGridSkeleton } from "../primitives/LoadingSkeleton";
import { Button, Notice, PageFrame, PageHeader } from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { useOrg } from "../shell/SiteLayout";
import {
  addBenchmark,
  type Benchmark,
  fetchBenchmarks,
  fetchRegistryDatasets,
  importBenchmark,
  type RegistryDataset,
  removeBenchmark,
} from "./api";
import { BenchmarkList } from "./BenchmarkList";

/** How often boxes being added refresh. */
const POLL_MS = 3000;
const isAdding = (benchmark: Benchmark) => benchmark.status === "adding";

type Benchmarks = { status: "loading" } | { status: "ok"; benchmarks: Benchmark[] };

/** The org's benchmarks: Harbor registry datasets it runs models on, apart from its repositories. */
export function BenchmarksPage() {
  const { org } = useOrg();
  return <WorkspaceBenchmarks key={org.login} org={org} />;
}

function WorkspaceBenchmarks({ org }: { org: { login: string } }) {
  const [showImport, setShowImport] = React.useState(false);
  const titleId = React.useId();
  const choose = React.useRef<HTMLButtonElement>(null);
  const closeImport = () => setShowImport(false);
  const picker = React.useRef<HTMLInputElement>(null);
  const [progress, setProgress] = React.useState<number>();
  useDocumentTitle(`Harbor Benchmarks · ${org.login}`);
  const [benchmarks, setBenchmarks] = React.useState<Benchmarks>({ status: "loading" });
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => {
    let cancelled = false;
    setBenchmarks({ status: "loading" });
    fetchBenchmarks(org.login).then(
      (found) => !cancelled && setBenchmarks({ status: "ok", benchmarks: found }),
      (cause: Error) => !cancelled && setError(cause.message),
    );
    return () => {
      cancelled = true;
    };
  }, [org.login]);
  // While a worker adds a dataset, its box refreshes until it is ready or says why it failed.
  const adding = benchmarks.status === "ok" && benchmarks.benchmarks.some(isAdding);
  React.useEffect(() => {
    if (!adding) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      fetchBenchmarks(org.login).then(
        (found) => !cancelled && setBenchmarks({ status: "ok", benchmarks: found }),
        () => {},
      );
    }, POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [adding, org.login]);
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
  const add = async (reference: string) => remember(await addBenchmark(org.login, reference));
  const upload = async (file: File) => {
    setProgress(0);
    setError(null);
    try {
      remember(await importBenchmark(org.login, file, setProgress));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Import failed");
    } finally {
      setProgress(undefined);
    }
  };
  const remember = (benchmark: Benchmark) => {
    setBenchmarks((current) =>
      current.status === "ok"
        ? {
            status: "ok",
            benchmarks: current.benchmarks.some((entry) => entry.name === benchmark.name)
              ? current.benchmarks.map((entry) =>
                  entry.name === benchmark.name ? benchmark : entry,
                )
              : [...current.benchmarks, benchmark],
          }
        : current,
    );
  };
  const remove = (benchmark: Benchmark) => {
    if (!window.confirm(`Remove ${benchmark.name}? Its runs stop showing here.`)) return;
    removeBenchmark(org.login, benchmark.name).then(
      () =>
        setBenchmarks((current) =>
          current.status === "ok"
            ? {
                status: "ok",
                benchmarks: current.benchmarks.filter((entry) => entry.name !== benchmark.name),
              }
            : current,
        ),
      (cause: Error) => setError(cause.message),
    );
  };
  return (
    <PageFrame>
      <PageHeader
        title="Harbor Benchmarks"
        description="Run models on private datasets or public datasets from Harbor's registry."
      >
        <Button
          disabled={progress !== undefined || benchmarks.status !== "ok"}
          aria-haspopup="dialog"
          onClick={() => setShowImport(true)}
        >
          {progress !== undefined ? `Importing… ${progress}%` : "Import Private Dataset"}
        </Button>
      </PageHeader>
      {showImport && (
        <Dialog
          size="small"
          initialFocus={choose}
          onDismiss={closeImport}
          aria-labelledby={titleId}
        >
          <DialogHeader title="Import Private Dataset" titleId={titleId} onClose={closeImport} />
          <DialogBody>
            <p className="text-sm leading-6 text-muted-foreground">
              Choose a <code>.tar.gz</code> or <code>.tgz</code> archive up to 2 GiB. Put{" "}
              <code>dataset.toml</code> and one folder per task at the root of the archive.
            </p>
            <p className="text-sm">Only members of this workspace can access the dataset.</p>
          </DialogBody>
          <input
            hidden
            ref={picker}
            type="file"
            accept=".tar.gz,.tgz"
            aria-label="Harbor Dataset Archive"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (!file) return;
              closeImport();
              void upload(file);
            }}
          />
          <DialogFooter>
            <Button onClick={closeImport}>Cancel</Button>
            <Button ref={choose} variant="primary" onClick={() => picker.current?.click()}>
              Choose Archive
            </Button>
          </DialogFooter>
        </Dialog>
      )}
      {error && <Notice className="mb-4">{error}</Notice>}
      {benchmarks.status === "loading" && !error && <CardGridSkeleton label="Loading Benchmarks" />}
      {benchmarks.status === "ok" && (
        <BenchmarkList
          benchmarks={benchmarks.benchmarks}
          onAdd={add}
          onRemove={remove}
          loadRegistry={loadRegistry}
        />
      )}
    </PageFrame>
  );
}
