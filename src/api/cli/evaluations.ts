import { randomUUID } from "node:crypto";
import { MAX_SUMMARY_CONFIGURATIONS } from "../../contracts/model-summary-limit.js";
import type { ResultsReport } from "../../evaluation/results-report.js";
import type { TaskAudit } from "../../evaluation/summaries/task-audit.js";
import { requestJson } from "./api-client.js";
import {
  flag,
  jsonOption,
  list,
  parse,
  positional,
  scopePath,
  taskRef,
  type Values,
} from "./args.js";
import { harnessesFromFlags } from "./harness-flags.js";
import { percent, print, table, usd } from "./output.js";
import { waitFor } from "./wait.js";

const SELECTION = {
  model: { type: "string", multiple: true },
  harness: { type: "string", multiple: true },
  thinking: { type: "string" },
  credential: { type: "string" },
  "saved-harness": { type: "string", multiple: true },
  environment: { type: "string", multiple: true },
  "saved-condition": { type: "string", multiple: true },
  "subagent-credential": { type: "string" },
  sandbox: { type: "string" },
  "sandbox-credential": { type: "string" },
  task: { type: "string", multiple: true },
  "skip-completed": { type: "boolean", default: false },
  "judge-credential": { type: "string" },
  condition: { type: "string", multiple: true },
  "harness-option": { type: "string", multiple: true },
  "options-name": { type: "string" },
  "no-baseline": { type: "boolean", default: false },
  selection: { type: "string" },
} as const;

/**
 * `catalog`: the models, harnesses' sandboxes, and managed offer evaluations can use; with
 * `--harness H`, the options a saved harness can set on that agent (`--option`).
 */
export async function catalogCommand(args: string[]): Promise<void> {
  const { values } = parse(args, { harness: { type: "string" } });
  const reply = await requestJson(`${scopePath(values)}/evaluations/catalog`);
  const harness = flag(values, "harness");
  if (harness) {
    const options = (reply.harnessOptions as Record<string, HarnessOption[]> | undefined)?.[
      harness
    ];
    if (!options) throw new Error(`no harness named ${harness}`);
    print(values, options, () =>
      table(options, [
        ["OPTION", (option) => option.name],
        ["KIND", (option) => (option.values ? option.values.join("|") : option.kind)],
        ["DEFAULT", (option) => option.default],
        ["DESCRIPTION", (option) => option.description],
      ]),
    );
    return;
  }
  const models = reply.models as { id: string; label: string; vendor?: string }[];
  print(values, reply, () =>
    table(models, [
      ["MODEL", (model) => model.id],
      ["NAME", (model) => model.label],
      ["VENDOR", (model) => model.vendor],
    ]),
  );
}

interface HarnessOption {
  name: string;
  kind: string;
  values?: string[];
  default?: string | number | boolean;
  description: string;
}

/**
 * `run create`: starts one run per model on the scope's tasks (every approved task unless
 * `--task` names some), together as one batch, as the app's Run page does. `--selection` sends
 * a full batch body instead.
 */
async function createRunBatch(args: string[]): Promise<void> {
  const { values } = parse(args, SELECTION);
  const scope = scopePath(values);
  const body = (await jsonOption(values, "selection")) ?? {
    ...selectionFromFlags(values),
    ...(await harnessesFromFlags(values)),
  };
  const reply = await requestJson(`${scope}/evaluations/batches`, "POST", body);
  print(values, reply, () => runBatchView(reply as unknown as Batch));
}

export function selectionFromFlags(values: Values): Record<string, unknown> {
  const models = list(values, "model");
  if (models.length === 0) throw new Error("run create needs --model (repeat it to run several)");
  const harnesses = list(values, "harness");
  const thinking = flag(values, "thinking");
  const judge = flag(values, "judge-credential");
  const tasks = list(values, "task").map(taskRef);
  const credentialId = flag(values, "credential") ?? "managed-model";
  return {
    id: randomUUID(),
    models: models.map((catalogId) => ({
      catalogId,
      credentialId,
      ...(thinking ? { thinking } : {}),
      harnesses: harnesses.length ? harnesses : ["pi"],
    })),
    sandbox: flag(values, "sandbox") ?? "managed",
    sandboxCredentialId: flag(values, "sandbox-credential") ?? "managed-sandbox",
    ...(values["skip-completed"] === true ? { skipCompleted: true } : {}),
    ...(tasks.length ? { tasks } : {}),
    ...(judge ? { judgeCredentialId: judge } : {}),
  };
}

interface Batch {
  id: string;
  createdAt: string;
  submissionError?: string;
  runs: {
    id: string;
    model: string;
    subagent?: string;
    condition?: string;
    harnesses: string[];
    status: string;
    completed: number;
    trials: number;
  }[];
}

function runBatchView(batch: Batch): string {
  const runs = table(batch.runs, [
    ["EVALUATION", (run) => run.id],
    // A run with a subagent model names it after its own.
    ["MODEL", (run) => (run.subagent ? `${run.model} + ${run.subagent}` : run.model)],
    ["SETUP", (run) => run.condition ?? "Baseline"],
    ["HARNESSES", (run) => run.harnesses.join(", ")],
    ["STATUS", (run) => run.status],
    ["TRIALS", (run) => `${run.completed}/${run.trials}`],
  ]);
  const error = batch.submissionError ? `\n${batch.submissionError}` : "";
  return `Batch ${batch.id}\n${runs}${error}`;
}

/** `run create|list|show|cancel|delete`: starts runs (as a batch), or follows one run. */
export const evaluationRunCommand = (args: string[]): Promise<void> =>
  args[0] === "create" ? createRunBatch(args.slice(1)) : evaluationCommand(args);

/** `run batch list|show|resume|cancel`: the runs started together. */
export async function runBatchCommand(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  const { values, positionals } = parse(rest);
  const base = `${scopePath(values)}/evaluations/batches`;
  if (action === "list") {
    const reply = await requestJson(base);
    const batches = reply.batches as Batch[];
    return print(values, reply, () => batches.map(runBatchView).join("\n\n") || "(none)");
  }
  if (action !== "show" && action !== "resume" && action !== "cancel")
    throw new Error("usage: self-bench run batch list S | run batch show|resume|cancel ID S");
  const path = `${base}/${encodeURIComponent(positional(positionals, 0, "batch ID"))}`;
  const reply = await requestJson(
    action === "show" ? path : `${path}/${action}`,
    action === "show" ? "GET" : "POST",
  );
  print(values, reply, () => runBatchView(reply as unknown as Batch));
}

/** `evaluation list|show|cancel|delete ID` (now `run …`): one model's runs of the tasks. */
export async function evaluationCommand(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  const { values, positionals } = parse(rest);
  const base = `${scopePath(values)}/evaluations`;
  if (action === "list") {
    const reply = await requestJson(base);
    const runs = reply.runs as {
      id: string;
      modelLabel: string;
      harnesses: string[];
      status: string;
      createdAt: string;
      trials: unknown[];
    }[];
    return print(values, reply, () =>
      table(runs, [
        ["EVALUATION", (run) => run.id],
        ["MODEL", (run) => run.modelLabel],
        ["HARNESSES", (run) => run.harnesses.join(", ")],
        ["STATUS", (run) => run.status],
        ["TRIALS", (run) => run.trials.length],
        ["STARTED", (run) => run.createdAt],
      ]),
    );
  }
  const path = `${base}/${encodeURIComponent(positional(positionals, 0, "evaluation ID"))}`;
  if (action === "show") return print(values, await requestJson(path));
  if (action === "cancel" || action === "delete")
    return print(values, await requestJson(`${path}/${action}`, "POST"));
  throw new Error("usage: self-bench run create|list S | run show|cancel|delete ID S");
}

/** `results`: each configuration's score on the tasks results count on. */
export async function resultsCommand(args: string[]): Promise<void> {
  const { values } = parse(args);
  const report = await results(values);
  print(values, report, () => resultsView(report));
}

/** The scope's results, or one task's with its latest fairness audit. */
export async function results(
  values: Values,
  task?: { runId: string; taskId: string },
): Promise<ResultsReport & { audit?: TaskAudit }> {
  const query = task ? `?${new URLSearchParams(task)}` : "";
  const reply = await requestJson(`${scopePath(values)}/evaluations/results${query}`);
  return reply as unknown as ResultsReport & { audit?: TaskAudit };
}

function resultsView(report: ResultsReport): string {
  const configurations = table(report.configurations, [
    ["CONFIGURATION", (row) => row.name],
    ["PASS RATE", (row) => percent(row.passRate)],
    ["PASSED", (row) => `${row.passed}/${row.scored}`],
    ["BLOCKED", (row) => `${row.blocked}/${row.scored}`],
    ["COST / TASK", (row) => usd(row.costPerTaskUsd)],
    ["KEY", (row) => row.key],
  ]);
  const tasks = table(report.taskResults, [
    ["TASK", (task) => `${task.runId}/${task.taskId}`],
    ["DIFFICULTY", (task) => task.difficulty],
    ["PASSED", (task) => `${task.passed}/${task.scored}`],
  ]);
  return `${report.tasks} tasks\n\n${configurations}\n\nTasks, hardest first\n${tasks}`;
}

/**
 * `summary show|create`: the latest Model Summaries report, or a new one. `summaries`, the older
 * name, shows it, and `summaries create` writes one.
 */
export async function summaryCommand(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  if (action !== "show" && action !== "create")
    throw new Error("usage: self-bench results summary show|create S");
  const { values } = parse(rest, {
    config: { type: "string", multiple: true },
    model: { type: "string" },
    credential: { type: "string" },
    wait: { type: "boolean", default: false },
  });
  const path = `${scopePath(values)}/evaluations/summaries`;
  const show = async () => {
    const [reply, report] = await Promise.all([requestJson(path), results(values)]);
    const names = new Map(report.configurations.map((row) => [row.key, row.name]));
    print(values, reply, () => summariesView(reply, names));
  };
  if (action === "show") return await show();
  const model = flag(values, "model");
  const credentialId = flag(values, "credential");
  if (!model || !credentialId) throw new Error("summary create needs --model and --credential");
  let configurations = list(values, "config");
  if (configurations.length === 0) {
    const { configurations: scored } = await results(values);
    configurations = scored.slice(0, MAX_SUMMARY_CONFIGURATIONS).map((row) => row.key);
  }
  const started = await requestJson(path, "POST", {
    configurations,
    summary: { credentialId, model },
  });
  if (values.wait !== true)
    return print(values, started, () => "Summarizing; `results summary show` reads it.");
  await waitFor("model summaries", async () => {
    const state = await requestJson(path);
    return (state.running as unknown[]).length ? undefined : true;
  });
  await show();
}

function summariesView(reply: Record<string, unknown>, names: ReadonlyMap<string, string>): string {
  const report = reply.report as
    | {
        overview: string;
        summaries: { configuration: string; text: string; passed: number; tasks: number }[];
      }
    | undefined;
  const failure = reply.failure as { message: string } | undefined;
  if (!report)
    return failure ? `No summary: ${failure.message}` : String(reply.reason ?? "No summaries yet.");
  const sections = report.summaries.map(
    (summary) =>
      `## ${names.get(summary.configuration) ?? summary.configuration} (${summary.passed}/${summary.tasks} passed)\n${summary.text}`,
  );
  return [`## Overall\n${report.overview}`, ...sections].join("\n\n");
}
