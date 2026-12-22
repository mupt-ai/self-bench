import type { ServerResponse } from "node:http";
import { z } from "zod";
import { addressedFeedback } from "../../code-review/history/comments.js";
import { discoverPulls, pullSources } from "../../code-review/history/discovery.js";
import { excluded, GitHub, Reject, requireEvidence } from "../../code-review/history/github.js";
import { incident } from "../../code-review/history/incident.js";
import type { Candidate } from "../../code-review/history/index.js";
import { traceRegression } from "../../code-review/history/regression.js";
import { withReviewSnapshot } from "../../code-review/snapshot/index.js";
import { isPrBenchmark, type RepoStore } from "../../db/repos.js";
import type { Org, UserStore } from "../../db/users.js";
import type { Vault } from "../../db/vault.js";
import { phases, replayArchive } from "../../generation/regressions/replay.js";
import { casesFrom, evidenceOf } from "../../generation/review/cases.js";
import { datasetJob } from "../../generation/review/job.js";
import { DATASET_GRANT, type DatasetJob, type DatasetKey } from "../../generation/review/types.js";
import { readToken } from "../../lib/signed-token.js";
import { sendJson } from "../http.js";
import { reviewAccess } from "./review-source.js";

// Worker callbacks for dataset runs only. Each request names an operation on one PR of one run;
// the run's record, the owner's live access and the repository identity are all checked again.
const grant = z.object({
  orgId: z.int().positive(),
  repoId: z.int().positive(),
  userId: z.int().positive(),
  id: z.uuid(),
  op: z.enum(["discover", "reconstruct", "trace", "validate", "archive"]),
  source: z.enum(pullSources).optional(),
  scanLimit: z.int().min(1).max(200).optional(),
  pull: z.int().positive().optional(),
  phase: z.enum(phases).optional(),
  expires: z.number(),
});

export interface ReviewDatasetOptions {
  users: UserStore;
  repos: Pick<RepoStore, "find">;
  vault: Vault;
}

/**
 * Answers one worker call. Gates answer `{ rejected }` with a 200; anything else that goes wrong
 * is an error the worker retries. Nothing here starts a sandbox or writes evidence: the worker
 * stores what comes back in the run's own records.
 */
export async function reviewDataset(
  authorization: string | undefined,
  secret: string,
  response: ServerResponse,
  options: ReviewDatasetOptions,
) {
  const denied = () => sendJson(response, 403, { error: "Review dataset unavailable." });
  const parsed = grant.safeParse(
    readToken(authorization?.replace(/^Bearer /, "") ?? "", secret, DATASET_GRANT),
  );
  if (!parsed.success || parsed.data.expires < Date.now()) return denied();
  const { orgId, repoId, userId, id, op, source, scanLimit, pull, phase } = parsed.data;
  const key: DatasetKey = { orgId, userId, repoId, id };
  const row = await datasetJob(options.vault, key)
    .read()
    .catch(() => undefined);
  if (!row) return denied();
  const access = await ownerAccess(options, key, row.value);
  if (!access) return denied();
  const { token, repository } = access;
  response.setHeader("cache-control", "private, no-store");
  const api = new GitHub({ repository, token });
  try {
    if (op === "discover") {
      if (!source || !scanLimit) return denied();
      const numbers = await discoverPulls(api, repository, source, scanLimit);
      return sendJson(response, 200, { numbers });
    }
    if (!pull) return denied();
    if (op === "reconstruct")
      return sendJson(response, 200, await reconstruct(api, repository, pull));
    if (op === "trace") {
      const plan = await traceRegression({ repository, token }, pull);
      return sendJson(response, 200, { plan });
    }
    // The archive is served only for a plan this run derived for this same PR.
    const [record] = await datasetJob(options.vault, key).readPulls([pull]);
    if (op === "validate") {
      if (!record) return denied();
      const cases = casesFrom(repository, evidenceOf(row.value.scope.verify, [record]));
      requireEvidence(cases.length > 0, "No review point");
      for (const seed of cases) {
        await withReviewSnapshot(seed, { token }, async ({ files, diff }) => {
          requireEvidence(diff.length <= 120000, "Review diff too large");
          for (const bug of seed.bugs) {
            const data = files.get(bug.path);
            requireEvidence(data && !data.includes(0) && bug.line > 0, "Rubric path unavailable");
            let start = 0;
            for (let line = 1; line < bug.line; line++) {
              start = data.indexOf(10, start) + 1;
              requireEvidence(start && start < data.length, "Rubric line unavailable");
            }
          }
        });
      }
      return sendJson(response, 200, { ok: true });
    }
    const plan = record?.plan;
    if (!phase || !plan || plan.candidate.proof.fixPullNumber !== pull) return denied();
    const bytes = await replayArchive(repository, token, plan, phase);
    response.writeHead(200, {
      "content-type": "application/gzip",
      "content-length": bytes.length,
    });
    response.end(bytes);
  } catch (error) {
    if (!(error instanceof Reject)) throw error;
    return sendJson(response, 200, { rejected: error.message });
  }
}

/** The PR's case evidence: its incident, and its feedback that a later commit addressed. */
async function reconstruct(
  api: GitHub,
  repository: string,
  number: number,
): Promise<{ candidates: Candidate[] } | { rejected: string }> {
  const pr = await api.pull(number);
  requireEvidence(!excluded(`${pr.title} ${pr.body}`), "Out of scope");
  const candidates: Candidate[] = [];
  const reasons: string[] = [];
  try {
    candidates.push(await incident(api, pr, repository));
  } catch (error) {
    if (!(error instanceof Reject)) throw error;
    reasons.push(`incident: ${error.message}`);
  }
  try {
    candidates.push(...(await addressedFeedback(api, pr)));
  } catch (error) {
    if (!(error instanceof Reject)) throw error;
    reasons.push(`feedback: ${error.message}`);
  }
  return candidates.length ? { candidates } : { rejected: reasons.join("; ") };
}

/**
 * The owner's live access to the run's repository: the owner's account, membership of the org,
 * the connected repository, and GitHub access that still matches. Undefined when any of them fails.
 */
async function ownerAccess(options: ReviewDatasetOptions, key: DatasetKey, job: DatasetJob) {
  const { users, repos } = options;
  const user = await users.findByGitHubId(job.userGithubId);
  const tenant: Org | undefined =
    user && user.id === key.userId
      ? (await users.orgsFor(user.id)).find((org) => org.id === key.orgId)
      : undefined;
  const repo = await repos.find(key.orgId, job.scope.repository);
  if (
    !tenant ||
    !repo ||
    !isPrBenchmark(repo) ||
    repo.id !== key.repoId ||
    repo.githubId !== job.scope.githubId
  )
    return undefined;
  const access = await reviewAccess(
    users,
    job.userGithubId,
    tenant,
    job.scope.repository,
    job.scope.githubId,
  );
  return access && { token: access.token, repository: job.scope.repository };
}
