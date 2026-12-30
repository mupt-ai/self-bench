import { expandBundle } from "../../artifacts/bundle.js";
import type { ArtifactStore } from "../../artifacts/index.js";
import { type EvaluationScope, scopeOf, scopePath } from "../../contracts/evaluation-scope.js";
import { trialPassed, trialScore } from "../../contracts/scoring.js";
import { harnessLabel } from "../../gateway/routing.js";
import { recordedModelLabel } from "../model-label.js";
import { listRuns } from "../run-list.js";
import { evaluationPrefix, getEvaluation, live } from "../store.js";
import { redactOutput } from "../trials/output.js";
import type { EvaluationRun, EvaluationTrial } from "../types.js";
import { explanationModel, headerSecrets } from "./explanation-model.js";
import { excerpt, timeLimit, VERIFIER_FILE } from "./failure-material.js";
import { askModel, type FailureSummaryOptions, modelFailure } from "./failure-summary.js";
import { evaluationPrompt } from "./prompts.js";

/** The longest audit kept; the prompt asks for a verdict and a few sentences. */
const AUDIT_CHARS = 3_000;
/** The most failed attempts read, newest first, so one task's material stays a few hundred KB. */
const MAX_FAILURES = 12;

/**
 * One task to audit, across every evaluation of its repository or benchmark that attempted it.
 * Audits asked for before benchmarks had them carry only `repoId`.
 */
export interface TaskAuditRequest extends EvaluationScope {
  runId: string;
  taskId: string;
  /** Where the task's files are (trialTaskFiles): its frozen bundle, or files an evaluation kept. */
  bundleKey?: string;
  filesKey?: string;
  /** The saved key and model that pay for it. Only references, never secrets, enter workflow history. */
  audit: { orgId: number; credentialId: string; model: string };
}

/** A model's judgment of whether a task is fair, from its attempts' failures. */
export interface TaskAudit {
  verdict: "fair" | "unfair" | "unclear";
  text: string;
  /** The catalog id, or a custom endpoint's model id, of the model that wrote it. */
  model: string;
  /** The scored attempts it read, and how many of those failed. */
  attempts: number;
  failures: number;
  auditedAt: string;
}

/** Why the latest audit gave no answer, kept until a newer audit replaces it. */
export interface TaskAuditFailure {
  message: string;
  failedAt: string;
}

export interface TaskAttempt {
  run: EvaluationRun;
  index: number;
  trial: EvaluationTrial;
}

export type TaskRef = EvaluationScope & Pick<TaskAuditRequest, "runId" | "taskId">;

/** Where a task's latest audit is kept, apart from any one evaluation. */
function taskAuditKey({ runId, taskId, ...scope }: TaskRef): string {
  return `audits/${scopePath(scope)}/${encodeURIComponent(runId)}/${encodeURIComponent(taskId)}.json`;
}

const failureKey = (task: TaskRef) => taskAuditKey(task).replace(/\.json$/, ".failed.json");

async function readJson<T>(store: ArtifactStore, key: string): Promise<T | undefined> {
  const bytes = await store.getByKey(key);
  return bytes ? (JSON.parse(Buffer.from(bytes).toString("utf8")) as T) : undefined;
}

/** The task's last audit, and why a later one gave no answer, if one did. */
export async function readTaskAudit(
  store: ArtifactStore,
  task: TaskRef,
): Promise<{ audit?: TaskAudit; failure?: TaskAuditFailure }> {
  const [audit, failure] = await Promise.all([
    readJson<TaskAudit>(store, taskAuditKey(task)),
    readJson<TaskAuditFailure>(store, failureKey(task)),
  ]);
  return {
    ...(audit ? { audit } : {}),
    ...(failure && failure.failedAt > (audit?.auditedAt ?? "") ? { failure } : {}),
  };
}

/** A provider's own error message when its reply carries one, as gateways' JSON errors do. */
export function failureMessage(detail: string): string {
  const message = /"message"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(detail)?.[1];
  return (message ?? detail).slice(0, 500);
}

/** A scored attempt that failed its tests. */
export const failedAttempt = ({ trial }: TaskAttempt) =>
  trial.status === "completed" && trialScore(trial) !== undefined && !trialPassed(trial);

/** Every scored attempt at the task across the repository's evaluations, oldest first. */
export function taskAttempts(
  runs: readonly EvaluationRun[],
  { runId, taskId }: Pick<TaskRef, "runId" | "taskId">,
): TaskAttempt[] {
  return runs
    .flatMap((run) =>
      run.trials.flatMap((trial, index) =>
        trial.runId === runId &&
        trial.taskId === taskId &&
        trial.status === "completed" &&
        trial.modelVerified !== false
          ? [{ run, index, trial }]
          : [],
      ),
    )
    .sort((a, b) => a.run.createdAt.localeCompare(b.run.createdAt));
}

/**
 * Audits a task from every failed attempt at it, through the saved key and model it names, and
 * keeps the audit beside its repository's or benchmark's evaluations. A task no attempt failed is left alone.
 */
export async function auditTask(
  store: ArtifactStore,
  request: TaskAuditRequest,
  options: FailureSummaryOptions,
): Promise<void> {
  const fail = (message: string) =>
    store.put(
      failureKey(request),
      Buffer.from(
        JSON.stringify({ message, failedAt: new Date().toISOString() } satisfies TaskAuditFailure),
      ),
      "application/json",
    );
  try {
    if (!(await judge(store, request, options)))
      await fail("The model gave no answer. Try again in a few minutes.");
  } catch (error) {
    await fail(error instanceof Error ? failureMessage(error.message) : "The audit failed.");
    throw error;
  }
}

/** Writes the audit; false when the model gave no answer. */
async function judge(
  store: ArtifactStore,
  request: TaskAuditRequest,
  options: FailureSummaryOptions,
): Promise<boolean> {
  const environment = options.env ?? process.env;
  const { orgId, credentialId, model } = request.audit;
  const scope = scopeOf(request);
  if ((await options.vault?.scopeOrg?.(scope)) !== orgId)
    throw new Error("Audit repository or benchmark is unavailable in this organization.");
  const credential = await options.vault?.credentials.find(orgId, credentialId);
  if (!credential) throw new Error("Audit API key is unavailable.");
  const secret = await options.vault?.credentials.secret(orgId, credentialId);
  const selected = explanationModel(credential, model, environment, secret?.headers);
  const key = secret?.value;
  if (!key) throw new Error("Audit API key is unavailable.");

  const attempts = taskAttempts(((await listRuns(store, scope)).runs ?? []).filter(live), request);
  const failures = attempts.filter(failedAttempt);
  if (!failures.length) return true;
  const secrets = [key, ...headerSecrets(selected)];
  const redact = (text: string) => options.redact(redactOutput(text, secrets));
  const material = redact(
    await auditMaterial(store, scope, await taskFiles(store, request), attempts),
  );
  const answer = await askModel(
    material,
    key,
    environment,
    { ...options, redact },
    {
      system: evaluationPrompt("audit-task"),
      ask: "Is this task fair?",
      limit: AUDIT_CHARS,
      async onFailure(detail) {
        throw await modelFailure(detail, selected.provider, key, options.fetch);
      },
    },
    selected,
  );
  if (!answer) return false;
  const audit: TaskAudit = {
    ...verdictOf(answer.text),
    model: answer.model,
    attempts: attempts.length,
    failures: failures.length,
    auditedAt: new Date().toISOString(),
  };
  await store.put(taskAuditKey(request), Buffer.from(JSON.stringify(audit)), "application/json");
  return true;
}

/** The verdict line the prompt asks for, and the rest; Unclear when the model gave none. */
export function verdictOf(text: string): Pick<TaskAudit, "verdict" | "text"> {
  const match = /^\s*verdict:\s*(fair|unfair|unclear)\b[.:]?\s*/i.exec(text);
  if (!match?.[1]) return { verdict: "unclear", text: text.trim() };
  return {
    verdict: match[1].toLowerCase() as TaskAudit["verdict"],
    text: text.slice(match[0].length).trim(),
  };
}

/** The task's text files by path, from its bundle or the files an evaluation kept. */
async function taskFiles(
  store: ArtifactStore,
  { bundleKey, filesKey }: Pick<TaskAuditRequest, "bundleKey" | "filesKey">,
): Promise<Map<string, string>> {
  const files = bundleKey
    ? (await expandBundle(store, bundleKey).catch(() => undefined))?.files
    : filesKey
      ? (
          JSON.parse(Buffer.from((await store.getByKey(filesKey)) ?? "{}").toString("utf8")) as {
            files?: { path: string; text?: string }[];
          }
        ).files
      : undefined;
  return new Map((files ?? []).flatMap((file) => (file.text ? [[file.path, file.text]] : [])));
}

const configurationOf = ({ run, trial }: TaskAttempt) =>
  [recordedModelLabel(run), run.thinking ?? "default", harnessLabel(trial.harness)].join(" · ");

/** The task once, every attempt's outcome, then the newest failures' evidence, each part capped. */
async function auditMaterial(
  store: ArtifactStore,
  scope: EvaluationScope,
  files: ReadonlyMap<string, string>,
  attempts: readonly TaskAttempt[],
): Promise<string> {
  const section = (name: string, text: string | undefined, limit: number) =>
    text?.trim() ? `<${name}>\n${excerpt(text.trim(), limit)}\n</${name}>` : "";
  const outcomes = attempts
    .map(
      (attempt) => `${configurationOf(attempt)}: ${failedAttempt(attempt) ? "failed" : "passed"}`,
    )
    .join("\n");
  const failures: string[] = [];
  // Only the newest failures need evidence. Expand one run at a time in the worker,
  // retaining excerpts, not entire runs' logs and transcripts.
  for (const attempt of attempts.filter(failedAttempt).slice(-MAX_FAILURES)) {
    const run = await getEvaluation(store, scope, attempt.run.id);
    const trial = run?.trials[attempt.index];
    if (!trial) continue;
    const prefix = `${evaluationPrefix(scope, attempt.run.id)}artifacts/`;
    const output = await Promise.all(
      trial.artifacts
        .filter((name) => VERIFIER_FILE.test(name))
        .sort()
        .map(async (name) => {
          const bytes = await store.getByKey(`${prefix}${name}`);
          return `${name.split("/").at(-1)}:\n${Buffer.from(bytes ?? []).toString("utf8")}`;
        }),
    );
    failures.push(
      [
        `<failed_attempt configuration="${configurationOf(attempt)}">`,
        section("verifier_checks", JSON.stringify(attempt.trial.rewards), 1_000),
        timeLimit(attempt.trial) ?? "",
        section("verifier_output", output.join("\n\n"), 12_000),
        section("explanation", attempt.trial.failureSummary?.text, 2_000),
        "</failed_attempt>",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  return [
    section("instruction", files.get("instruction.md"), 10_000),
    section("held_out_tests", files.get("tests/test.patch"), 30_000),
    section("reference_solution", files.get("solution/gold.patch"), 20_000),
    section("attempts", outcomes, 5_000),
    ...failures,
  ]
    .filter(Boolean)
    .join("\n\n");
}
