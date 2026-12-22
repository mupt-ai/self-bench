import { ApplicationFailure, Context } from "@temporalio/activity";
import { Reject } from "../../code-review/history/github.js";
import { caseVersionId, reviewStore } from "../../code-review/store.js";
import { canonicalJson, sha256 } from "../../lib/hash.js";
import type { WorkerContext } from "../../temporal/worker-context.js";
import {
  type Phase,
  phases,
  type Report,
  regressionImage,
  replay,
  verified,
} from "../regressions/replay.js";
import { casesFrom, evidenceOf } from "./cases.js";
import { checkDecision } from "./decision.js";
import { datasetJob } from "./job.js";
import type { ReviewSourcePort } from "./port.js";
import { scopeProblem } from "./scope.js";
import type {
  CaseRef,
  DatasetDecision,
  DatasetKey,
  DatasetScope,
  DatasetSettings,
  DiscoverySource,
  ReconstructStep,
  TraceStep,
  VerifyStep,
} from "./types.js";

export interface ReviewDatasetDeps {
  vault: NonNullable<WorkerContext["vault"]>;
  artifacts: WorkerContext["artifacts"];
  port: ReviewSourcePort;
}

/** One deadline for the whole activity: cancellation or its start-to-close timeout, first to come. */
function activitySignal() {
  const { cancellationSignal, info } = Context.current();
  return AbortSignal.any([cancellationSignal, AbortSignal.timeout(info.startToCloseTimeoutMs)]);
}

function settingsOf({
  sources,
  pullNumbers,
  scanLimit,
  concurrency,
  verify,
}: DatasetScope): DatasetSettings {
  return { sources, pullNumbers, scanLimit, concurrency, verify };
}

/** Every replay phase must have run the same tests, or the replay contradicts itself. */
function sameTests(reports: Record<Phase, Report>): boolean {
  const names = phases.map((phase) => Object.keys(reports[phase]).sort().join("\n"));
  return names.every((name) => name === names[0]);
}

/** Steps a dataset run takes on its workflow queue (`workflows`) and on Harbor (`harbor`). */
export function reviewDatasetActivities({ vault, artifacts, port }: ReviewDatasetDeps) {
  const job = (key: DatasetKey) => datasetJob(vault, key);
  // The run's cases from the PRs' records. Read-only, so the same PRs give the same case IDs.
  async function casesOf(key: DatasetKey, pulls: readonly number[]) {
    const { value } = await job(key).read();
    const records = await job(key).readPulls(pulls);
    return {
      repository: value.scope.repository,
      cases: casesFrom(value.scope.repository, evidenceOf(value.scope.verify, records)),
    };
  }
  return {
    workflows: {
      /** Stamps the scope as frozen, once. A retry returns what the first attempt froze. */
      async freezeScope(key: DatasetKey): Promise<{ settings: DatasetSettings; digest: string }> {
        const { value, version } = await job(key).read();
        if (value.digest) return { settings: settingsOf(value.scope), digest: value.digest };
        const problem = scopeProblem(value.scope);
        if (problem) throw ApplicationFailure.nonRetryable(problem, "InvalidScope");
        const digest = sha256(canonicalJson(value.scope));
        await job(key).writeJob({ ...value, digest, frozenAt: new Date().toISOString() }, version);
        return { settings: settingsOf(value.scope), digest };
      },

      /** Only the GitHub-backed sources ask the API; the frozen source is the scope itself. */
      async discoverPulls(key: DatasetKey, source: DiscoverySource): Promise<number[]> {
        const { value } = await job(key).read();
        if (source === "frozen") return value.scope.pullNumbers;
        const numbers = await port.discover(key, source, value.scope.scanLimit);
        return [...new Set(numbers)].filter((n) => Number.isSafeInteger(n) && n > 0);
      },

      async reconstructPull(key: DatasetKey, pull: number): Promise<ReconstructStep> {
        const step = await port.reconstruct(key, pull);
        if ("rejected" in step) return { status: "rejected", reason: step.rejected };
        await job(key).updatePull(pull, (record) => ({ ...record, candidates: step.candidates }));
        return { status: "candidates", count: step.candidates.length };
      },

      async tracePull(key: DatasetKey, pull: number): Promise<TraceStep> {
        const step = await port.trace(key, pull);
        if ("rejected" in step) return { status: "rejected", reason: step.rejected };
        await job(key).updatePull(pull, (record) => ({ ...record, plan: step.plan }));
        return { status: "traced" };
      },

      async validateSnapshot(key: DatasetKey, pull: number) {
        const verdict = await port.validate(key, pull);
        return "rejected" in verdict ? verdict.rejected : null;
      },
      /** The IDs a person decides on, in the order the run's PRs were checked. Writes nothing. */
      async listCases(key: DatasetKey, pulls: readonly number[]): Promise<CaseRef[]> {
        const { cases } = await casesOf(key, pulls);
        return cases.map((seed) => ({ id: caseVersionId(seed), pull: seed.pullNumber }));
      },

      /**
       * Publishes only what a person accepted, into the repository's private case store, as
       * approved. Rejected candidates are not kept. A decision that names a case the run does not
       * have is refused before anything is written. An accepted case the store will not approve is
       * counted as refused. Case IDs are content addresses, so a retry writes the same records.
       */
      async publishCases(
        key: DatasetKey,
        pulls: readonly number[],
        decision: DatasetDecision,
      ): Promise<{ published: number; declined: number; refused: number }> {
        const { cases } = await casesOf(key, pulls);
        const problem = checkDecision(
          cases.map((seed) => ({ id: caseVersionId(seed) })),
          decision,
        );
        if (problem) throw ApplicationFailure.nonRetryable(problem, "InvalidDecision");
        const accepted = new Set(decision.accept);
        const store = reviewStore(artifacts, key.orgId, key.repoId);
        let published = 0;
        let refused = 0;
        for (const seed of cases) {
          if (!accepted.has(caseVersionId(seed))) continue;
          const stored = await store.saveCase(seed);
          if (await store.decide(stored.id, "approve", key.userId)) published++;
          else refused++;
        }
        return { published, declined: decision.reject.length, refused };
      },

      /** Removes the run's records. Called on every ending, including cancellation. */
      async clearDataset(key: DatasetKey, pulls: readonly number[]): Promise<void> {
        await job(key).destroy(pulls);
      },
    },

    harbor: {
      /**
       * Replays the PR's regression in the isolated sandbox: the base, reviewed, parent and fixed
       * trees, each with the plan's tests, and no network. Gates that do not hold reject the PR;
       * a missing image or sandbox error fails the check.
       */
      async verifyPull(key: DatasetKey, pull: number): Promise<VerifyStep> {
        const context = Context.current();
        const image = regressionImage();
        const signal = activitySignal();
        const beat = setInterval(() => context.heartbeat(), 10000);
        try {
          await job(key).read();
          const [record] = await job(key).readPulls([pull]);
          if (!record?.plan || record.plan.candidate.proof.fixPullNumber !== pull)
            throw new Error("Missing regression plan");
          if (record.verified) return { status: "verified", count: record.verified.length };
          const reports = {} as Record<Phase, Report>;
          for (const phase of phases) {
            context.heartbeat();
            const bytes = await port.archive(key, pull, phase);
            reports[phase] = await replay(Buffer.from(bytes), record.plan, image, signal);
          }
          if (!sameTests(reports)) throw new Reject("Replay phases ran different tests");
          const candidate = verified(record.plan, reports, image);
          await job(key).updatePull(pull, (r) => ({ ...r, verified: [candidate] }));
          return { status: "verified", count: 1 };
        } catch (error) {
          if (error instanceof Reject) return { status: "rejected", reason: error.message };
          throw error;
        } finally {
          clearInterval(beat);
        }
      },
    },
  };
}
