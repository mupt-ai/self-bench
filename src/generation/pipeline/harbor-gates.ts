import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactStore } from "../../artifacts/index.js";
import type { SelfBenchConfig } from "../../contracts/config/index.js";
import type {
  AuthoredTask,
  HarborRewards,
  TaskImages,
  VerifyReport,
} from "../../contracts/index.js";
import type { startFromTaskImages } from "../../harnesses/harbor/registry-pull.js";
import type { HarborJobResult } from "../../harnesses/harbor/results.js";
import { tail } from "../../lib/util.js";
import { unpackTask } from "../../sandbox/remote-gate.js";
import type { TaskEnvFactory } from "../../sandbox/task-env/types.js";
import type { ImageBuild, TaskImageBuilder } from "../images/builder.js";
import type { HarborLiveRun } from "./harbor-live.js";
import { harborRun } from "./harbor-run.js";
import { activityAttempt } from "./helpers.js";
import { smokeLog, smokeResult } from "./smoke-result.js";
import { agentStarted, rewards, trialError } from "./trial-result.js";
import { nopGatePassed, oracleGatePassed } from "./verify-report.js";

export { harborRun };

export type HarborGates = Pick<VerifyReport, "build" | "smoke" | "nop" | "oracle">;

export function notRunGates(): HarborGates {
  const gate = { ran: false, ok: false, logTail: "" };
  return {
    build: { ...gate, infrastructure: false },
    smoke: gate,
    nop: { ...gate, rewards: {} },
    oracle: { ...gate, rewards: {} },
  };
}

/** Where a check's images come from, when the deployment builds them before its gates. */
export interface GateImages {
  readonly builder: TaskImageBuilder;
  readonly build: ImageBuild;
  /** What a provider needs to pull them: the worker's environment and the callback origin. */
  readonly serving: Parameters<typeof startFromTaskImages>[3];
  /** Build and verify against one shared base image instead of baking both images every turn. */
  readonly sharedBase?: boolean;
  /** Already-built shared base image matching this compile's Dockerfile + snapshot. */
  readonly cachedBaseImage?: string;
}

/** Passed gate results reused when the corresponding submission inputs did not change. */
export interface CachedGates {
  readonly nop?: {
    readonly build: VerifyReport["build"];
    readonly smoke: VerifyReport["smoke"];
    readonly nop: VerifyReport["nop"];
  };
  readonly oracle?: VerifyReport["oracle"];
}

export type HarborGateResult = HarborGates & {
  readonly images?: TaskImages;
  readonly baseImage?: string;
};

/**
 * The build gate and Harbor runs over the compiled task. With a builder in `sharedBase` mode,
 * builds ONE shared base image (or reuses `cachedBaseImage`) and injects smoke/runtime scripts at
 * runtime; in full mode, builds both agent and verifier images; without a builder, Harbor builds
 * the full bundle's Dockerfiles. Cached `nop` / `oracle` results skip unchanged Harbor runs.
 */
export async function runHarborGates(
  store: ArtifactStore,
  task: Pick<AuthoredTask, "taskId" | "bundle">,
  harborEnvironment: SelfBenchConfig["harborEnvironment"],
  prefix: string,
  signal: AbortSignal,
  images?: GateImages,
  cached?: CachedGates,
  taskEnvFactory?: TaskEnvFactory,
): Promise<HarborGateResult> {
  const root = await mkdtemp(join(tmpdir(), `selfbench-${task.taskId}-`));
  try {
    const attempt = activityAttempt();
    const gateOutputs = attempt > 1 ? `${prefix}/attempt-${attempt}` : prefix;
    const log = async (name: string, raw: string) => ({
      logTail: tail(raw.trim(), 4_000),
      log: await store.put(
        `${gateOutputs}/${name}`,
        Buffer.from(raw || "(empty log)\n"),
        "text/plain",
      ),
    });
    const gates = notRunGates();
    let built: TaskImages | undefined;
    let baseImage: string | undefined;
    if (images?.sharedBase && images.builder.buildBase) {
      if (images.cachedBaseImage) {
        baseImage = images.cachedBaseImage;
      } else {
        await markBuildStarted(store, gateOutputs);
        const result = await images.builder.buildBase(store, images.build, signal);
        if ("failure" in result) {
          gates.build = {
            ran: true,
            ok: false,
            infrastructure: false,
            ...(await log("build.log", result.failure)),
          };
          return gates;
        }
        baseImage = result.image;
      }
    } else if (images) {
      await markBuildStarted(store, gateOutputs);
      const result = await images.builder.build(store, images.build, signal);
      if ("failure" in result) {
        gates.build = {
          ran: true,
          ok: false,
          infrastructure: false,
          ...(await log("build.log", result.failure)),
        };
        return gates;
      }
      built = result.images;
    }
    const carry = () => ({
      ...(baseImage ? { baseImage } : {}),
    });
    if (cached?.nop && cached?.oracle) {
      return {
        build: cached.nop.build,
        smoke: cached.nop.smoke,
        nop: cached.nop.nop,
        oracle: cached.oracle,
        ...(built ? { images: built } : {}),
        ...carry(),
      };
    }
    const pulling =
      images && (built || baseImage)
        ? {
            images: built ?? { agent: baseImage as string, verifier: baseImage as string },
            serving: baseImage ? { ...images.serving, sharedBase: true } : images.serving,
          }
        : undefined;
    const hasPrebuilt = Boolean(built || baseImage);
    const bundle = images ? undefined : await unpackTask(store, task.bundle, root, signal);
    const directory = async (run: HarborLiveRun) => {
      if (bundle || !images) return bundle ?? "";
      const folder = join(root, run);
      await mkdir(folder);
      return await unpackTask(store, images.build.gate, folder, signal);
    };
    const live = (run: HarborLiveRun) => ({ store, prefix, run });
    if (cached?.nop) {
      gates.build = cached.nop.build;
      gates.smoke = cached.nop.smoke;
      gates.nop = cached.nop.nop;
    } else {
      const nopDir = await directory("nop");
      const first = await harborRun(
        nopDir,
        root,
        task.taskId,
        "nop",
        harborEnvironment,
        signal,
        live("nop"),
        pulling,
        baseImage ? { SELFBENCH_SMOKE_DIR: join(nopDir, "environment") } : undefined,
        taskEnvFactory,
      );
      await storeResult(store, `${gateOutputs}/smoke-nop`, first);
      const smoke = smokeResult(first.trial);
      const buildError = trialError(first.trial);
      if (buildError && !smoke.failed && hasPrebuilt)
        throw new Error(`Harbor nop could not start ${task.taskId} from its images: ${buildError}`);
      if (buildError && !smoke.failed) {
        gates.build = {
          ran: true,
          ok: false,
          infrastructure: false,
          ...(await log("build.log", failureText(buildError, first))),
        };
        return { ...gates, ...carry() };
      }
      gates.build = { ran: true, ok: true, infrastructure: false, logTail: "" };
      gates.smoke = {
        ran: true,
        ok: !smoke.failed,
        ...(await log("smoke.log", smokeLog(smoke, buildError))),
      };
      if (smoke.failed) return { ...gates, ...carry() };
      const nopRewards = numericRewards(rewards(first.trial));
      gates.nop = {
        ran: true,
        ok: nopGatePassed(nopRewards),
        rewards: nopRewards,
        ...(await log("nop.log", verifierOutput(first))),
      };
      if (!gates.nop.ok) return { ...gates, ...carry() };
    }

    const oracle = await harborRun(
      await directory("oracle"),
      root,
      task.taskId,
      "oracle",
      harborEnvironment,
      signal,
      live("oracle"),
      pulling,
      undefined,
      taskEnvFactory,
    );
    await storeResult(store, `${gateOutputs}/oracle`, oracle);
    const oracleError = trialError(oracle.trial);
    if (oracleError && hasPrebuilt && !agentStarted(oracle.trial))
      throw new Error(
        `Harbor oracle could not start ${task.taskId} from its images: ${oracleError}`,
      );
    const oracleRewards = oracleError ? {} : numericRewards(rewards(oracle.trial));
    gates.oracle = {
      ran: true,
      ok: !oracleError && oracleGatePassed(oracleRewards),
      rewards: oracleRewards,
      ...(await log(
        "oracle.log",
        oracleError ? failureText(oracleError, oracle) : verifierOutput(oracle),
      )),
    };
    return {
      ...gates,
      ...(gates.oracle.ok && built ? { images: built } : {}),
      ...carry(),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function markBuildStarted(store: ArtifactStore, gateOutputs: string): Promise<void> {
  await store.put(
    `${gateOutputs}/images-started.txt`,
    Buffer.from(`${new Date().toISOString()}\n`),
    "text/plain",
  );
}

async function storeResult(store: ArtifactStore, prefix: string, result: HarborJobResult) {
  const body = JSON.stringify({ job: result.job, trial: result.trial }, null, 2);
  await store.put(`${prefix}.json`, Buffer.from(`${body}\n`), "application/json");
  const output = verifierOutput(result);
  if (output) await store.put(`${prefix}-verifier.log`, Buffer.from(output), "text/plain");
}

function verifierOutput(result: HarborJobResult): string {
  const { combined, stderr } = result.verifier ?? {};
  if (combined && stderr) return `${combined.trimEnd()}\n\n--- verifier stderr ---\n${stderr}`;
  return stderr ?? combined ?? "";
}

function failureText(error: string, result: HarborJobResult): string {
  return [error, result.trialLog ?? "", verifierOutput(result)]
    .filter((part) => part.trim())
    .join("\n\n");
}

function numericRewards(raw: Record<string, unknown>): HarborRewards {
  return Object.fromEntries(
    Object.entries(raw).filter((entry): entry is [string, number] => typeof entry[1] === "number"),
  );
}
