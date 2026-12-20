import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { docsPaths } from "../../contracts/docs-checks.js";
import {
  coverageText,
  type SuggestionJob,
  suggestionJob,
} from "../../contracts/docs-suggestions.js";
import { requestJson } from "./api-client.js";
import { flag, type Values } from "./args.js";
import { print, table } from "./output.js";
import { out, status } from "./style.js";

const command = (workspace: string, job: SuggestionJob) =>
  `sbench docs suggestions --org ${workspace} --repo ${job.repo} ${job.id}`;
// Edited descriptions can include newlines, but never replay terminal escape sequences.
const plain = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, " ");
function show(values: Values, workspace: string, job: SuggestionJob) {
  return print(values, job, () => {
    const header = `${status(job.status)}  ${out.bold("Task Suggestions")}  ${out.dim(job.id)}`;
    const reopen = command(workspace, job);
    const ideas = job.suggestions.map((idea, i) => {
      const suffix = job.submitted.includes(i + 1)
        ? " · submitted"
        : job.pending.includes(i + 1)
          ? " · retry"
          : "";
      return `${out.accent(`${i + 1}.`)} ${out.bold(idea.title)} ${out.dim(`(${idea.difficulty}${suffix})`)}\n   ${plain(idea.description)}`;
    });
    const next = job.suggestions.findIndex((_, i) => !job.submitted.includes(i + 1));
    const action =
      job.status === "failed"
        ? `${plain(job.error ?? "Suggestion job failed.")}\n${reopen} --retry`
        : job.status !== "ready"
          ? `Reopen with ${reopen}`
          : next < 0
            ? "All tasks submitted."
            : `Generate selected drafts: ${reopen} --pick ${next + 1}`;
    return [header, coverageText(job), ...ideas, action].join("\n\n");
  });
}
export async function startSuggestions(
  values: Values,
  workspace: string,
  source: string,
  body: object,
) {
  const id = flag(values, "request-id") ?? randomUUID();
  if (!z.uuid().safeParse(id).success) throw new Error("Use a UUID for --request-id.");
  const reply = await requestJson(`${source}/docs-suggestions`, "POST", { ...body, id }).catch(
    (error) => {
      throw new Error(`${error.message} Check job ${id} or retry with --request-id ${id}.`);
    },
  );
  return show(values, workspace, suggestionJob.parse(reply));
}
export async function reviewIdeas(
  values: Values,
  workspace: string,
  source: string,
  args: string[],
  importing = false,
) {
  const path = `${source}/docs-suggestions`;
  const file = flag(values, "from");
  const pick = flag(values, "pick");
  if (
    args.length > 1 ||
    (values.retry && (file || pick)) ||
    (importing && (!pick || !file || values.title || values.difficulty))
  )
    throw new Error("See sbench docs suggestions --help.");
  const saved = file ? suggestionJob.parse(JSON.parse(await readFile(file, "utf8"))) : undefined;
  const id = args[0] ?? saved?.id;
  if (!id && !pick && !values.retry) {
    const result = await requestJson(path);
    return print(values, result, () =>
      table(result.jobs as SuggestionJob[], [
        ["JOB", (j) => j.id],
        ["STATUS", (j) => j.status],
        ["DOCS", (j) => plain(j.paths)],
      ]),
    );
  }
  if (!z.uuid().safeParse(id).success) throw new Error("Specify a suggestion job ID.");
  const url = `${path}/${id}`;
  const current = suggestionJob.parse(await requestJson(url));
  if (
    saved &&
    (saved.id !== id ||
      saved.repo !== current.repo ||
      saved.paths !== current.paths ||
      saved.version !== current.version)
  )
    throw new Error("Reopen the latest version of this job before editing.");
  const paths = flag(values, "paths");
  if (paths && docsPaths(paths).sort().join() !== docsPaths(current.paths).sort().join())
    throw new Error("Use the same --paths as the suggestions.");
  const suggestions = saved?.suggestions ?? current.suggestions;
  const version = current.version;
  if (values.retry)
    return show(
      values,
      workspace,
      suggestionJob.parse(await requestJson(url, "POST", { action: "retry", version })),
    );
  if (!pick && !saved) return show(values, workspace, current);
  if (current.status !== "ready") throw new Error("This job is not ready for review.");
  const numbers = [...new Set(pick?.split(",").map((v) => v.trim()) ?? [])];
  if (numbers.some((n) => !(/^[1-5]$/.test(n) && suggestions[Number(n) - 1])))
    throw new Error(`Choose task numbers from 1 to ${suggestions.length}.`);
  const action = pick ? { action: "generate", pick: numbers.map(Number) } : { action: "save" };
  const next = suggestionJob.parse(
    await requestJson(url, "POST", { ...action, version, suggestions }),
  );
  return show(values, workspace, next);
}
