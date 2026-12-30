import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { VALIDATION_BATCH_LIMIT } from "../../code-review/validation/contracts.js";
import { mayUseSubscriptions } from "../../db/api-keys.js";
import { isCodeReview } from "../../db/repos.js";
import type { User } from "../../db/users.js";
import { explanationSelectionSchema } from "../../evaluation/summaries/explanation-model.js";
import { spendCapUsdSchema } from "../../gateway/spend-cap.js";
import { batchModels } from "../../generation/review/models.js";
import { scopeProblem } from "../../generation/review/scope.js";
import type { DatasetScope } from "../../generation/review/types.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import { connectedRepo } from "./connected-repo.js";
import type { PullRequestRoutesOptions } from "./pull-requests.js";
import { reviewAccess } from "./review-source.js";

const caseId = z.string().regex(/^[a-f0-9]{64}$/);
const start = z.strictObject({
  limit: z.int().min(1).max(VALIDATION_BATCH_LIMIT).optional(),
  /** The name for `limit` that CLIs already installed send. */
  scanLimit: z.int().min(1).max(VALIDATION_BATCH_LIMIT).optional(),
  reviewers: z.tuple([
    explanationSelectionSchema,
    explanationSelectionSchema,
    explanationSelectionSchema,
  ]),
  maxCostUsd: spendCapUsdSchema.optional(),
  confirmModelAccess: z.literal(true),
});
const decision = z.strictObject({
  id: z.uuid(),
  accept: z.array(caseId).max(VALIDATION_BATCH_LIMIT),
  reject: z.array(caseId).max(VALIDATION_BATCH_LIMIT),
});
const cancel = z.strictObject({ id: z.uuid() });

const address =
  /^\/api\/orgs\/([\w.-]+)\/repos\/([\w.-]+\/[\w.-]+)\/code-review\/dataset(?:\/(decide|cancel))?$/;

/**
 * The repository's dataset run: GET …/code-review/dataset shows it; POST starts one (a body of
 * limit, three model selections, optional spend cap and access confirmation); POST …/decide
 * names the awaiting cases to publish; POST …/cancel ends the run without publishing. Only the
 * owner who started a run can read its candidates or decide on them.
 */
export async function reviewDatasetRoute(
  options: PullRequestRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
) {
  const match = address.exec(url.pathname);
  if (!match?.[1] || !match[2]) return false;
  const action = match[3];
  const post = request.method === "POST";
  if (!post && request.method !== "GET") return false;
  if (!post && action) return false;
  response.setHeader("cache-control", "private, no-store");
  if (post && options.publicUrl && !trustedMutation(request, options.publicUrl, user)) {
    sendJson(response, 403, { error: "Same-origin JSON request required." });
    return true;
  }
  const connected = await connectedRepo(options, user, match[1], match[2], response);
  if (!connected) return true;
  const { tenant, repo } = connected;
  if (!isCodeReview(repo) || options.auth.githubApiUrl !== "https://api.github.com") {
    sendJson(response, 409, { error: "Connect this GitHub.com repository to Code Review first." });
    return true;
  }
  const access = await reviewAccess(
    options.users,
    user.githubId,
    tenant,
    repo.fullName,
    repo.githubId,
    options.fetchImpl ?? fetch,
  );
  if (!access) {
    sendJson(response, 403, { error: "The connected GitHub repository is not accessible." });
    return true;
  }
  const datasets = options.datasets;
  if (!datasets) {
    sendJson(response, 409, { error: "This deployment needs a generation worker." });
    return true;
  }
  const owner = { orgId: tenant.id, repoId: repo.id, userId: user.id };
  if (!action && !post) {
    sendJson(response, 200, await datasets.status(owner));
    return true;
  }
  let stage = "Invalid dataset request.";
  try {
    if (!action) {
      const body = start.parse(JSON.parse((await readBody(request, 8192)).toString()));
      const scope: DatasetScope = {
        protocol: "validationbench-v1",
        repository: access.current.fullName,
        githubId: access.current.githubId,
        limit: body.limit ?? body.scanLimit ?? 0,
        reviewers: body.reviewers,
        ...(body.maxCostUsd !== undefined && { maxCostUsd: body.maxCostUsd }),
      };
      const problem = scopeProblem(scope);
      if (problem) {
        sendJson(response, 400, { error: problem });
        return true;
      }
      if (!options.reviewGateway?.checkSpendCap) {
        sendJson(response, 409, {
          error: "This deployment needs metered workspace model credentials.",
        });
        return true;
      }
      const privateVault =
        options.reviewGateway.subscription && mayUseSubscriptions(user) ? options.vault : undefined;
      stage = privateVault
        ? "Choose non-search models with hosted API keys or your own Codex subscription for listed OpenAI models. Claude Code subscriptions cannot run verification."
        : "Choose non-search models with hosted API keys. Subscription access is unavailable for this request.";
      await batchModels(options.reviewGateway, owner, scope, privateVault);
      stage = "Could not start the dataset run.";
      const started = await datasets.start(owner, scope, user.githubId);
      if (started) sendJson(response, 202, started);
      else sendJson(response, 409, { error: "A dataset run for this repository is still active." });
      return true;
    }
    const body = JSON.parse((await readBody(request, 8192)).toString());
    const result =
      action === "decide"
        ? await datasets.decide(owner, ...decisionArgs(decision.parse(body)))
        : await datasets.cancel(owner, cancel.parse(body).id);
    if (result.ok) sendJson(response, 202, { id: result.id });
    else sendJson(response, result.code, { error: result.error });
  } catch {
    sendJson(response, 400, { error: stage });
  }
  return true;
}

function decisionArgs(body: z.infer<typeof decision>) {
  return [body.id, { accept: body.accept, reject: body.reject }] as const;
}
