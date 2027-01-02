import { Context } from "@temporalio/activity";
import type { ArtifactStore } from "../../artifacts/index.js";
import { continuingBatch, type ReviewRunJobs } from "../../db/review-run-jobs.js";
import type { SelfBenchGatewayDeps } from "../../gateway/platform.js";
import { canonicalJson, sha256 } from "../../lib/hash.js";
import { reviewAttempt } from "../attempt.js";
import { validateValidationBenchRubric } from "../grading/validationbench.js";
import { reviewModel } from "../model.js";
import { withReviewSnapshot } from "../snapshot/index.js";
import { reviewStore } from "../store.js";
import type { reviewRunAccessClient } from "./access-client.js";
import {
  REVIEW_RUN_DEADLINE_MS,
  REVIEW_RUN_EXPIRED,
  REVIEW_RUN_INTERRUPTED,
  type RunKey,
} from "./contracts.js";

export function reviewRunActivities(options: {
  jobs: ReviewRunJobs;
  artifacts: ArtifactStore;
  gateway: SelfBenchGatewayDeps;
  access: ReturnType<typeof reviewRunAccessClient>;
  stopping: AbortSignal;
}) {
  const { jobs, artifacts, gateway, access, stopping } = options;
  const store = (key: RunKey) => reviewStore(artifacts, key.orgId, key.repoId);
  return {
    async executeValidationBenchReview(key: RunKey) {
      const activity = Context.current();
      const heartbeat = setInterval(() => activity.heartbeat(), 10_000);
      const signal = AbortSignal.any([
        stopping,
        activity.cancellationSignal,
        AbortSignal.timeout(REVIEW_RUN_DEADLINE_MS),
      ]);
      try {
        activity.heartbeat();
        signal.throwIfAborted();
        const job = await jobs.claim(key);
        if (!job) return;
        let stage = "The approved review case or repository access has changed.";
        try {
          const { selection } = job;
          const cases = store(key);
          const ensureApproval = async () => {
            const state = (await cases.states()).get(selection.caseId);
            if (state?.state !== "accepted" || state.revision !== job.revision)
              throw new Error("The approved case has changed.");
          };
          await ensureApproval();
          const seed = await cases.readCase(selection.caseId);
          if (!seed || sha256(canonicalJson(seed)) !== job.fingerprint)
            throw new Error("The approved case has changed.");
          validateValidationBenchRubric(seed);
          const { token } = await access(key, true, signal);
          if (!token) throw new Error("Review access was lost.");
          const meter = {
            async begin() {
              // No provider call after revocation or a lost/expired execution lease.
              await ensureApproval();
              await access(key, false, signal);
              signal.throwIfAborted();
              if (!(await jobs.beginCall(key))) throw new Error("The review is no longer active.");
            },
            async record(amount: number) {
              if (!(await jobs.meterCall(key, amount)))
                throw new Error("Review spend could not be saved.");
            },
          };
          const safeGateway = { ...gateway, captureError: () => {} };
          const [first, second] = selection.novelJudges;
          stage = "Choose supported hosted text models and saved workspace API keys.";
          const [reviewer, firstJudge, secondJudge] = await Promise.all([
            reviewModel(
              safeGateway,
              key.orgId,
              selection.reviewer,
              key.id,
              "reviewer",
              signal,
              meter,
            ),
            reviewModel(safeGateway, key.orgId, first, key.id, "novel-judge-1", signal, meter),
            reviewModel(safeGateway, key.orgId, second, key.id, "novel-judge-2", signal, meter),
          ]);
          stage =
            "Could not reconstruct the review snapshot. Check GitHub access and snapshot limits.";
          const result = await withReviewSnapshot(seed, { token, signal }, (snapshot) =>
            reviewAttempt(
              {
                id: key.id,
                reviewer: selection.reviewer.model,
                novelJudges: [first.model, second.model],
                ...(selection.maxCostUsd !== undefined && { budgetUsd: selection.maxCostUsd }),
              },
              seed,
              snapshot,
              reviewer,
              [firstJudge, secondJudge],
            ),
          );
          signal.throwIfAborted();
          stage = "Unable to save review results.";
          const current = await jobs.read(key);
          if (current?.status !== "running" || current.expiresAt.getTime() <= Date.now()) return;
          // The durable call journal distinguishes a metered provider error from unknown spend.
          result.totalCostUsd = current.costUnknown ? null : current.knownCostUsd;
          await jobs.complete(key, result);
        } catch {
          await jobs.fail(key, signal.aborted ? REVIEW_RUN_INTERRUPTED : stage);
        }
      } finally {
        clearInterval(heartbeat);
      }
    },
    async settleValidationBenchReview(key: RunKey): Promise<RunKey | undefined> {
      const row = await jobs.read(key);
      if (!row || row.status === "failed") return;
      if (row.status === "completed") {
        const next = continuingBatch(row)?.remaining[0];
        return next && { ...key, id: next.id };
      }
      await jobs.fail(key, row.status === "queued" ? REVIEW_RUN_EXPIRED : REVIEW_RUN_INTERRUPTED);
    },
  };
}
