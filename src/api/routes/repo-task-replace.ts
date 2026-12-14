import type { IncomingMessage, ServerResponse } from "node:http";
import type { EvaluationScope } from "../../contracts/evaluation-scope.js";
import type { ConnectedRepo } from "../../db/repos.js";
import { runnable } from "../../db/task-record.js";
import type { User } from "../../db/users.js";
import { replaceBuiltTask } from "../../evaluation/benchmarks/replace-task.js";
import { dropWarning, scoredResults } from "../../evaluation/trials/replaced.js";
import { copyTaskSource } from "../../generation/tasks/scenario-start.js";
import { HttpError } from "../../lib/http-error.js";
import { receiveBenchmark } from "./benchmark-upload.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";
import { openOrgScope, type Reply, unfinishedRuns } from "./org-scope.js";
import { taskItem } from "./tasks.js";

const route =
  /^\/api\/orgs\/([A-Za-z0-9_.-]+)\/repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/tasks\/([a-z0-9][a-z0-9-]{2,62})\/([A-Za-z0-9][A-Za-z0-9._-]*)$/;

/**
 * `PUT …/repos/<owner>/<name>/tasks/<run>/<task>`: one approved task of a custom benchmark or a
 * connected repository replaced by an uploaded .tar.gz, received in the import's chunks (202 until
 * the last one). Registry datasets are never repositories, so none can be reached here. The old
 * version's results leave current results, so a task with scored results needs `dropResults=true`.
 */
export async function repoTaskReplaceRoute(
  options: EvaluationRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
): Promise<boolean> {
  const match = route.exec(url.pathname);
  if (!match || request.method !== "PUT") return false;
  const [, login = "", fullName = "", runId = "", taskId = ""] = match;
  const opened = await openOrgScope(options, request, response, user, login, true);
  if ("sent" in opened) return true;
  const { tenant, send } = opened;
  const repo = await options.repos.find(tenant.id, fullName);
  if (!repo) return send([404, { error: "Repository is not connected here" }]);
  return send(await replace(options, request, url, repo, { runId, taskId }, user));
}

async function replace(
  options: EvaluationRoutesOptions,
  request: IncomingMessage,
  url: URL,
  repo: ConnectedRepo,
  { runId, taskId }: { runId: string; taskId: string },
  user: User,
): Promise<Reply> {
  const { tasks, artifacts } = options;
  const task = await tasks.find(repo.id, runId, taskId);
  if (!task) return [404, { error: "Task not found" }];
  if (!runnable(task)) return [409, { error: "Only an approved task can be replaced" }];
  if (request.headers["content-type"] !== "application/gzip")
    return [415, { error: "Choose a .tar.gz task" }];
  const scopes = await scopesOf(options, repo);
  if (await busy(options, scopes))
    return [409, { error: "Cancel this benchmark's unfinished runs before replacing a task" }];
  if ((await tasks.variants.runningChecks(repo.id, { parentId: task.id })).length)
    return [409, { error: "Wait for this task's environment checks before replacing it" }];
  const warning = await dropWarning(url, () => scoredResults(artifacts, scopes, task));
  if (warning) return warning;
  try {
    const upload = await receiveBenchmark(request, repo.orgId, user.id, artifacts);
    if (!upload) return [202, { pending: true }];
    const env = options.env ?? process.env;
    const replaced = await replaceBuiltTask(upload, artifacts, repo, task, env, async (version) => {
      await copyTaskSource(artifacts, task, version.runId);
      return tasks.replace(task.id, { ...version, userId: user.id });
    });
    const row = await tasks.find(repo.id, replaced.runId, taskId);
    return [200, { ...(row ? { task: taskItem(row) } : {}), digest: replaced.digest }];
  } catch (error) {
    if (error instanceof HttpError) return [error.status, { error: error.message }];
    throw error;
  }
}

/** The repository's scope, and each group it is in, which runs its tasks too. */
async function scopesOf(
  options: EvaluationRoutesOptions,
  repo: ConnectedRepo,
): Promise<EvaluationScope[]> {
  const { githubId } = repo;
  const groups = githubId === null ? [] : ((await options.groups?.list(repo.orgId)) ?? []);
  return [
    { repoId: repo.id },
    ...groups
      .filter((group) => githubId !== null && group.repositoryIds.includes(githubId))
      .map((group) => ({ groupId: group.id })),
  ];
}

/** Whether any of the scopes has unfinished runs. */
async function busy(
  options: EvaluationRoutesOptions,
  scopes: readonly EvaluationScope[],
): Promise<boolean> {
  for (const scope of scopes) if (await unfinishedRuns(options, scope, "benchmark")) return true;
  return false;
}
