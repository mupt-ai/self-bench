import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { REVIEW_RUN_ACCESS_GRANT, runKey } from "../../code-review/run/contracts.js";
import { isCodeReview, type RepoStore } from "../../db/repos.js";
import type { ReviewRunJobs } from "../../db/review-run-jobs.js";
import type { UserStore } from "../../db/users.js";
import { readToken } from "../../lib/signed-token.js";
import { sendJson } from "../http.js";
import { reviewAccess } from "./review-source.js";

const grant = runKey.extend({ expires: z.number(), snapshot: z.boolean() });

/** Trusted worker only. The OAuth token is ephemeral, never a workflow argument or saved result. */
export async function reviewRunWorkerAccess(
  request: IncomingMessage,
  response: ServerResponse,
  secret: string,
  options: {
    jobs: ReviewRunJobs;
    users: UserStore;
    repos: Pick<RepoStore, "find">;
    fetchImpl?: typeof fetch;
  },
) {
  response.setHeader("cache-control", "private, no-store");
  const denied = () => sendJson(response, 403, { error: "Review access denied." });
  const parsed = grant.safeParse(
    readToken(
      request.headers.authorization?.replace(/^Bearer /, "") ?? "",
      secret,
      REVIEW_RUN_ACCESS_GRANT,
    ),
  );
  if (!parsed.success || parsed.data.expires <= Date.now()) return denied();
  const { jobs, users, repos, fetchImpl } = options;
  const key = parsed.data;
  const job = await jobs.read(key);
  if (job?.status !== "running" || job.expiresAt.getTime() <= Date.now()) return denied();
  const user = await users.findByGitHubId(job.userGithubId);
  if (user?.id !== job.userId) return denied();
  const tenant = (await users.orgsFor(user.id)).find(({ id }) => id === job.orgId);
  if (!tenant) return denied();
  const repo = await repos.find(tenant.id, job.repository);
  if (!repo || !isCodeReview(repo) || repo.id !== job.repoId || repo.githubId !== job.githubRepoId)
    return denied();
  const access = await reviewAccess(
    users,
    job.userGithubId,
    tenant,
    job.repository,
    job.githubRepoId,
    fetchImpl,
  );
  if (!access) return denied();
  return sendJson(response, 200, { ok: true, ...(key.snapshot && { token: access.token }) });
}
