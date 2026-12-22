import React from "react";
import { useParams } from "react-router";
import type { TaskSource } from "../../sources/types";
import type { CandidateArtifacts } from "../../types";
import { publicPagePath } from "../paths";
import { pageGutter } from "../primitives/layout";
import { InfoTooltip } from "../primitives/tooltip";
import { Breadcrumbs } from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { useOrg } from "../shell/SiteLayout";
import { TaskView } from "../task/TaskView";
import { benchmarkTaskFiles, benchmarkVideoUrl } from "./api";
import { useBenchmarkParent } from "./useBenchmarks";

/**
 * One benchmark task in the repository task view: its files as frozen when the benchmark was
 * added. A registry task has no generation pipeline or review, so there is nothing to approve.
 */
export function BenchmarkTaskPage() {
  const { org } = useOrg();
  const { owner = "", name = "", "*": taskId = "" } = useParams();
  const fullName = `${owner}/${name}`;
  const parent = useBenchmarkParent(org.login, fullName);
  useDocumentTitle(`${taskId} · ${fullName} · SelfBench`);
  const source = React.useMemo(
    () => benchmarkTaskSource(org.login, fullName, taskId),
    [org.login, fullName, taskId],
  );
  return (
    <div className="grid h-full min-h-0 min-w-0 flex-none grid-cols-1 grid-rows-[auto_minmax(0,1fr)] overflow-hidden">
      <header className={`border-b border-border bg-background py-5 ${pageGutter}`}>
        <Breadcrumbs
          items={[
            { label: "Harbor Benchmarks", to: parent },
            { label: fullName, to: publicPagePath(fullName), mono: true },
            { label: "Task" },
          ]}
        />
        <div className="flex min-w-0 items-center gap-1.5">
          <h1 className="min-w-0 font-mono text-xl leading-7 font-medium wrap-anywhere">
            {taskId}
          </h1>
          <InfoTooltip label="Frozen when the benchmark was added." />
        </div>
      </header>
      <TaskView key={taskId} source={source} row={{ id: taskId, name: taskId }} />
    </div>
  );
}

/** The task view's source for a benchmark task: one bundle, and no pipeline to show. */
function benchmarkTaskSource(org: string, fullName: string, taskId: string): TaskSource {
  const files = () => benchmarkTaskFiles(org, fullName, taskId);
  const artifacts = async (): Promise<CandidateArtifacts> => ({
    runId: fullName,
    taskId,
    candidateId: taskId,
    groups: {} as CandidateArtifacts["groups"],
    bundles: [{ key: taskId, sizeBytes: 0, stage: "verify" }],
    agents: [],
  });
  return {
    kind: "run",
    label: fullName,
    rows: [{ id: taskId, name: taskId }],
    artifacts,
    loadBundle: files,
    bundleVideoUrl: (_, path) => benchmarkVideoUrl(org, fullName, taskId, path),
    loadFiles: files,
  };
}
