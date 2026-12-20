import type { ServerResponse } from "node:http";
import { z } from "zod";
import { GitHub, Reject } from "../../code-review/history/github.js";
import { incidentCandidates } from "../../code-review/history/incident.js";
import { traceRegression } from "../../code-review/history/regression.js";
import { isPrBenchmark, type RepoStore } from "../../db/repos.js";
import type { Org, UserStore } from "../../db/users.js";
import type { Vault } from "../../db/vault.js";
import { regressionJob } from "../../generation/regressions/job.js";
import { phases, replayArchive } from "../../generation/regressions/replay.js";
import { readToken } from "../../lib/signed-token.js";
import { sendJson } from "../http.js";
import { lookupRepo } from "./github-repos.js";

// Worker callbacks only. OAuth never leaves the API, and no caller can select
// arbitrary commits: each phase reads the plan derived for this member's job.
const grant = z.object({
  orgId: z.int(),
  repoId: z.int(),
  userId: z.int(),
  id: z.uuid(),
  expires: z.number(),
  pull: z.int().positive().optional(),
  phase: z.enum(phases).optional(),
});
export async function reviewSource(
  authorization: string | undefined,
  secret: string,
  response: ServerResponse,
  options: { users: UserStore; repos: Pick<RepoStore, "find">; vault: Vault },
) {
  const denied = () => sendJson(response, 403, { error: "Review source unavailable." });
  const parsed = grant.safeParse(
    readToken(authorization?.replace(/^Bearer /, "") ?? "", secret, "review-source"),
  );
  if (!parsed.success || parsed.data.expires < Date.now()) return denied();
  const key = parsed.data;
  const records = regressionJob(options.vault, key);
  const { value: job, version } = await records.read();
  const { users, repos } = options;
  const user = await users.findByGitHubId(job.userGithubId);
  const tenant =
    user &&
    user.id === key.userId &&
    (await users.orgsFor(user.id)).find((org) => org.id === key.orgId);
  const repo = await repos.find(key.orgId, job.repository);
  if (
    !tenant ||
    !repo ||
    !isPrBenchmark(repo) ||
    repo.id !== key.repoId ||
    repo.githubId !== job.githubId
  )
    return denied();
  const access = await reviewAccess(users, job.userGithubId, tenant, job.repository, job.githubId);
  if (!access) return denied();
  const { token } = access;
  const history = { repository: job.repository, token };
  response.setHeader("cache-control", "private, no-store");
  try {
    if (key.phase) {
      if (!job.plan || job.plan.candidate.proof.fixPullNumber !== key.pull) return denied();
      const bytes = await replayArchive(job.repository, token, job.plan, key.phase);
      response.writeHead(200, {
        "content-type": "application/gzip",
        "content-length": bytes.length,
      });
      response.end(bytes);
      return;
    }
    if (!key.pull) {
      if (!job.pullNumbers) {
        const result = await incidentCandidates(new GitHub(history), job.repository, 1, 20);
        job.pullNumbers = [...new Set(result.numbers)].slice(0, 20);
        await records.write(job, version);
      }
      return sendJson(response, 200, { numbers: job.pullNumbers });
    }
    if (!job.pullNumbers?.includes(key.pull)) return denied();
    job.plan = await traceRegression(history, key.pull);
    await records.write(job, version);
    return sendJson(response, 200, { ok: true });
  } catch (error) {
    if (!(error instanceof Reject)) throw error;
    return sendJson(response, 200, { rejected: error.message });
  }
}

// Both browser requests and worker callbacks revalidate the exact GitHub identity.
export async function reviewAccess(
  users: UserStore,
  userGithubId: number,
  tenant: Org,
  repository: string,
  githubId: number,
  fetchImpl: typeof fetch = fetch,
) {
  const token = await users.gitHubToken(userGithubId);
  const current =
    token &&
    (await lookupRepo({ githubApiUrl: "https://api.github.com" }, token, repository, fetchImpl));
  if (
    !current ||
    !token ||
    current.githubId !== githubId ||
    current.fullName.toLowerCase() !== repository.toLowerCase() ||
    (current.private &&
      tenant.kind === "org" &&
      !tenant.github.some((a) =>
        current.fullName.toLowerCase().startsWith(`${a.login.toLowerCase()}/`),
      ))
  )
    return;
  return { token, current };
}
