import React from "react";
import type { BatchEntry, BatchSource, BatchView } from "./source";

export interface Batch {
  id: string;
  startedAt: string;
  /** Why its status could not be read. */
  error?: string;
  loaded: boolean;
  /** Still changing, or not known to have stopped. */
  active: boolean;
  view: BatchView;
}
interface Batches {
  source: BatchSource;
  batches: Batch[] | null;
  error: string | null;
  refreshing: boolean;
  /** Counts the refreshes that found a batch changed, so a Dataset knows to read its tasks again. */
  revision: number;
  refresh(): void;
}
const BatchContext = React.createContext<Batches | null>(null);

/** Benchmark-level polling keeps generation progress available across creation, history and Dataset. */
export function BatchProvider({
  source,
  children,
}: {
  source: BatchSource;
  children: React.ReactNode;
}) {
  const [entries, setEntries] = React.useState<BatchEntry<unknown>[] | null>(null);
  const [statuses, setStatuses] = React.useState<Record<string, unknown>>({});
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [error, setError] = React.useState<string | null>(null);
  const [refreshing, setRefreshing] = React.useState(true);
  const [revision, setRevision] = React.useState(0);
  const refreshRef = React.useRef<() => void>(() => {});
  const refresh = React.useCallback(() => refreshRef.current(), []);
  // A source is rebuilt as what it shows changes; only its key says the batches are other ones.
  const current = React.useRef(source);
  current.current = source;
  const { key } = source;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key restarts polling for another benchmark.
  React.useEffect(() => {
    let disposed = false;
    let fetching = false;
    let pending = false;
    let timer: ReturnType<typeof setTimeout>;
    const known = new Map<string, unknown>();
    const failed = new Set<string>();
    const poll = async (force = false) => {
      if (disposed) return;
      if (fetching) {
        pending ||= force;
        return;
      }
      fetching = true;
      clearTimeout(timer);
      setRefreshing(true);
      let retrySoon = false;
      let changed = false;
      const { list, status: read, active } = current.current;
      try {
        const listed = await list();
        if (disposed) return;
        setEntries(listed);
        setError(null);
        for (const entry of listed) {
          const previous = known.get(entry.id);
          if (
            entry.status === undefined &&
            !force &&
            previous !== undefined &&
            !active(previous) &&
            !failed.has(entry.id)
          )
            continue;
          try {
            const status = entry.status ?? (await read(entry.id));
            if (disposed) return;
            if (JSON.stringify(previous) !== JSON.stringify(status)) {
              changed = true;
              setStatuses((all) => ({ ...all, [entry.id]: status }));
            }
            known.set(entry.id, status);
            if (failed.delete(entry.id))
              setErrors((all) => {
                const next = { ...all };
                delete next[entry.id];
                return next;
              });
            retrySoon ||= active(status);
          } catch (cause) {
            if (disposed) return;
            retrySoon = true;
            failed.add(entry.id);
            setErrors((all) => ({
              ...all,
              [entry.id]: cause instanceof Error ? cause.message : "Could not load batch status.",
            }));
          }
        }
      } catch (cause) {
        if (!disposed) setError(cause instanceof Error ? cause.message : "Could not load batches.");
      } finally {
        fetching = false;
        if (!disposed) {
          if (changed) setRevision((value) => value + 1);
          setRefreshing(false);
          if (pending) {
            pending = false;
            void poll(true);
          } else timer = setTimeout(() => void poll(), retrySoon ? 5000 : 15000);
        }
      }
    };
    const onRefresh = () => {
      void poll(true);
    };
    refreshRef.current = onRefresh;
    window.addEventListener("focus", onRefresh);
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
      refreshRef.current = () => {};
      window.removeEventListener("focus", onRefresh);
    };
  }, [key]);
  const batches = React.useMemo(
    () =>
      entries?.map((entry): Batch => {
        const status = statuses[entry.id];
        const failure = errors[entry.id];
        return {
          id: entry.id,
          startedAt: entry.startedAt,
          ...(failure ? { error: failure } : {}),
          loaded: status !== undefined,
          active: status !== undefined ? source.active(status) : !!failure,
          view: source.view(entry, status, refresh),
        };
      }) ?? null,
    [entries, statuses, errors, source, refresh],
  );
  return (
    <BatchContext.Provider value={{ source, batches, error, refreshing, revision, refresh }}>
      {children}
    </BatchContext.Provider>
  );
}

export function useBatches() {
  const batches = React.useContext(BatchContext);
  if (!batches) throw new Error("Batches require a benchmark context");
  return batches;
}
