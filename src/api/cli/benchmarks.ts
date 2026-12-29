import { EVAL_OWNER } from "../../contracts/evals.js";
import { PRIVATE_IMPORT_REF } from "../../contracts/harbor-registry.js";
import { requestJson } from "./api-client.js";
import { flag, harborPath, parse, positional, repositoryPath, scopePath } from "./args.js";
import { uploadHarborArchive } from "./harbor-upload.js";
import { print, table } from "./output.js";
import { listRepos, orgPath, type Repo, repoAction, workspace } from "./workspace.js";

const CUSTOM_USAGE = "see sbench custom --help";

const slugOf = (repo: Repo) => repo.fullName.slice(EVAL_OWNER.length + 1);

/**
 * `custom list|create|show|delete`: the workspace's Custom Benchmarks, collections of tasks
 * written from descriptions with no repository behind them. Each is stored as the repository
 * `evals/<slug>`, so `--custom NAME` and `--repo evals/NAME` name the same one.
 */
export async function customCommand(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  const { values, positionals } = parse(rest);
  if (flag(values, "import") !== undefined) {
    if (positionals.length || (action !== "show" && action !== "delete"))
      throw new Error("usage: sbench custom show|delete --import ORG/NAME");
    await repoAction(action, values, scopePath(values));
    return;
  }
  if (action === "list") {
    const customs = await listRepos(values, "eval");
    return print(values, { repos: customs }, () => table(customs, [["CUSTOM BENCHMARK", slugOf]]));
  }
  if (action === "imports") {
    const reply = await requestJson(`${await orgPath(values)}/benchmark-imports`);
    return print(values, reply, () =>
      benchmarkTable(reply.benchmarks as Benchmark[], "PRIVATE IMPORT"),
    );
  }
  if (action === "import") {
    if (positionals.length > 1) throw new Error("Specify one .tar.gz file");
    const file = positional(positionals, 0, "FILE");
    const reply = await uploadHarborArchive(
      `${await orgPath(values)}/benchmarks/import`,
      "POST",
      file,
    );
    return print(values, reply, () => {
      const added = reply.benchmark as Benchmark;
      return `Imported ${added.name} privately; pass it as --import ${added.name}.`;
    });
  }
  const name = positionals.join(" ") || flag(values, "custom");
  if (!name) throw new Error(`usage: ${CUSTOM_USAGE}`);
  if (action === "create") {
    const reply = await requestJson(`${await orgPath(values)}/evals`, "POST", { name });
    const slug = slugOf(reply.repo as Repo);
    return print(values, reply, () => `Created ${slug}; pass it as --custom ${slug}.`);
  }
  const path = repositoryPath({ ...values, repo: undefined, custom: name });
  if (!(await repoAction(action, values, path))) throw new Error(`usage: ${CUSTOM_USAGE}`);
}

interface Benchmark {
  name: string;
  ref: string;
  tasks: number;
  status: string;
}

const PUBLIC_USAGE = "see sbench public --help";

/**
 * `public list|add|show|tasks|remove`: the Public Benchmarks (Harbor registry datasets) the
 * workspace added, whose tasks are frozen when added.
 */
export async function publicCommand(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  const { values, positionals } = parse(rest);
  if (flag(values, "import") !== undefined)
    throw new Error("use sbench custom for private imports");
  const login = await workspace(values);
  const base = `/api/orgs/${encodeURIComponent(login)}/benchmarks`;
  if (action === "list") {
    const reply = await requestJson(`${base}?source=registry`);
    // Older servers ignore the filter. Keep private imports out of public output.
    const benchmarks = (reply.benchmarks as Benchmark[]).filter(
      ({ ref }) => ref !== PRIVATE_IMPORT_REF,
    );
    return print(values, { ...reply, benchmarks }, () =>
      benchmarkTable(benchmarks, "PUBLIC BENCHMARK"),
    );
  }
  if (action === "registry") return print(values, await requestJson(`${base}/registry`));
  const name = positionals[0] ?? flag(values, "public");
  if (!name) throw new Error(`usage: ${PUBLIC_USAGE}`);
  if (action === "add") {
    const reply = await requestJson(base, "POST", { reference: name });
    const added = reply.benchmark as Benchmark;
    if (added.ref === PRIVATE_IMPORT_REF)
      throw new Error(`${added.name} already exists as a private import`);
    return print(
      values,
      reply,
      () => `Added ${added.name} (${added.status}); pass it as --public ${added.name}.`,
    );
  }
  const path = harborPath({ org: login }, name, "public");
  if (action === "show") return print(values, await requestJson(path));
  if (action === "tasks") return print(values, await requestJson(`${path}/tasks`));
  if (action === "remove") return print(values, await requestJson(path, "DELETE"));
  throw new Error(`usage: ${PUBLIC_USAGE}`);
}

function benchmarkTable(benchmarks: Benchmark[], heading: string): string {
  return table(benchmarks, [
    [heading, (benchmark) => benchmark.name],
    ["REF", (benchmark) => benchmark.ref],
    ["TASKS", (benchmark) => benchmark.tasks],
    ["STATUS", (benchmark) => benchmark.status],
  ]);
}
