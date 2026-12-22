import { writeFile } from "node:fs/promises";
import { passthrough, requestBytes } from "./api-client.js";
import { flag, list, org, parse, positional, repositoryPath } from "./args.js";
import { type Noun, R } from "./help-spec.js";
import { datasetCommand, datasetHelp } from "./review-dataset.js";

export const reviewHelp: Noun = {
  name: "review",
  nouns: [datasetHelp],
  summary: "Benchmark code review on historical regressions",
  verbs: [
    { name: "connect", args: "OWNER/NAME", summary: "Connect a repository to Code Review" },
    { name: "disconnect", args: "OWNER/NAME", summary: "Remove a repository from Code Review" },
    {
      name: "generate",
      args: R,
      summary: "Mine private review cases from GitHub",
      flags: [
        [
          "--source incident|comment|both|regression",
          "both static sources (default), one source, or isolated pytest replay",
        ],
        ["--pr NUMBER", "fix or reviewed PR (repeat up to ten times); otherwise scan recent PRs"],
      ],
    },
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
    { name: "reject", args: `CASE ${R}`, summary: "Exclude a candidate from runs and exports" },
    {
      name: "run",
      args: `CASE ${R} --model ID --credential UUID --judge ID`,
      summary: "Send review-time code to a reviewer and private evidence to a separate judge call",
      flags: [
        [
          "--context agent|agent-plus|diff|files",
          "three (default) or eight repository reads, diff only, or changed file excerpts",
        ],
        ["--judge-credential UUID", "judge key (defaults to reviewer key)"],
      ],
    },
    {
      name: "status",
      args: R,
      summary: "Show the latest regression workflow and rejected or failed PRs",
    },
    { name: "results", args: R, summary: "List recent cases, private evidence and scored runs" },
    {
      name: "export",
      args: `CASE FILE ${R}`,
      summary: "Save a private Harbor dataset including verifier evidence",
    },
  ],
};

export async function reviewCommand([verb, ...args]: string[]) {
  if (verb === "dataset") return datasetCommand(args);
  const str = { type: "string" } as const;
  const { values, positionals } = parse(
    args,
    verb === "generate"
      ? { source: str, pr: { ...str, multiple: true } }
      : verb === "run"
        ? { model: str, credential: str, judge: str, "judge-credential": str, context: str }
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
  if (verb === "status") return passthrough("GET", `${base}/regression`);
  if (verb === "results") return passthrough("GET", base);
  if (verb === "generate") {
    const prs = list(values, "pr").map(Number);
    return passthrough("POST", `${base}/generate`, {
      source: flag(values, "source") ?? "both",
      ...(prs.length ? { pullNumbers: prs } : {}),
    });
  }
  const caseId = positional(positionals, 0, "CASE");
  if (!/^[a-f0-9]{64}$/.test(caseId)) throw new Error("Expected a case ID from review results.");
  if (verb === "approve" || verb === "reject")
    return passthrough("POST", `${base}/${verb}`, { caseId, revision: flag(values, "revision") });
  if (verb === "export") {
    const path = positional(positionals, 1, "FILE");
    await writeFile(path, await requestBytes(`${base}/${caseId}.tar.gz`), {
      flag: "wx",
      mode: 0o600,
    });
    return;
  }
  if (verb !== "run") throw new Error("See sbench review --help");
  const credentialId = flag(values, "credential");
  const model = flag(values, "model");
  const judge = flag(values, "judge");
  if (!credentialId || !model || !judge)
    throw new Error("Specify --credential, --model and --judge.");
  return passthrough("POST", `${base}/run`, {
    caseId,
    context: flag(values, "context") ?? "agent",
    reviewer: { credentialId, model },
    grader: { credentialId: flag(values, "judge-credential") ?? credentialId, model: judge },
  });
}
