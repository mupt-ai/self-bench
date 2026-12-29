import { activityCommand } from "./activity.js";
import { customCommand, publicCommand } from "./benchmarks.js";
import { reviewCommand } from "./code-review.js";
import { readConfig } from "./config.js";
import { credentialCommand } from "./credentials.js";
import { docsCommand } from "./docs.js";
import { environmentCommand } from "./environments.js";
import {
  catalogCommand,
  evaluationRunCommand,
  resultsCommand,
  runBatchCommand,
  summaryCommand,
} from "./evaluations.js";
import { feedbackCommand } from "./feedback.js";
import { groupCommand } from "./groups.js";
import { guideCommand } from "./guide.js";
import { ACTION_NOUNS, printHelp } from "./help.js";
import { loginCommand, logoutCommand, orgCommand } from "./login.js";
import { memberCommand, workspaceCommand } from "./members.js";
import { operatorCommand } from "./operator.js";
import { releaseCommand } from "./releases.js";
import { savedHarnessCommand } from "./saved-harnesses.js";
import { taskCommand } from "./tasks.js";
import { interactive } from "./tui.js";
import { cliVersion, updateCommand } from "./update.js";
import { batchCommand, prCommand, repoCommand, reviewList, whoamiCommand } from "./workspace.js";

type Command = (args: string[]) => Promise<void>;

/** Each command, by noun; the verb is its first argument (`task list`, `repo connect`). */
const COMMANDS: Record<string, Command> = {
  login: loginCommand,
  logout: logoutCommand,
  guide: guideCommand,
  org: orgCommand,
  whoami: whoamiCommand,
  activity: activityCommand,
  workspace: workspaceCommand,
  repo: repoCommand,
  docs: docsCommand,
  group: groupCommand,
  custom: customCommand,
  public: publicCommand,
  task: taskCommand,
  harness: savedHarnessCommand,
  review: ([verb, ...args]) =>
    verb === "list" ? reviewList(args) : reviewCommand([verb ?? "", ...args]),
  run: evaluationRunCommand,
  results: resultsCommand,
  release: releaseCommand,
  operator: operatorCommand,
  update: (args) => updateCommand(args),
};

/** `NOUN …` as `NOUN VERB …`. */
const verb =
  (command: Command, name: string): Command =>
  (args) =>
    command([name, ...args]);

/** Plurals list their noun (`repos` is `repo list`). */
const ALIASES: Record<string, Command> = {
  repos: verb(repoCommand, "list"),
  groups: verb(groupCommand, "list"),
  tasks: verb(taskCommand, "list"),
  harnesses: verb(savedHarnessCommand, "list"),
  releases: verb(releaseCommand, "preview"),
};

/** Commands nested under a noun (`repo batch create`). */
const NESTED: Record<string, Record<string, Command>> = {
  repo: { pr: prCommand, batch: batchCommand, variant: environmentCommand },
  workspace: { member: memberCommand, credential: credentialCommand },
  task: { feedback: feedbackCommand },
  run: { batch: runBatchCommand, models: catalogCommand },
  results: { summary: summaryCommand },
};

export async function runCli(args: string[]): Promise<void> {
  const [command, ...rest] = args;
  if (command === "repo" && rest[0] === "environment") rest[0] = "variant";
  if (command === "help" || command === "--help" || command === "-h") return printHelp(rest);
  if (command === "--version" || command === "-v" || command === "version") {
    console.log(cliVersion() ?? "development build");
    return;
  }
  // Bare `sbench` signs in first, as `dari` does, then shows what it can do.
  if (command === undefined) return await welcome();
  const nested = NESTED[command]?.[rest[0] ?? ""];
  const run = nested ?? COMMANDS[command] ?? ALIASES[command];
  if (!run) throw new Error(`unknown command: ${command} (see sbench --help)`);
  const words = nested ? [command, rest[0] ?? ""] : [command];
  const after = nested ? rest.slice(1) : rest;
  // `sbench task` alone, or `sbench task create --help`, shows that command's help.
  const asked = after.includes("--help") || after.includes("-h");
  const bare = after.length === 0 && (nested ? run !== catalogCommand : ACTION_NOUNS.has(command));
  if (asked || bare) return printHelp([...words, ...after.filter((word) => !word.startsWith("-"))]);
  await run(after);
}

async function welcome(): Promise<void> {
  if (!process.env.SELFBENCH_API_KEY && !readConfig().apiKey && interactive())
    await loginCommand([]);
  printHelp();
}
