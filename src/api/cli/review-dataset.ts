import { passthrough } from "./api-client.js";
import { flag, list, parse, positional, repositoryPath } from "./args.js";
import { type Noun, R } from "./help-spec.js";

export const datasetHelp: Noun = {
  name: "dataset",
  summary: "Build and approve a private Validation Bench dataset",
  verbs: [
    {
      name: "start",
      args: R,
      summary: "Trace later fixes to the PRs that introduced the bugs and verify them",
      flags: [
        [
          "--reviewer MODEL@CREDENTIAL",
          "choose three vendors using hosted keys or your Codex plan for OpenAI (repeat)",
        ],
        ["--limit N", "verify up to 20 original PRs (default 10)"],
        [
          "--max-cost-usd USD",
          "stop before the next call at this budget; in-flight calls can exceed it",
        ],
        ["--confirm-model-access", "allow selected model providers to receive repository code"],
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
          reviewer: many,
          limit: { type: "string" },
          "max-cost-usd": { type: "string" },
          "confirm-model-access": { type: "boolean" },
        }
      : verb === "decide"
        ? { accept: many, reject: many }
        : {},
  );
  const base = `${repositoryPath(values)}/code-review/dataset`;
  if (verb === "status") return passthrough("GET", base);
  if (verb === "start") {
    const reviewers = list(values, "reviewer").map((value) => {
      const [model, credentialId, ...extra] = value.split("@");
      if (!model || !credentialId || extra.length)
        throw new Error("Use --reviewer MODEL@CREDENTIAL.");
      return { model, credentialId };
    });
    const maxCostUsd = Number(flag(values, "max-cost-usd"));
    if (
      reviewers.length !== 3 ||
      !(maxCostUsd > 0) ||
      !Number.isFinite(maxCostUsd) ||
      values["confirm-model-access"] !== true
    )
      throw new Error(
        "Specify three --reviewer selections, --max-cost-usd and --confirm-model-access.",
      );
    return passthrough("POST", base, {
      reviewers,
      maxCostUsd,
      limit: Number(flag(values, "limit") ?? 10),
      confirmModelAccess: true,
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
