import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { discoverFollowups, mineFollowup } from "../../code-review/history/followups.js";
import { GitHub, Reject, requireEvidence } from "../../code-review/history/github.js";
import { withReviewSnapshot } from "../../code-review/snapshot/index.js";
import { VALIDATION_BATCH_LIMIT } from "../../code-review/validation/contracts.js";
import { generateValidationCase } from "../../code-review/validation/generate.js";
import { isCodeReview, type RepoStore } from "../../db/repos.js";
import type { UserStore } from "../../db/users.js";
import type { Vault } from "../../db/vault.js";
import type { SelfBenchGatewayDeps } from "../../gateway/platform.js";
import { datasetJob } from "../../generation/review/job.js";
import {
  batchModels,
  GenerationStopped,
  generationReviewers,
} from "../../generation/review/models.js";
import { DATASET_GRANT, type DatasetJob, type DatasetKey } from "../../generation/review/types.js";
import { readToken } from "../../lib/signed-token.js";
import { sendJson } from "../http.js";
import { reviewAccess } from "./review-source.js";

const identity = z.object({
  orgId: z.int().positive(),
  repoId: z.int().positive(),
  userId: z.int().positive(),
  id: z.uuid(),
  expires: z.number(),
});
const pull = z.int().positive();
const grant = z.discriminatedUnion("op", [
  identity.extend({ op: z.literal("discover") }),
  identity.extend({ op: z.literal("mine"), pull }),
  identity.extend({
    op: z.literal("generate"),
    pull,
    fixes: z.array(pull).min(1).max(VALIDATION_BATCH_LIMIT),
  }),
  identity.extend({ op: z.literal("authorize-publish") }),
]);

export interface ReviewDatasetOptions {
  users: UserStore;
  repos: Pick<RepoStore, "find">;
  vault: Vault;
  gateway?: SelfBenchGatewayDeps;
}

/** OAuth and workspace credentials stay on the API; signed grants are run- and operation-bound. */
export async function reviewDataset(
  request: IncomingMessage,
  secret: string,
  response: ServerResponse,
  options: ReviewDatasetOptions,
) {
  response.setHeader("cache-control", "private, no-store");
  const denied = () => sendJson(response, 403, { error: "Review dataset unavailable." });
  const parsed = grant.safeParse(
    readToken(request.headers.authorization?.replace(/^Bearer /, "") ?? "", secret, DATASET_GRANT),
  );
  if (!parsed.success || parsed.data.expires < Date.now()) return denied();
  const { orgId, repoId, userId, id } = parsed.data;
  const key = { orgId, repoId, userId, id };
  const job = datasetJob(options.vault, key);
  const row = await job.read().catch(() => undefined);
  if (row?.value.scope.protocol !== "validationbench-v1") return denied();
  const access = await ownerAccess(options, key, row.value);
  if (!access) return denied();
  const { repository } = row.value.scope;
  const api = new GitHub({ repository, token: access.token });
  const data = parsed.data;
  try {
    if (data.op === "authorize-publish") return sendJson(response, 200, { ok: true });
    if (data.op === "discover") {
      const numbers =
        row.value.discovered ??
        (await job.rememberDiscovery(
          await discoverFollowups(api, repository, row.value.scope.scanLimit),
        ));
      return sendJson(response, 200, { numbers });
    }
    if (data.op === "mine") {
      if (!row.value.discovered?.includes(data.pull)) return denied();
      const [existing] = await job.readPulls([data.pull]);
      const lead = existing?.lead ?? (await mineFollowup(api, repository, data.pull));
      if (!existing?.lead) await job.updatePull(data.pull, (r) => ({ ...r, lead }));
      return sendJson(response, 200, { original: lead.pullNumber });
    }
    const gateway = options.gateway;
    if (
      !gateway ||
      !data.fixes.every((n) => row.value.discovered?.includes(n)) ||
      new Set(data.fixes).size !== data.fixes.length
    )
      return denied();
    const leads = (await job.readPulls(data.fixes)).flatMap((r) => (r.lead ? [r.lead] : []));
    const first = leads[0];
    requireEvidence(
      first && leads.length === data.fixes.length && leads.every((l) => l.pullNumber === data.pull),
      "No matching follow-up evidence",
    );
    if (!(await job.claimInference(data.pull))) return sendJson(response, 200, { stopped: true });
    const disconnect = new AbortController();
    const abort = () => disconnect.abort();
    response.once("close", abort);
    try {
      const models = await batchModels(gateway, key, row.value.scope, options.vault);
      const reviewers = generationReviewers(
        gateway,
        key,
        row.value.scope,
        data.pull,
        models,
        async () => {
          const current = await job.read().catch(() => undefined);
          return (
            !!current && !current.value.halted && !!(await ownerAccess(options, key, current.value))
          );
        },
        disconnect.signal,
      );
      const candidate = await withReviewSnapshot(
        { repository, baseSha: first.baseSha, headSha: first.headSha },
        { token: access.token },
        (snapshot) => generateValidationCase(leads, snapshot, reviewers),
      );
      await job.updatePull(data.pull, (r) => ({ ...r, candidate }));
      return sendJson(response, 200, { ok: true });
    } catch (error) {
      if (error instanceof GenerationStopped || disconnect.signal.aborted) {
        await job.haltInference();
        if (!response.destroyed) return sendJson(response, 200, { stopped: true });
        return;
      }
      throw error;
    } finally {
      response.off("close", abort);
    }
  } catch (error) {
    if (!(error instanceof Reject)) throw error;
    return sendJson(response, 200, { rejected: error.message });
  }
}

async function ownerAccess(options: ReviewDatasetOptions, key: DatasetKey, job: DatasetJob) {
  const { users, repos } = options;
  const user = await users.findByGitHubId(job.userGithubId);
  const tenant =
    user?.id === key.userId
      ? (await users.orgsFor(user.id)).find((org) => org.id === key.orgId)
      : undefined;
  if (!tenant) return;
  const repo = await repos.find(key.orgId, job.scope.repository);
  if (
    !repo ||
    !isCodeReview(repo) ||
    repo.id !== key.repoId ||
    repo.githubId !== job.scope.githubId
  )
    return;
  return reviewAccess(users, job.userGithubId, tenant, job.scope.repository, job.scope.githubId);
}
