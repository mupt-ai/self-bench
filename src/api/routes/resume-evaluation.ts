import type { IncomingMessage, ServerResponse } from "node:http";
import type { EvaluationScope } from "../../contracts/evaluation-scope.js";
import type { User } from "../../db/users.js";
import { authorizeRetry } from "../../evaluation/batches/private.js";
import { getEvaluation } from "../../evaluation/store.js";
import { HttpError } from "../../lib/http-error.js";
import { sendJson, trustedMutation } from "../http.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";

type Options = Pick<EvaluationRoutesOptions, "artifacts" | "publicUrl" | "resume">;

interface Context {
  scope: EvaluationScope;
  evaluationId: string;
  user: User;
}

/**
 * `POST …/evaluations/<id>/resume`: signals a paused/blocked evaluation workflow to resume
 * scheduling (retrying any preserved grading-only trials first, then re-probing before fanout).
 */
export async function resumeEvaluationRoute(
  options: Options,
  request: IncomingMessage,
  response: ServerResponse,
  context: Context,
): Promise<void> {
  if (!trustedMutation(request, options.publicUrl, context.user)) {
    sendJson(response, 403, { error: "Same-origin JSON request required" });
    return;
  }
  if (!options.resume) {
    sendJson(response, 409, { error: "Resuming evaluations is unavailable on this deployment." });
    return;
  }
  const run = await getEvaluation(options.artifacts, context.scope, context.evaluationId);
  if (!run || run.deletedAt) {
    sendJson(response, 404, { error: "Evaluation not found" });
    return;
  }
  try {
    authorizeRetry([run], context.user);
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    sendJson(response, error.status, { error: error.message });
    return;
  }
  if (run.status !== "running" || !run.blocked) {
    sendJson(response, 409, { error: "This evaluation is not currently blocked." });
    return;
  }
  const signalled = await options.resume(context.scope, run.id);
  if (!signalled) {
    sendJson(response, 409, { error: "This evaluation workflow is no longer running." });
    return;
  }
  const { blocked: _cleared, ...resumed } = run;
  sendJson(response, 202, resumed);
}
