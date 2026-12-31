import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { Link, useLocation, useParams } from "react-router";
import { evaluationTaskKey } from "../../../src/contracts/evaluation";
import { fetchConnectedRepos, repoPath } from "../../shared/api/client";
import { buttonStyles, EmptyState, Notice, PageFrame, PageHeader } from "../../shared/ui/ui";
import { BatchProvider } from "../batches/BatchProvider";
import { EvaluationPage } from "../evaluation/EvaluationPage";
import { useRepoRuns } from "../evaluation/RepoRuns";
import { DocsContext, useEvaluationScope } from "../evaluation/useEvaluationScope";
import { TaskPage } from "../pages/TaskPage";
import { ScopeLayout } from "../shell/ScopeLayout";
import { useOrg } from "../shell/SiteLayout";
import { DocsComparison } from "./DocsComparison";
import { docsBatches } from "./docs-batches";
import { useDocsTasks } from "./Tasks";

const TaskContext = createContext<ReturnType<typeof useDocsTasks> | null>(null);
export function useDocsData() {
  const data = useContext(TaskContext);
  if (!data) throw new Error("Missing Documentation Review dataset");
  return data;
}

export function DocsLayout() {
  const { owner, name } = useParams();
  const { org } = useOrg();
  const repo = `${owner}/${name}`;
  return <ConnectedDocs key={`${org.login}/${repo}`} org={org.login} repo={repo} />;
}

function ConnectedDocs({ org, repo }: { org: string; repo: string }) {
  const { taskId } = useParams();
  const [dataset, setDataset] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    fetchConnectedRepos(org).then(
      (repos) => {
        if (!active) return;
        const match = repos.find(
          (r) =>
            r.kind === "github" && r.docsCheck && r.fullName.toLowerCase() === repo.toLowerCase(),
        );
        if (match?.docsDataset) setDataset(match.docsDataset);
        else setError("Repository not connected.");
      },
      (cause: Error) => {
        if (active) setError(cause.message);
      },
    );
    return () => {
      active = false;
    };
  }, [org, repo]);
  if (error)
    return (
      <PageFrame>
        <Notice>
          {error}
          <Link to="/docs-checks">Back to Documentation Review</Link>
        </Notice>
      </PageFrame>
    );
  if (!dataset)
    return (
      <PageFrame>
        <p role="status">Loading repository…</p>
      </PageFrame>
    );
  if (taskId)
    return (
      <DocsContext.Provider value={dataset}>
        <TaskPage />
      </DocsContext.Provider>
    );
  return <DocsScope org={org} dataset={dataset} />;
}

export function DocsScope({ org, dataset }: { org: string; dataset: string }) {
  const data = useDocsTasks(org, dataset);
  return (
    <DocsContext.Provider value={dataset}>
      <TaskContext.Provider value={data}>
        <DocsBatchScope data={data} />
      </TaskContext.Provider>
    </DocsContext.Provider>
  );
}

/** Batches are shared by the Dataset, History and each batch's page, as a repository's are. */
function DocsBatchScope({ data }: { data: ReturnType<typeof useDocsTasks> }) {
  const { org } = useOrg();
  const { pages, label } = useEvaluationScope();
  const { search } = useLocation();
  const { tasks, loaded, error } = data;
  const source = useMemo(
    () =>
      docsBatches({
        base: `${repoPath(org.login, label)}/docs-suggestions`,
        pages,
        label,
        search,
        data: { tasks, loaded, error },
      }),
    [org.login, label, pages, search, tasks, loaded, error],
  );
  return (
    <BatchProvider source={source}>
      <ScopeLayout runsEnabled={data.exists} />
    </BatchProvider>
  );
}

export function DocsResults() {
  const data = useDocsData();
  const { pages } = useEvaluationScope();
  const { runs } = useRepoRuns();
  if (data.exists)
    return (
      <EvaluationPage>
        <DocsComparison
          runs={runs}
          titles={
            new Map(
              data.tasks.flatMap((task) =>
                task.title ? [[evaluationTaskKey(task.runId, task.taskId), task.title]] : [],
              ),
            )
          }
        />
      </EvaluationPage>
    );
  return (
    <>
      <PageHeader title="Results" />
      {data.error ? (
        <Notice>{data.error}</Notice>
      ) : data.loaded ? (
        <EmptyState
          title="No Runs Yet"
          action={
            <Link className={buttonStyles.primary} to={`${pages}/add-task`}>
              Add Custom Task
            </Link>
          }
        >
          Create a task before running your first documentation review.
        </EmptyState>
      ) : (
        <p role="status">Loading results…</p>
      )}
    </>
  );
}
