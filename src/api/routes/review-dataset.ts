import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { discoverFixes } from "../../code-review/history/discovery.js";
import { readFix } from "../../code-review/history/fix.js";
import { GitHub, Reject, requireEvidence } from "../../code-review/history/github.js";
import { traceFix } from "../../code-review/history/trace.js";
import { withReviewChange } from "../../code-review/snapshot/index.js";
import { FIX_SCAN_LIMIT } from "../../code-review/validation/contracts.js";
import {
  type GenerationReviewer,
  generateValidationCase,
} from "../../code-review/validation/generate.js";
import { isCodeReview, type RepoStore } from "../../db/repos.js";
import type { UserStore } from "../../db/users.js";
import type { Vault } from "../../db/vault.js";
import type { SelfBenchGatewayDeps } from "../../gateway/platform.js";
import { datasetJob } from "../../generation/review/job.js";
import {
  batchModels,
  GenerationStopped,
  generationReviewers,
  withinRequest,
} from "../../generation/review/models.js";
import {
  DATASET_GRANT,
  type DatasetJob,
  type DatasetKey,
  type StepResult,
} from "../../generation/review/types.js";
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
  identity.extend({ op: z.literal("trace"), fix: pull }),
  identity.extend({
    op: z.literal("generate"),
    pull,
    fixes: z.array(pull).min(1).max(FIX_SCAN_LIMIT),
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
  const started = Date.now();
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
  const { gateway } = options;
  const { scope, discovered } = row.value;
  const { repository } = scope;
  const api = new GitHub({ repository, token: access.token });
  const data = parsed.data;
  const known = (fixes: number[]) => fixes.every((fix) => discovered?.includes(fix));

  /** Runs a step that calls models: once, with metered reviewers, until the worker hangs up. */
  async function modelStep(
    pull: number,
    work: (reviewers: GenerationReviewer[]) => Promise<StepResult>,
  ): Promise<StepResult> {
    if (!gateway || !(await job.claimStep(data.op, pull))) return { status: "stopped" };
    const disconnect = new AbortController();
    const abort = () => disconnect.abort();
    response.once("close", abort);
    try {
      const models = await batchModels(gateway, key, scope, options.vault).catch(() => {
        throw new GenerationStopped("A selected model or credential is no longer available");
      });
      const live = async () => {
        const current = await job.read().catch(() => undefined);
        return (
          !!current && !current.value.halted && !!(await ownerAccess(options, key, current.value))
        );
      };
      const { signal } = disconnect;
      const reviewers = generationReviewers(gateway, key, scope, pull, models, live, signal);
      return await work(withinRequest(reviewers, started));
    } catch (error) {
      if (error instanceof Reject) return { status: "rejected", reason: error.message };
      if (error instanceof GenerationStopped || disconnect.signal.aborted) {
        await job.haltInference();
        return { status: "stopped" };
      }
      // Every model call so far has a confirmed cost; only this pull request goes unchecked.
      console.error(`Review dataset ${data.op} failed`, error);
      return { status: "failed" };
    } finally {
      response.off("close", abort);
    }
  }

  if (data.op === "authorize-publish") return sendJson(response, 200, { ok: true });
  if (data.op === "discover") {
    const fixes = discovered ?? (await job.rememberDiscovery(await discoverFixes(api, repository)));
    return sendJson(response, 200, { fixes, limit: scope.limit });
  }
  if (!gateway) return denied();
  let result: StepResult;
  if (data.op === "trace") {
    if (!known([data.fix])) return denied();
    result = await modelStep(data.fix, async (reviewers) => {
      const fix = await readFix(api, repository, data.fix);
      const lead = await traceFix(api, fix, reviewers);
      await job.updatePull(data.fix, (r) => ({ ...r, lead }));
      return { status: "ok", original: lead.pullNumber };
    });
  } else {
    if (!known(data.fixes) || new Set(data.fixes).size !== data.fixes.length) return denied();
    result = await modelStep(data.pull, async (reviewers) => {
      const leads = (await job.readPulls(data.fixes)).flatMap((r) => (r.lead ? [r.lead] : []));
      const first = leads[0];
      requireEvidence(
        first &&
          leads.length === data.fixes.length &&
          leads.every((l) => l.pullNumber === data.pull),
        "No matching follow-up evidence",
      );
      // Only the change is downloaded; the models' file reads are fetched one by one.
      const { candidate, diff } = await withReviewChange(
        { repository, baseSha: first.baseSha, headSha: first.headSha },
        { token: access.token },
        async (change) => ({
          candidate: await generateValidationCase(leads, change, reviewers),
          diff: change.diff,
        }),
      );
      await job.saveDiff(data.pull, diff);
      await job.updatePull(data.pull, (r) => ({ ...r, candidate }));
      return { status: "ok" };
    });
  }
  if (!response.destroyed) sendJson(response, 200, result);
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
