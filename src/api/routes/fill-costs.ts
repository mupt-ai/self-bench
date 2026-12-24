import type { IncomingMessage, ServerResponse } from "node:http";
import type { EvaluationScope } from "../../contracts/evaluation-scope.js";
import type { User } from "../../db/users.js";
import { fillCosts } from "../../evaluation/cost/fill.js";
import { HttpError } from "../../lib/http-error.js";
import { sendJson, trustedMutation } from "../http.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";

/** `POST …/evaluations/<id>/costs`: fills in the costs a finished subscription run lacks (fillCosts). */
export async function fillCostsRoute(
  options: Pick<EvaluationRoutesOptions, "artifacts" | "publicUrl">,
  request: IncomingMessage,
  response: ServerResponse,
  context: { scope: EvaluationScope; evaluationId: string; user: User },
): Promise<void> {
  if (!trustedMutation(request, options.publicUrl, context.user)) {
    sendJson(response, 403, { error: "Same-origin JSON request required" });
    return;
  }
  try {
    const { scope, evaluationId: id } = context;
    sendJson(response, 200, { id, ...(await fillCosts(options.artifacts, scope, id)) });
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    sendJson(response, error.status, { error: error.message });
  }
}
