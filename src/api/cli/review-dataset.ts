import { passthrough } from "./api-client.js";
import { flag, list, parse, positional, repositoryPath } from "./args.js";
import { type Noun, R } from "./help-spec.js";

export const datasetHelp: Noun = {
  name: "dataset",
  summary: "Generate batches of Validation Bench tasks",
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
    { name: "status", args: `[BATCH] ${R}`, summary: "Show one batch, or list every batch" },
    {
      name: "cancel",
      args: `BATCH ${R}`,
      summary: "Stop a running batch; tasks it already saved stay in the dataset",
    },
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
      : {},
  );
  const base = `${repositoryPath(values)}/code-review/batches`;
  if (verb === "status")
    return passthrough("GET", positionals[0] ? `${base}/${positionals[0]}` : base);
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
  if (verb === "decide")
    throw new Error(
      "Batches no longer wait for a decision. Approve or reject each task with sbench review approve|reject CASE.",
    );
  if (verb !== "cancel") throw new Error("See sbench review dataset --help");
  return passthrough("POST", `${base}/${positional(positionals, 0, "BATCH")}/cancel`, {});
}
