import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { LOCAL_DOCKER_SANDBOX } from "../../contracts/config/providers.js";
import { type EvaluationScope, sameScope } from "../../contracts/evaluation-scope.js";
import type { User } from "../../db/users.js";
import { authorizeRegrade } from "../../evaluation/batches/private.js";
import type { EvaluationDataset } from "../../evaluation/dataset.js";
import { getEvaluation } from "../../evaluation/store.js";
import type { EvaluationInput } from "../../evaluation/types.js";
import { HttpError } from "../../lib/http-error.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";
import { withCredentialOverride } from "./regrade-credentials.js";
import { currentTaskInput } from "./regrade-current.js";

const regradeBodySchema = z
  .object({
    trials: z.array(z.number().int().nonnegative()).min(1).optional(),
    currentTask: z.boolean().optional(),
    /** Credentials to grade with in place of the run's saved ones (a deleted one can't grade). */
    sandboxCredentialId: z
      .union([z.uuid(), z.literal("managed-sandbox"), z.literal(LOCAL_DOCKER_SANDBOX)])
      .optional(),
    judgeCredentialId: z.uuid().optional(),
  })
  .strict();

type Options = Pick<
  EvaluationRoutesOptions,
  "artifacts" | "vault" | "publicUrl" | "regrade" | "env"
>;

export interface Context {
  scope: EvaluationScope;
  orgId: number;
  evaluationId: string;
  user: User;
  /** What a re-grade against the current task reads the scope's tasks from. */
  dataset?: Pick<EvaluationDataset, "select">;
  /** The scope's grading hosts now, which a re-grade uses instead of the ones its run started with. */
  gradingHosts?: readonly string[];
}

/** `input` graded with `hosts`; unchanged (the same object) when it already is. */
function withGradingHosts(input: EvaluationInput, hosts: readonly string[] = []): EvaluationInput {
  const { gradingHosts = [], ...rest } = input;
  if (gradingHosts.join() === hosts.join()) return input;
  return hosts.length > 0 ? { ...rest, gradingHosts: [...hosts] } : rest;
}

/**
 * `POST …/evaluations/<id>/regrade`: re-runs verification against persisted solver artifacts
 * (`trial.solverArchiveKey`, which may be imported: importTrialOutput) for all regradable trials in
 * the run or the requested `trials` indices, without re-running the solver. `currentTask` grades
 * against the scope's current tasks; `sandboxCredentialId` and `judgeCredentialId` grade with
 * those credentials, saved on the batch's reservation, when the run's own are gone. The tests reach
 * the sites the repository allows now (`gradingHosts`).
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
  let override: Parameters<typeof withCredentialOverride>[1] = {};
  if (raw) {
    try {
      const body = regradeBodySchema.parse(JSON.parse(raw));
      requested = body.trials;
      currentTask = body.currentTask === true;
      override = {
        ...(body.sandboxCredentialId ? { sandboxCredentialId: body.sandboxCredentialId } : {}),
        ...(body.judgeCredentialId ? { judgeCredentialId: body.judgeCredentialId } : {}),
      };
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
  try {
    // A re-grade calls a private subscription judge on its owner's plan. A new judge is checked below.
    if (!override.judgeCredentialId) authorizeRegrade(frozen, context.user);
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    sendJson(response, error.status, { error: error.message });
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
      const swapped = await currentTaskInput(frozen, run.trials, indices, context, !!requested);
      if ("error" in swapped) {
        sendJson(response, 409, { error: swapped.error });
        return;
      }
      ({ input, indices } = swapped);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      sendJson(response, error.status, { error: error.message });
      return;
    }
  }
  try {
    input = await withCredentialOverride(input, override, {
      orgId: context.orgId,
      user: context.user,
      ...(options.vault ? { vault: options.vault } : {}),
      env: options.env ?? process.env,
    });
    authorizeRegrade(input, context.user);
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    sendJson(response, error.status, { error: error.message });
    return;
  }
  const hosted = withGradingHosts(input, context.gradingHosts);
  // A trial must match its batch exactly, so the sites can't change under a run still going.
  if (hosted !== input && !run.finishedAt) {
    sendJson(response, 409, {
      error: "The sites tests can reach changed since this run started. Re-grade once it finishes.",
    });
    return;
  }
  input = hosted;
  // Trials run only what the batch reserved, so the batch names what changed from now on.
  const swapped = input !== frozen && batch;
  if (swapped && !(await options.vault?.batches.updateInput(swapped.id, input, frozen))) {
    sendJson(response, 409, { error: "Another re-grade changed this evaluation. Try again." });
    return;
  }
  const started = await options.regrade(input, indices);
  if (!started) {
    if (swapped) await options.vault?.batches.updateInput(swapped.id, frozen, input);
    sendJson(response, 409, { error: "A re-grade is already running for this evaluation." });
    return;
  }
  sendJson(response, 202, { id: run.id, trials: indices });
}
