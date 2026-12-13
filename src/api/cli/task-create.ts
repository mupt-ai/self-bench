import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { requestJson } from "./api-client.js";
import { flag, list, parse, repositoryPath, textOption, type Values } from "./args.js";
import { GENERATION, generation } from "./generation.js";
import { print } from "./output.js";

const FLAGS = {
  ...GENERATION,
  pr: { type: "string" },
  title: { type: "string" },
  description: { type: "string" },
  "description-file": { type: "string" },
  difficulty: { type: "string" },
  attach: { type: "string", multiple: true },
  greenfield: { type: "boolean" },
} as const;

const USAGE =
  "task create needs --pr NUMBER|URL, or --title and --description (or --description-file)";

/** Create a task from a merged PR in a repository or a description in a custom benchmark. */
export async function createTask(args: string[]): Promise<void> {
  const { values } = parse(args, FLAGS);
  const repository = repositoryPath(values);
  const pr = flag(values, "pr");
  if (pr && flag(values, "title")) throw new Error("name --pr or --title, not both");
  const body = pr ? { pr } : await customTask(values);
  const reply = await requestJson(
    `${repository}/tasks/${pr ? "from-pr" : "from-scenario"}`,
    "POST",
    {
      ...body,
      ...(await generation(values, repository)),
    },
  );
  print(values, reply, () =>
    startedLine(reply.task as { runId: string; taskId: string; state: string }),
  );
}

export const startedLine = (task: { runId: string; taskId: string; state: string }) =>
  `Started ${task.runId}/${task.taskId} (${task.state}).`;

/** The body of a custom task: its title, description, and difficulty, and files. */
async function customTask(values: Values): Promise<Record<string, unknown>> {
  const title = flag(values, "title");
  const scenario = await textOption(values, "description");
  if (!title || !scenario) throw new Error(USAGE);
  const attachments = await Promise.all(
    list(values, "attach").map(async (path) => ({
      name: basename(path),
      content: (await readFile(path)).toString("base64"),
    })),
  );
  const difficulty = flag(values, "difficulty");
  return {
    title,
    scenario,
    ...(difficulty ? { difficulty } : {}),
    ...(values.greenfield === true ? { greenfield: true } : {}),
    attachments,
  };
}
