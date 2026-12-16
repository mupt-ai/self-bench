import { randomUUID } from "node:crypto";
import { docsPaths } from "../../contracts/docs-checks.js";
import { type DocsIdea, docsSuggestions } from "../../contracts/docs-suggestions.js";
import { generationSettingsSchema } from "../../contracts/generation.js";
import { approvedTasks, consumerScenario, type Plan, prepare, settings } from "../docs-checks.js";
import { workflow } from "../docs-workflow.js";
import { apiOrigin, requestJson } from "./api-client.js";
import { flag, org, parse, repositoryPath, type Values } from "./args.js";
import { readDocs } from "./docs-github.js";
import { renderIdeas, savedIdeas, selectIdeas } from "./docs-ideas.js";
import { resultsCommand } from "./evaluations.js";
import { GENERATION, generation } from "./generation.js";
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
  if (action === "revise")
    return { ...GENERATION, feedback: text, "feedback-file": text, draft: text };
  if (action === "suggest") return { ...GENERATION, paths: text };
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
    ![...review, "connect", "disconnect", "list", "add", "suggest", "run", "workflow"].includes(
      action,
    )
  )
    throw new Error("See sbench docs --help.");
  const { values, positionals } = parse(rest, options(action));
  if (values.custom || values.group || values.public)
    throw new Error("Docs Checks requires a GitHub repository.");
  if (action === "list") {
    const { repos } = await requestJson(`${await orgPath(values)}/repos`);
    const sources = (repos as Source[]).filter((r) => r.docsDataset);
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
  const writing = action === "add" || action === "suggest";
  if (
    positionals.length !== (wantsTask || (action === "add" && !imported) ? 1 : 0) &&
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
    if (action === "results") return resultsCommand(scope);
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
    throw new Error("Update the SelfBench server to use Docs Checks from the CLI.");
  const requested = flag(values, "paths");
  if (requested !== undefined) docsPaths(requested);
  else if (values.json || !interactive() || !process.stdout.isTTY || process.env.CI)
    throw new Error(
      "Specify documentation with --paths, e.g. --paths packages/sdk/docs,packages/sdk/README.md.",
    );
  const rawPr = flag(values, "pr");
  if (rawPr !== undefined && !/^[1-9]\d{0,9}$/.test(rawPr))
    throw new Error("Enter a positive PR number.");
  const pr = rawPr ? Number(rawPr) : undefined;
  const author = writing ? values.model : values["author-model"];
  const selected = await generation({ ...values, model: author }, source);
  if (!selected.generation) throw new Error("This workspace does not offer generation settings.");
  const writer = generationSettingsSchema.parse(selected.generation);
  if (writing) {
    const { repo, paths, snapshots } = await readDocs(
      connected.docsGithubApiUrl,
      fullName,
      connected.docsGithubId,
      requested,
      undefined,
      action === "suggest",
    );
    const docs = snapshots[0];
    if (!docs) throw new Error("No docs found.");
    let ideas: DocsIdea[] | undefined;
    if (action === "suggest") {
      if (!("excerpt" in docs)) throw new Error("Choose readable documentation.");
      const { suggestions } = docsSuggestions.parse(
        await requestJson(`${source}/docs-suggestions`, "POST", {
          excerpt: docs.excerpt,
          generation: writer,
        }),
      );
      ideas = await selectIdeas(values, suggestions);
      if (!ideas.length)
        return print(values, { repo, paths, suggestions }, () => renderIdeas(suggestions));
    } else if (imported) ideas = await savedIdeas(values, repo, paths);
    const scenarios = ideas
      ? ideas.map((idea) => consumerScenario(repo, paths, idea.description, docs, idea))
      : [
          consumerScenario(repo, paths, positionals[0] ?? "", docs, {
            title: flag(values, "title"),
            difficulty: flag(values, "difficulty"),
          }),
        ];
    if (!exists(repos)) {
      try {
        await requestJson(`${base}/evals`, "POST", { name: dataset.slice("evals/".length) });
      } catch (error) {
        if (!exists(await list())) throw error;
      }
    }
    const started = [];
    for (const scenario of scenarios) {
      try {
        started.push(
          await requestJson(`${target}/tasks/from-scenario`, "POST", {
            ...scenario,
            generation: writer,
          }),
        );
      } catch (error) {
        if (!started.length) throw error;
        throw new Error(
          `${started.length} task(s) already submitted. Check sbench docs tasks before retrying. ${(error as Error).message}`,
        );
      }
    }
    if (!ideas) return print(values, started[0]);
    return print(
      values,
      { started },
      () =>
        `Started ${started.length} task${started.length === 1 ? "" : "s"}:\n${ideas.map((idea) => `  ${idea.title}`).join("\n")}`,
    );
  }
  const model = modelFor(values);
  const tasks = approvedTasks(
    (await requestJson(`${target}/tasks`)).tasks as Parameters<typeof approvedTasks>[0],
  );
  if (!tasks.length) throw new Error("Approve a docs task first.");
  const { repo, snapshots, paths } = await readDocs(
    connected.docsGithubApiUrl,
    fullName,
    connected.docsGithubId,
    requested,
    pr,
  );
  const plan: Plan = { org: workspace, repo, dataset, paths, generation: writer, tasks, model };
  if (action === "workflow") {
    const yaml = workflow(plan, apiOrigin());
    if (values.json) return print(values, { yaml });
    process.stdout.write(yaml);
    return;
  }
  const environments: number[] = [];
  for (const snapshot of snapshots) {
    environments.push(
      await prepare(
        plan,
        snapshot,
        new AbortController().signal,
        <T>(suffix: string, body?: unknown) =>
          requestJson(
            `${target}${suffix}`,
            body === undefined ? "GET" : "POST",
            body,
          ) as Promise<T>,
      ),
    );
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
