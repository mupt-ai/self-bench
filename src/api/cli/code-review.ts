import { randomUUID } from "node:crypto";
import { z } from "zod";
import { passthrough } from "./api-client.js";
import { flag, org, parse, positional, repositoryPath } from "./args.js";
import { type Noun, R } from "./help-spec.js";
import { datasetCommand, datasetHelp } from "./review-dataset.js";
import { startReviewRun } from "./review-run.js";

export const reviewHelp: Noun = {
  name: "review",
  nouns: [datasetHelp],
  summary: "Benchmark code review on historical regressions",
  verbs: [
    { name: "connect", args: "OWNER/NAME", summary: "Connect a repository to Code Review" },
    { name: "disconnect", args: "OWNER/NAME", summary: "Remove a repository from Code Review" },
    {
      name: "approve",
      args: `CASE ${R}`,
      summary: "Accept the evidence for one candidate version",
      flags: [
        [
          "--revision HASH",
          "current revision from review results, required to reverse an exclusion",
        ],
      ],
    },
    { name: "reject", args: `CASE ${R}`, summary: "Exclude a case from new runs" },
    {
      name: "run",
      args: `CASE ${R} --model ID --credential UUID --judge ID --second-judge ID --max-cost-usd USD --confirm-spend`,
      summary: "Review an approved case and grade it with independent Anthropic and OpenAI judges",
      flags: [
        ["--judge-credential UUID", "saved API key for the first judge (defaults to reviewer key)"],
        [
          "--second-judge-credential UUID",
          "saved API key for the second judge (defaults to reviewer key)",
        ],
        ["--max-cost-usd USD", "soft per-run budget; one in-flight request may exceed it"],
        ["--request-id UUID", "resume an uncertain start with the same ID and selection"],
        ["--no-wait", "return the run ID without waiting for its result"],
        ["--confirm-spend", "confirm that the reviewer and judges may incur API charges"],
      ],
    },
    { name: "status", args: `[RUN] ${R}`, summary: "Read one run or list your recent runs" },
    { name: "results", args: R, summary: "List recent cases, private evidence and scored runs" },
  ],
};

export async function reviewCommand([verb, ...args]: string[]) {
  if (verb === "dataset") return datasetCommand(args);
  const str = { type: "string" } as const;
  const { values, positionals } = parse(
    args,
    verb === "run"
      ? {
          model: str,
          credential: str,
          judge: str,
          "judge-credential": str,
          "second-judge": str,
          "second-judge-credential": str,
          "max-cost-usd": str,
          "request-id": str,
          "no-wait": { type: "boolean" },
          "confirm-spend": { type: "boolean" },
        }
      : verb === "approve"
        ? { revision: str }
        : {},
  );
  if (verb === "connect" || verb === "disconnect") {
    const fullName = positionals[0] ?? flag(values, "repo");
    if (!fullName) throw new Error(`usage: sbench review ${verb} OWNER/NAME`);
    const repository = repositoryPath({ ...values, repo: fullName });
    if (verb === "disconnect") return passthrough("DELETE", `${repository}?list=code-review`);
    const workspace = encodeURIComponent(org(values, fullName.split("/")[0]));
    return passthrough("POST", `/api/orgs/${workspace}/repos`, { fullName, list: "code-review" });
  }
  const base = `${repositoryPath(values)}/code-review`;
  if (verb === "results") return passthrough("GET", base);
  if (verb === "status") {
    const id = positionals[0];
    if (id && !z.uuid().safeParse(id).success) throw new Error("Expected a review run UUID.");
    return passthrough("GET", `${base}/run${id ? `/${id}` : ""}`);
  }
  const caseId = positional(positionals, 0, "CASE");
  if (!/^[a-f0-9]{64}$/.test(caseId)) throw new Error("Expected a case ID from review results.");
  if (verb === "approve" || verb === "reject")
    return passthrough("POST", `${base}/${verb}`, { caseId, revision: flag(values, "revision") });
  if (verb !== "run") throw new Error("See sbench review --help");
  const credentialId = flag(values, "credential");
  const model = flag(values, "model");
  const judge = flag(values, "judge");
  const secondJudge = flag(values, "second-judge");
  const maxCostUsd = Number(flag(values, "max-cost-usd"));
  if (
    !credentialId ||
    !model ||
    !judge ||
    !secondJudge ||
    !values["confirm-spend"] ||
    !Number.isFinite(maxCostUsd) ||
    maxCostUsd <= 0 ||
    maxCostUsd > 1_000_000
  )
    throw new Error(
      "Specify --credential, --model, --judge, --second-judge, a positive --max-cost-usd (at most 1000000), and --confirm-spend.",
    );
  const requestId = (flag(values, "request-id") ?? randomUUID()).toLowerCase();
  if (!z.uuid().safeParse(requestId).success) throw new Error("--request-id must be a UUID.");
  return startReviewRun(
    `${base}/run`,
    {
      requestId,
      caseId,
      maxCostUsd,
      confirmSpend: true,
      reviewer: { credentialId, model },
      novelJudges: [
        { credentialId: flag(values, "judge-credential") ?? credentialId, model: judge },
        {
          credentialId: flag(values, "second-judge-credential") ?? credentialId,
          model: secondJudge,
        },
      ],
    },
    !values["no-wait"],
  );
}
