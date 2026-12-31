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
const legacyCancel = z.object({ id: z.uuid() });

const address =
  /^\/api\/orgs\/([\w.-]+)\/repos\/([\w.-]+\/[\w.-]+)\/code-review\/(?:batches(?:\/([0-9a-fA-F-]{36})(\/cancel)?)?|dataset(\/decide|\/cancel)?)$/;

/**
 * A repository's Code Review batches. GET …/code-review/batches lists them, newest first; POST
 * starts one (a body of limit, three model selections, optional spend cap and access
 * confirmation). GET …/batches/<id> reads one and POST …/batches/<id>/cancel stops it. A batch
 * saves each pull request it verifies as a task awaiting review, so the whole workspace sees its
 * progress and tasks; its models and unverified evidence stay with whoever started it.
 *
 * …/code-review/dataset is the address CLIs already installed use: it starts a batch, reads the
 * latest one and cancels by `id`. Its decide step is gone, since a batch no longer waits for one.
 */
export async function reviewBatchRoute(
  options: PullRequestRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
) {
  const match = address.exec(url.pathname);
  if (!match?.[1] || !match[2]) return false;
  const legacy = match[5] ?? (url.pathname.endsWith("/dataset") ? "" : undefined);
  const id = match[3]?.toLowerCase();
  const cancelling = !!match[4] || legacy === "/cancel";
  const post = request.method === "POST";
  if (!post && request.method !== "GET") return false;
  if (post ? !!id && !cancelling : cancelling || legacy === "/decide") return false;
  response.setHeader("cache-control", "private, no-store");
  if (post && options.publicUrl && !trustedMutation(request, options.publicUrl, user)) {
    sendJson(response, 403, { error: "Same-origin JSON request required." });
    return true;
  }
  if (legacy === "/decide") {
    sendJson(response, 410, {
      error:
        "Batches no longer wait for a decision. Verified tasks are in the dataset: approve or reject each one there.",
    });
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
  const batches = options.reviewBatches;
  if (!batches) {
    sendJson(response, 409, { error: "This deployment needs a generation worker." });
    return true;
  }
  const scope = { orgId: tenant.id, repoId: repo.id };
  if (!post) {
    if (id) {
      const batch = await batches.read(scope, id);
      if (batch) sendJson(response, 200, batch);
      else sendJson(response, 404, { error: "Batch not found." });
      return true;
    }
    const all = await batches.list(scope);
    sendJson(
      response,
      200,
      legacy === undefined ? { batches: all } : (all[0] ?? { phase: "idle" }),
    );
    return true;
  }
  const owner = { ...scope, userId: user.id };
  let stage = "Invalid batch request.";
  try {
    const body = JSON.parse((await readBody(request, 8192)).toString());
    if (cancelling) {
      const batch = id ?? legacyCancel.parse(body).id;
      if (await batches.cancel(scope, batch)) sendJson(response, 202, { id: batch });
      else sendJson(response, 409, { error: "This batch is not running." });
      return true;
    }
    const input = start.parse(body);
    const dataset: DatasetScope = {
      protocol: "validationbench-v1",
      repository: access.current.fullName,
      githubId: access.current.githubId,
      limit: input.limit ?? input.scanLimit ?? 0,
      reviewers: input.reviewers,
      ...(input.maxCostUsd !== undefined && { maxCostUsd: input.maxCostUsd }),
    };
    const problem = scopeProblem(dataset);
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
    await batchModels(options.reviewGateway, owner, dataset, privateVault);
    stage = "Could not start the batch.";
    const started = await batches.start(owner, dataset, user);
    if (started) sendJson(response, 202, started);
    else sendJson(response, 409, { error: "A batch for this repository is still running." });
  } catch {
    sendJson(response, 400, { error: stage });
  }
  return true;
}
