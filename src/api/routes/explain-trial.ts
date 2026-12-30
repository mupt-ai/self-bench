import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { managedOffer } from "../../contracts/config/managed.js";
import type { EvaluationScope } from "../../contracts/evaluation-scope.js";
import { harnessIdSchema } from "../../contracts/harnesses.js";
import type { User } from "../../db/users.js";
import { getEvaluation } from "../../evaluation/store.js";
import {
  explanationModel,
  explanationSelectionSchema,
} from "../../evaluation/summaries/explanation-model.js";
import { materialKey } from "../../evaluation/summaries/failure-material.js";
import { explainable } from "../../evaluation/summaries/failure-summary.js";
import type { FailedTrial } from "../../evaluation/types.js";
import { BadRequestError, HttpError } from "../../lib/http-error.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";
import { frozenTrialBundle } from "./trial-task.js";

/** How long after an explanation ended without one the same trial may be asked again. */
const RETRY_AFTER_MS = 10 * 60_000;

const trialSchema = z
  .object({ runId: z.string().min(1), taskId: z.string().min(1), harness: harnessIdSchema })
  .strict();

type Options = Pick<EvaluationRoutesOptions, "artifacts" | "vault" | "publicUrl" | "explain">;
interface Context {
  /** The repository's or benchmark's evaluations, and the org that owns them. */
  scope: EvaluationScope;
  orgId: number;
  evaluationId: string;
  user: User;
  env: NodeJS.ProcessEnv;
}

/**
 * `…/evaluations/<id>/explain`, for one trial named by its task and harness (Explain Failure in
 * the app). GET tells whether it can be explained, is running, or already was; POST starts it.
 * A saved-key request is explicit consent to send the trial's material through that key's provider.
 * Requests without a saved selection retain the platform-funded behavior where available.
 */
export async function explainTrial(
  options: Options,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  context: Context,
): Promise<void> {
  if (request.method === "POST" && !trustedMutation(request, options.publicUrl, context.user)) {
    sendJson(response, 403, { error: "Same-origin JSON request required" });
    return;
  }
  const raw = request.method === "POST" ? (await readBody(request, 4_096)).toString() : undefined;
  let identity: z.infer<typeof trialSchema>;
  let selection: z.infer<typeof explanationSelectionSchema> | undefined;
  try {
    if (raw !== undefined) {
      const { explanation, ...trial } = trialSchema
        .extend({ explanation: explanationSelectionSchema.optional() })
        .parse(JSON.parse(raw));
      identity = trial;
      selection = explanation;
    } else identity = trialSchema.parse(Object.fromEntries(url.searchParams));
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      sendJson(response, 400, { error: "Name the trial by its runId, taskId and harness." });
      return;
    }
    throw error;
  }
  const result = await trialExplanation(
    options,
    context,
    identity,
    selection,
    request.method === "GET",
  );
  sendJson(response, result.status, result.body);
}

export async function trialExplanation(
  options: Options,
  context: Context,
  identity: z.infer<typeof trialSchema>,
  selection?: z.infer<typeof explanationSelectionSchema>,
  reading = false,
) {
  const reply = (
    status: number,
    body: {
      error?: string;
      available?: boolean;
      running?: boolean;
      reason?: string;
      explained?: boolean;
    },
  ) => ({ status, body });
  const found = await explainableTrial(options, context, identity);
  if ("status" in found) {
    if (reading && found.status !== 404)
      return reply(200, {
        available: false,
        running: false,
        reason: found.error,
        ...(found.explained ? { explained: true } : {}),
      });
    return reply(found.status, { error: found.error });
  }
  const { trial, explainer } = found;
  const { running, endedAt } = await explainer.state(trial);
  const waiting = !running && endedAt !== undefined && Date.now() - endedAt < RETRY_AFTER_MS;
  const reason = "Its last explanation just ended without one. Try again in a few minutes.";
  if (reading) {
    return reply(200, { available: !waiting, running, ...(waiting ? { reason } : {}) });
  }
  if (waiting) {
    return reply(429, { error: reason });
  }
  if (!running) {
    if (selection) {
      const credential = await options.vault?.credentials.find(
        context.orgId,
        selection.credentialId,
      );
      try {
        if (!credential) throw new BadRequestError("The selected model API key is unavailable.");
        explanationModel(credential, selection.model, context.env);
      } catch (error) {
        if (error instanceof HttpError) {
          return reply(error.status, { error: error.message });
        }
        throw error;
      }
      trial.explanation = { ...selection, orgId: context.orgId };
    } else if (!managedOffer(context.env).models) {
      return reply(400, { error: "Choose a saved model API key and explanation model." });
    }
    await explainer.start(trial);
  }
  return reply(202, {});
}

async function explainableTrial(
  options: Options,
  { scope, orgId, evaluationId }: Context,
  identity: z.infer<typeof trialSchema>,
): Promise<
  | { trial: FailedTrial; explainer: NonNullable<Options["explain"]> }
  | { status: number; error: string; explained?: boolean }
> {
  if (!options.explain)
    return {
      status: 409,
      error: "Failure explanations are unavailable on this deployment.",
    };
  const run = await getEvaluation(options.artifacts, scope, evaluationId, { includeOutput: false });
  const index =
    run?.trials.findIndex(
      (trial) =>
        trial.runId === identity.runId &&
        trial.taskId === identity.taskId &&
        trial.harness === identity.harness,
    ) ?? -1;
  const trial = run?.trials[index];
  if (!run || !trial) return { status: 404, error: "Trial not found" };
  if (!explainable(trial))
    return {
      status: 409,
      error: "Only a trial that failed its tests and has no explanation yet can be explained.",
      ...(trial.failureSummary ? { explained: true } : {}),
    };
  const bundleKey = await frozenTrialBundle(options.vault, { scope, orgId }, run, index);
  const failed = { ...scope, id: run.id, index };
  if (!bundleKey && !(await options.artifacts.stat(materialKey(failed))))
    return { status: 409, error: "This trial's task was not recorded, so it can't be explained." };
  return { trial: { ...failed, ...(bundleKey ? { bundleKey } : {}) }, explainer: options.explain };
}
