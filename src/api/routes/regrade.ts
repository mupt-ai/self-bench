import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { type EvaluationScope, sameScope } from "../../contracts/evaluation-scope.js";
import type { User } from "../../db/users.js";
import { getEvaluation } from "../../evaluation/store.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";

const regradeBodySchema = z
  .object({
    trials: z.array(z.number().int().nonnegative()).min(1).optional(),
  })
  .strict();

type Options = Pick<EvaluationRoutesOptions, "artifacts" | "vault" | "publicUrl" | "regrade">;

interface Context {
  scope: EvaluationScope;
  orgId: number;
  evaluationId: string;
  user: User;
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
  if (raw) {
    try {
      requested = regradeBodySchema.parse(JSON.parse(raw)).trials;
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
  const started = await options.regrade(frozen, indices);
  if (!started) {
    sendJson(response, 409, { error: "A re-grade is already running for this evaluation." });
    return;
  }
  sendJson(response, 202, { id: run.id, trials: indices });
}
