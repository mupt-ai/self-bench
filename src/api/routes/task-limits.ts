import type { IncomingMessage, ServerResponse } from "node:http";
import { parse } from "smol-toml";
import { z } from "zod";
import type { ArtifactStore } from "../../artifacts/index.js";
import { readTaskToml } from "../../artifacts/task-toml.js";
import {
  MAX_LIMIT_EDITS,
  MAX_LIMIT_READS,
  type TaskLimitChanges,
  type TaskLimitsReply,
  type TaskLimitsResult,
  taskLimitChangesSchema,
} from "../../contracts/task-limits.js";
import type { RepoStore } from "../../db/repos.js";
import type { TaskRecord, TaskStore } from "../../db/tasks.js";
import type { User, UserStore } from "../../db/users.js";
import { limitsOf, tomlWithLimits } from "../../harnesses/harbor/task-limits.js";
import { track } from "../../lib/telemetry/posthog.js";
import { errorMessage } from "../../lib/util.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import { connectedRepo } from "./connected-repo.js";

const route =
  /^\/api\/orgs\/([A-Za-z0-9_.-]+)\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/task-limits$/;
/** Bundles read at once. */
const READERS = 6;

const taskSchema = z.strictObject({ runId: z.string().max(200), taskId: z.string().max(200) });
const editSchema = z.strictObject({
  tasks: z.array(taskSchema).min(1).max(MAX_LIMIT_EDITS),
  limits: taskLimitChangesSchema,
});
type TaskRef = z.infer<typeof taskSchema>;

export interface TaskLimitRoutesOptions {
  readonly users: UserStore;
  readonly repos: Pick<RepoStore, "find">;
  readonly tasks: Pick<TaskStore, "listForRepo" | "setLimits">;
  readonly artifacts: ArtifactStore;
  readonly publicUrl: string;
}

/** Only a finished task has a task.toml to say its limits. */
const finished = (task: TaskRecord | undefined): task is TaskRecord & { bundleKey: string } =>
  !!task?.bundleKey && task.pipelineStatus === "accepted";
const UNFINISHED = "Only a finished task has limits";

/**
 * `GET …/repos/<owner>/<name>/task-limits?task=<run>/<task>` (repeated) answers what each task runs
 * with and its task.toml; `PATCH` with `{ tasks, limits }` changes the limits it names on every
 * task it names, and answers for each. A change keeps a task's version, approval and results. Runs
 * already started keep the limits they started with; new runs and re-grades use the new ones.
 */
export async function taskLimitsRoute(
  options: TaskLimitRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
): Promise<boolean> {
  const match = route.exec(url.pathname);
  if (!match) return false;
  const [, org = "", owner, name] = match;
  const connected = await connectedRepo(options, user, org, `${owner}/${name}`, response);
  if (!connected) return true;
  response.setHeader("cache-control", "no-store");
  const { repo, tenant } = connected;
  const listed = async () =>
    new Map((await options.tasks.listForRepo(repo.id)).map((task) => [refKey(task), task]));
  if (request.method === "GET") {
    if (url.searchParams.get("finished") === "true") {
      const tasks = (await options.tasks.listForRepo(repo.id))
        .filter((t) => t.pipelineStatus === "accepted")
        .map(({ runId, taskId }) => ({ runId, taskId }));
      sendJson(response, 200, { tasks });
      return true;
    }
    const refs = url.searchParams.getAll("task").map(refOf);
    if (refs.length === 0 || refs.length > MAX_LIMIT_READS || refs.includes(undefined)) {
      sendJson(response, 400, {
        error: `Name 1 to ${MAX_LIMIT_READS} tasks as ?task=RUN_ID/TASK_ID`,
      });
      return true;
    }
    const tasks = await listed();
    const read = (ref: TaskRef) => currentLimits(options.artifacts, ref, tasks.get(refKey(ref)));
    sendJson(response, 200, { tasks: await inTurn(refs as TaskRef[], read) });
    return true;
  }
  if (request.method !== "PATCH") {
    sendJson(response, 405, { error: "Method not allowed" });
    return true;
  }
  if (!trustedMutation(request, options.publicUrl, user)) {
    sendJson(response, 403, { error: "Same-origin JSON request required" });
    return true;
  }
  let edit: z.infer<typeof editSchema>;
  try {
    edit = editSchema.parse(JSON.parse((await readBody(request, 1024 * 1024)).toString("utf8")));
  } catch (error) {
    if (!(error instanceof z.ZodError) && !(error instanceof SyntaxError)) throw error;
    const issue = error instanceof z.ZodError ? error.issues[0] : undefined;
    sendJson(response, 400, {
      error: issue ? `${issue.path.join(".")}: ${issue.message}`.replace(/^: /, "") : "Send JSON",
    });
    return true;
  }
  const tasks = await listed();
  const found = edit.tasks.map((ref) => tasks.get(refKey(ref)));
  const ids = found.flatMap((task) => (finished(task) ? [task.id] : []));
  const changed = new Set(
    await options.tasks.setLimits(repo.id, ids, edit.limits as TaskLimitChanges),
  );
  const results = edit.tasks.map((ref, index): TaskLimitsResult => {
    const task = found[index];
    if (!task) return { ...ref, error: "Task not found" };
    return changed.has(task.id) ? { ...ref, changed: true } : { ...ref, error: UNFINISHED };
  });
  track(
    user,
    "task limits changed",
    { tasks: changed.size, limits: Object.keys(edit.limits).join(" ") },
    tenant,
  );
  sendJson(response, 200, { tasks: results });
  return true;
}

const refKey = ({ runId, taskId }: TaskRef) => `${runId}/${taskId}`;

function refOf(value: string): TaskRef | undefined {
  const at = value.indexOf("/");
  if (at < 1 || at === value.length - 1) return undefined;
  return { runId: value.slice(0, at), taskId: value.slice(at + 1) };
}

async function currentLimits(
  artifacts: ArtifactStore,
  ref: TaskRef,
  task: TaskRecord | undefined,
): Promise<TaskLimitsReply> {
  if (!task) return { ...ref, error: "Task not found" };
  if (!finished(task)) return { ...ref, error: UNFINISHED };
  try {
    const text = await readTaskToml(artifacts, task.bundleKey);
    if (text === undefined) return { ...ref, error: "Its bundle has no task.toml" };
    const config = parse(text) as Record<string, unknown>;
    const limits = limitsOf(config, task.limits);
    const tenths = (minutes: number) => Math.round(minutes * 10) / 10;
    return {
      ...ref,
      limits: {
        ...limits,
        agentMinutes: tenths(limits.agentMinutes),
        testMinutes: tenths(limits.testMinutes),
      },
      toml: tomlWithLimits(text, task.limits),
    };
  } catch (error) {
    return { ...ref, error: `Its task.toml can't be read: ${errorMessage(error)}` };
  }
}

/** `each` over `items`, a few at once, answers in order. */
async function inTurn<Item, Result>(
  items: readonly Item[],
  each: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const results: Result[] = [];
  const queue = items.entries();
  await Promise.all(
    Array.from({ length: READERS }, async () => {
      for (const [index, item] of queue) results[index] = await each(item);
    }),
  );
  return results;
}
