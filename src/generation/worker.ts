import { createBatchStore } from "../db/batches.js";
import { localGenerationStore } from "../db/local-generation.js";
import { createRunStore } from "../db/runs.js";
import { createTaskStore } from "../db/tasks.js";
import { createUsageStore } from "../db/usage.js";
import type { WorkerActivitiesByQueue, WorkerContext } from "../temporal/worker-context.js";
import { createBatchActivities } from "./batches/activities.js";
import { taskImageBuilder } from "./images/builder.js";
import { createActivities } from "./pipeline/activities.js";
import { regressionActivities } from "./regressions/activities.js";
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
  const { verifyReviewFix, ...regressions } = regressionActivities(context);
  // Its GitHub reads go through the API, which alone holds the member's token.
  const datasets =
    vault && sandboxApi
      ? reviewDatasetActivities({ vault, artifacts, port: reviewCallback(sandboxApi) })
      : undefined;
  const usage = vault && db ? createUsageStore(db) : undefined;
  const { verifyCompiled, ...generation } = createActivities(
    config,
    vault,
    usage,
    dariLink,
    db && process.env.SELFBENCH_LOCAL_GENERATION === "true" ? localGenerationStore(db) : undefined,
  );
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
      ...regressions,
      ...datasets?.workflows,
      ...suggestionActivities(context, usage),
      ...recordActivities(context, usage),
      ...taskImages,
    },
    harbor: { verifyReviewFix, verifyCompiled, ...datasets?.harbor, ...rebuilds },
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
      ...(process.env.SELFBENCH_LOCAL_GENERATION === "true"
        ? { local: localGenerationStore(db) }
        : {}),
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
