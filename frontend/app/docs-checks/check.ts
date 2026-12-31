import {
  consumerScenario,
  type Plan,
  prepare,
  type Scope,
  settings,
} from "../../../src/api/docs-checks";
import { type DocsSnapshot, docsPaths } from "../../../src/contracts/docs-checks";
import type { RunBatchDraft } from "../../../src/evaluation/batches/create";
import { fetchConnectedRepos, repoPath, requestJson, type TaskItem } from "../../shared/api/client";
import { evaluationRequestId, evaluationUrl } from "../../shared/api/evaluation";
import { createEval } from "../evals-api";
import { addScenario, type ScenarioInput } from "../generation/task-start-api";
import { submitRunBatch } from "../run/run-batch-submission";
export async function loadDocs(
  { org, repo, paths }: Pick<Scope, "org" | "repo" | "paths">,
  pr?: number,
  signal?: AbortSignal,
) {
  docsPaths(paths);
  const { snapshots, repo: canonical } = await requestJson<{
    snapshots: DocsSnapshot[];
    repo: string;
  }>(`${repoPath(org, repo)}/docs-snapshots`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ paths, pr }),
    ...(signal && { signal }),
  });
  if (snapshots.length !== (pr ? 2 : 1)) throw new Error("Could not load both sides of the check.");
  return { snapshots, repo: canonical };
}

export async function datasetExists(org: string, dataset: string) {
  return (await fetchConnectedRepos(org)).some(
    (item) => item.kind === "eval" && item.fullName === dataset,
  );
}

export async function addDocsTask(
  scope: Scope,
  exists: boolean,
  description: string,
  signal: AbortSignal,
  details?: Pick<ScenarioInput, "title" | "difficulty">,
  source?: Awaited<ReturnType<typeof loadDocs>>,
): Promise<TaskItem> {
  const { org, dataset, paths, generation } = scope;
  const {
    snapshots: [docs],
    repo,
  } = source ?? (await loadDocs(scope, undefined, signal));
  if (!docs) throw new Error("No docs found.");
  signal.throwIfAborted();
  if (!exists) {
    try {
      await createEval(org, dataset.slice("evals/".length));
    } catch (error) {
      // A concurrent first task may have created this dataset since the dialog opened.
      signal.throwIfAborted();
      if (!(await datasetExists(org, dataset))) throw error;
    }
  }
  signal.throwIfAborted();
  return addScenario(
    org,
    dataset,
    consumerScenario(repo, paths, description, docs, details),
    generation,
  );
}

export async function runCheck(
  plan: Plan,
  pr: number | undefined,
  signal: AbortSignal,
  progress: (status: string) => void,
) {
  const selection = settings(plan);
  const { snapshots } = await loadDocs(plan, pr);
  progress("Preparing task environments… Keep this page open.");
  const environments = [];
  for (const snapshot of snapshots)
    environments.push(
      await prepare(plan, snapshot, signal, (suffix, body) =>
        requestJson(
          `${repoPath(plan.org, plan.dataset)}${suffix}`,
          body === undefined
            ? undefined
            : {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
              },
        ),
      ),
    );
  signal.throwIfAborted();
  progress("Starting comparison…");
  const draft: RunBatchDraft = {
    id: evaluationRequestId(),
    ...selection,
    tasks: plan.tasks,
    environments,
    baseline: !pr,
  };
  const result = await submitRunBatch(evaluationUrl(plan.org, plan.dataset), draft);
  if (result.submissionError)
    throw new Error(
      `${result.submissionError} Resume the saved batch from Run History in Results.`,
    );
  return result;
}
