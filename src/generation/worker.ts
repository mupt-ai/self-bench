import { reviewRunAccessClient } from "../code-review/run/access-client.js";
import { reviewRunActivities } from "../code-review/run/activities.js";
import { createBatchStore } from "../db/batches.js";
import { createReviewRunJobs } from "../db/review-run-jobs.js";
import { createRunStore } from "../db/runs.js";
import { createTaskStore } from "../db/tasks.js";
import { createUsageStore } from "../db/usage.js";
import { gatewayDependencies } from "../gateway/serve.js";
import type { WorkerActivitiesByQueue, WorkerContext } from "../temporal/worker-context.js";
import { createBatchActivities } from "./batches/activities.js";
import { taskImageBuilder } from "./images/builder.js";
import { createActivities } from "./pipeline/activities.js";
import { reviewDatasetActivities } from "./review/activities.js";
import { reviewCallback } from "./review/callback.js";
import { suggestionActivities } from "./suggestions/activities.js";
import { createTaskActivities } from "./tasks/activities.js";
import { taskImageWorkerActivities } from "./tasks/task-images-activity.js";

/**
 * Generation's activities, by queue. Its checks (a candidate's gates, and the ones a rebuilt task
 * runs again) each host a Harbor process, so they run on its Harbor queue.
 */
export function generationWorkerActivities(context: WorkerContext): WorkerActivitiesByQueue {
  const { config, artifacts, db, vault, dariLink, sandboxApi } = context;
  // Its GitHub reads go through the API, which alone holds the member's token.
  const datasets =
    vault && sandboxApi
      ? reviewDatasetActivities({ vault, artifacts, port: reviewCallback(sandboxApi) })
      : undefined;
  const usage = vault && db ? createUsageStore(db) : undefined;
  const { verifyCompiled, ...generation } = createActivities(config, vault, usage, dariLink);
  // A rejected or deleted task's images go; the reconcile needs the task rows.
  const builder = taskImageBuilder(config.taskImages);
  // Rebuilding a task's images runs its gates again, with the credentials that checked it.
  const { taskImages, rebuilds } = taskImageWorkerActivities(
    db,
    artifacts,
    config.taskImages,
    vault && builder && sandboxApi
      ? { vault, builder, serving: { env: process.env, callback: sandboxApi } }
      : undefined,
  );
  return {
    workflows: {
      ...generation,
      ...datasets,
      ...(db &&
        vault &&
        sandboxApi &&
        reviewRunActivities({
          jobs: createReviewRunJobs(db),
          artifacts,
          gateway: gatewayDependencies(db, vault, sandboxApi.secret),
          access: reviewRunAccessClient(sandboxApi),
          stopping: context.stopping,
        })),
      ...suggestionActivities(context, usage),
      ...recordActivities(context, usage),
      ...taskImages,
    },
    harbor: { verifyCompiled, ...rebuilds },
  };
}

/** Batches and task rows need the database; candidate workflows write their rows through it. */
function recordActivities(
  { artifacts, db, vault }: WorkerContext,
  usage: ReturnType<typeof createUsageStore> | undefined,
) {
  if (!db) return {};
  const tasks = createTaskStore(db);
  const githubApiUrl = process.env.GITHUB_API_URL?.trim();
  return {
    ...createBatchActivities({
      store: createBatchStore(db),
      tasks,
      runs: createRunStore(db),
      artifacts,
      ...(githubApiUrl ? { githubApiUrl } : {}),
      ...(vault ? { vault } : {}),
      ...(usage ? { usage } : {}),
    }),
    ...createTaskActivities({ tasks, artifacts }),
  };
}
