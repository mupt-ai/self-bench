import {
  LIMIT_BOUNDS,
  MAX_LIMIT_EDITS,
  MAX_LIMIT_READS,
  MAX_TASK_HOSTS,
  parseHosts,
  type TaskLimitChanges,
  type TaskLimits,
  type TaskLimitsReply,
  type TaskLimitsResult,
} from "../../contracts/task-limits.js";
import { requestJson } from "./api-client.js";
import { flag, parse, repositoryPath, taskRef, type Values } from "./args.js";
import { print } from "./output.js";

const FLAGS = {
  all: { type: "boolean", default: false },
  "dry-run": { type: "boolean", default: false },
  cpus: { type: "string" },
  "memory-gb": { type: "string" },
  "disk-gb": { type: "string" },
  "agent-minutes": { type: "string" },
  "test-minutes": { type: "string" },
  "agent-hosts": { type: "string" },
  "test-hosts": { type: "string" },
} as const;
const USAGE =
  "sbench task set TASK... | --all --repo R [--cpus N] [--memory-gb N] [--disk-gb N] [--agent-minutes N] [--test-minutes N] [--agent-hosts HOST,HOST] [--test-hosts HOST,HOST]";

type Ref = { runId: string; taskId: string };
const gigabytes = (mib: number) => `${Number((mib / 1024).toFixed(1))} GB`;
const sites = (hosts: readonly string[]) => (hosts.length > 0 ? hosts.join(", ") : "none");

/** Each limit's flag, what a table calls it, and how it reads. */
const LIMITS: {
  [Key in keyof TaskLimits]: { flag: string; label: string; show(value: TaskLimits[Key]): string };
} = {
  cpus: { flag: "cpus", label: "cpus", show: String },
  memoryMb: { flag: "memory-gb", label: "memory", show: gigabytes },
  storageMb: { flag: "disk-gb", label: "disk", show: gigabytes },
  agentMinutes: { flag: "agent-minutes", label: "agent minutes", show: String },
  testMinutes: { flag: "test-minutes", label: "test minutes", show: String },
  agentHosts: { flag: "agent-hosts", label: "agent hosts", show: sites },
  testHosts: { flag: "test-hosts", label: "test hosts", show: sites },
};

/** The limits the flags name. `--agent-hosts ""` and `--test-hosts ""` clear their list. */
function changesOf(values: Values): TaskLimitChanges {
  const changes: TaskLimitChanges = {};
  const whole = (name: keyof typeof LIMIT_BOUNDS, scale = 1) => {
    const text = flag(values, LIMITS[name].flag);
    if (text === undefined) return;
    const { min, max } = LIMIT_BOUNDS[name];
    const value = Number(text) * scale;
    if (!text.trim() || !Number.isInteger(value) || value < min || value > max)
      throw new Error(
        `--${LIMITS[name].flag} takes a number from ${min / scale} to ${max / scale}`,
      );
    changes[name] = value;
  };
  whole("cpus");
  whole("memoryMb", 1024);
  whole("storageMb", 1024);
  whole("agentMinutes");
  whole("testMinutes");
  for (const name of ["agentHosts", "testHosts"] as const) {
    const text = flag(values, LIMITS[name].flag);
    if (text === undefined) continue;
    const { hosts, invalid } = parseHosts(text);
    if (invalid.length > 0)
      throw new Error(`not a site: ${invalid.join(", ")} (name sites such as example.com)`);
    if (hosts.length > MAX_TASK_HOSTS)
      throw new Error(`--${LIMITS[name].flag} takes up to ${MAX_TASK_HOSTS} sites`);
    changes[name] = hosts;
  }
  if (Object.keys(changes).length === 0) throw new Error(`usage: ${USAGE}`);
  return changes;
}

/** What each named task runs with now, and its task.toml. */
export async function readLimits(repository: string, refs: readonly Ref[]) {
  const replies: TaskLimitsReply[] = [];
  for (let at = 0; at < refs.length; at += MAX_LIMIT_READS) {
    const query = new URLSearchParams(
      refs
        .slice(at, at + MAX_LIMIT_READS)
        .map(({ runId, taskId }) => ["task", `${runId}/${taskId}`]),
    );
    const reply = await requestJson(`${repository}/task-limits?${query}`);
    replies.push(...(reply.tasks as TaskLimitsReply[]));
  }
  return replies;
}

/** `memory 8 GB → 16 GB, cpus 4 → 8`: how `changes` differ from what a task has. */
function difference(now: TaskLimits, changes: TaskLimitChanges): string {
  return (Object.keys(changes) as (keyof TaskLimits)[])
    .flatMap((name) => {
      const { label, show } = LIMITS[name] as { label: string; show(value: unknown): string };
      const [before, after] = [show(now[name]), show(changes[name])];
      return before === after ? [] : [`${label} ${before} → ${after}`];
    })
    .join("; ");
}

/**
 * `task set TASK... | --all`: changes the limits in finished tasks' task.toml. It says what will
 * change first, on stderr so that --json still prints only the answer; `--dry-run` stops there.
 */
export async function setTaskLimits(args: string[]): Promise<void> {
  const { values, positionals } = parse(args, FLAGS);
  const changes = changesOf(values);
  const repository = repositoryPath(values);
  if (values.all ? positionals.length > 0 : positionals.length === 0)
    throw new Error(`name the tasks, or pass --all: ${USAGE}`);
  const refs = values.all ? await finishedTasks(repository) : positionals.map(taskRef);
  const now = await readLimits(repository, refs);
  const plan = now.flatMap((task) => {
    const change = "limits" in task ? difference(task.limits, changes) : undefined;
    return change === ""
      ? []
      : [{ ...task, change: change ?? `can't change: ${replyError(task)}` }];
  });
  const changing = now.filter(
    (task) => "limits" in task && difference(task.limits, changes) !== "",
  );
  const same = now.length - plan.length;
  if (plan.length > 0)
    console.error(plan.map((task) => `${task.runId}/${task.taskId}  ${task.change}`).join("\n"));
  if (same > 0) console.error(`${same} already ${same === 1 ? "has" : "have"} these limits.`);
  if (values["dry-run"] || changing.length === 0) {
    print(
      values,
      { tasks: [] },
      () => `Nothing changed${values["dry-run"] ? " (--dry-run)" : ""}.`,
    );
    return;
  }
  const results: TaskLimitsResult[] = [];
  for (let at = 0; at < changing.length; at += MAX_LIMIT_EDITS) {
    const tasks = changing
      .slice(at, at + MAX_LIMIT_EDITS)
      .map(({ runId, taskId }) => ({ runId, taskId }));
    const reply = await requestJson(`${repository}/task-limits`, "PATCH", {
      tasks,
      limits: changes,
    });
    results.push(...(reply.tasks as TaskLimitsResult[]));
  }
  const failed = results.filter((result) => "error" in result);
  print(values, { tasks: results }, () =>
    [
      `Changed ${results.length - failed.length} of ${results.length} tasks. New runs and re-grades use the new limits.`,
      ...failed.map((task) => `${task.runId}/${task.taskId}: ${replyError(task)}`),
    ].join("\n"),
  );
  if (failed.length > 0) process.exitCode = 1;
}

const replyError = (reply: object) => ("error" in reply ? String(reply.error) : "");

async function finishedTasks(repository: string): Promise<Ref[]> {
  const reply = await requestJson(`${repository}/tasks`);
  const tasks = reply.tasks as (Ref & { pipelineStatus: string })[];
  return tasks.filter((task) => task.pipelineStatus === "accepted");
}
