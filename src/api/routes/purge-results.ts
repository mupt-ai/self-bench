import type { IncomingMessage, ServerResponse } from "node:http";
import type { EvaluationScope } from "../../contracts/evaluation-scope.js";
import type { User } from "../../db/users.js";
import type { EvaluationDataset } from "../../evaluation/dataset.js";
import { purgeHiddenResults } from "../../evaluation/trials/purge.js";
import { sendJson, trustedMutation } from "../http.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";

/**
 * `POST …/evaluations/purge`: deletes the stored files of trials that results hide, as a replaced
 * or deleted task's are, unless a release uses their run. `?apply=true` deletes; without it the
 * answer only reports what would go. Deletion can't be undone.
 */
export async function purgeResultsRoute(
  options: EvaluationRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  context: { scope: EvaluationScope; orgId: number; dataset: EvaluationDataset; user: User },
): Promise<void> {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed" });
    return;
  }
  if (!trustedMutation(request, options.publicUrl, context.user)) {
    sendJson(response, 403, { error: "Same-origin JSON request required" });
    return;
  }
  const { scope, orgId, dataset } = context;
  const apply = url.searchParams.get("apply") === "true";
  sendJson(
    response,
    200,
    await purgeHiddenResults(
      options.artifacts,
      scope,
      orgId,
      dataset,
      options.publicLines?.store,
      apply,
    ),
  );
}
