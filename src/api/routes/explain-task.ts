import { z } from "zod";
import { runScope } from "../../evaluation/scoped-runs.js";
import { explanationSelectionSchema } from "../../evaluation/summaries/explanation-model.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import type { ScopedRequest } from "./evaluation-scope.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";
import { trialExplanation } from "./explain-trial.js";
import { scopedResults } from "./results.js";

const selection = z.strictObject({
  runId: z.string().min(1),
  taskId: z.string().min(1),
  configuration: z.string().optional(),
  explanation: explanationSelectionSchema.optional(),
});

/** Start only the latest unexplained failures, with the single-trial authorization checks. */
export async function explainTask(
  options: EvaluationRoutesOptions,
  { request, response, owner, user, dataset }: ScopedRequest,
) {
  if (!trustedMutation(request, options.publicUrl, user)) {
    sendJson(response, 403, { error: "Same-origin JSON request required" });
    return;
  }
  let body: z.infer<typeof selection>;
  try {
    body = selection.parse(JSON.parse((await readBody(request, 8192)).toString()));
  } catch {
    sendJson(response, 400, { error: "Specify a task and valid explanation settings." });
    return;
  }
  const { runId, taskId, configuration, explanation } = body;
  const { scope, orgId } = owner;
  const report = await scopedResults(options.artifacts, scope, dataset);
  const task = report.taskResults.find((item) => item.runId === runId && item.taskId === taskId);
  const failures = (task?.results ?? [])
    .filter(
      (result) =>
        !result.passed &&
        !result.failureSummary &&
        (!configuration || configuration === result.configuration),
    )
    .map(({ evaluationId, harness }) => ({ evaluationId, harness }));
  if (!failures.length) {
    sendJson(response, 409, { error: "no unexplained failure to explain on this task" });
    return;
  }
  for (const { evaluationId, harness } of failures) {
    const result = await trialExplanation(
      options,
      {
        scope: (await runScope(options.artifacts, scope, dataset, evaluationId)) ?? scope,
        user,
        orgId,
        evaluationId,
        env: options.env ?? process.env,
      },
      { runId, taskId, harness },
      explanation,
    );
    if (result.status !== 202) {
      sendJson(response, result.status, result.body);
      return;
    }
  }
  sendJson(response, 202, { failures });
}
