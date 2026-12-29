import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { docsPaths } from "../../contracts/docs-checks.js";
import { environmentGeneration, type Plan, settings } from "../docs-checks.js";
import { workflow } from "../docs-workflow.js";
import { apiOrigin, requestJson } from "./api-client.js";
import { flag, org, parse, repositoryPath, type Values } from "./args.js";
import { readDocs } from "./docs-github.js";
import { reviewIdeas, startSuggestions } from "./docs-ideas.js";
import { docsResults } from "./docs-results.js";
import { docsGeneration, docsPlan } from "./docs-run-settings.js";
import { resultsCommand } from "./evaluations.js";
import { GENERATION } from "./generation.js";
import { print, table } from "./output.js";
import { taskCommand } from "./tasks.js";
import { interactive } from "./tui.js";
import { orgPath } from "./workspace.js";

interface Source {
  fullName: string;
  docsDataset?: string;
  docsGithubId?: number;
  docsGithubApiUrl?: string;
  kind: string;
}

const text = { type: "string" } as const;
const review = [
  "tasks",
  "show",
  "pull",
  "revise",
  "approve",
  "reject",
  "unreview",
  "cancel",
  "results",
];
function options(action: string) {
  if (action === "results") return { batch: text };
  if (action === "revise")
    return { ...GENERATION, feedback: text, "feedback-file": text, draft: text };
  if (action === "suggestions")
    return { retry: { type: "boolean" as const }, from: text, pick: text };
  if (action === "suggest") return { ...GENERATION, paths: text, "request-id": text };
  if (action === "add")
    return { ...GENERATION, paths: text, title: text, difficulty: text, from: text, pick: text };
  if (action === "run" || action === "workflow")
    return {
      ...GENERATION,
      paths: text,
      credential: text,
      harness: text,
      "author-model": text,
      ...(action === "run" ? { pr: text, "custom-model": text } : {}),
    };
  return action === "approve" || action === "reject" ? { note: text } : {};
}

function modelFor(values: Values): Plan["model"] {
  const customModel = flag(values, "custom-model");
  const catalogId = flag(values, "model");
  const credentialId = flag(values, "credential") ?? "managed-model";
  if (customModel && (catalogId || credentialId === "managed-model"))
    throw new Error("Use --custom-model with --credential instead of --model.");
  if (!customModel && (!catalogId || catalogId === "custom"))
    throw new Error("Specify a catalog model with --model ID.");
  return {
    catalogId: catalogId ?? "custom",
    credentialId,
    harnesses: [flag(values, "harness") ?? "pi"],
    ...(customModel ? { customModel } : {}),
  };
}

export async function docsCommand(args: string[]) {
  const [action = "", ...rest] = args;
  if (
    ![
      ...review,
      "connect",
      "disconnect",
      "list",
      "add",
      "suggest",
      "suggestions",
      "run",
      "workflow",
    ].includes(action)
  )
    throw new Error("See sbench docs --help.");
  const { values, positionals } = parse(rest, options(action));
  if (values.custom || values.group || values.public)
    throw new Error("Documentation Review requires a GitHub repository.");
  if (action === "list") {
    const { repos } = await requestJson(`${await orgPath(values)}/repos?list=docs-checks`);
    const sources = repos as Source[];
    return print(values, { repos: sources }, () =>
      table(sources, [["REPOSITORY", (r) => r.fullName]]),
    );
  }
  const fullName =
    flag(values, "repo") ??
    (["connect", "disconnect"].includes(action) ? positionals.shift() : undefined);
  if (
    !fullName ||
    !/^[\w.-]+\/[\w.-]+$/.test(fullName) ||
    fullName.split("/").some((part) => /^\.{1,2}$/.test(part))
  )
    throw new Error("Specify --repo OWNER/NAME.");
  const workspace = org(values, fullName.split("/")[0]);
  const base = `/api/orgs/${encodeURIComponent(workspace)}`;
  const source = repositoryPath({ org: workspace, repo: fullName });
  const wantsTask = ["show", "pull", "revise", "approve", "reject", "unreview", "cancel"].includes(
    action,
  );
  const imported = action === "add" && (values.from !== undefined || values.pick !== undefined);
  if (action === "suggestions" || imported)
    return reviewIdeas(values, workspace, source, positionals, imported);
  const writing = action === "add" || action === "suggest";
  if (
    positionals.length !== (wantsTask || action === "add" ? 1 : 0) &&
    !(action === "pull" && positionals.length === 2)
  )
    throw new Error(`See sbench docs ${action} --help.`);
  if (action === "connect")
    return print(
      values,
      await requestJson(`${base}/repos`, "POST", { fullName, list: "docs-checks" }),
    );
  if (action === "disconnect")
    return print(values, await requestJson(`${source}?list=docs-checks`, "DELETE"));
  const list = async () => (await requestJson(`${base}/repos`)).repos as Source[];
  const repos = await list();
  const connected = repos.find(
    (r) => r.fullName.toLowerCase() === fullName.toLowerCase() && r.docsDataset,
  );
  const dataset = connected?.docsDataset;
  if (!dataset) throw new Error(`First run sbench docs connect ${fullName} --org ${workspace}.`);
  const exists = (items: Source[]) =>
    items.some((r) => r.kind === "eval" && r.fullName === dataset);
  const target = repositoryPath({ org: workspace, repo: dataset });
  if (!writing && !exists(repos)) {
    if (action === "tasks") return print(values, { tasks: [] }, () => "(none)");
    throw new Error("Add a docs task first with sbench docs add.");
  }
  if (review.includes(action)) {
    const scope = ["--org", workspace, "--repo", dataset, ...(values.json ? ["--json"] : [])];
    if (action === "results") {
      const batch = flag(values, "batch");
      return batch === undefined ? resultsCommand(scope) : docsResults(values, target, batch);
    }
    const taskFlags = Object.entries(values).flatMap(([name, value]) =>
      typeof value === "string" && !["org", "repo", "group", "public", "custom"].includes(name)
        ? [`--${name}=${value}`]
        : [],
    );
    if (action === "pull" && !positionals[0]?.includes("/"))
      throw new Error("Specify RUN_ID/TASK_ID for docs pull.");
    return taskCommand([
      action === "tasks" ? "list" : action,
      ...scope,
      ...taskFlags,
      "--",
      ...positionals,
    ]);
  }
  if (!connected.docsGithubId || !connected.docsGithubApiUrl)
    throw new Error("Update the SelfBench server to use Documentation Review from the CLI.");
  const rawPaths = flag(values, "paths");
  const requested = rawPaths?.startsWith("@")
    ? await readFile(rawPaths.slice(1), "utf8")
    : rawPaths;
  if (requested !== undefined) docsPaths(requested);
  else if (values.json || !interactive() || !process.stdout.isTTY || process.env.CI)
    throw new Error(
      "Specify documentation with --paths, e.g. --paths packages/sdk/docs,packages/sdk/README.md.",
    );
  const rawPr = flag(values, "pr");
  if (rawPr !== undefined && !/^[1-9]\d{0,9}$/.test(rawPr))
    throw new Error("Enter a positive PR number.");
  const pr = rawPr ? Number(rawPr) : undefined;
  const writer = await docsGeneration(values, source, writing);
  if (writing && writer) {
    const { paths, snapshots } = await readDocs(
      connected.docsGithubApiUrl,
      fullName,
      connected.docsGithubId,
      requested === undefined ? undefined : docsPaths(requested).join(","),
    );
    const docs = snapshots[0];
    if (!docs) throw new Error("No docs found.");
    if (action === "suggest") {
      return startSuggestions(values, workspace, source, {
        paths,
        archive: docs.archive,
        fileCount: docs.fileCount,
        generation: writer,
      });
    }
    return print(
      values,
      await requestJson(`${source}/tasks/from-docs`, "POST", {
        paths,
        archive: docs.archive,
        fileCount: docs.fileCount,
        description: positionals[0],
        title: flag(values, "title"),
        difficulty: flag(values, "difficulty"),
        generation: writer,
      }),
    );
  }
  const model = modelFor(values);
  const selection = await docsPlan(values, target, writer);
  const { repo, snapshots, paths } = await readDocs(
    connected.docsGithubApiUrl,
    fullName,
    connected.docsGithubId,
    requested,
    pr,
  );
  const plan: Plan = {
    org: workspace,
    repo,
    dataset,
    paths,
    ...selection,
    model,
    ...(writer ? { legacyGeneration: writer } : {}),
  };
  if (action === "workflow") {
    const yaml = workflow(plan, apiOrigin());
    if (values.json) return print(values, { yaml });
    process.stdout.write(yaml);
    return;
  }
  const environments: number[] = [];
  const path = `${target}/docs-comparison`;
  const { tasks } = selection;
  for (const snapshot of snapshots) {
    const generation = environmentGeneration(plan);
    let state = await requestJson(path, "POST", {
      action: "prepare",
      snapshot,
      tasks,
      generation,
    });
    const { id } = state;
    if (typeof id !== "number") throw new Error("Missing docs environment.");
    if (!state.ready) {
      for (let attempt = 0; ; attempt++) {
        if (attempt >= 720)
          throw new Error("The docs build is still running. Retry when it finishes.");
        state = await requestJson(path, "POST", {
          action: "status",
          id,
          tasks,
          ...(state.canRetry === true ? { retryGeneration: generation } : {}),
        });
        if (state.ready) break;
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
    environments.push(id);
  }
  const id = randomUUID();
  const batches = `${target}/evaluations/batches`;
  const result = await requestJson(batches, "POST", {
    id,
    ...settings(plan),
    tasks,
    environments,
    baseline: !pr,
  }).catch(async (error) => {
    // The batch can be saved even if the POST response is lost. Never submit it twice.
    const saved = await requestJson(`${batches}/${id}`).catch(() => undefined);
    if (!saved || (Array.isArray(saved.runs) && saved.runs.some((run) => run.status === "pending")))
      throw new Error(`Check batch ${id} before retrying: ${(error as Error).message}`);
    return saved;
  });
  print(values, result);
  if (result.submissionError) throw new Error(`Batch ${id}: ${result.submissionError}`);
}
