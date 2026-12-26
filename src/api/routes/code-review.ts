import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { reviewAttempt } from "../../code-review/attempt.js";
import { reviewModel } from "../../code-review/model.js";
import { validationEvidenceFiles } from "../../code-review/snapshot/evidence-files.js";
import { reviewTaskFiles } from "../../code-review/snapshot/harbor.js";
import { buildReviewDataset, withReviewSnapshot } from "../../code-review/snapshot/index.js";
import { reviewStore } from "../../code-review/store.js";
import { isCodeReview } from "../../db/repos.js";
import type { User } from "../../db/users.js";
import { explanationSelectionSchema } from "../../evaluation/summaries/explanation-model.js";
import { sha256 } from "../../lib/hash.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import { connectedRepo } from "./connected-repo.js";
import type { PullRequestRoutesOptions } from "./pull-requests.js";
import { queueReviewPreview } from "./review-previews.js";
import { reviewAccess } from "./review-source.js";

const run = z.strictObject({
  caseId: z.string().regex(/^[a-f0-9]{64}$/),
  context: z.enum(["files", "diff", "agent", "agent-plus"]),
  reviewer: explanationSelectionSchema,
  grader: explanationSelectionSchema,
});
const active = new Set<number>();
const decisionSchema = run.pick({ caseId: true }).extend({
  revision: z
    .string()
    .regex(/^(initial|[a-f0-9]{64})$/)
    .optional(),
});

export async function codeReviewRoute(
  options: PullRequestRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
) {
  const match =
    /^\/api\/orgs\/([\w.-]+)\/repos\/([\w.-]+\/[\w.-]+)\/code-review(?:\/(approve|reject|run|[a-f0-9]{64}(?:\.tar\.gz|\/files)))?$/.exec(
      url.pathname,
    );
  if (!match?.[1] || !match[2]) return false;
  const action = match[3];
  const deciding = action === "approve" || action === "reject";
  const post = deciding || action === "run";
  if (request.method !== (post ? "POST" : "GET")) return false;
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
  const fetchImpl = options.fetchImpl ?? fetch;
  const access = await reviewAccess(
    options.users,
    user.githubId,
    tenant,
    repo.fullName,
    repo.githubId,
    fetchImpl,
  );
  if (!access) {
    sendJson(response, 403, { error: "The connected GitHub repository is not accessible." });
    return true;
  }
  const { token, current } = access;
  const store = reviewStore(options.artifacts, tenant.id, repo.id);
  if (!action) {
    sendJson(response, 200, await store.results());
    return true;
  }
  const preview = action.endsWith("/files");
  const exclusive = !deciding && !preview;
  if (exclusive && active.has(tenant.id)) {
    sendJson(response, 429, {
      error: "Another code review operation is running. Try again shortly.",
    });
    return true;
  }
  if (exclusive) active.add(tenant.id);
  let stage = "Invalid code review request.";
  try {
    const body = post ? JSON.parse((await readBody(request, 8192)).toString()) : undefined;
    const selection = action === "run" ? run.parse(body) : undefined;
    const decision = deciding ? decisionSchema.parse(body) : undefined;
    const seed = await store.readCase(selection?.caseId ?? decision?.caseId ?? action.slice(0, 64));
    if (!seed || seed.repository.toLowerCase() !== current.fullName.toLowerCase()) {
      sendJson(response, 404, { error: "Review case not found." });
      return true;
    }
    if (deciding) {
      if (seed.protocol !== "validationbench-v1") {
        sendJson(response, 409, { error: "Archived review cases are read-only." });
        return true;
      }
      if (!(await store.decide(seed.id, action, user.id, decision?.revision))) {
        sendJson(response, 409, {
          error: "This case has been excluded. Review the latest revision before approving.",
        });
        return true;
      }
      sendJson(response, 200, { caseId: seed.id, decision: action });
      return true;
    }
    if (preview) {
      stage = "Could not load the task files. Check GitHub access and snapshot limits.";
      const files = queueReviewPreview(tenant.id, `${user.id}/${repo.id}/${seed.id}`, () =>
        withReviewSnapshot(seed, { token }, async (snapshot) =>
          seed.protocol === "validationbench-v1"
            ? validationEvidenceFiles(seed, snapshot)
            : reviewTaskFiles(seed, snapshot),
        ),
      );
      if (!files)
        sendJson(response, 429, { error: "Too many tasks are loading. Try again shortly." });
      else sendJson(response, 200, { taskId: seed.id, files: await files });
      return true;
    }
    if ((await store.states()).get(seed.id)?.state !== "accepted") {
      sendJson(response, 409, {
        error: "Approve the candidate evidence before running or exporting this case.",
      });
      return true;
    }
    stage = "Could not reconstruct the review snapshot. Check GitHub access and snapshot limits.";
    await withReviewSnapshot(seed, { token }, async (snapshot) => {
      if (!selection) {
        const bytes = await buildReviewDataset(seed, snapshot);
        response.writeHead(200, {
          "content-type": "application/gzip",
          "content-disposition": `attachment; filename="${action}"`,
          "x-content-sha256": sha256(bytes),
        });
        response.end(bytes);
        return;
      }
      const deps = options.reviewGateway;
      if (!deps) {
        sendJson(response, 409, { error: "This deployment needs a model credential vault." });
        return;
      }
      const id = randomUUID();
      stage = "Choose supported, non-search models and workspace API keys.";
      const reviewer = await reviewModel(deps, tenant.id, selection.reviewer, id, "reviewer");
      const grader = await reviewModel(deps, tenant.id, selection.grader, id, "grader");
      const result = await reviewAttempt(
        { id, reviewer: selection.reviewer.model, grader: selection.grader.model },
        seed,
        snapshot,
        selection.context,
        reviewer,
        grader,
      );
      stage = "Unable to save review results.";
      await store.saveRun(result);
      if (result.score === null) {
        sendJson(response, 502, {
          error:
            result.failure === "grading"
              ? "Grading failed. Check the judge model and its structured response."
              : "Review failed. Check model availability, spend caps and diff size.",
          id,
        });
      } else sendJson(response, 200, result);
    });
  } catch {
    sendJson(response, 400, { error: stage });
  } finally {
    if (exclusive) active.delete(tenant.id);
  }
  return true;
}
