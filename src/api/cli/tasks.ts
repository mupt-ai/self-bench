import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SteeringNote as Note } from "../../generation/pipeline/steering.js";
import { WORKSPACE_DIRECTORY } from "../../generation/task/scenario-workspace.js";
import { SUBMISSION_FILES } from "../../generation/task/submission.js";
import { extractRegularArchive } from "../../lib/archive.js";
import { runCommand } from "../../lib/process.js";
import { requestBytes, requestJson } from "./api-client.js";
import {
  flag,
  parse,
  positional,
  repositoryPath,
  scopePath,
  taskArguments,
  taskPath,
  textOption,
  type Values,
} from "./args.js";
import { taskPageUrl } from "./feedback.js";
import { GENERATION, generation } from "./generation.js";
import { uploadHarborArchive } from "./harbor-upload.js";
import { print, table } from "./output.js";
import { createTask, startedLine } from "./task-create.js";
import { taskEvaluationCommand } from "./task-evaluation.js";
import { readLimits, setTaskLimits } from "./task-set.js";

const TASK_FLAGS = {
  ...GENERATION,
  note: { type: "string" },
  feedback: { type: "string" },
  "feedback-file": { type: "string" },
  draft: { type: "string" },
  state: { type: "string" },
} as const;

interface Task {
  runId: string;
  taskId: string;
  state: string;
  difficulty: string;
  title?: string;
  sourcePr?: number;
  reasonSummary?: string;
  review?: { decision: string; note?: string };
}

const ACTIONS =
  "list|create|show|pull|replace|set|revise|steer|steering|approve|reject|unreview|cancel|delete|results|explain|audit";

/** `task <action>`: a benchmark's tasks, each named `RUN_ID/TASK_ID` as `task list` prints it. */
export async function taskCommand(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  if (action === "results" || action === "explain" || action === "audit")
    return await taskEvaluationCommand(action, rest);
  if (action === "create") return await createTask(rest);
  if (action === "replace") return replaceTask(rest);
  if (action === "set") return await setTaskLimits(rest);
  if (!action || !ACTIONS.split("|").includes(action))
    throw new Error(`usage: sbench task ${ACTIONS} (see sbench task --help)`);
  const { values, positionals } = parse(rest, TASK_FLAGS);
  if (flag(values, "import") !== undefined || flag(values, "public") !== undefined) {
    const path = scopePath(values);
    if (action === "list") return print(values, await requestJson(`${path}/tasks`));
    if (action === "show") {
      const task = positional(positionals, 0, "TASK_ID");
      return print(
        values,
        await requestJson(`${path}/task-files?${new URLSearchParams({ task })}`),
      );
    }
    throw new Error(`task ${action} is not available for Harbor datasets`);
  }
  const repository = repositoryPath(values);
  if (action === "list") return await listTasks(values, repository);
  const { runId, taskId, rest: more } = taskArguments(positionals);
  const task = taskPath(repository, runId, taskId);
  switch (action) {
    case "show":
      return print(values, await requestJson(task));
    case "pull":
      return await pullDraft(values, repository, { runId, taskId }, more[0] ?? taskId);
    case "revise": {
      const feedback = await textOption(values, "feedback");
      if (!feedback) throw new Error("task revise needs --feedback or --feedback-file");
      const draft = flag(values, "draft");
      const reply = await requestJson(`${task}/feedback`, "POST", {
        feedback,
        ...(await generation(values, repository)),
        ...(draft ? { draft: await packDraft(draft) } : {}),
      });
      const revision = reply.task as Task;
      return print(
        values,
        reply,
        () =>
          `${startedLine(revision)}\n${taskPageUrl(repository, revision.runId, revision.taskId)}`,
      );
    }
    case "steer": {
      const feedback = await textOption(values, "feedback");
      if (!feedback) throw new Error("task steer needs --feedback or --feedback-file");
      const reply = await requestJson(`${task}/steering`, "POST", { feedback });
      return print(
        values,
        reply,
        () => `Queued for ${runId}/${taskId}'s next authoring turn (${(reply.note as Note).id}).`,
      );
    }
    case "steering": {
      const reply = await requestJson(`${task}/steering`);
      return print(values, reply, () =>
        table(reply.notes as Note[], [
          ["SENT", (note) => note.createdAt],
          [
            "STATUS",
            (note) =>
              note.delivered
                ? `delivered r${note.delivered.round} t${note.delivered.turn}`
                : "pending",
          ],
          ["BY", (note) => note.author],
          ["NOTE", (note) => note.feedback],
        ]),
      );
    }
    case "approve":
    case "reject": {
      const note = flag(values, "note");
      const reply = await requestJson(`${task}/review`, "PUT", {
        decision: action,
        ...(note ? { note } : {}),
      });
      return print(values, reply, () => `${runId}/${taskId}: ${(reply.task as Task).state}`);
    }
    case "unreview":
      return print(values, await requestJson(`${task}/review`, "DELETE"));
    case "cancel":
      return print(values, await requestJson(`${task}/cancel`, "POST"));
    case "delete":
      return print(values, await requestJson(task, "DELETE"));
    default:
      throw new Error(`usage: sbench task ${ACTIONS}`);
  }
}

/** Upload one replacement. The API requires separate consent to drop scored results. */
async function replaceTask(args: string[]): Promise<void> {
  const { values, positionals } = parse(args, { "drop-results": { type: "boolean" } });
  const base = scopePath(values);
  if (flag(values, "public") !== undefined || flag(values, "group") !== undefined)
    throw new Error("Replace tasks on their repository, custom benchmark, or private import");
  let path: string;
  let files: string[];
  if (flag(values, "import") !== undefined) {
    path = `${base}/tasks/${encodeURIComponent(positional(positionals, 0, "TASK_ID"))}`;
    files = positionals.slice(1);
  } else {
    const { runId, taskId, rest } = taskArguments(positionals);
    path = taskPath(base, runId, taskId);
    files = rest;
  }
  if (files.length !== 1) throw new Error("Specify one replacement .tar.gz file");
  const url = path + (values["drop-results"] ? "?dropResults=true" : "");
  print(values, await uploadHarborArchive(url, "PUT", files[0] ?? ""));
}

async function listTasks(values: Values, repository: string): Promise<void> {
  const reply = await requestJson(`${repository}/tasks`);
  const state = flag(values, "state");
  const tasks = (reply.tasks as Task[]).filter((task) => !state || task.state === state);
  print(values, { tasks }, () =>
    table(tasks, [
      ["TASK", (task) => `${task.runId}/${task.taskId}`],
      ["STATE", (task) => task.state],
      ["DIFFICULTY", (task) => task.difficulty],
      ["SOURCE", (task) => task.title ?? (task.sourcePr ? `PR #${task.sourcePr}` : "")],
      ["NOTE", (task) => task.review?.note ?? task.reasonSummary],
    ]),
  );
}

/**
 * Downloads the task's draft and unpacks it into a new or empty directory, with a finished task's
 * task.toml beside it. That file is compiled, not part of a draft: `task set` changes it.
 */
async function pullDraft(
  values: Values,
  repository: string,
  ref: { runId: string; taskId: string },
  directory: string,
): Promise<void> {
  const destination = resolve(directory);
  await mkdir(destination, { recursive: true });
  if ((await readdir(destination)).length > 0)
    throw new Error(`${destination} is not empty; pull into a new directory`);
  const scratch = await mkdtemp(join(tmpdir(), "selfbench-draft-"));
  try {
    const archive = join(scratch, "draft.tar.gz");
    await writeFile(
      archive,
      await requestBytes(`${taskPath(repository, ref.runId, ref.taskId)}/draft`),
    );
    await extractRegularArchive(archive, destination);
    // The draft is already in place, and a server from before tasks had limits can't answer.
    const [limits] = await readLimits(repository, [ref]).catch(() => []);
    if (limits && "toml" in limits) await writeFile(join(destination, "task.toml"), limits.toml);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  print(values, { draft: destination }, () => `Pulled into ${destination}`);
}

/** The author's files in `directory` (as `pull` left them) as a base64 tar.gz. */
async function packDraft(directory: string): Promise<string> {
  const root = resolve(directory);
  const present = new Set(await readdir(root));
  const files = [...SUBMISSION_FILES, WORKSPACE_DIRECTORY].filter((name) => present.has(name));
  if (files.length === 0) throw new Error(`${root} holds none of the task's files`);
  if (present.has("task.toml"))
    console.error("task.toml is not part of a draft; change it with `sbench task set`.");
  const scratch = await mkdtemp(join(tmpdir(), "selfbench-draft-"));
  try {
    const archive = join(scratch, "draft.tar.gz");
    // macOS tar would otherwise add AppleDouble `._` files, which the server refuses.
    await runCommand("tar", ["-czf", archive, "--exclude=.git", "-C", root, ...files], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    return (await readFile(archive)).toString("base64");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
