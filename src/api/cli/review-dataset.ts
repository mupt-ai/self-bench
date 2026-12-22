import { passthrough } from "./api-client.js";
import { flag, list, parse, positional, repositoryPath } from "./args.js";
import { type Noun, R } from "./help-spec.js";

export const datasetHelp: Noun = {
  name: "dataset",
  summary: "Collect and approve private review cases with Temporal",
  verbs: [
    {
      name: "start",
      args: R,
      summary: "Discover historical review cases",
      flags: [
        [
          "--source feedback|fix|incident|frozen",
          "repeat to mix sources; defaults to feedback, or frozen with --pr",
        ],
        ["--pr NUMBER", "nominate a PR for the frozen source (repeat up to 50 times)"],
        ["--limit N", "check up to 200 PRs after deduplication (default 20)"],
        ["--concurrency N", "parallel reconstruction jobs, 1–8 (default 2)"],
        ["--verify", "also try sandboxed pytest regression replay"],
      ],
    },
    { name: "status", args: R, summary: "Show progress and private evidence awaiting approval" },
    {
      name: "decide",
      args: `RUN ${R}`,
      summary: "Publish approved cases from the pending run",
      flags: [
        ["--accept CASE", "approve this exact case version (repeatable)"],
        ["--reject CASE", "exclude this case version (repeatable)"],
      ],
    },
    { name: "cancel", args: `RUN ${R}`, summary: "Discard the pending dataset without publishing" },
  ],
};

export function datasetCommand([verb, ...args]: string[]) {
  const many = { type: "string", multiple: true } as const;
  const { values, positionals } = parse(
    args,
    verb === "start"
      ? {
          source: many,
          pr: many,
          verify: { type: "boolean" },
          limit: { type: "string" },
          concurrency: { type: "string" },
        }
      : verb === "decide"
        ? { accept: many, reject: many }
        : {},
  );
  const base = `${repositoryPath(values)}/code-review/dataset`;
  if (verb === "status") return passthrough("GET", base);
  if (verb === "start") {
    const pullNumbers = list(values, "pr").map(Number);
    const sources = list(values, "source");
    if (!sources.length) sources.push(pullNumbers.length ? "frozen" : "feedback");
    return passthrough("POST", base, {
      sources,
      ...(pullNumbers.length ? { pullNumbers } : {}),
      scanLimit: Number(flag(values, "limit") ?? 20),
      concurrency: Number(flag(values, "concurrency") ?? 2),
      verify: values.verify === true,
    });
  }
  const id = positional(positionals, 0, "RUN");
  if (verb === "cancel") return passthrough("POST", `${base}/cancel`, { id });
  if (verb !== "decide") throw new Error("See sbench review dataset --help");
  const accept = list(values, "accept"),
    reject = list(values, "reject");
  if (!accept.length && !reject.length)
    throw new Error("Specify --accept or --reject for each case.");
  return passthrough("POST", `${base}/decide`, { id, accept, reject });
}
