import { createArtifactStore } from "../../artifacts/index.js";
import type { SelfBenchWorkerConfig } from "../../contracts/config/index.js";
import type {
  AuthoringTurnResult,
  DiscoveryResult,
  ReviewRoundResult,
  TaskImages,
  VerifyOutcome,
} from "../../contracts/index.js";
import type { LocalGenerationStore } from "../../db/local-generation.js";
import type { UsageLedger } from "../../db/usage.js";
import type { Vault } from "../../db/vault.js";
import type { DariLinkGrants } from "../../gateway/dari-link/link.js";
import { createOciRegistryClient } from "../../registry/index.js";
import { createSandboxExecutor } from "../../sandbox/index.js";
import type { SandboxJobOutcome } from "../../sandbox/jobs.js";
import { taskImageBuilder } from "../images/builder.js";
import { discardCandidateImages } from "../images/registry.js";
import { localAuthoring, localReview } from "../local/authoring.js";
import { localDiscovery } from "../local/discovery.js";
import { requireLocalRun } from "../local/jobs.js";
import { type Compaction, compactCandidate, keptBundles } from "../runs/compact.js";
import {
  type AuthoringTurnInput,
  type FinishAuthoringTurnInput,
  finishAuthoringTurn,
  startAuthoringTurn,
} from "./authoring.js";
import { type BakeTaskImagesInput, bakeTaskImages } from "./bake-images.js";
import {
  type DiscoveryShardInput,
  type FinishDiscoveryShardInput,
  finishDiscoveryShard,
  startDiscoveryShard,
} from "./discovery.js";
import { withHeartbeats } from "./helpers.js";
import {
  type FinishReviewRoundInput,
  finishReviewRound,
  type ReviewRoundInput,
  startReviewRound,
} from "./review.js";
import { withGenerationRuntime } from "./runtime.js";
import {
  type CompileAndVerifyInput,
  compileTask,
  finishCompile,
  type VerifyCompiledInput,
  verifyCompiled,
} from "./verify.js";

export type { DiscoveryShardInput };

/** One finished candidate's compile attempts, and the bundle keys its task still delivers. */
interface CompactCandidateInput {
  readonly runId: string;
  readonly candidateId: string;
  readonly kept: readonly string[];
}

/** One finished candidate, and the images its accepted task runs on. */
interface DiscardImagesInput {
  readonly runId: string;
  readonly candidateId: string;
  readonly keep: readonly string[];
}

/**
 * The steps the workflows take. Each is two activities in sequence: one starts a sandbox that
 * reports back through the callback API, the next reads what it reported.
 */
export interface SelfBenchActivities {
  discoverCandidateShard(input: DiscoveryShardInput): Promise<DiscoveryResult>;
  runAuthoringTurn(input: AuthoringTurnInput): Promise<AuthoringTurnResult>;
  compileAndVerify(input: CompileAndVerifyInput): Promise<VerifyOutcome>;
  bakeTaskImages(input: BakeTaskImagesInput): Promise<TaskImages | undefined>;
  runReviewRound(input: ReviewRoundInput): Promise<ReviewRoundResult>;
}

/** The activities the worker registers. */
type AgentOutcome<T> = SandboxJobOutcome | { local: T };

export interface WorkerActivities {
  startDiscoveryShard(input: DiscoveryShardInput): Promise<AgentOutcome<DiscoveryResult>>;
  finishDiscoveryShard(
    input: Omit<FinishDiscoveryShardInput, "outcome"> & { outcome: AgentOutcome<DiscoveryResult> },
  ): Promise<DiscoveryResult>;
  startAuthoringTurn(input: AuthoringTurnInput): Promise<AgentOutcome<AuthoringTurnResult>>;
  finishAuthoringTurn(
    input: Omit<FinishAuthoringTurnInput, "outcome"> & {
      outcome: AgentOutcome<AuthoringTurnResult>;
    },
  ): Promise<AuthoringTurnResult>;
  compileTask(input: CompileAndVerifyInput): Promise<SandboxJobOutcome>;
  finishCompile(input: VerifyCompiledInput): Promise<SandboxJobOutcome>;
  verifyCompiled(input: VerifyCompiledInput): Promise<VerifyOutcome>;
  bakeTaskImages(input: BakeTaskImagesInput): Promise<TaskImages | undefined>;
  startReviewRound(input: ReviewRoundInput): Promise<AgentOutcome<ReviewRoundResult>>;
  finishReviewRound(
    input: Omit<FinishReviewRoundInput, "outcome"> & { outcome: AgentOutcome<ReviewRoundResult> },
  ): Promise<ReviewRoundResult>;
  compactCandidateBundles(input: CompactCandidateInput): Promise<Compaction>;
  /** Deletes the images a finished candidate built, except its accepted pair; returns how many. */
  discardCandidateImages(input: DiscardImagesInput): Promise<number>;
}

/** Each activity resolves the run's sandbox, credentials, and metering, then does its stage. */
export function createActivities(
  config: SelfBenchWorkerConfig,
  vault?: Vault,
  usage?: UsageLedger,
  dariLink?: DariLinkGrants,
  localQueue?: LocalGenerationStore,
): WorkerActivities {
  const store = createArtifactStore(config.artifact);
  const fallback = createSandboxExecutor(config.execution);
  const { secret, url } = config.sandboxCallback ?? {};
  if (!secret || !url) {
    throw new Error("SELFBENCH_SANDBOX_SECRET and SELFBENCH_SANDBOX_CALLBACK_URL are required");
  }
  const callback = { secret, url };
  const builder = taskImageBuilder(config.taskImages);
  const registry = config.taskImages ? createOciRegistryClient(config.taskImages) : undefined;
  const runtime = <T>(
    run: AuthoringTurnInput["run"],
    stage: "author" | "verifier",
    action: Parameters<typeof withGenerationRuntime<T>>[5],
    work?: Parameters<typeof withGenerationRuntime<T>>[7],
  ) => withGenerationRuntime(config, vault, run, stage, fallback, action, usage, work, dariLink);
  const local = (run: AuthoringTurnInput["run"]) =>
    run.generation?.settings.modelAccess === "local";
  const queue = (run: AuthoringTurnInput["run"]) => requireLocalRun(localQueue, run);
  const finishLocal = async <T>(run: AuthoringTurnInput["run"], result: T) => {
    await queue(run);
    return result;
  };
  const requiredVault = () => {
    if (!vault) throw new Error("Local batch storage is not configured.");
    return vault;
  };
  return {
    startDiscoveryShard: async (input) =>
      local(input.run)
        ? { local: await localDiscovery(store, await queue(input.run), requiredVault(), input) }
        : runtime(input.run, "author", (sandbox, _harbor, run) =>
            startDiscoveryShard(store, sandbox, callback, { ...input, run }),
          ),
    finishDiscoveryShard: async ({ outcome, ...input }) =>
      "local" in outcome
        ? finishLocal(input.run, outcome.local)
        : runtime(input.run, "author", (sandbox, _harbor, run) =>
            finishDiscoveryShard(store, sandbox, { ...input, run, outcome }),
          ),
    startAuthoringTurn: async (input) =>
      local(input.run)
        ? { local: await localAuthoring(store, await queue(input.run), requiredVault(), input) }
        : runtime(input.run, "author", (sandbox, _harbor, run) =>
            startAuthoringTurn(store, sandbox, callback, { ...input, run }),
          ),
    finishAuthoringTurn: async ({ outcome, ...input }) =>
      "local" in outcome
        ? finishLocal(input.run, outcome.local)
        : runtime(input.run, "author", (sandbox, _harbor, run) =>
            finishAuthoringTurn(store, sandbox, { ...input, run, outcome }),
          ),
    compileTask: async (input) => {
      if (local(input.run)) await queue(input.run);
      return runtime(
        input.run,
        "author",
        (sandbox, _harbor, run) => compileTask(store, sandbox, { ...input, run }, callback),
        "compile",
      );
    },
    // Cleanup only: revocation must never prevent stopping an already-billed sandbox.
    finishCompile: (input) =>
      runtime(
        input.run,
        "author",
        (sandbox) => finishCompile(sandbox, input),
        local(input.run) ? "compile" : "agent",
      ),
    verifyCompiled: async (input) => {
      if (local(input.run)) await queue(input.run);
      return runtime(
        input.run,
        "author",
        (_sandbox, harbor, run) =>
          verifyCompiled(store, harbor, { ...input, run }, callback, builder),
        "harbor",
      );
    },
    bakeTaskImages: async (input) => {
      if (local(input.run)) await queue(input.run);
      return bakeTaskImages(store, input, builder);
    },
    startReviewRound: async (input) =>
      local(input.run)
        ? { local: await localReview(store, await queue(input.run), input) }
        : runtime(input.run, "verifier", (sandbox, _harbor, run) =>
            startReviewRound(store, sandbox, callback, { ...input, run }),
          ),
    finishReviewRound: async ({ outcome, ...input }) =>
      "local" in outcome
        ? finishLocal(input.run, outcome.local)
        : runtime(input.run, "verifier", (sandbox, _harbor, run) =>
            finishReviewRound(store, sandbox, { ...input, run, outcome }),
          ),
    compactCandidateBundles: (input) =>
      withHeartbeats(`compacting ${input.candidateId}'s bundles`, () =>
        compactCandidate(store, input.runId, input.candidateId, {
          kept: keptBundles(input.kept),
          apply: true,
        }),
      ),
    // Unauthenticated local registries keep their images; managed registries clean up.
    discardCandidateImages: async ({ runId, candidateId, keep }) =>
      registry?.managedCleanup
        ? await discardCandidateImages(registry, runId, candidateId, keep)
        : 0,
  };
}
