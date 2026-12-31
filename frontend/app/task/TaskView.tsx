import React from "react";
import { FileTree } from "../../shared/components/FileTree";
import { FileViewer, type OpenFile } from "../../shared/components/FileViewer";
import { notice, tabList, tab as viewerTab } from "../../shared/components/viewer-ui";
import { buildTaskModel, firstFile } from "../../shared/lib/task-model";
import type { TaskFiles, TaskRow } from "../../shared/lib/types";
import { AgentWorkSheet } from "../sheets/AgentWorkSheet";
import { EnvironmentSheet } from "../sheets/EnvironmentSheet";
import type { TaskSource } from "../sources/types";
import { useFeedbackRequest } from "./feedback-link";
import { useProject } from "./useProject";

type Tab = "file" | "project" | "environment" | "pipeline" | "feedback" | "evidence";

/**
 * The file review: bundle tree on the left, file / environment / pipeline on the right, and
 * feedback where the page can revise the task. A task with `evidence` has nothing to run: it shows
 * its files and that evidence, loaded straight from the source.
 */
export function TaskView({
  source,
  row,
  feedback,
  evidence,
}: {
  source: TaskSource;
  row: TaskRow;
  feedback?: React.ReactNode;
  evidence?: React.ReactNode;
}) {
  const [files, setFiles] = React.useState<TaskFiles | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const { asked, visit } = useFeedbackRequest();
  const review = !!evidence;
  const [retry, setRetry] = React.useState(0);
  const canFeedback = !!feedback;
  const [tab, setTab] = React.useState<Tab>(asked && canFeedback ? "feedback" : "file");
  // Give Feedback (or a link from Results) asks for the tab while the page is open, too.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each visit asks again.
  React.useEffect(() => {
    if (asked && canFeedback) setTab("feedback");
  }, [asked, canFeedback, visit]);
  const [openFile, setOpenFile] = React.useState<OpenFile | null>(null);
  // The page hands in a new source on every status poll; the bundle is re-read only when it changes.
  const loadedKey = React.useRef<string | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: retry repeats the same file request.
  React.useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        if (review) {
          setError(null);
          const loaded = await source.loadFiles(row.id);
          if (!cancelled) setFiles(loaded);
          return;
        }
        const found = await source.artifacts?.(row.id);
        if (cancelled) return;
        const first = found?.bundles[0];
        if (first && source.loadBundle) {
          if (first.key === loadedKey.current) return;
          const loaded = await source.loadBundle(first.key);
          if (cancelled) return;
          loadedKey.current = first.key;
          setFiles(loaded);
        } else {
          loadedKey.current = null;
          setFiles({ taskId: row.id, files: [] });
          // Each status poll re-reads the artifacts; only the empty File tab moves to Pipeline,
          // so a tab the person opened stays open.
          setTab((current) => (current === "file" ? "pipeline" : current));
        }
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [source, row.id, review, retry]);

  const model = React.useMemo(() => (files ? buildTaskModel(files) : null), [files]);

  React.useEffect(() => {
    if (!files || openFile || tab !== "file") return;
    const first = firstFile(files.files);
    if (first) {
      setOpenFile({
        path: first.path,
        sizeBytes: first.sizeBytes,
        ...(first.text !== undefined ? { text: first.text } : {}),
      });
    }
  }, [files, openFile, tab]);

  const project = useProject({
    source,
    bundleKey: loadedKey.current,
    files,
    goldPatch: model?.goldPatch,
    wanted: tab === "project",
  });
  // The next task in the queue may have no project to stay on.
  const shown = tab === "project" && !project ? "file" : tab;

  const openPath = (path: string) => {
    const entry = model?.byPath.get(path);
    setOpenFile(
      entry
        ? {
            path,
            sizeBytes: entry.sizeBytes,
            ...(entry.text !== undefined ? { text: entry.text } : {}),
          }
        : { path, error: "file not in this bundle" },
    );
    setTab("file");
  };

  const tabs: [Tab, string][] = [
    ["file", openFile ? `File · ${openFile.path.split("/").pop()}` : "File"],
    ...(review
      ? ([["evidence", "Evidence"]] as [Tab, string][])
      : ([
          ...(project ? [["project", "Project"]] : []),
          ["environment", "Environment"],
          ["pipeline", "Pipeline"],
          ...(feedback ? [["feedback", "Feedback"]] : []),
        ] as [Tab, string][])),
  ];

  return (
    <div className="grid min-h-0 min-w-0 grid-cols-1 grid-rows-[140px_minmax(0,1fr)] md:grid-cols-[240px_minmax(0,1fr)] md:grid-rows-1">
      <aside
        className="flex min-h-0 flex-col border-r border-b border-border bg-background md:border-b-0"
        aria-label="Files"
      >
        {shown === "project" && project ? (
          project.tree
        ) : (
          <>
            <div className="flex h-11 shrink-0 items-center gap-2.5 border-b border-border px-4">
              <span className="text-xs font-medium text-muted-foreground">Files</span>
              {files && (
                <span className="text-xs text-faint tabular-nums">{files.files.length}</span>
              )}
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              {files ? (
                files.files.length === 0 ? (
                  <p className={notice}>No files available yet.</p>
                ) : (
                  <FileTree
                    files={files.files}
                    current={openFile?.path ?? null}
                    onOpen={openPath}
                  />
                )
              ) : error ? (
                <p className={`${notice} !text-destructive`}>{error}</p>
              ) : (
                <p className={notice}>Loading files…</p>
              )}
            </div>
          </>
        )}
      </aside>
      <section className="grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)]">
        <div
          className={`${tabList} min-w-0 overflow-x-auto whitespace-nowrap [&_button]:shrink-0`}
          role="tablist"
        >
          {tabs.map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              className={viewerTab}
              aria-selected={shown === key}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
        {shown === "project" && project ? (
          project.view
        ) : shown === "feedback" && feedback ? (
          feedback
        ) : shown === "evidence" ? (
          <div className="min-h-0 overflow-auto">{evidence}</div>
        ) : error && shown !== "pipeline" ? (
          <p className={`${notice} !text-destructive`}>
            {error}{" "}
            {review && (
              <button type="button" className="underline" onClick={() => setRetry((n) => n + 1)}>
                Try Again
              </button>
            )}
          </p>
        ) : shown === "pipeline" ? (
          <AgentWorkSheet source={source} row={row} />
        ) : shown === "file" ? (
          <FileViewer
            key={openFile?.path ?? ""}
            file={openFile}
            videoUrl={
              openFile &&
              loadedKey.current &&
              /\.(mp4|webm)$/i.test(openFile.path) &&
              (openFile.sizeBytes ?? 0) > 0 &&
              (openFile.sizeBytes ?? 0) <= 16 * 1024 * 1024
                ? source.bundleVideoUrl?.(loadedKey.current, openFile.path)
                : undefined
            }
          />
        ) : !model ? (
          <p className={notice}>Loading files…</p>
        ) : (
          <EnvironmentSheet model={model} onOpenFile={openPath} />
        )}
      </section>
    </div>
  );
}
