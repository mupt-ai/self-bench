import { requestJson } from "./api-client.js";
import { flag, org, parse } from "./args.js";
import { print, table } from "./output.js";

interface Benchmark {
  name: string;
  ref: string;
  tasks: number;
  status: string;
}

const PUBLIC_USAGE =
  "sbench public list | public add ORG/NAME[@REF] | public show|tasks|remove ORG/NAME";

/**
 * `public list|add|show|tasks|remove`: the Public Benchmarks (Harbor registry datasets) the
 * workspace added, whose tasks are frozen when added. `benchmark`, the older name, runs the same.
 */
export async function publicCommand(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  const { values, positionals } = parse(rest);
  const base = `/api/orgs/${encodeURIComponent(org(values))}/benchmarks`;
  if (action === "list") {
    const reply = await requestJson(base);
    return print(values, reply, () =>
      table(reply.benchmarks as Benchmark[], [
        ["PUBLIC BENCHMARK", (benchmark) => benchmark.name],
        ["REF", (benchmark) => benchmark.ref],
        ["TASKS", (benchmark) => benchmark.tasks],
        ["STATUS", (benchmark) => benchmark.status],
      ]),
    );
  }
  const name = positionals[0] ?? flag(values, "public") ?? flag(values, "benchmark");
  if (!name) throw new Error(`usage: ${PUBLIC_USAGE}`);
  if (action === "add") {
    const reply = await requestJson(base, "POST", { reference: name });
    return print(values, reply, () => {
      const added = reply.benchmark as Benchmark;
      return `Added ${added.name} (${added.status}); pass it as --public ${added.name}.`;
    });
  }
  const path = `${base}/${name.split("/").map(encodeURIComponent).join("/")}`;
  if (action === "show") return print(values, await requestJson(path));
  if (action === "tasks") return print(values, await requestJson(`${path}/tasks`));
  if (action === "remove") return print(values, await requestJson(path, "DELETE"));
  throw new Error(`usage: ${PUBLIC_USAGE}`);
}
