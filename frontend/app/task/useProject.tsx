import React from "react";
import { FileTree } from "../../shared/components/FileTree";
import { FileViewer, type OpenFile } from "../../shared/components/FileViewer";
import { notice, tabList, tab as viewerTab } from "../../shared/components/viewer-ui";
import type { TaskFiles } from "../../shared/lib/types";
import { InfoTooltip } from "../../shared/ui/tooltip";
import type { TaskSource } from "../sources/types";
import { draftProject, projectKind, solutionChanges } from "./project";

/**
 * The project the agent starts with, for the task page's Project tab: its file tree, the open
 * file, and what the reference solution does to it. Null when the task has no project to show.
 * Nothing is fetched until the tab is wanted.
 */
export function useProject({
  source,
  bundleKey,
  files,
  goldPatch,
  wanted,
}: {
  source: TaskSource;
  bundleKey: string | null;
  files: TaskFiles | null;
  goldPatch: string | undefined;
  wanted: boolean;
}): { tree: React.ReactNode; view: React.ReactNode } | null {
  const found = files ? projectKind(files) : null;
  const kind = found === "compiled" && !(bundleKey && source.loadProject) ? null : found;
  const key = bundleKey ?? files?.taskId ?? "";
  const [fetched, setFetched] = React.useState<{
    key: string;
    files?: TaskFiles;
    error?: string;
  }>();
  const [retry, setRetry] = React.useState(0);
  // The open file, and whether it shows the solution's change to it or how it starts.
  const [opened, setOpened] = React.useState<{ key: string; path: string }>();
  const [starting, setStarting] = React.useState(false);

  const have = fetched?.key === key && !!fetched.files;

  // biome-ignore lint/correctness/useExhaustiveDependencies: retry repeats the same request.
  React.useEffect(() => {
    // A status poll hands in a new source; the project of the same bundle is not read again.
    if (!wanted || have || kind !== "compiled" || !bundleKey) return;
    let cancelled = false;
    source.loadProject?.(bundleKey).then(
      (loaded) => {
        if (!cancelled) setFetched({ key: bundleKey, files: loaded });
      },
      (cause: unknown) => {
        const error = cause instanceof Error ? cause.message : String(cause);
        if (!cancelled) setFetched({ key: bundleKey, error });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [wanted, have, kind, bundleKey, source, retry]);

  const draft = React.useMemo(
    () => (kind === "draft" && files ? draftProject(files) : undefined),
    [kind, files],
  );
  const current = fetched?.key === key ? fetched : undefined;
  const project = draft ?? current?.files;
  const changes = React.useMemo(() => solutionChanges(goldPatch), [goldPatch]);
  // Files the solution adds are not there at the start, so they are listed apart.
  const added = React.useMemo(() => {
    if (!project) return [];
    const starts = new Set(project.files.map((file) => file.path));
    return [...changes.keys()]
      .filter((path) => !starts.has(path))
      .map((path) => ({ path, sizeBytes: 0, text: "" }));
  }, [project, changes]);
  const entries = React.useMemo(() => [...(project?.files ?? []), ...added], [project, added]);
  const marks = React.useMemo(
    () =>
      new Map(
        [...changes].map(([path, change]) => [
          path,
          // Their list's heading says it.
          change.label === "Added" ? "" : `${change.label} by Solution`,
        ]),
      ),
    [changes],
  );

  if (!kind) return null;

  const path =
    (opened?.key === key ? opened.path : undefined) ??
    (
      entries.find((file) => /^readme(\.md)?$/i.test(file.path)) ??
      entries.find((file) => changes.has(file.path)) ??
      entries.find((file) => file.text !== undefined) ??
      entries[0]
    )?.path;
  const entry = entries.find((file) => file.path === path);
  const change = path ? changes.get(path) : undefined;
  const isNew = change?.label === "Added";
  const showChange = !!change && (isNew || !starting);
  const file: OpenFile | null = !entry
    ? null
    : showChange
      ? { path: entry.path, sizeBytes: change.patch.length, text: change.patch, diff: true }
      : entry;

  const error = current?.error;
  const status = error ? (
    <p className={`${notice} !text-destructive`}>
      {error}{" "}
      <button type="button" className="underline" onClick={() => setRetry((n) => n + 1)}>
        Try Again
      </button>
    </p>
  ) : !project ? (
    <p className={notice}>Loading project…</p>
  ) : null;

  const viewer = (
    <FileViewer
      key={`${path}:${showChange}`}
      file={file}
      binary={<p className="px-4 py-3 text-muted-foreground">Binary or large file, not shown.</p>}
    />
  );

  const open = (next: string) => {
    setOpened({ key, path: next });
    setStarting(false);
  };

  return {
    tree: (
      <>
        <div className="flex h-11 shrink-0 items-center gap-2.5 border-b border-border px-4">
          <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            Starting Files
            <InfoTooltip label="The files the agent starts with. The reference solution is one correct answer; an agent's own may differ." />
          </span>
          {project && (
            <span className="text-xs text-faint tabular-nums">{project.files.length}</span>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          {project && (
            <FileTree files={project.files} marks={marks} current={path ?? null} onOpen={open} />
          )}
          {added.length > 0 && (
            <section aria-label="Added by Solution">
              <h2 className="border-y border-border px-4 py-3 text-xs font-medium text-muted-foreground">
                Added by Solution
              </h2>
              <FileTree files={added} marks={marks} current={path ?? null} onOpen={open} />
            </section>
          )}
        </div>
      </>
    ),
    view:
      status ??
      (change && !isNew ? (
        <div className="grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)]">
          <div className={tabList}>
            {[false, true].map((start) => (
              <button
                key={String(start)}
                type="button"
                className={viewerTab}
                aria-pressed={starting === start}
                onClick={() => setStarting(start)}
              >
                {start ? "Starting File" : "Solution Change"}
              </button>
            ))}
          </div>
          {viewer}
        </div>
      ) : (
        viewer
      )),
  };
}
