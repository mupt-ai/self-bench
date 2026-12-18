import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { type EvaluationScope, sameScope } from "../../contracts/evaluation-scope.js";
import type { User } from "../../db/users.js";
import type { EvaluationDataset } from "../../evaluation/dataset.js";
import { getEvaluation } from "../../evaluation/store.js";
import type { EvaluationInput } from "../../evaluation/types.js";
import { HttpError } from "../../lib/http-error.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";

const regradeBodySchema = z
  .object({
    trials: z.array(z.number().int().nonnegative()).min(1).optional(),
    currentTask: z.boolean().optional(),
  })
  .strict();

type Options = Pick<EvaluationRoutesOptions, "artifacts" | "vault" | "publicUrl" | "regrade">;

interface Context {
  scope: EvaluationScope;
  orgId: number;
  evaluationId: string;
  user: User;
  /** What a re-grade against the current task reads the scope's tasks from. */
  dataset?: Pick<EvaluationDataset, "select">;
}

/**
 * `POST …/evaluations/<id>/regrade`: re-runs verification against persisted solver artifacts
 * (`trial.solverArchiveKey`) for all regradable trials in the run or the requested `trials` indices,
 * without re-running the solver.
 */
export async function regradeEvaluation(
  options: Options,
  request: IncomingMessage,
  response: ServerResponse,
  context: Context,
): Promise<void> {
  if (!trustedMutation(request, options.publicUrl, context.user)) {
    sendJson(response, 403, { error: "Same-origin JSON request required" });
    return;
  }
  if (!options.regrade) {
    sendJson(response, 409, { error: "Re-grading is unavailable on this deployment." });
    return;
  }
  const raw = (await readBody(request, 16_384)).toString().trim();
  let requested: number[] | undefined;
  let currentTask = false;
  if (raw) {
    try {
      const body = regradeBodySchema.parse(JSON.parse(raw));
      requested = body.trials;
      currentTask = body.currentTask === true;
    } catch (error) {
      if (error instanceof z.ZodError || error instanceof SyntaxError) {
        sendJson(response, 400, { error: "Invalid regrade request body" });
        return;
      }
      throw error;
    }
  }
  const run = await getEvaluation(options.artifacts, context.scope, context.evaluationId);
  if (!run || run.deletedAt) {
    sendJson(response, 404, { error: "Evaluation not found" });
    return;
  }
  const batch = run.batchId ? await options.vault?.batches.find(run.batchId) : undefined;
  const frozen =
    batch && sameScope(batch.scope, context.scope) && batch.orgId === context.orgId
      ? batch.inputs.find((entry) => entry.id === run.id)
      : undefined;
  if (!frozen) {
    sendJson(response, 409, {
      error: "This evaluation's task snapshot is unavailable for re-grading.",
    });
    return;
  }
  let indices: number[];
  if (requested) {
    const unique = [...new Set(requested)];
    if (unique.some((index) => index < 0 || index >= run.trials.length)) {
      sendJson(response, 400, { error: "Trial index out of range" });
      return;
    }
    if (unique.some((index) => !run.trials[index]?.solverArchiveKey)) {
      sendJson(response, 409, {
        error: "One or more selected trials have no persisted solver artifacts to re-grade.",
      });
      return;
    }
    if (
      unique.some((index) => {
        const status = run.trials[index]?.status;
        return status === "queued" || status === "running";
      })
    ) {
      sendJson(response, 409, {
        error: "Wait for active trials to finish before re-grading.",
      });
      return;
    }
    indices = unique;
  } else {
    indices = run.trials.flatMap((trial, index) =>
      trial.solverArchiveKey && trial.status !== "queued" && trial.status !== "running"
        ? [index]
        : [],
    );
    if (indices.length === 0) {
      sendJson(response, 409, {
        error: "This evaluation has no completed or failed trials with persisted solver artifacts.",
      });
      return;
    }
  }
  let input = frozen;
  if (currentTask) {
    try {
      const swapped = await withCurrentTasks(frozen, run.trials, indices, context);
      if ("error" in swapped) {
        sendJson(response, 409, { error: swapped.error });
        return;
      }
      input = swapped.input;
      // Trials run only what the batch reserved, so the batch names the swapped task from now on.
      if (input !== frozen && batch)
        await options.vault?.batches.updateInputs(
          batch.id,
          batch.inputs.map((entry) => (entry.id === run.id ? input : entry)),
        );
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      sendJson(response, error.status, { error: error.message });
      return;
    }
  }
  const started = await options.regrade(input, indices);
  if (!started) {
    sendJson(response, 409, { error: "A re-grade is already running for this evaluation." });
    return;
  }
  sendJson(response, 202, { id: run.id, trials: indices });
}

/**
 * `input` with each selected trial's task swapped for the task's current version in the scope, so
 * a re-grade reads the ground truth, judge prompt and verifier as they are now. A task that is
 * unchanged keeps its frozen entry. The trials move to the new version when they finish
 * (gradeTrial), so its results count where the old version's no longer do.
 */
async function withCurrentTasks(
  input: EvaluationInput,
  trials: readonly { runId: string; taskId: string }[],
  indices: readonly number[],
  context: Context,
): Promise<{ input: EvaluationInput } | { error: string }> {
  if (!context.dataset)
    return { error: "Re-grading against the current task is unavailable here." };
  const current = await context.dataset.select();
  const tasks = [...input.tasks];
  for (const index of indices) {
    const position = Math.floor(index / input.harnesses.length);
    const frozen = tasks[position];
    const trial = trials[index];
    if (!frozen || !trial) return { error: "Trial index out of range" };
    const latest = current.find((task) => task.taskId === frozen.taskId);
    if (!latest) return { error: `${frozen.taskId} is no longer in this benchmark.` };
    if (latest.runId === frozen.runId) continue;
    tasks[position] = { ...latest, replaces: trial.runId };
  }
  return { input: { ...input, tasks } };
}
