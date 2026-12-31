import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { validationEvidenceFiles } from "../../code-review/snapshot/evidence-files.js";
import { reviewTaskFiles } from "../../code-review/snapshot/harbor.js";
import { reviewDiff } from "../../code-review/snapshot/index.js";
import { reviewStore } from "../../code-review/store.js";
import { isCodeReview } from "../../db/repos.js";
import type { User } from "../../db/users.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import { codeReviewJobsRoute } from "./code-review-jobs.js";
import { connectedRepo } from "./connected-repo.js";
import type { PullRequestRoutesOptions } from "./pull-requests.js";
import { queueReviewDiff } from "./review-previews.js";
import { reviewAccess } from "./review-source.js";

const decisionSchema = z.strictObject({
  caseId: z.string().regex(/^[a-f0-9]{64}$/),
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
    /^\/api\/orgs\/([\w.-]+)\/repos\/([\w.-]+\/[\w.-]+)\/code-review(?:\/(approve|reject|run(?:\/([0-9a-fA-F-]{36}))?|[a-f0-9]{64}(?:\.tar\.gz|\/files)))?$/.exec(
      url.pathname,
    );
  if (!match?.[1] || !match[2]) return false;
  const action = match[3];
  const deciding = action === "approve" || action === "reject";
  const run = action === "run" || !!match[4];
  const post = request.method === "POST";
  if (!(post ? deciding || action === "run" : request.method === "GET" && !deciding)) return false;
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
  if (run) {
    const id = match[4]?.toLowerCase();
    if (id && !z.uuid().safeParse(id).success) {
      sendJson(response, 404, { error: "Review run not found." });
      return true;
    }
    await codeReviewJobsRoute({
      request,
      response,
      runId: id,
      owner: { orgId: tenant.id, repoId: repo.id, userId: user.id },
      userGithubId: user.githubId,
      githubRepoId: repo.githubId,
      repository: current.fullName,
      store,
      client: options.reviewRuns,
    });
    return true;
  }
  if (!action) {
    sendJson(
      response,
      200,
      await store.results(
        await options.reviewRunArchive?.recentResults({ orgId: tenant.id, repoId: repo.id }),
      ),
    );
    return true;
  }
  if (action.endsWith(".tar.gz")) {
    sendJson(response, 410, {
      error: "Runnable Code Review exports are retired. View the private case evidence instead.",
    });
    return true;
  }
  const preview = action.endsWith("/files");
  let stage = "Invalid code review request.";
  try {
    const body = post ? JSON.parse((await readBody(request, 8192)).toString()) : undefined;
    const decision = deciding ? decisionSchema.parse(body) : undefined;
    const seed = await store.readCase(decision?.caseId ?? action.slice(0, 64));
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
      let diff = await store.readDiff(seed);
      if (diff === undefined) {
        // A case saved before diffs were kept: download only its change, once.
        const fetched = queueReviewDiff(
          tenant.id,
          `${user.id}/${repo.id}/${seed.baseSha}-${seed.headSha}`,
          async () => {
            const found = await reviewDiff(seed, { token });
            // If it cannot be kept, the next open fetches it again.
            await store.saveDiff(seed, found).catch(() => undefined);
            return found;
          },
        );
        if (!fetched) {
          sendJson(response, 429, { error: "Too many tasks are loading. Try again shortly." });
          return true;
        }
        diff = await fetched;
      }
      const files =
        seed.protocol === "validationbench-v1"
          ? validationEvidenceFiles(seed, diff)
          : reviewTaskFiles(seed, diff);
      sendJson(response, 200, { taskId: seed.id, files });
      return true;
    }
  } catch {
    sendJson(response, 400, { error: stage });
  }
  return true;
}
