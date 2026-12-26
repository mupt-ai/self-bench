import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { validationEvidenceFiles } from "../../code-review/snapshot/evidence-files.js";
import { reviewTaskFiles } from "../../code-review/snapshot/harbor.js";
import { withReviewSnapshot } from "../../code-review/snapshot/index.js";
import { reviewStore } from "../../code-review/store.js";
import { isCodeReview } from "../../db/repos.js";
import type { User } from "../../db/users.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import { executeCodeReview, reviewRunSelection } from "./code-review-run.js";
import { connectedRepo } from "./connected-repo.js";
import type { PullRequestRoutesOptions } from "./pull-requests.js";
import { queueReviewPreview } from "./review-previews.js";
import { reviewAccess } from "./review-source.js";

const active = new Set<number>();
const decisionSchema = reviewRunSelection.pick({ caseId: true }).extend({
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
  if (action.endsWith(".tar.gz")) {
    sendJson(response, 410, {
      error: "Runnable Code Review exports are retired. View the private case evidence instead.",
    });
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
  let stage =
    "Invalid code review request. Confirm spend and select a reviewer and two judges to run a review.";
  try {
    const body = post ? JSON.parse((await readBody(request, 8192)).toString()) : undefined;
    const selection = action === "run" ? reviewRunSelection.parse(body) : undefined;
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
    if (seed.protocol !== "validationbench-v1") {
      sendJson(response, 409, {
        error: "This archived case has no valid ValidationBench answer key.",
      });
      return true;
    }
    if ((await store.states()).get(seed.id)?.state !== "accepted") {
      sendJson(response, 409, {
        error: "Approve the candidate evidence before running this case.",
      });
      return true;
    }
    if (selection) {
      await executeCodeReview({
        response,
        store,
        seed,
        selection,
        deps: options.reviewGateway,
        orgId: tenant.id,
        token,
      });
    }
  } catch {
    sendJson(response, 400, { error: stage });
  } finally {
    if (exclusive) active.delete(tenant.id);
  }
  return true;
}
